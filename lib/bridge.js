import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, posix, win32 } from 'node:path';
import { createUserMessage } from '@deepseek-ai/dsh-llm/message';
import { SessionId } from '@deepseek-ai/dsh-session/types';
import { isAuthorized } from './auth.js';
import { DEFAULT_PUSH_MODE } from './config.js';
import { resolveApiProxy } from './apiproxy.js';
import { catalogFromLiveAgents, debugLog, hostService, isArchived, resolveSessionTitle, sessionLogInfo, shortWhen as shortWhenLocal, loadCatalog, truncateButton, visibleSessionsForWorkspace, } from './catalog.js';
import { TelegramClient, } from './client.js';
import { MSG, LAST_CB, ASK_CB, APPROVAL_CB, RETRY_CB, CONTINUE_CB, NTF_HIST_CB, NOTICE_ACT_CB, BIND_CB_PREFIX, parseCommand } from './commands.js';
import { escapeHtml, markdownToHtml, renderHtmlChunks } from './format.js';
import { splitRichMarkdown } from './rich-format.js';
import { formatLastTurn, loadLastTurn } from './history.js';
import { describeAgent, displayLabel, isSubagentSession, workspaceName } from './label.js';
import { formatModel, loadSessionModels, selectSessionModel, } from './models.js';
import { formatStatusText, } from './status.js';
/** Host-admitted raster media types (@deepseek-ai/dsh-attachment). */
const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
/** Documents we can read as text: mime first, extension as a fallback. */
const TEXT_FILE_EXTENSIONS = [
    '.txt', '.md', '.markdown', '.json', '.jsonl', '.yaml', '.yml', '.csv', '.tsv', '.log',
    '.html', '.htm', '.xml', '.toml', '.ini', '.cfg', '.conf', '.gd', '.ts', '.tsx', '.js',
    '.jsx', '.py', '.sh', '.rs', '.go', '.java', '.kt', '.c', '.h', '.cpp', '.hpp', '.cs',
    '.lua', '.sql', '.css',
];
const TEXT_FILE_MIME_EXACT = [
    'application/json', 'application/jsonl', 'application/xml', 'application/yaml',
    'application/x-yaml', 'application/toml', 'application/javascript', 'application/typescript',
    'application/x-sh', 'application/sql',
];
/** Cap on a document we inline into a prompt (a phone should not paste a book). */
export const MAX_TEXT_FILE_BYTES = 128 * 1024;
/** Cap on image media (photos / image documents) — mirrors the client download cap. */
export const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
/** Album debounce window: TG emits each photo of an album as its own update. */
const MEDIA_GROUP_WINDOW_MS = 1200;
/** One-shot reminder if a mirrored question is still unanswered after 5 minutes. */
export const ASK_REMINDER_MS = 5 * 60 * 1000;
/**
 * 把 command-compact 返回的英文结果翻译成 TG 中文回复。
 * 文案以宿主 @deepseek-ai/dsh-command-compact 的固定输出为准；无法识别时返回
 * undefined，由调用方回退为「压缩失败 + 原文详情」。
 */
function translateCompactResult(result) {
    const kind = result?.kind;
    const text = result?.text ?? '';
    if (kind === 'success') {
        const m = /Compacted (\d+) history items \(~(\d+) tokens\)/.exec(text);
        if (m)
            return MSG.COMPACT_DONE(Number(m[1]), Number(m[2]));
        if (/No compactable history yet/.test(text))
            return MSG.COMPACT_NOTHING;
        return undefined;
    }
    if (kind === 'error') {
        if (/active compaction|not idle/.test(text))
            return MSG.COMPACT_BUSY;
        if (/^Compaction cancelled/.test(text))
            return MSG.COMPACT_CANCELLED;
        if (/history selected for compaction changed/.test(text))
            return MSG.COMPACT_CHANGED;
        if (/could not produce a useful summary/.test(text))
            return MSG.COMPACT_SUMMARY_FAILED;
        if (/did not finish cleanly/.test(text))
            return MSG.COMPACT_COMMIT_FAILED;
        if (/could not be saved/.test(text))
            return MSG.COMPACT_PERSIST_FAILED;
        return undefined;
    }
    return undefined;
}
/**
 * Deadline for one host `sessionController` call that requires an AbortSignal.
 * The host starts such methods with `signal.throwIfAborted()`, so a signal is
 * mandatory; the bound only stops a wedged persistence read from hanging the
 * call forever.
 */
const HOST_CALL_TIMEOUT_MS = 20_000;
const WS_CB = 'ws:';
const SID_CB = 'sid:';
const BACK_WS_CB = 'wb';
const MODEL_CB = 'mdl:';
/** Use eff: (not me:) — short prefix, no collision with other callbacks. */
const EFFORT_CB = 'eff:';
const BACK_MODEL_CB = 'mb';
/** Архивировать сессию из пикера: arc:<индекс в списке>. */
const ARC_CB = 'arc:';
/** Создать сессию в области: ns:<индекс области>. */
const NEW_SID_CB = 'ns:';
/** «Новый проект»: плагин ждёт путь следующим сообщением. */
const NEW_WS_CB = 'nw';
/** Вернуть сессию из архива: unarc:<индекс в списке архива>. */
const UNARC_CB = 'unarc:';
/** Пролистать историю назад: hist:<beforeSeq>. */
const HIST_CB = 'hist:';
/** Переключить вызовы инструментов в истории: ht:on | ht:off. */
const HIST_TOOLS_CB = 'ht:';
/** Показать архивные сессии области: arcl:<индекс области>. */
const ARCLIST_CB = 'arcl:';
/** Вернуться к списку сессий области: bs */
const BACK_SESS_CB = 'bs';
const MAX_BUTTONS = 40;
/**
 * M6：picker/history 回调的 8 位 hex token。所有有状态按钮携带
 * `<prefix><token>:<payload>`；token 与 bridge 内存中的 picker/historyCursors
 * 快照比对——快照一旦推进（新 picker、新历史页），旧按钮全部按过期处理，
 * 杜绝「列表内容变了但索引没变」的误操作。token 随机不透明，不落日志。
 */
function newPickerToken() {
    return randomUUID().replace(/-/g, '').slice(0, 8);
}
/**
 * M6：解析 `<prefix><token>:<payload>`。token 必须是 8 位小写 hex；旧版无
 * token 格式（eff:0 / sid:0 / me:0 / bind:x …）返回 undefined，调用方一律按
 * 「列表已过期」应答，不执行任何副作用。
 */
function parseTokenCallback(data, prefix) {
    if (!data.startsWith(prefix))
        return undefined;
    const rest = data.slice(prefix.length);
    const sep = rest.indexOf(':');
    if (sep <= 0)
        return undefined;
    const token = rest.slice(0, sep);
    if (!/^[0-9a-f]{8}$/.test(token))
        return undefined;
    return { token, payload: rest.slice(sep + 1) };
}
/** M6：payload 必须是合法的非负整数字面量（列表索引 / 历史序号）。 */
function parseIndexPayload(payload) {
    if (!/^\d+$/.test(payload))
        return undefined;
    const n = Number(payload);
    return Number.isSafeInteger(n) ? n : undefined;
}
/**
 * Tools whose only job is to run / steer / list subagents. Their calls are the
 * parent's private bookkeeping about child agents: the phone asked for the
 * conversation, not for "subagent started / finished / message delivered"
 * reports, so these calls are never mirrored into Telegram. Everything else
 * (including `job_*` background jobs and `workflow`) keeps its spoiler.
 */
const SUBAGENT_TOOLS = new Set([
    'subagent',
    'subagent_fork',
    'send_message',
    'list_agents',
    'interrupt_agent',
]);
/** Cap for the learned subagent-session ids; a session list, not a log. */
const SUBAGENT_CACHE_LIMIT = 500;
/**
 * How long a finished session must stay idle before the bot announces it.
 * Turns that follow within this window are merged into one announcement.
 */
const COMPLETION_NOTICE_DELAY_MS = 60_000;
/**
 * H4：通知操作按钮（nt:act:<nonce>）的 nonce 表策略。nonce 不透明、不内嵌
 * sessionId；24 小时过期；表上限 500（超限先清过期再按插入序淘汰最旧）。
 * 重启/热重载后表清空，旧 nonce 查表失败 → 按 PICKER_STALE 处理。
 */
const NOTICE_ACTIONS_TTL_MS = 24 * 60 * 60 * 1000;
const NOTICE_ACTIONS_MAX = 500;
/**
 * B6：会话/聊天级内存缓存的统一上限（titleCache、chatLookupFailed、
 * historyCursors、pendingModels、thinkingSessions、callNames、lastTodos、
 * lastPromptBySession 等）。正常负载远小于此值；超限按插入序淘汰最旧。
 * 淘汰只影响未被正常清理的陈旧条目（重读即恢复），不改变正常语义。
 * 导出供测试直接引用，避免测试硬编码阈值。
 */
export const CACHE_LIMIT = 500;
/** B6：相册累积（mediaGroups）兜底上限；正常流程 timer 触发即清。 */
export const MEDIA_GROUP_LIMIT = 100;
/**
 * B6：有界缓存写入。超过上限时按插入序淘汰最旧条目（Map 迭代序即插入序）；
 * 重新写入已有键会先删后写，使其回到队尾（最近使用优先保留）。淘汰只影响
 * 未被正常清理的陈旧条目——磁盘/宿主才是真相源，淘汰后重读即可，正常语义不变。
 */
function boundedSet(map, key, value, max) {
    map.delete(key);
    map.set(key, value);
    while (map.size > max) {
        const oldest = map.keys().next().value;
        if (oldest === undefined)
            break;
        map.delete(oldest);
    }
}
/**
 * M5：联系人（people）保留策略。超过 30 天没再出现的联系人视为过期，加载、
 * 写入、响应与序列化都不再保留；总量超过上限时按 at 最旧淘汰。导出供
 * tests/bindings-store.test.ts 直接引用，避免测试硬编码阈值。
 */
export const PEOPLE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const PEOPLE_MAX = 200;
/** M5 原子写：同进程内临时文件序号，保证 `${path}.tmp-${pid}-${seq}` 唯一。 */
let bindingsSaveSeq = 0;
function lastContextKeyboard() {
    return {
        inline_keyboard: [[{ text: '上次对话', callback_data: LAST_CB }]],
    };
}
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function contentToText(content) {
    if (!Array.isArray(content))
        return '';
    return content
        .filter((block) => block?.type === 'text')
        .map((block) => block.text)
        .join('');
}
/**
 * Reasoning text of one durable assistant message. DSH 0.2 records the model's
 * thinking as `reasoning` content blocks of the finalized `assistant/message`;
 * the streaming `assistant/chunk` events the bridge also understands never reach
 * a `session/event` listener on this host, so this is the reliable source.
 */
function reasoningToText(content) {
    if (!Array.isArray(content))
        return '';
    return content
        .filter((block) => block?.type === 'reasoning')
        .map((block) => (typeof block.text === 'string' ? block.text : ''))
        .filter((text) => text.length > 0)
        .join('\n\n');
}
function isRichUnsupportedError(err) {
    const message = err instanceof Error ? err.message : String(err);
    return /method not found|unknown method|not found|404|bad request|can't parse|rich message/i.test(message);
}
function isNoQuestionAnswererError(err) {
    const message = err instanceof Error
        ? err.message
        : String(err?.message ?? err);
    return /NO_PROVIDER|no user-questions answerer/i.test(message);
}
/** Minimum gap between two writes to the same Telegram message. */
const ACTIVITY_EDIT_INTERVAL_MS = 900;
/** Blocks kept on a card before the oldest ones are dropped. */
const ACTIVITY_MAX_BLOCKS = 12;
/** Elapsed time, compact: `13s`, `2m14s`, `1h05m`. */
function formatElapsed(seconds) {
    if (seconds < 60)
        return `${seconds}s`;
    if (seconds < 3600)
        return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`;
    return `${Math.floor(seconds / 3600)}h${String(Math.floor((seconds % 3600) / 60)).padStart(2, '0')}m`;
}
export class TelegramBridge {
    ctx;
    token;
    allowedUserIds;
    allowAllUsers;
    /** Normalized GUI-managed allowlist (may be empty on legacy configs). */
    users;
    client;
    sleep;
    maxMessageLength;
    /** Global rendering mode: follows config; flipped to 'html' permanently when the
     *  Rich Message API itself is unavailable (a server-wide fact, not per-chat). */
    renderingMode;
    /** Per-chat rendering override (persisted): rich messages need a recent Telegram
     *  client — old ones (e.g. 10.x) cannot render them and show “unsupported”. */
    renderPrefs = new Map();
    /** chatId → присылать рассуждения спойлером (по умолчанию да; persisted). */
    reasoningPrefs = new Map();
    /** chatId → показывать вызовы инструментов в /history (по умолчанию да; persisted). */
    historyToolPrefs = new Map();
    bindings = new Map();
    pickers = new Map();
    /** Session names fetched from host projections, keyed by id and updatedAt. */
    titleCache = new Map();
    /** chatId → ждём путь нового проекта следующим сообщением. */
    pendingProject = new Set();
    /** chatId → какие события присылать: всё, только ошибки или ничего. */
    notifyPrefs = new Map();
    /** chatId → за какими сессиями следить: только за привязанной или за всеми. */
    notifyScope = new Map();
    /**
     * H4：nonce → 通知按钮承诺的动作。按钮只携带不透明 nonce，归属（chatId）、
     * 目标会话（sessionId）与动作类型（kind）都记在这里；点击时查表校验归属与
     * 有效期。重启/热重载后表清空，旧 nonce 必然查表失败。
     */
    noticeActions = new Map();
    /** Чаты, которые вообще писали боту: им можно присылать уведомления. */
    knownChats = new Set();
    /** People seen in updates: filled for the Web settings page (names, usernames). */
    people = new Map();
    /** Bot identity from `getMe`; refreshed on start and on demand. */
    botInfo;
    /** Why `getMe` failed (bad token, offline) — surfaced in the Web settings. */
    botError;
    /** When `botInfo`/`botError` was last written (ms). */
    botCheckedAt = 0;
    /** id → ms of a failed `getChat`, so a settings page refresh cannot hammer the API. */
    chatLookupFailed = new Map();
    /** Последний загруженный каталог — источник имён сессий для уведомлений. */
    lastCatalog;
    /**
     * Session ids the bridge has learned are a subagent's own log. `session.header.origin`
     * answers this synchronously for a live session; the catalog's `origin` is the
     * fallback for an id seen only on disk. Remembered so one look suffices.
     */
    subagentSessions = new Set();
    /** Session ids already inspected for a subagent marker (diagnostics only). */
    probedOrigins = new Set();
    /**
     * Pending "session completed" announcements, per session. A session that
     * keeps working produces one turn/end per turn, and announcing each of them
     * floods the chat; the announcement waits until the session stays idle.
     */
    completionNotices = new Map();
    /** The live card per chat: one message the agent's work updates in place. */
    activityCards = new Map();
    /** Sampled `assistant/chunk` shapes, for diagnosing the host's stream format. */
    chunkShapes = new Set();
    /** How progress and the final answer reach the chat. */
    pushMode;
    /** Turn counters per session, used to tell "finished" from "kept working". */
    turnCounters = new Map();
    /** Idle window before a finished session is announced. */
    completionNoticeDelayMs;
    /** sessionId → накопленные рассуждения текущего шага (уходят спойлером). */
    reasoningBuffers = new Map();
    /** chatId → курсор для листания истории (beforeSeq) и признак «есть ещё». */
    historyCursors = new Map();
    /** chatId → model awaiting reasoning-effort pick (kept outside picker so list refreshes won't drop it). */
    pendingModels = new Map();
    polling = false;
    /** M1: flipped by stop(); entries guarded by this stop side effects and disk writes. */
    stopped = false;
    /** Memoized stop sequence — repeated or concurrent stop() calls share it. */
    stopPromise;
    /** Bounded wait for the poll loop in stop(); a test seam, not a Config field. */
    stopTimeoutMs;
    offset;
    pollPromise;
    pollAbort;
    disposeSessionListener;
    disposeQuestionHook;
    // ── Stability & interactivity additions ──
    /** sessionIds mid-turn (busy feedback, /stop state) */
    busySessions = new Set();
    /** chatId → typing heartbeat interval handle */
    heartbeats = new Map();
    /** chatId → serialized notice chain (prevents 429 storms) */
    noticeQueue = new Map();
    pendingAsks = new Map();
    pendingApprovalsTG = new Map();
    disposeApprovalHook;
    /** sessionId → thinking indicator state (one notice per reasoning phase) */
    thinkingSessions = new Map();
    /** callId → tool name (tool/result failure notices) */
    callNames = new Map();
    /** sessionId → latest todo snapshot (/mission) */
    lastTodos = new Map();
    /** sessionId → in-flight manual compaction (dedup /compact) */
    compacting = new Set();
    /** sessionId → compaction abort controller (cancelled on bridge stop) */
    compactAborts = new Map();
    /** Album accumulation: chatId:media_group_id → parts buffered into one prompt. */
    mediaGroups = new Map();
    /** sessionId → last text prompt sent from Telegram (for /retry and the 🔁 button). */
    lastPromptBySession = new Map();
    constructor(ctx, options) {
        this.ctx = ctx;
        this.token = options.token;
        this.allowedUserIds = options.allowedUserIds;
        this.allowAllUsers = options.allowAllUsers;
        this.users = options.users ?? [];
        this.client = options.client ?? new TelegramClient(options.token, {
            pollingTimeoutSec: options.pollingTimeoutSec ?? 30,
            baseUrl: options.baseUrl,
        });
        this.sleep = options.sleep ?? defaultSleep;
        this.maxMessageLength = options.maxMessageLength ?? 4096;
        // A live config reload rebuilds the bridge; reusing the last confirmed
        // offset keeps Telegram from redelivering the updates it already answered.
        this.offset = options.offset;
        // Compat-first default: only an explicit `rendering: 'rich'` opts into rich
        // messages, because old Telegram clients (10.x) cannot render them at all.
        this.renderingMode = options.rendering === 'rich' ? 'rich' : 'html';
        this.completionNoticeDelayMs = options.completionNoticeDelayMs ?? COMPLETION_NOTICE_DELAY_MS;
        this.pushMode = options.pushMode ?? DEFAULT_PUSH_MODE;
        // Bounded stop wait (M1/M2); a test seam, not a Config field.
        this.stopTimeoutMs = options.stopTimeoutMs ?? 5000;
    }
    /** Effective rendering mode for a chat: per-chat override, else the global mode. */
    modeFor(chatId) {
        return this.renderPrefs.get(String(chatId)) ?? this.renderingMode;
    }
    start() {
        // A (re)start is a fresh lifecycle: clear the stopped flag and the memoized stop.
        this.stopped = false;
        this.stopPromise = undefined;
        this.disposeSessionListener?.();
        this.disposeSessionListener = this.ctx.on('session/event', (session, event) => {
            void this.onSessionEvent(session, event).catch((err) => {
                this.ctx.logger.error(this.redact(err));
            });
        });
        // Restore persisted bindings (survive hot reload / restart) and install
        // the TG answering hooks (ask_user dual-path + approval dual-path).
        this.loadBindings();
        // Bot identity (`getMe`) feeds the Web settings page's status line; it is
        // cached and refreshed on demand, so a slow Telegram call never delays the
        // first poll.
        void this.refreshBotInfo();
        this.disposeQuestionHook?.();
        this.disposeQuestionHook = this.ctx.on('user-questions/request', (request, next) => this.onUserQuestionRequest(request, next));
        this.disposeApprovalHook?.();
        this.disposeApprovalHook = this.ctx.on('approval/request', (req, next) => this.onApprovalRequest(req, next));
        void this.client.setMyCommands([
            { command: 'start', description: '欢迎与使用说明' },
            { command: 'sessions', description: '按工作区列出会话并绑定' },
            { command: 'last', description: '上一轮问答（上下文）' },
            { command: 'model', description: '切换会话模型' },
            { command: 'status', description: '状态：模型、上下文、统计' },
            { command: 'compact', description: '压缩会话历史（缩短上下文）' },
            { command: 'rich', description: '渲染：on rich / off HTML（仅本聊天）' },
            { command: 'reasoning', description: '推理过程折叠块：on / off（仅本聊天）' },
            { command: 'unbind', description: '解绑手机（会话继续运行）' },
            { command: 'stop', description: '中断当前任务' },
            { command: 'mission', description: '任务清单与进度' },
            { command: 'new', description: '在本工作区新建对话并绑定' },
            { command: 'newproject', description: '把文件夹添加为项目' },
            { command: 'archive', description: '把会话移入归档' },
            { command: 'archived', description: '归档列表 —— 恢复会话' },
            { command: 'history', description: '会话的历史消息' },
            { command: 'notify', description: '通知：on/errors/off，every/bound' },
            { command: 'cancel', description: '关闭 TG 上的提问/确认' },
            { command: 'help', description: '帮助' },
        ]).then(() => {
            this.ctx.logger.info('dsh-telegram-channel: bot commands registered');
        }).catch((err) => {
            this.ctx.logger.warn(`dsh-telegram-channel: setMyCommands failed: ${this.redact(err)}`);
        });
        // Bot profile card (what a stranger sees before /start) — empty by default.
        // Optional on purpose: a partial client/mock without these methods must not
        // break start-up (the card is cosmetic).
        const card = this.client;
        if (typeof card.setMyShortDescription === 'function') {
            void card.setMyShortDescription('DeepSeek Harness 的 Telegram 遥控器：与电脑上是同一个会话').catch((err) => {
                this.ctx.logger.warn(`dsh-telegram-channel: setMyShortDescription failed: ${this.redact(err)}`);
            });
        }
        if (typeof card.setMyDescription !== 'function')
            return;
        void card.setMyDescription([
            'DeepSeek Harness 的遥控器：手机连接到电脑上正在运行的会话。',
            '一个对话，两端同步 —— Web 与 Telegram 看到的是同一份对话记录。',
            '',
            '点击 /sessions，选择工作区和会话 —— 然后直接发消息即可。',
            '仅白名单用户可访问。',
        ].join('\n')).catch((err) => {
            this.ctx.logger.warn(`dsh-telegram-channel: setMyDescription failed: ${this.redact(err)}`);
        });
        // Names for lifecycle notifications come from the catalog: warm it at boot.
        // At this instant the host services are not registered yet (the plugin
        // mounts first), so warm again shortly after — that pass sees the services
        // and every stored session with its projection.
        this.prefetchCatalog();
        const reWarm = setTimeout(() => this.prefetchCatalog(), 4000);
        if (typeof reWarm.unref === 'function')
            reWarm.unref();
        if (!this.polling) {
            this.polling = true;
            this.pollAbort = new AbortController();
            this.ctx.logger.info('dsh-telegram-channel: long-polling started');
            this.pollPromise = this.pollLoop();
        }
    }
    /**
     * Idempotent and concurrency-safe: repeated or parallel calls share one stop
     * sequence. See runStop() for the M1/M2 ordering.
     */
    async stop() {
        this.stopPromise ??= this.runStop();
        return this.stopPromise;
    }
    /**
     * M1 ordering — first flip the stopped flag and abort the poll, then wait for
     * the poll loop with a bound, and only then clear in-memory state. That way an
     * in-flight processUpdate resuming after stop() is blocked at its saveBindings()
     * entry guard instead of writing a half-cleared state over the persisted file.
     * M2 — the wait is bounded, so a wedged getUpdates can never pin shutdown.
     */
    async runStop() {
        // ① Stop polling and mark stopped: later saveBindings() calls and event
        //    callbacks are blocked at their entry guards.
        this.polling = false;
        this.stopped = true;
        this.pollAbort?.abort();
        this.pollAbort = undefined;
        // ② Bounded wait for the poll loop; warn and continue if it stays wedged.
        if (this.pollPromise !== undefined) {
            const pending = this.pollPromise;
            this.pollPromise = undefined;
            let timeoutHandle;
            const outcome = await Promise.race([
                pending.catch(() => { }),
                new Promise((resolve) => {
                    timeoutHandle = setTimeout(() => resolve('timeout'), this.stopTimeoutMs);
                }),
            ]);
            if (timeoutHandle !== undefined)
                clearTimeout(timeoutHandle);
            if (outcome === 'timeout') {
                this.ctx.logger.warn('dsh-telegram-channel: stop() timed out waiting for the polling loop; continuing shutdown');
            }
        }
        // ③ Now clear in-memory state. The offset field is intentionally kept so
        //    currentOffset stays readable for the successor bridge.
        this.disposeSessionListener?.();
        this.disposeSessionListener = undefined;
        for (const pendingNotices of this.completionNotices.values()) {
            for (const timer of pendingNotices)
                clearTimeout(timer);
        }
        this.completionNotices.clear();
        this.disposeQuestionHook?.();
        this.disposeQuestionHook = undefined;
        // Never dispose host agents — only clear remote bindings.
        this.bindings.clear();
        this.renderPrefs.clear();
        this.reasoningPrefs.clear();
        this.historyToolPrefs.clear();
        this.pickers.clear();
        this.pendingModels.clear();
        this.stopAllHeartbeats();
        this.busySessions.clear();
        this.noticeQueue.clear();
        this.pendingAsks.clear();
        this.pendingApprovalsTG.clear();
        // H4: the nonce table dies with the bridge — buttons from a previous
        // instance resolve to nothing and are answered with PICKER_STALE.
        this.noticeActions.clear();
        this.thinkingSessions.clear();
        this.callNames.clear();
        this.lastTodos.clear();
        for (const controller of this.compactAborts.values())
            controller.abort();
        this.compactAborts.clear();
        this.compacting.clear();
        for (const group of this.mediaGroups.values())
            clearTimeout(group.timer);
        this.mediaGroups.clear();
        this.disposeApprovalHook?.();
        this.disposeApprovalHook = undefined;
    }
    /** Last confirmed `getUpdates` offset — carried into the next bridge instance. */
    get currentOffset() {
        return this.offset;
    }
    /** Whether the long-poll loop is running (the Web settings page shows this). */
    get running() {
        return this.polling;
    }
    /**
     * Ask Telegram who this token belongs to and cache the answer.
     * A rejected token is a normal outcome here — it is reported, not thrown, so
     * the settings page can say “Telegram did not accept this token”.
     * @param force - bypass the cache (the settings page's Refresh button).
     */
    async refreshBotInfo(force = false) {
        if (!force && this.botCheckedAt > 0 && Date.now() - this.botCheckedAt < 60_000)
            return;
        this.botCheckedAt = Date.now();
        try {
            const me = await this.client.getMe();
            this.botInfo = {
                id: me.id,
                ...(me.username === undefined ? {} : { username: me.username }),
                ...(me.first_name === undefined ? {} : { name: me.first_name }),
            };
            this.botError = undefined;
        }
        catch (err) {
            this.botInfo = undefined;
            this.botError = this.redact(err);
        }
    }
    /** The cached bot identity / error, refreshing once when nothing is cached yet. */
    async selectedBot() {
        if (this.botCheckedAt === 0)
            await this.refreshBotInfo();
        return {
            ...(this.botInfo === undefined ? {} : { bot: this.botInfo }),
            ...(this.botError === undefined ? {} : { error: this.botError }),
            checkedAt: this.botCheckedAt,
        };
    }
    /**
     * Everything the Web settings page shows about the running bot: identity,
     * the allowlist as configured, and the people the bot has actually seen.
     * The token itself never crosses this boundary.
     */
    async describeSettings() {
        const identity = await this.selectedBot();
        // Name the configured people who never wrote to the bot: `getChat` works
        // for a user the bot has interacted with, and fails harmlessly otherwise.
        const lookup = this.client.getChat?.bind(this.client);
        const unnamed = lookup === undefined
            ? []
            : this.effectiveEntries().filter((user) => {
                const person = this.people.get(user.id);
                if (person?.name !== undefined || person?.username !== undefined)
                    return false;
                const failedAt = this.chatLookupFailed.get(user.id);
                return failedAt === undefined || Date.now() - failedAt > 300_000;
            });
        for (const user of unnamed.slice(0, 10)) {
            try {
                const chat = await lookup(user.id);
                this.rememberPerson({
                    id: user.id,
                    first_name: chat.first_name,
                    last_name: chat.last_name,
                    username: chat.username,
                });
            }
            catch {
                // Unknown to Telegram until they start the bot: keep just the number,
                // and do not ask again for a while.
                const failedAt = Date.now();
                // B6：懒清理过期条目（读侧以 300s 窗口判定可否重试；清理后 get 返回
                // undefined 同样可重试，语义一致），再按上限裁剪。
                for (const [id, at] of this.chatLookupFailed) {
                    if (failedAt - at > 300_000)
                        this.chatLookupFailed.delete(id);
                }
                boundedSet(this.chatLookupFailed, user.id, failedAt, CACHE_LIMIT);
            }
        }
        return {
            running: this.polling,
            tokenSet: this.token.length > 0,
            ...(identity.bot === undefined ? {} : { bot: identity.bot }),
            ...(identity.error === undefined ? {} : { error: identity.error }),
            allowAllUsers: this.allowAllUsers,
            users: this.effectiveEntries().map((user) => {
                const person = this.people.get(user.id);
                const bound = this.bindings.has(String(user.id));
                return {
                    ...user,
                    ...(person?.name === undefined ? {} : { name: user.name ?? person.name }),
                    ...(person?.username === undefined ? {} : { username: person.username }),
                    bound,
                };
            }),
            people: [...this.people.values()]
                .filter((person) => this.isPersonFresh(person))
                .sort((a, b) => b.at - a.at)
                .slice(0, 20),
            bindings: [...this.bindings.values()].map((binding) => ({
                chatId: binding.chatId,
                sessionId: binding.sessionId,
                label: binding.label,
            })),
        };
    }
    /**
     * Resolve one person the owner typed: a numeric id or an `@username`.
     * `getChat` is the only Bot API call that finds a user by handle, and it only
     * answers for users the bot has interacted with.
     * @param query - `@name`, `name`, or a numeric Telegram user id.
     */
    async resolvePerson(query) {
        const text = query.trim();
        if (text.length === 0)
            throw new Error('查询为空');
        const lookup = this.client.getChat?.bind(this.client);
        if (lookup === undefined)
            throw new Error('这个 Telegram 客户端不支持查找用户');
        const chat = await lookup(/^\d+$/.test(text) ? Number(text) : text);
        const id = Number(chat.id);
        if (!Number.isFinite(id) || id <= 0)
            throw new Error('Telegram 返回了无效的 id');
        const name = [chat.first_name, chat.last_name].filter(Boolean).join(' ').trim();
        this.rememberPerson({
            id,
            first_name: chat.first_name,
            last_name: chat.last_name,
            username: chat.username,
        });
        return {
            id,
            ...(name.length > 0 ? { name } : {}),
            ...(chat.username === undefined ? {} : { username: chat.username }),
        };
    }
    /** Configured people, with the legacy flat list presented as entries of its own. */
    effectiveEntries() {
        if (this.users.length > 0)
            return this.users;
        return this.allowedUserIds.map((id) => ({ id, enabled: true }));
    }
    /** Record the person behind an update (name and @username for the settings page). */
    rememberPerson(from) {
        if (from === undefined || typeof from.id !== 'number')
            return;
        const name = [from.first_name, from.last_name].filter((part) => typeof part === 'string' && part.trim().length > 0).join(' ').trim();
        const previous = this.people.get(from.id);
        const next = {
            id: from.id,
            at: Date.now(),
            ...(name.length > 0 ? { name } : previous?.name === undefined ? {} : { name: previous.name }),
            ...(typeof from.username === 'string' && from.username.length > 0
                ? { username: from.username }
                : previous?.username === undefined ? {} : { username: previous.username }),
        };
        this.people.set(from.id, next);
        // M5：写入后裁剪（过期 + 超上限），people 不会无界增长。
        this.prunePeople();
        this.saveBindings();
    }
    async processUpdate(update) {
        if (this.stopped)
            return;
        if (update.callback_query) {
            await this.handleCallback(update);
            return;
        }
        const message = update.message;
        if (!message)
            return;
        // H5: the bot only serves private chats. A group / supergroup / channel
        // update is dropped silently — before auth and before rememberChat /
        // rememberPerson, so no group chat or person ever enters persisted state.
        if (message.chat.type !== 'private')
            return;
        const chatId = message.chat.id;
        const userId = message.from?.id;
        // M10: isAuthorized validates the user id first, so an anonymous message
        // (no usable `from.id`) is still denied even when allowAllUsers is on.
        if (!isAuthorized({ allowAllUsers: this.allowAllUsers, allowedUserIds: this.allowedUserIds, userId })) {
            await this.client.sendMessage(chatId, MSG.DENIED);
            return;
        }
        this.rememberChat(chatId);
        this.rememberPerson(message.from);
        // Text documents (md/json/code…) are inlined into the prompt instead of
        // being rejected as "unsupported media"; photos keep the image path.
        if (message.document && !this.isImageDocument(message.document)) {
            await this.handleTextDocument(chatId, message);
            return;
        }
        // Media messages: photos / image documents (optionally with a caption) are
        // admitted into the bound session; other media get an explicit notice.
        // A caption is treated as accompanying text — never parsed as a command.
        const mediaParts = await this.collectMediaParts(chatId, message);
        if (mediaParts !== undefined) {
            if (mediaParts.length > 0) {
                if (message.media_group_id)
                    this.accumulateMediaGroup(chatId, message.media_group_id, mediaParts);
                else
                    await this.sendImageFollowup(chatId, mediaParts);
            }
            return;
        }
        // Non-text messages without recognized media: tell the (authorized) user
        // instead of dropping silently.
        if (!message.text) {
            await this.enqueueNotice(chatId, MSG.MEDIA_UNSUPPORTED);
            return;
        }
        // «Новый проект» ждёт путь. Абсолютный путь начинается с «/», поэтому
        // здесь текст не разбирается как команда — исключение только /cancel.
        if (this.pendingProject.has(chatId)) {
            this.pendingProject.delete(chatId);
            const answer = message.text.trim();
            if (answer === '/cancel') {
                await this.client.sendMessage(chatId, MSG.NEWPROJECT_CANCELLED);
                return;
            }
            await this.createWorkspaceFromText(chatId, message.text);
            return;
        }
        const parsed = parseCommand(message.text);
        switch (parsed.type) {
            case 'start':
                await this.client.sendMessage(chatId, MSG.WELCOME);
                return;
            case 'help':
                await this.client.sendMessage(chatId, MSG.HELP);
                return;
            case 'sessions':
                await this.sendWorkspacePicker(chatId);
                return;
            case 'last':
                await this.sendLastTurn(chatId);
                return;
            case 'model':
                await this.sendModelPicker(chatId);
                return;
            case 'status':
                await this.sendStatus(chatId);
                return;
            case 'compact':
                await this.requestCompact(chatId);
                return;
            case 'rich':
                await this.handleRichCommand(chatId, parsed.arg);
                return;
            case 'reasoning':
                await this.handleReasoningCommand(chatId, parsed.arg);
                return;
            case 'unbind':
                this.bindings.delete(String(chatId));
                this.pickers.delete(String(chatId));
                this.pendingAsks.delete(String(chatId));
                this.saveBindings();
                await this.client.sendMessage(chatId, MSG.UNBOUND);
                return;
            case 'stop':
                await this.stopBound(chatId);
                return;
            case 'mission':
                await this.sendMission(chatId);
                return;
            case 'new':
                await this.newSessionHere(chatId);
                return;
            case 'archive':
                await this.archiveBound(chatId);
                return;
            case 'notify':
                await this.handleNotifyCommand(chatId, parsed.arg);
                return;
            case 'newproject':
                if (!parsed.arg || !parsed.arg.trim()) {
                    await this.client.sendMessage(chatId, MSG.NEWPROJECT_PROMPT);
                    return;
                }
                await this.createWorkspaceFromText(chatId, parsed.arg);
                return;
            case 'projects':
                await this.sendWorkspacePicker(chatId);
                return;
            case 'archived':
                await this.sendArchivedPicker(chatId);
                return;
            case 'history':
                await this.handleHistoryCommand(chatId, parsed.arg);
                return;
            case 'retry':
                await this.retryLastPrompt(chatId);
                return;
            case 'find':
                await this.handleFindCommand(chatId, parsed.arg);
                return;
            case 'cancel': {
                // /cancel closes the TG-side answer/approval channel; the UI side stays open.
                let cancelled = false;
                const approval = this.pendingApprovalsTG.get(String(chatId));
                if (approval) {
                    this.pendingApprovalsTG.delete(String(chatId));
                    this.clearApprovalKeyboard(chatId, approval);
                    cancelled = true;
                }
                const pendingAsk = this.pendingAsks.get(String(chatId));
                if (pendingAsk) {
                    this.pendingAsks.delete(String(chatId));
                    this.clearAskReminder(pendingAsk);
                    this.clearAskKeyboards(chatId, pendingAsk);
                    cancelled = true;
                }
                if (cancelled)
                    await this.enqueueNotice(chatId, 'Telegram 上的提问/确认已关闭（Web 端的问题仍可查看）');
                else
                    await this.client.sendMessage(chatId, '当前没有等待回答的提问或确认');
                return;
            }
            case 'unknown':
                await this.client.sendMessage(chatId, MSG.unknown(parsed.command));
                return;
            case 'plain': {
                // A pending approval/ask on TG consumes the message as an answer.
                const approval = this.pendingApprovalsTG.get(String(chatId));
                if (approval) {
                    await this.handleTgApproval(chatId, approval, parsed.text);
                    return;
                }
                const pending = this.pendingAsks.get(String(chatId));
                if (pending) {
                    if (pending.awaitingCustom !== undefined) {
                        await this.handleAskCustomText(chatId, pending, parsed.text);
                    }
                    else {
                        await this.handleTgAnswer(chatId, pending, parsed.text);
                    }
                    return;
                }
                await this.followupBound(chatId, parsed.text);
                return;
            }
        }
    }
    async handleCallback(update) {
        if (this.stopped)
            return;
        const cq = update.callback_query;
        const userId = cq.from.id;
        const chatId = cq.message?.chat.id;
        if (chatId === undefined) {
            await this.client.answerCallbackQuery(cq.id);
            return;
        }
        // H5: callback buttons are only honoured in a private chat. In a group the
        // query is dismissed (answerCallbackQuery) and nothing else runs — no auth
        // side effects, no remembered chat / person, no picker action.
        if (cq.message?.chat.type !== 'private') {
            await this.client.answerCallbackQuery(cq.id);
            return;
        }
        // M10: isAuthorized validates the user id first, so an anonymous callback
        // is still denied even when allowAllUsers is on.
        if (!isAuthorized({ allowAllUsers: this.allowAllUsers, allowedUserIds: this.allowedUserIds, userId })) {
            await this.client.answerCallbackQuery(cq.id, MSG.DENIED);
            await this.client.sendMessage(chatId, MSG.DENIED);
            return;
        }
        this.rememberChat(chatId);
        this.rememberPerson(cq.from);
        const data = cq.data ?? '';
        const picker = this.pickers.get(String(chatId));
        if (data.startsWith(ASK_CB)) {
            await this.handleAskCallback(chatId, cq.id, data);
            return;
        }
        if (data.startsWith(APPROVAL_CB)) {
            await this.handleApprovalCallback(chatId, cq.id, data);
            return;
        }
        // H4: opaque nonce action buttons. Resolve the nonce through the table;
        // unknown / expired / cross-chat entries are answered with the stale
        // notice and never act. The table is cleared on restart/hot reload, so an
        // old button from a previous bridge instance lands here and goes stale.
        if (data.startsWith(NOTICE_ACT_CB)) {
            const nonce = data.slice(NOTICE_ACT_CB.length);
            this.pruneNoticeActions();
            const entry = this.noticeActions.get(nonce);
            if (entry === undefined || entry.chatId !== chatId) {
                await this.client.answerCallbackQuery(cq.id);
                await this.client.sendMessage(chatId, MSG.PICKER_STALE);
                return;
            }
            // The kind is bound to the nonce at issue time (a button only ever
            // carries its own nonce), so dispatching on entry.kind is safe.
            if (entry.kind === 'retry') {
                await this.client.answerCallbackQuery(cq.id, '正在重试…');
                await this.retryLastPrompt(chatId, entry.sessionId);
            }
            else if (entry.kind === 'continue') {
                await this.client.answerCallbackQuery(cq.id, '继续中…');
                await this.followupSession(chatId, entry.sessionId, MSG.CONTINUE_TEXT);
            }
            else {
                await this.client.answerCallbackQuery(cq.id);
                await this.sendHistoryPage(chatId, entry.sessionId);
            }
            return;
        }
        // Legacy `nt:retry:`/`nt:continue:`/`nt:hist:` buttons carry a raw
        // sessionId (older messages). H4: only the chat actually bound to that
        // session may act on them; everyone else gets the stale notice.
        if (data.startsWith(RETRY_CB)) {
            const sessionId = data.slice(RETRY_CB.length);
            if (!this.ownsSession(chatId, sessionId)) {
                await this.client.answerCallbackQuery(cq.id);
                await this.client.sendMessage(chatId, MSG.PICKER_STALE);
                return;
            }
            await this.client.answerCallbackQuery(cq.id, '正在重试…');
            await this.retryLastPrompt(chatId, sessionId);
            return;
        }
        if (data.startsWith(CONTINUE_CB)) {
            const sessionId = data.slice(CONTINUE_CB.length);
            if (!this.ownsSession(chatId, sessionId)) {
                await this.client.answerCallbackQuery(cq.id);
                await this.client.sendMessage(chatId, MSG.PICKER_STALE);
                return;
            }
            await this.client.answerCallbackQuery(cq.id, '继续中…');
            await this.followupSession(chatId, sessionId, MSG.CONTINUE_TEXT);
            return;
        }
        if (data.startsWith(NTF_HIST_CB)) {
            const sessionId = data.slice(NTF_HIST_CB.length);
            if (!this.ownsSession(chatId, sessionId)) {
                await this.client.answerCallbackQuery(cq.id);
                await this.client.sendMessage(chatId, MSG.PICKER_STALE);
                return;
            }
            await this.client.answerCallbackQuery(cq.id);
            await this.sendHistoryPage(chatId, sessionId);
            return;
        }
        if (data === LAST_CB) {
            await this.client.answerCallbackQuery(cq.id);
            await this.sendLastTurn(chatId);
            return;
        }
        if (data === BACK_WS_CB) {
            await this.client.answerCallbackQuery(cq.id);
            await this.sendWorkspacePicker(chatId, picker?.catalog);
            return;
        }
        if (data === BACK_MODEL_CB) {
            await this.client.answerCallbackQuery(cq.id);
            await this.sendModelPicker(chatId);
            return;
        }
        if (data.startsWith(WS_CB)) {
            const parsed = parseTokenCallback(data, WS_CB);
            const index = parsed ? parseIndexPayload(parsed.payload) : undefined;
            if (!parsed || index === undefined || picker?.token !== parsed.token) {
                await this.answerStale(chatId, cq.id);
                return;
            }
            await this.client.answerCallbackQuery(cq.id);
            await this.sendSessionPicker(chatId, index);
            return;
        }
        if (data.startsWith(SID_CB)) {
            const parsed = parseTokenCallback(data, SID_CB);
            const index = parsed ? parseIndexPayload(parsed.payload) : undefined;
            const row = parsed !== undefined && index !== undefined ? picker?.sessions[index] : undefined;
            if (!parsed || index === undefined || picker?.token !== parsed.token || !row) {
                await this.answerStale(chatId, cq.id);
                return;
            }
            await this.bindSession(chatId, cq.id, row);
            return;
        }
        if (data.startsWith(HIST_TOOLS_CB)) {
            // M6：ht:<token>:<on|off>——token 必须命中 historyCursors 的当前页；
            // 会话归属（H4）同时校验，不通过一律按过期处理。
            const parsed = parseTokenCallback(data, HIST_TOOLS_CB);
            const on = parsed?.payload === 'on' || parsed?.payload === 'off' ? parsed.payload === 'on' : undefined;
            const cursor = this.historyCursors.get(String(chatId));
            if (!parsed || on === undefined || cursor?.token !== parsed.token) {
                await this.answerStale(chatId, cq.id);
                return;
            }
            if (!this.ownsSession(chatId, cursor.sessionId)) {
                await this.answerStale(chatId, cq.id);
                return;
            }
            this.historyToolPrefs.set(String(chatId), on);
            this.saveBindings();
            await this.client.answerCallbackQuery(cq.id, on ? '已显示工具调用' : '已隐藏工具调用');
            // Re-render the same page with the new setting.
            await this.sendHistoryPage(chatId, cursor.sessionId, cursor.prevBeforeSeq);
            return;
        }
        if (data.startsWith(HIST_CB)) {
            // M6：hist:<token>:<beforeSeq>——token 必须命中 historyCursors 的当前页。
            const parsed = parseTokenCallback(data, HIST_CB);
            const beforeSeq = parsed ? parseIndexPayload(parsed.payload) : undefined;
            const cursor = this.historyCursors.get(String(chatId));
            if (!parsed || beforeSeq === undefined || cursor?.token !== parsed.token) {
                await this.answerStale(chatId, cq.id);
                return;
            }
            await this.client.answerCallbackQuery(cq.id);
            await this.sendHistoryPage(chatId, cursor.sessionId, beforeSeq);
            return;
        }
        if (data.startsWith(UNARC_CB)) {
            const parsed = parseTokenCallback(data, UNARC_CB);
            const index = parsed ? parseIndexPayload(parsed.payload) : undefined;
            const row = parsed !== undefined && index !== undefined ? picker?.sessions[index] : undefined;
            if (!parsed || index === undefined || picker?.token !== parsed.token || !row) {
                await this.answerStale(chatId, cq.id);
                return;
            }
            await this.client.answerCallbackQuery(cq.id, '正在恢复…');
            const restored = await this.unarchiveSessionById(chatId, row.sessionId, row.title);
            if (restored)
                await this.sendArchivedPicker(chatId);
            return;
        }
        if (data.startsWith(ARCLIST_CB)) {
            const parsed = parseTokenCallback(data, ARCLIST_CB);
            const index = parsed ? parseIndexPayload(parsed.payload) : undefined;
            if (!parsed || index === undefined || picker?.token !== parsed.token) {
                await this.answerStale(chatId, cq.id);
                return;
            }
            await this.client.answerCallbackQuery(cq.id);
            await this.sendArchivedInWorkspace(chatId, index);
            return;
        }
        if (data === BACK_SESS_CB) {
            const index = picker?.workspaceIndex ?? 0;
            await this.client.answerCallbackQuery(cq.id);
            await this.sendSessionPicker(chatId, index);
            return;
        }
        if (data === NEW_WS_CB) {
            await this.client.answerCallbackQuery(cq.id, '等待文件夹路径');
            this.pendingProject.add(chatId);
            await this.client.sendMessage(chatId, MSG.NEWPROJECT_PROMPT);
            return;
        }
        if (data.startsWith(NEW_SID_CB)) {
            // M6：只认当前 picker 快照（resolveCatalog 回退已移除——目录刷新后旧索引不再可用）。
            const parsed = parseTokenCallback(data, NEW_SID_CB);
            const index = parsed ? parseIndexPayload(parsed.payload) : undefined;
            const ws = parsed !== undefined && index !== undefined ? picker?.workspaces?.[index] : undefined;
            if (!parsed || index === undefined || picker?.token !== parsed.token || !ws) {
                await this.answerStale(chatId, cq.id);
                return;
            }
            await this.client.answerCallbackQuery(cq.id, '正在创建会话');
            await this.createSessionInTarget(chatId, { workspaceId: ws.id });
            return;
        }
        if (data.startsWith(ARC_CB)) {
            const parsed = parseTokenCallback(data, ARC_CB);
            const index = parsed ? parseIndexPayload(parsed.payload) : undefined;
            const row = parsed !== undefined && index !== undefined ? picker?.sessions[index] : undefined;
            if (!parsed || index === undefined || picker?.token !== parsed.token || !row) {
                await this.answerStale(chatId, cq.id);
                return;
            }
            await this.client.answerCallbackQuery(cq.id, '移入归档');
            const archived = await this.archiveSessionById(chatId, row.sessionId, row.title);
            if (archived) {
                const wsIndex = picker?.workspaceIndex;
                await this.sendSessionPicker(chatId, wsIndex ?? 0);
            }
            return;
        }
        if (data.startsWith(MODEL_CB)) {
            const parsed = parseTokenCallback(data, MODEL_CB);
            const index = parsed ? parseIndexPayload(parsed.payload) : undefined;
            const option = parsed !== undefined && index !== undefined ? picker?.models?.[index] : undefined;
            if (!parsed || index === undefined || picker?.token !== parsed.token || !option) {
                await this.answerStale(chatId, cq.id);
                return;
            }
            const efforts = (option.efforts ?? []).filter((e) => e.id);
            if (efforts.length === 1) {
                // Single effort (often only "off") — apply immediately, no second tap.
                await this.applyModel(chatId, cq.id, { ...option, efforts }, efforts[0].id);
                return;
            }
            if (efforts.length > 1) {
                const pending = { ...option, efforts };
                boundedSet(this.pendingModels, String(chatId), pending, CACHE_LIMIT);
                if (picker)
                    picker.pendingModel = pending;
                await this.client.answerCallbackQuery(cq.id);
                await this.sendEffortPicker(chatId, pending);
                return;
            }
            await this.applyModel(chatId, cq.id, option);
            return;
        }
        if (data.startsWith(EFFORT_CB)) {
            // M6：eff:<token>:<i>——仅接受带 token 的新格式；token 必须命中当前 picker。
            const parsed = parseTokenCallback(data, EFFORT_CB);
            const index = parsed ? parseIndexPayload(parsed.payload) : undefined;
            const pending = picker?.pendingModel;
            const effort = parsed !== undefined && index !== undefined ? pending?.efforts?.[index] : undefined;
            if (!parsed || index === undefined || picker?.token !== parsed.token || !pending || !effort?.id) {
                await this.answerStale(chatId, cq.id);
                return;
            }
            await this.applyModel(chatId, cq.id, pending, effort.id);
            return;
        }
        // M6：legacy me:/bind: 回调一律按过期处理——不再绑定会话、不再切换 effort。
        if (data.startsWith('me:') || data.startsWith(BIND_CB_PREFIX)) {
            await this.answerStale(chatId, cq.id);
            return;
        }
        await this.client.answerCallbackQuery(cq.id);
    }
    /**
     * M6：所有旧格式 / token 不符 / 快照缺失回调的统一应答——不执行任何副作用
     * （不绑定、不归档、不翻页、不写状态），只告诉用户列表已过期。
     */
    async answerStale(chatId, callbackId) {
        await this.client.answerCallbackQuery(callbackId, '列表已过期');
        await this.client.sendMessage(chatId, MSG.PICKER_STALE);
    }
    /**
     * M6：所有 picker 快照写入的唯一入口——每次写入生成新 token，旧按钮全部
     * 按过期处理。返回写入的快照（生成按钮时用它的 token）。
     */
    setPicker(chatId, state) {
        const next = { ...state, token: newPickerToken() };
        this.pickers.set(String(chatId), next);
        return next;
    }
    /** M6：保留内容、刷新 token——模型切换成功后旧 mdl:/eff: 按钮全部失效。 */
    invalidatePicker(chatId) {
        const current = this.pickers.get(String(chatId));
        if (current)
            this.setPicker(chatId, current);
    }
    async resolveCatalog() {
        try {
            const fromApi = await loadCatalog(this.ctx);
            if (fromApi) {
                this.lastCatalog = fromApi;
                return fromApi;
            }
        }
        catch (err) {
            this.ctx.logger.warn(`dsh-telegram-channel: catalog via apiProxy failed: ${this.redact(err)}`);
        }
        try {
            const fallback = catalogFromLiveAgents(this.liveAgents(), this.ctx);
            this.lastCatalog = fallback;
            return fallback;
        }
        catch (err) {
            // The fallback is the last resort; if it fails too, answer with an empty
            // catalog instead of letting the exception escape and freeze the bot.
            this.ctx.logger.warn(`dsh-telegram-channel: catalog fallback failed: ${this.redact(err)}`);
            const empty = {
                workspaces: [],
                sessionsById: new Map(),
                archivedIds: new Set(),
                complete: false,
            };
            this.lastCatalog = empty;
            return empty;
        }
    }
    /** Chat remembering: any authorized contact may receive notifications. */
    rememberChat(chatId) {
        // H5: only a positive chat id can be a real private chat; refuse anything
        // else (groups are already dropped upstream — this is belt-and-braces).
        if (!Number.isFinite(chatId) || chatId <= 0)
            return;
        if (this.knownChats.has(chatId))
            return;
        this.knownChats.add(chatId);
        this.saveBindings();
    }
    notifyScopeFor(chatId) {
        // H4: default is bound-only — a chat only hears about sessions it is
        // bound to. `/notify every` is an explicit opt-in to broadcasts.
        return this.notifyScope.get(String(chatId)) ?? 'bound';
    }
    /**
     * H4: does this chat actually own (is bound to) this session? The single
     * ownership predicate every notification action is checked against —
     * callback buttons, entry-point guards and the nonce table alike.
     */
    ownsSession(chatId, sessionId) {
        return this.bindings.get(String(chatId))?.sessionId === sessionId;
    }
    /** Cancel a pending "session completed" announcement — the session kept working. */
    cancelCompletionNotice(sessionId) {
        const pending = this.completionNotices.get(sessionId);
        if (pending === undefined)
            return;
        for (const timer of pending)
            clearTimeout(timer);
        pending.clear();
        this.completionNotices.delete(sessionId);
    }
    /**
     * Announce "session completed" only once the session stays idle.
     *
     * A session that runs several turns — or a sweep of subagent sessions —
     * produces one turn/end per turn, and announcing each of them floods the
     * chat with the same line. The announcement waits for an idle window; if a
     * new turn started in the meantime (`starts` moved past `startsAtSchedule`),
     * the session was not finished after all and nothing is announced.
     */
    scheduleCompletionNotice(sessionId, chatId, label, startsAtSchedule) {
        const pending = this.completionNotices.get(sessionId) ?? new Set();
        this.completionNotices.set(sessionId, pending);
        const timer = setTimeout(() => {
            pending.delete(timer);
            if (pending.size === 0)
                this.completionNotices.delete(sessionId);
            const counter = this.turnCounters.get(sessionId);
            if (counter !== undefined && counter.starts > startsAtSchedule)
                return;
            this.enqueueNotice(chatId, `✅ 会话已完成 — ${label}`, this.turnNoticeKeyboard(sessionId, 'completed', chatId));
        }, this.completionNoticeDelayMs);
        if (typeof timer.unref === 'function') {
            timer.unref();
        }
        pending.add(timer);
    }
    /** Human name of a session for lifecycle notifications. */
    /**
     * Async label for notifications: when the catalog row has no real title yet
     * (`named === false`), ask the host for the session projections — that yields
     * the session title or its first message instead of an id tail. The result is
     * cached back into the catalog row so later events are cheap.
     */
    async sessionLabelFor(sessionId) {
        const row = this.lastCatalog?.sessionsById.get(sessionId);
        let name = row?.title;
        if (!name || row?.named === false) {
            const fresh = await resolveSessionTitle(this.ctx, sessionId, row?.cwd).catch(() => undefined);
            if (fresh) {
                name = fresh;
                if (row) {
                    row.title = fresh;
                    row.named = true;
                }
            }
        }
        if (!name) {
            const bound = [...this.bindings.values()].find((b) => b.sessionId === sessionId);
            name = bound?.label ?? `…${sessionId.slice(-8)}`;
        }
        const project = this.projectLabel(sessionId, row?.cwd);
        return project ? `${name} · 项目 ${project}` : name;
    }
    sessionLabel(sessionId) {
        const row = this.lastCatalog?.sessionsById.get(sessionId);
        const bound = [...this.bindings.values()].find((b) => b.sessionId === sessionId);
        const name = row?.title || bound?.label || `…${sessionId.slice(-8)}`;
        const project = this.projectLabel(sessionId, row?.cwd);
        return project ? `${name} · 项目 ${project}` : name;
    }
    /** Project (workspace) a session belongs to: registry match, else cwd basename. */
    projectLabel(sessionId, cwd) {
        const catalog = this.lastCatalog;
        const workspace = catalog?.workspaces.find((w) => (w.sessionIds ?? []).includes(sessionId) || (cwd !== undefined && w.path === cwd));
        if (workspace?.title)
            return workspace.title;
        return workspaceName(cwd ?? undefined);
    }
    /** Warm the catalog so notifications can name sessions and projects. */
    prefetchCatalog() {
        void this.resolveCatalog().catch((err) => {
            this.ctx.logger.warn(`dsh-telegram-channel: catalog prefetch failed: ${this.redact(err)}`);
        });
    }
    /**
     * Is this the log of a subagent's own run? Such a session is real and durable
     * but it is *not* a conversation: nothing is ever bound to it, nobody asks it
     * questions from Telegram, and its lifecycle ("started / running / finished")
     * is exactly the noise the owner does not want on the phone — the parent's
     * turn already reports the outcome. The header is authoritative for a live
     * session; the catalog row (filled from `sessionController.list()`, where the
     * picker already hides these) covers an id seen only on disk.
     */
    isSubagentSessionId(sessionId, session) {
        if (this.subagentSessions.has(sessionId))
            return true;
        const origin = isSubagentSession(session)
            || this.lastCatalog?.sessionsById.get(sessionId)?.origin === 'subagent';
        if (!origin) {
            // Which marker does this DSH build actually use for subagent sessions?
            // The upstream check only knows `header.origin === 'subagent'`, and a
            // newer host may spell it differently — a missed check floods the chat
            // with "session completed" for every subagent turn. Log it once per id so
            // the right marker can be identified from real data instead of a guess.
            if (session !== undefined && !this.probedOrigins.has(sessionId)) {
                this.probedOrigins.add(sessionId);
                const header = session?.header;
                if (header !== undefined && header.origin === undefined) {
                    debugLog(`subagent probe: session ${sessionId} header keys = ${Object.keys(header).join(',')}`);
                }
                if (this.probedOrigins.size > 200) {
                    const first = this.probedOrigins.keys().next().value;
                    if (first !== undefined)
                        this.probedOrigins.delete(first);
                }
            }
            return false;
        }
        if (this.subagentSessions.size >= SUBAGENT_CACHE_LIMIT) {
            const first = this.subagentSessions.keys().next().value;
            if (first !== undefined)
                this.subagentSessions.delete(first);
        }
        this.subagentSessions.add(sessionId);
        return true;
    }
    /**
     * Chats that must hear about lifecycle events of this session: those bound
     * to it, plus every chat that explicitly follows "every session"
     * (`/notify every`), so a task started on the desktop still pings the phone.
     * H4: broadcasts carry read-only notices — the actionable buttons are only
     * issued to bound chats (see turnNoticeKeyboard). "Every session" means
     * every *conversation*: a subagent's session only ever reaches a chat that
     * is explicitly bound to it (which the bot never creates), so subagents stay
     * invisible on the phone.
     */
    lifecycleTargets(sessionId) {
        const chats = new Set();
        for (const b of this.bindings.values()) {
            // H5: never notify a non-positive chat id.
            if (b.sessionId === sessionId && b.chatId > 0)
                chats.add(b.chatId);
        }
        const broadcast = !this.isSubagentSessionId(sessionId);
        for (const chatId of this.knownChats) {
            if (chatId <= 0)
                continue;
            if (this.notifyPrefs.get(String(chatId)) === 'off')
                continue;
            if (broadcast && this.notifyScopeFor(chatId) === 'every')
                chats.add(chatId);
        }
        return [...chats];
    }
    /**
     * H4: chats actually bound to this session — the answer surface for
     * ask_user_question and approvals. Broadcast observers (/notify every) are
     * deliberately excluded: answerable buttons must never reach a chat that
     * does not own the session.
     */
    boundChatsFor(sessionId) {
        const chats = [];
        for (const b of this.bindings.values()) {
            if (b.sessionId === sessionId && b.chatId > 0)
                chats.push(b.chatId);
        }
        return chats;
    }
    async sendWorkspacePicker(chatId, existing) {
        const catalog = existing ?? await this.resolveCatalog();
        // Все области реестра, включая пустые: в пустой можно сразу создать сессию.
        const workspaces = catalog.workspaces;
        if (workspaces.length === 0) {
            this.pickers.delete(String(chatId));
            await this.client.sendMessage(chatId, MSG.NO_PROJECTS);
            return;
        }
        const shown = workspaces.slice(0, MAX_BUTTONS);
        const state = this.setPicker(chatId, { workspaces: shown, sessions: [], catalog });
        const keyboard = {
            inline_keyboard: [
                ...shown.map((ws, i) => ([{
                        text: truncateButton(`${i + 1}. ${ws.title}`),
                        callback_data: `${WS_CB}${state.token}:${i}`,
                    }])),
                [{ text: '➕ 新建项目', callback_data: NEW_WS_CB }],
            ],
        };
        const body = [
            catalog.complete
                ? `请选择工作区（${workspaces.length} 个，与 Web 一致；归档会话已隐藏）：`
                : `请选择工作区（${workspaces.length} 个）⚠️ 宿主未返回目录：只能看到已启动的会话`,
            '',
            ...shown.map((ws, i) => {
                const n = visibleSessionsForWorkspace(catalog, ws).length;
                return `${i + 1}. ${ws.title}${n === 0 ? ' — 无会话' : ''}\n   ${ws.path}\n   会话数：${n}`;
            }),
            workspaces.length > MAX_BUTTONS ? `\n仅显示前 ${MAX_BUTTONS} 个工作区。` : '',
            '',
            '点击工作区按钮可打开其会话；空工作区可直接新建会话。「➕ 新建项目」可将文件夹加入注册表。',
        ].filter(Boolean).join('\n');
        await this.client.sendMessage(chatId, body, undefined, keyboard);
    }
    /**
     * Button caption for one session: `N. <name> <state>`. The name is the Web
     * session title (the catalog falls back to `workspace · date`), so the phone
     * list reads like the desktop sidebar instead of bare numbers.
     * ▶ = the session is live in memory, ▷ = parked (resumed on attach).
     */
    sessionButtonText(row, index) {
        const raw = (row.title ?? '').trim() || `会话 …${row.sessionId.slice(-12)}`;
        const name = raw.replace(/…+$/, '').trim() || raw;
        return `${index + 1}. ${name} ${row.running ? '▶' : '▷'}`;
    }
    /**
     * Fill in real session names for the rows the picker is about to show.
     * `sessions.list` leaves cold sessions without a projection block, so ask the
     * host per session (cached by updatedAt) — that is what makes a button read
     * like the Web sidebar instead of "workspace · date".
     */
    async ensureSessionNames(rows) {
        const pending = rows.filter((row) => !row.named);
        if (pending.length === 0)
            return;
        await Promise.all(pending.map(async (row) => {
            const cached = this.titleCache.get(row.sessionId);
            if (cached && cached.at === row.updatedAt) {
                row.title = cached.title;
                row.named = true;
                return;
            }
            const title = await resolveSessionTitle(this.ctx, row.sessionId, row.cwd);
            if (!title) {
                // No name anywhere: a *cold* session whose log carries no user message
                // is empty — hide it instead of showing an id tail. A running session is
                // never blank: its log may simply not be on disk yet.
                if (!row.named && !row.running && !sessionLogInfo(row.sessionId, row.cwd).hasUserMessage)
                    row.blank = true;
                return;
            }
            boundedSet(this.titleCache, row.sessionId, { at: row.updatedAt, title }, CACHE_LIMIT);
            row.title = title;
            row.named = true;
        }));
    }
    async sendSessionPicker(chatId, workspaceIndex) {
        const picker = this.pickers.get(String(chatId));
        const catalog = picker?.catalog ?? await this.resolveCatalog();
        const workspaces = picker?.workspaces?.length
            ? picker.workspaces
            : catalog.workspaces;
        const workspace = workspaces[workspaceIndex];
        if (!workspace) {
            await this.client.sendMessage(chatId, MSG.PICKER_STALE);
            return;
        }
        const sessions = visibleSessionsForWorkspace(catalog, workspace)
            .slice()
            .sort((a, b) => b.updatedAt - a.updatedAt);
        const shownRaw = sessions.slice(0, MAX_BUTTONS);
        await this.ensureSessionNames(shownRaw);
        const shown = shownRaw.filter((row) => !row.blank);
        const hiddenEmpty = shownRaw.length - shown.length;
        sessions.length = 0;
        sessions.push(...shown);
        const state = this.setPicker(chatId, { workspaces, workspaceIndex, sessions: shown, catalog });
        const archivedCount = workspace.sessionIds
            .filter((sid) => isArchived(catalog.archivedIds, sid))
            .length;
        const keyboard = {
            inline_keyboard: [
                ...shown.map((row, i) => ([
                    { text: truncateButton(this.sessionButtonText(row, i)), callback_data: `${SID_CB}${state.token}:${i}` },
                    { text: '🗄', callback_data: `${ARC_CB}${state.token}:${i}` },
                ])),
                ...(archivedCount > 0
                    ? [[{ text: `🗂 归档（${archivedCount}）`, callback_data: `${ARCLIST_CB}${state.token}:${workspaceIndex}` }]]
                    : []),
                [{ text: '➕ 在此新建会话', callback_data: `${NEW_SID_CB}${state.token}:${workspaceIndex}` }],
                [{ text: '← 返回工作区', callback_data: BACK_WS_CB }],
            ],
        };
        if (sessions.length === 0) {
            const body = [
                `工作区：${workspace.title}`,
                workspace.path,
                '',
                MSG.NO_SESSIONS_IN_WS_EMPTY(workspace.title),
                ...(archivedCount > 0 ? ['', `该工作区的归档中：${this.ruCount(archivedCount, '会话', '会话', '会话')}。`] : []),
            ].join('\n');
            await this.client.sendMessage(chatId, body, undefined, keyboard);
            return;
        }
        const body = [
            `工作区：${workspace.title}`,
            workspace.path,
            '',
            `请选择会话：${this.ruCount(sessions.length, '会话', '会话', '会话')}${archivedCount > 0 ? `（归档中 ${archivedCount} 个）` : ''}`,
            ...shown.map((row, i) => {
                const when = shortWhenLocal(row.updatedAt);
                const mark = row.running ? '▶ 会话在内存中' : '▷ 绑定时将拉起';
                return `${i + 1}. ${row.title}${when ? ` — ${when}` : ''}\n   ${mark} · …${row.sessionId.slice(-8)}`;
            }),
            sessions.length > MAX_BUTTONS ? `仅显示前 ${MAX_BUTTONS} 条。` : '',
            hiddenEmpty > 0 ? `已隐藏空会话：${hiddenEmpty} 个。` : '',
            '',
            '点击按钮可绑定会话；🗄 将其移入归档。',
        ].filter(Boolean).join('\n');
        await this.client.sendMessage(chatId, body, undefined, keyboard);
    }
    /** Archived sessions of one workspace, each with a restore button. */
    async sendArchivedInWorkspace(chatId, workspaceIndex) {
        const picker = this.pickers.get(String(chatId));
        const catalog = picker?.catalog ?? await this.resolveCatalog();
        const workspaces = picker?.workspaces?.length ? picker.workspaces : catalog.workspaces;
        const workspace = workspaces[workspaceIndex];
        if (!workspace) {
            await this.client.sendMessage(chatId, MSG.PICKER_STALE);
            return;
        }
        const rows = [];
        for (const sid of workspace.sessionIds) {
            if (!isArchived(catalog.archivedIds, sid))
                continue;
            const row = catalog.sessionsById.get(sid);
            if (row)
                rows.push(row);
            else
                rows.push({ sessionId: sid, title: `会话 …${sid.slice(-8)}`, named: false, blank: false, running: false, updatedAt: 0 });
        }
        rows.sort((a, b) => b.updatedAt - a.updatedAt);
        const shownRaw = rows.slice(0, MAX_BUTTONS);
        await this.ensureSessionNames(shownRaw);
        const shown = shownRaw.filter((row) => !row.blank);
        const state = this.setPicker(chatId, { workspaces, workspaceIndex, sessions: shown, catalog });
        const keyboard = {
            inline_keyboard: [
                ...shown.map((row, i) => ([
                    { text: truncateButton(`↩ ${i + 1}. ${row.title}`), callback_data: `${UNARC_CB}${state.token}:${i}` },
                ])),
                [{ text: '← 返回会话', callback_data: BACK_SESS_CB }],
            ],
        };
        const body = rows.length === 0
            ? [`工作区：${workspace.title}`, '', '该工作区的归档为空。'].join('\n')
            : [
                `工作区归档：${workspace.title}`,
                workspace.path,
                '',
                `${this.ruCount(rows.length, '会话', '会话', '会话')} 在归档中${rows.length > MAX_BUTTONS ? `（显示前 ${MAX_BUTTONS} 条）` : ''}：`,
                ...shown.map((row, i) => {
                    const when = shortWhenLocal(row.updatedAt);
                    return `${i + 1}. ${row.title}${when ? ` — ${when}` : ''}`;
                }),
                '',
                '点击按钮可从归档中恢复会话。',
            ].join('\n');
        await this.client.sendMessage(chatId, body, undefined, keyboard);
    }
    async bindSession(chatId, callbackId, row) {
        const agent = await this.ensureLiveAgent(row.sessionId);
        if (!agent) {
            await this.client.answerCallbackQuery(callbackId, '绑定失败');
            await this.client.sendMessage(chatId, MSG.RESUME_FAILED);
            return;
        }
        const parts = describeAgent(agent, 0, this.ctx);
        const label = row.title && row.title !== row.sessionId
            ? displayLabel({ ...parts, title: row.title })
            : displayLabel(parts);
        this.bindings.set(String(chatId), { chatId, sessionId: String(agent.id), label });
        // Drop stale pending asks when rebinding to another session; persist bindings.
        const stale = this.pendingAsks.get(String(chatId));
        if (stale && stale.sessionId !== String(agent.id))
            this.pendingAsks.delete(String(chatId));
        this.saveBindings();
        await this.client.answerCallbackQuery(callbackId, '已绑定');
        await this.client.sendMessage(chatId, MSG.BOUND(label), undefined, lastContextKeyboard());
        // Show where we left off: the last page of the conversation.
        await this.sendHistoryPage(chatId, String(agent.id));
    }
    async sendLastTurn(chatId) {
        const binding = this.bindings.get(String(chatId));
        if (!binding) {
            await this.client.sendMessage(chatId, MSG.NEED_BIND);
            return;
        }
        const agent = await this.ensureLiveAgent(binding.sessionId);
        try {
            const turn = await loadLastTurn(this.ctx, binding.sessionId, agent);
            const text = formatLastTurn(turn);
            await this.deliver(chatId, text);
        }
        catch (err) {
            this.ctx.logger.warn(`dsh-telegram-channel: /last failed: ${this.redact(err)}`);
            await this.client.sendMessage(chatId, MSG.LAST_FAILED);
        }
    }
    async sendModelPicker(chatId) {
        const binding = this.bindings.get(String(chatId));
        if (!binding) {
            await this.client.sendMessage(chatId, MSG.NEED_BIND);
            return;
        }
        const agent = await this.ensureLiveAgent(binding.sessionId);
        if (!agent) {
            this.bindings.delete(String(chatId));
            await this.client.sendMessage(chatId, MSG.GONE);
            return;
        }
        try {
            const snap = await loadSessionModels(this.ctx, binding.sessionId);
            if (!snap.routable) {
                await this.client.sendMessage(chatId, MSG.MODEL_UNROUTABLE(formatModel(snap.current)));
                return;
            }
            if (snap.options.length === 0) {
                await this.client.sendMessage(chatId, MSG.MODEL_EMPTY(formatModel(snap.current)));
                return;
            }
            const shown = snap.options.slice(0, MAX_BUTTONS);
            const prev = this.pickers.get(String(chatId));
            const state = this.setPicker(chatId, {
                workspaces: prev?.workspaces ?? [],
                sessions: prev?.sessions ?? [],
                catalog: prev?.catalog,
                models: shown,
            });
            const keyboard = {
                inline_keyboard: shown.map((opt, i) => ([{
                        text: truncateButton(`${opt.label}${opt.provider === snap.current.provider && opt.model === snap.current.model ? ' ✓' : ''}`),
                        callback_data: `${MODEL_CB}${state.token}:${i}`,
                    }])),
            };
            const body = [
                `当前模型：${formatModel(snap.current)}`,
                `会话：${binding.label}`,
                '',
                '请选择模型（从下一轮开始生效）：',
            ].join('\n');
            await this.client.sendMessage(chatId, body, undefined, keyboard);
        }
        catch (err) {
            this.ctx.logger.warn(`dsh-telegram-channel: /model failed: ${this.redact(err)}`);
            const detail = err instanceof Error ? err.message : String(err);
            await this.client.sendMessage(chatId, MSG.MODEL_UNAVAILABLE(detail));
        }
    }
    async sendEffortPicker(chatId, option) {
        const efforts = option.efforts ?? [];
        // M6：effort 按钮沿用当前 picker 的 token——mdl: 点击后 picker 仍是同一快照。
        const token = this.pickers.get(String(chatId))?.token ?? newPickerToken();
        const keyboard = {
            inline_keyboard: [
                ...efforts.map((e, i) => ([{
                        text: truncateButton(e.name || e.id),
                        callback_data: `${EFFORT_CB}${token}:${i}`,
                    }])),
                [{ text: '← 返回模型列表', callback_data: BACK_MODEL_CB }],
            ],
        };
        await this.client.sendMessage(chatId, `已选择：${option.label}\n现在请选择推理深度：`, undefined, keyboard);
    }
    async applyModel(chatId, callbackId, option, reasoningEffort) {
        const binding = this.bindings.get(String(chatId));
        if (!binding) {
            await this.client.answerCallbackQuery(callbackId, '未绑定');
            await this.client.sendMessage(chatId, MSG.NEED_BIND);
            return;
        }
        // Ensure session is live before selectModel (same as followup path).
        await this.ensureLiveAgent(binding.sessionId);
        try {
            const selected = await selectSessionModel(this.ctx, binding.sessionId, {
                provider: option.provider,
                model: option.model,
                reasoningEffort,
            });
            this.pendingModels.delete(String(chatId));
            const picker = this.pickers.get(String(chatId));
            if (picker)
                picker.pendingModel = undefined;
            // M6：切换成功后 picker 快照作废——旧 mdl:/eff: token 全部失效。
            this.invalidatePicker(chatId);
            await this.client.answerCallbackQuery(callbackId, '已切换');
            await this.client.sendMessage(chatId, MSG.MODEL_SET(formatModel(selected)));
        }
        catch (err) {
            this.ctx.logger.warn(`dsh-telegram-channel: selectModel failed: ${this.redact(err)}`);
            const detail = err instanceof Error ? err.message : String(err);
            await this.client.answerCallbackQuery(callbackId, '切换失败');
            await this.client.sendMessage(chatId, MSG.MODEL_FAILED(detail));
        }
    }
    liveAgents() {
        const agents = this.ctx.agents;
        if (typeof agents.roots === 'function') {
            const roots = agents.roots();
            if (roots.length > 0)
                return roots;
        }
        if (typeof agents.list === 'function')
            return agents.list();
        return [];
    }
    findLiveAgent(sessionId) {
        const agents = this.ctx.agents;
        if (typeof agents.get === 'function') {
            try {
                const found = agents.get(SessionId(sessionId));
                if (found)
                    return found;
            }
            catch {
                // fall through to list scan
            }
        }
        return this.liveAgents().find((a) => String(a.id) === sessionId);
    }
    /** Resume cold sessions when needed; never dispose the returned handle. */
    async ensureLiveAgent(sessionId) {
        const live = this.findLiveAgent(sessionId);
        if (live)
            return live;
        const agents = this.ctx.agents;
        if (typeof agents.resume !== 'function')
            return undefined;
        try {
            const handle = await agents.resume({ resumeSessionId: SessionId(sessionId) });
            return handle.agent;
        }
        catch (err) {
            this.ctx.logger.warn(`dsh-telegram-channel: resume failed for ${sessionId}: ${this.redact(err)}`);
            return undefined;
        }
    }
    async sendStatus(chatId) {
        const binding = this.bindings.get(String(chatId));
        if (!binding) {
            await this.client.sendMessage(chatId, MSG.STATUS_NONE);
            return;
        }
        const info = {
            label: binding.label,
            sessionId: binding.sessionId,
        };
        // 冷会话：不强制 resume（只读查询），给出可用的绑定/工作区信息即可。
        const agent = this.findLiveAgent(binding.sessionId);
        if (!agent) {
            info.live = false;
            info.workspace = await this.workspaceOf(binding.sessionId, undefined);
            await this.client.sendMessage(chatId, formatStatusText(info));
            return;
        }
        info.live = true;
        info.workspace = await this.workspaceOf(binding.sessionId, agent);
        try {
            const snap = await loadSessionModels(this.ctx, binding.sessionId);
            if (snap.current) {
                info.model = {
                    provider: snap.current.provider,
                    model: snap.current.model,
                    reasoningEffort: snap.current.reasoningEffort,
                };
            }
        }
        catch (err) {
            this.ctx.logger.warn(`dsh-telegram-channel: /status model read failed: ${this.redact(err)}`);
        }
        info.runtime = this.readRuntimeValues(agent);
        await this.client.sendMessage(chatId, formatStatusText(info));
    }
    /** 按 sessionId 解析工作区：apiProxy 目录优先，冷/热会话均可用；退化为 agent cwd。 */
    async workspaceOf(sessionId, agent) {
        try {
            const catalog = await this.resolveCatalog();
            const ws = (catalog?.workspaces ?? []).find((w) => (w.sessionIds ?? []).includes(sessionId));
            if (ws) {
                return { title: ws.title || undefined, path: ws.path || undefined };
            }
            const row = catalog?.sessionsById?.get(sessionId);
            if (row?.cwd) {
                return { title: workspaceName(row.cwd) || undefined, path: row.cwd };
            }
        }
        catch {
            // 目录不可用 → 继续走 agent 侧兜底
        }
        if (agent) {
            const parts = describeAgent(agent, 0, this.ctx);
            if (parts.cwd) {
                return { title: parts.workspace || undefined, path: parts.cwd };
            }
        }
        return undefined;
    }
    /** 从 sessionProjections 快照读 Web 底部同款统计（sessionStats/tokenUsage/contextPressure）。 */
    readRuntimeValues(agent) {
        const registry = this.serviceOf('sessionProjections');
        let values;
        if (registry?.snapshot) {
            try {
                values = registry.snapshot(agent.session)?.values;
            }
            catch (err) {
                this.ctx.logger.warn(`dsh-telegram-channel: projection snapshot failed: ${this.redact(err)}`);
            }
        }
        if (!values)
            return undefined;
        const num = (v) => typeof v === 'number' && Number.isFinite(v) ? v : undefined;
        const stats = (values['sessionStats'] ?? {});
        const usage = (values['tokenUsage'] ?? {});
        const pressure = (values['contextPressure'] ?? {});
        const runtime = {
            turns: num(stats.turns),
            steps: num(stats.steps),
            llmMs: num(stats.llmMs),
            toolMs: num(stats.toolMs),
            ttftMs: num(stats.ttftMs),
            ttftSteps: num(stats.ttftSteps),
            decodeMs: num(stats.decodeMs),
            decodeTokens: num(stats.decodeTokens),
            uncachedInputTokens: num(usage.uncachedInputTokens),
            cacheReadTokens: num(usage.cacheReadTokens),
            cacheWriteTokens: num(usage.cacheWriteTokens),
            outputTokens: num(usage.outputTokens),
            contextUsed: num(pressure.projectedTokens) ?? num(pressure.pressureTokens),
            contextWindow: num(pressure.contextWindow),
        };
        // 完全无数据时视为无统计块。
        const hasAny = Object.values(runtime).some((v) => v !== undefined);
        return hasAny ? runtime : undefined;
    }
    /** 按名称解析宿主服务（Cordis 需 ctx.get；mock/plain ctx 走自有属性兜底）。 */
    serviceOf(name) {
        const c = this.ctx;
        if (typeof c.get === 'function') {
            try {
                const via = c.get(name, false);
                if (via)
                    return via;
            }
            catch {
                // 服务未装配或当前 ctx 不可解析
            }
        }
        try {
            if (Object.prototype.hasOwnProperty.call(this.ctx, name)) {
                return this.ctx[name];
            }
        }
        catch {
            // proxy ctx：无 inject 直接读属性会抛错，忽略
        }
        return undefined;
    }
    // ── /compact：手动压缩当前绑定会话（需会话空闲）──
    //
    // 压缩引擎（compaction-basic）挂载在隔离作用域，插件 ctx 拿不到；但宿主的
    // command-compact 已把 /compact 注册进命令运行时的按 agent 作用层（Web 端
    // 同款通道），因此这里复用它：语义、busy/错误映射、命令生命周期日志与 Web
    // 端 /compact 完全一致，且无需接触引擎内部。
    async requestCompact(chatId) {
        const binding = this.bindings.get(String(chatId));
        if (!binding) {
            await this.client.sendMessage(chatId, MSG.NEED_BIND);
            return;
        }
        if (this.compacting.has(binding.sessionId)) {
            await this.client.sendMessage(chatId, MSG.COMPACT_INFLIGHT);
            return;
        }
        const agent = await this.ensureLiveAgent(binding.sessionId);
        if (!agent) {
            this.bindings.delete(String(chatId));
            await this.client.sendMessage(chatId, MSG.GONE);
            return;
        }
        const commands = this.serviceOf('commands');
        if (!commands?.execute || typeof commands.find !== 'function' || !commands.find(agent, 'compact')) {
            await this.client.sendMessage(chatId, MSG.COMPACT_UNAVAILABLE);
            return;
        }
        // 会话正在跑任务时压缩会被拒（runMaintenance 忙）；提前提示避免「已开始→失败」两步。
        const busy = this.busySessions.has(binding.sessionId)
            || Boolean(agent.phase?.kind
                && agent.phase?.kind !== 'idle');
        if (busy) {
            await this.client.sendMessage(chatId, MSG.COMPACT_BUSY);
            return;
        }
        const controller = new AbortController();
        this.compacting.add(binding.sessionId);
        this.compactAborts.set(binding.sessionId, controller);
        await this.client.sendMessage(chatId, MSG.COMPACT_STARTED);
        const operation = commands.execute(agent, '/compact', [], controller.signal);
        void this.runCompaction(chatId, binding.sessionId, operation, controller).catch((err) => {
            this.ctx.logger.error(`dsh-telegram-channel: /compact runner crashed: ${this.redact(err)}`);
        });
    }
    /** 等待压缩落定并汇报结果（不阻塞轮询循环）。 */
    async runCompaction(chatId, sessionId, operation, controller) {
        try {
            const execution = await operation;
            if (execution === undefined) {
                // find() 通过但 execute 未命中：按未注册处理。
                await this.enqueueNotice(chatId, MSG.COMPACT_UNAVAILABLE);
                return;
            }
            const translated = translateCompactResult(execution.result);
            if (translated !== undefined) {
                await this.enqueueNotice(chatId, translated);
                return;
            }
            // 无法识别的结果：回退为通用失败 + 宿主原文。
            const raw = execution.result?.text;
            await this.enqueueNotice(chatId, MSG.COMPACT_FAILED(raw));
        }
        catch (err) {
            if (controller.signal.aborted) {
                // 桥停止/热重载导致的取消：静默，不打扰（本实例正在退出）。
                this.ctx.logger.info('dsh-telegram-channel: compaction aborted by bridge stop');
                return;
            }
            this.ctx.logger.warn(`dsh-telegram-channel: /compact failed: ${this.redact(err)}`);
            await this.enqueueNotice(chatId, MSG.COMPACT_FAILED(this.redact(err)));
        }
        finally {
            this.compacting.delete(sessionId);
            this.compactAborts.delete(sessionId);
        }
    }
    async followupBound(chatId, text) {
        const binding = this.bindings.get(String(chatId));
        if (!binding) {
            await this.client.sendMessage(chatId, MSG.NEED_BIND);
            return;
        }
        const agent = await this.ensureLiveAgent(binding.sessionId);
        if (!agent) {
            this.bindings.delete(String(chatId));
            await this.client.sendMessage(chatId, MSG.GONE);
            return;
        }
        this.deliverPrompt(chatId, binding.sessionId, agent, text);
    }
    /** Send text to an explicit session (H4: only a session this chat owns). */
    async followupSession(chatId, sessionId, text) {
        // H4 defense-in-depth: an explicit session must belong to this chat, no
        // matter which path got us here (callback, nonce table, /retry).
        if (!this.ownsSession(chatId, sessionId)) {
            await this.client.sendMessage(chatId, MSG.PICKER_STALE);
            return;
        }
        const agent = await this.ensureLiveAgent(sessionId);
        if (!agent) {
            await this.client.sendMessage(chatId, MSG.GONE);
            return;
        }
        this.deliverPrompt(chatId, sessionId, agent, text);
    }
    deliverPrompt(chatId, sessionId, agent, text) {
        const message = createUserMessage({
            content: [{ type: 'text', text }],
            source: { kind: 'user' },
        });
        // Busy feedback: mid-turn followups queue silently by design — tell the user.
        const busy = this.busySessions.has(sessionId)
            || Boolean(agent.phase?.kind
                && agent.phase?.kind !== 'idle');
        agent.followup(message);
        if (text.trim().length > 0)
            boundedSet(this.lastPromptBySession, sessionId, text, CACHE_LIMIT);
        if (busy) {
            void this.enqueueNotice(chatId, '排队中：消息将在当前任务结束后处理');
        }
    }
    /** /retry: re-send the last text prompt of this chat's session. */
    async retryLastPrompt(chatId, sessionId) {
        const binding = this.bindings.get(String(chatId));
        const target = sessionId ?? binding?.sessionId;
        if (!target) {
            await this.client.sendMessage(chatId, MSG.NEED_BIND);
            return;
        }
        // H4 defense-in-depth: an explicit sessionId must belong to this chat.
        if (!this.ownsSession(chatId, target)) {
            await this.client.sendMessage(chatId, MSG.PICKER_STALE);
            return;
        }
        const text = this.lastPromptBySession.get(target);
        if (!text) {
            await this.enqueueNotice(chatId, MSG.RETRY_NONE);
            return;
        }
        await this.followupSession(chatId, target, text);
        await this.enqueueNotice(chatId, MSG.RETRY_SENT);
    }
    /**
     * Extract wire prompt parts from a media message.
     * Returns undefined when the message carries no media at all; returns [] for
     * an unsupported media type (the user was already notified); otherwise the
     * caption text part (when present) followed by the image part.
     */
    isImageDocument(doc) {
        return typeof doc.mime_type === 'string' && IMAGE_MEDIA_TYPES.includes(doc.mime_type);
    }
    isTextDocument(doc) {
        const mime = (doc.mime_type ?? '').toLowerCase();
        if (mime.startsWith('text/') || TEXT_FILE_MIME_EXACT.includes(mime))
            return true;
        const name = (doc.file_name ?? '').toLowerCase();
        return TEXT_FILE_EXTENSIONS.some((ext) => name.endsWith(ext));
    }
    /**
     * Download a text document and deliver it as prompt text (with the caption).
     * Binary documents are refused with an explicit notice — they would arrive as
     * mojibake, and there is no attachment seam for arbitrary files.
     */
    async handleTextDocument(chatId, message) {
        const doc = message.document;
        if (!doc)
            return;
        if (!this.isTextDocument(doc)) {
            await this.enqueueNotice(chatId, MSG.FILE_UNSUPPORTED);
            return;
        }
        if (!this.bindings.has(String(chatId))) {
            await this.client.sendMessage(chatId, MSG.NEED_BIND);
            return;
        }
        if ((doc.file_size ?? 0) > MAX_TEXT_FILE_BYTES) {
            await this.enqueueNotice(chatId, MSG.FILE_TOO_LARGE(Math.floor(MAX_TEXT_FILE_BYTES / 1024)));
            return;
        }
        try {
            const file = await this.client.getFile(doc.file_id);
            if (!file.file_path)
                throw new Error('Telegram 未返回文件路径');
            // M2: pre-check the size getFile reports — do not even start the download
            // for an oversized document (the message-level check above can be stale).
            if (file.file_size !== undefined && file.file_size > MAX_TEXT_FILE_BYTES) {
                await this.enqueueNotice(chatId, MSG.FILE_TOO_LARGE(Math.floor(MAX_TEXT_FILE_BYTES / 1024)));
                return;
            }
            const bytes = await this.client.downloadFile(file.file_path);
            if (bytes.length > MAX_TEXT_FILE_BYTES) {
                await this.enqueueNotice(chatId, MSG.FILE_TOO_LARGE(Math.floor(MAX_TEXT_FILE_BYTES / 1024)));
                return;
            }
            const text = Buffer.from(bytes).toString('utf8');
            const name = doc.file_name ?? '文件';
            const caption = message.caption?.trim();
            const body = [caption, `${MSG.FILE_HEADER(name)}\n\`\`\`\n${text}\n\`\`\``].filter(Boolean).join('\n\n');
            await this.followupBound(chatId, body);
        }
        catch (err) {
            await this.enqueueNotice(chatId, MSG.FILE_FAILED(this.redact(err)));
        }
    }
    async collectMediaParts(chatId, message) {
        const caption = message.caption?.trim();
        const textPart = caption ? { type: 'text', text: caption } : undefined;
        const withText = (part) => textPart ? [textPart, part] : [part];
        if (message.photo && message.photo.length > 0) {
            // TG photo sizes are ordered smallest → largest; the last is the best quality.
            const best = message.photo[message.photo.length - 1];
            const part = await this.downloadImagePart(chatId, best.file_id, 'image/jpeg');
            return part ? withText(part) : [];
        }
        const doc = message.document;
        if (doc) {
            if (!doc.mime_type || !IMAGE_MEDIA_TYPES.includes(doc.mime_type)) {
                await this.enqueueNotice(chatId, MSG.MEDIA_UNSUPPORTED);
                return [];
            }
            const part = await this.downloadImagePart(chatId, doc.file_id, doc.mime_type, doc.file_name);
            return part ? withText(part) : [];
        }
        return undefined;
    }
    /** Download one TG file and encode it as a canonical-base64 wire image part. */
    async downloadImagePart(chatId, fileId, mediaType, name) {
        try {
            const file = await this.client.getFile(fileId);
            if (!file.file_path)
                throw new Error('Telegram 未返回文件路径');
            // M2: pre-check the size getFile reports — an oversized image is refused
            // before the download even starts.
            if (file.file_size !== undefined && file.file_size > MAX_MEDIA_BYTES) {
                await this.enqueueNotice(chatId, MSG.IMAGE_FAILED(`图片超过 ${Math.floor(MAX_MEDIA_BYTES / 1024 / 1024)}MB 上限`));
                return undefined;
            }
            const bytes = await this.client.downloadFile(file.file_path);
            // Buffer base64 is canonical (standard alphabet, no whitespace) — the host
            // attachment admission rejects non-canonical forms outright.
            const data = Buffer.from(bytes).toString('base64');
            // M2 secondary cap: the base64 wire form must stay within the media budget
            // (~27MB for a 20MB source) even when the declared file_size was lying.
            if (data.length > Math.ceil(MAX_MEDIA_BYTES / 3) * 4 + 4) {
                await this.enqueueNotice(chatId, MSG.IMAGE_FAILED(`图片编码后超过 ${Math.floor(MAX_MEDIA_BYTES / 1024 / 1024)}MB 上限`));
                return undefined;
            }
            return { type: 'image', mediaType, data, ...(name === undefined ? {} : { name }) };
        }
        catch (err) {
            await this.enqueueNotice(chatId, MSG.IMAGE_FAILED(this.redact(err)));
            return undefined;
        }
    }
    /**
     * Album photos arrive as separate updates sharing a media_group_id — debounce
     * them into ONE prompt so an album does not spawn N sequential turns.
     */
    accumulateMediaGroup(chatId, groupId, parts) {
        const key = `${String(chatId)}:${groupId}`;
        const existing = this.mediaGroups.get(key);
        if (existing) {
            clearTimeout(existing.timer);
            existing.parts.push(...parts);
        }
        const entry = existing ?? { chatId, parts: [...parts] };
        entry.timer = setTimeout(() => {
            this.mediaGroups.delete(key);
            this.sendImageFollowup(entry.chatId, entry.parts).catch((err) => {
                this.ctx.logger.error(this.redact(err));
            });
        }, MEDIA_GROUP_WINDOW_MS);
        // B6：有界写入 + 兜底淘汰；被淘汰条目须清掉未触发的 timer，防迟到重复发送。
        this.mediaGroups.delete(key);
        this.mediaGroups.set(key, entry);
        while (this.mediaGroups.size > MEDIA_GROUP_LIMIT) {
            const oldest = this.mediaGroups.keys().next().value;
            if (oldest === undefined)
                break;
            const stale = this.mediaGroups.get(oldest);
            if (stale?.timer !== undefined)
                clearTimeout(stale.timer);
            this.mediaGroups.delete(oldest);
        }
    }
    /**
     * Dispatch an image-bearing message to the bound session through the host
     * prompt RPC — the exact channel the Web composer uses. The host checks
     * whether the current model accepts image input, admits the bytes into the
     * durable attachment store, then queues the message on the agent (mode
     * 'queue' — same semantics as the text path's agent.followup).
     */
    async sendImageFollowup(chatId, parts) {
        const binding = this.bindings.get(String(chatId));
        if (!binding) {
            await this.client.sendMessage(chatId, MSG.NEED_BIND);
            return;
        }
        const agent = await this.ensureLiveAgent(binding.sessionId);
        if (!agent) {
            this.bindings.delete(String(chatId));
            await this.client.sendMessage(chatId, MSG.GONE);
            return;
        }
        const proxy = resolveApiProxy(this.ctx);
        const controller = hostService(this.ctx, 'sessionController');
        const hostPrompt = controller?.prompt;
        if (!proxy?.sessions?.prompt && typeof hostPrompt !== 'function') {
            await this.enqueueNotice(chatId, '宿主不支持发送图片（既没有 apiProxy.sessions.prompt，也没有 sessionController.prompt）。');
            return;
        }
        const busy = this.busySessions.has(binding.sessionId)
            || Boolean(agent.phase?.kind
                && agent.phase?.kind !== 'idle');
        // dsh 0.2: no apiProxy — the host session controller takes the same payload.
        if (!proxy?.sessions?.prompt) {
            try {
                const accepted = await hostPrompt.call(controller, {
                    requestId: randomUUID(),
                    sessionId: binding.sessionId,
                    mode: 'queue',
                    content: parts,
                }, AbortSignal.timeout(HOST_CALL_TIMEOUT_MS));
                if (!accepted?.accepted)
                    throw new Error('宿主未确认接收');
            }
            catch (err) {
                await this.enqueueNotice(chatId, MSG.IMAGE_FAILED(this.redact(err)));
                return;
            }
            if (busy)
                await this.enqueueNotice(chatId, '排队中：消息将在当前任务结束后处理');
            return;
        }
        let res;
        try {
            res = await proxy.sessions.prompt({
                rpcId: randomUUID(),
                payload: { sessionId: binding.sessionId, mode: 'queue', content: parts },
            });
        }
        catch (err) {
            await this.enqueueNotice(chatId, MSG.IMAGE_FAILED(this.redact(err)));
            return;
        }
        const result = res?.result;
        if (!result?.ok) {
            const code = result?.error?.code;
            const message = String(result?.error?.message ?? '宿主未确认接收');
            if (code === 'attachment-error' && result?.error?.details?.reason === 'MODEL_DOES_NOT_SUPPORT_IMAGES') {
                await this.enqueueNotice(chatId, MSG.IMAGE_MODEL_UNSUPPORTED);
            }
            else {
                const detail = `${code ? `[${code}] ` : ''}${message}`.trim();
                await this.enqueueNotice(chatId, MSG.IMAGE_FAILED(detail));
            }
            return;
        }
        if (busy) {
            await this.enqueueNotice(chatId, '排队中：消息将在当前任务结束后处理');
        }
    }
    async pollLoop() {
        const signal = this.pollAbort?.signal;
        let errorCount = 0;
        while (this.polling) {
            try {
                const updates = await this.client.getUpdates(this.offset, signal);
                if (!this.polling)
                    break;
                errorCount = 0;
                if (updates.length === 0) {
                    await this.interruptibleDelay(50, signal);
                    continue;
                }
                for (const update of updates) {
                    if (!this.polling)
                        break;
                    try {
                        await this.processUpdate(update);
                    }
                    catch (err) {
                        // One poisoned update must not block every later message: log it and
                        // keep going. The offset still advances, so Telegram does not redeliver
                        // the same update forever (which used to freeze the whole bot).
                        this.ctx.logger.error(`dsh-telegram-channel: update ${update.update_id} failed: ${this.redact(err)}`);
                    }
                    this.offset = update.update_id + 1;
                }
            }
            catch (err) {
                if (!this.polling)
                    break;
                errorCount += 1;
                this.ctx.logger.error(this.redact(err));
                await this.interruptibleSleep(Math.min(1000 * errorCount, 10_000), signal);
            }
        }
    }
    interruptibleDelay(ms, signal) {
        if (signal?.aborted || !this.polling)
            return Promise.resolve();
        return new Promise((resolve) => {
            const timer = setTimeout(resolve, ms);
            signal?.addEventListener('abort', () => {
                clearTimeout(timer);
                resolve();
            }, { once: true });
        });
    }
    async interruptibleSleep(ms, signal) {
        if (signal?.aborted || !this.polling)
            return;
        await Promise.race([
            this.sleep(ms),
            new Promise((resolve) => {
                if (signal?.aborted) {
                    resolve();
                    return;
                }
                signal?.addEventListener('abort', () => resolve(), { once: true });
            }),
        ]);
    }
    async onSessionEvent(session, event) {
        if (this.stopped)
            return;
        const id = String(session.id);
        // Count turns before anything can await: the events interleave across
        // awaits, so "did another turn start since this one ended" has to be
        // decided on counters, not on arrival order.
        const counter = this.turnCounters.get(id) ?? { ends: 0, starts: 0 };
        this.turnCounters.set(id, counter);
        // Snapshot how many turns had started when this event arrived. A later
        // turn/start means the session kept working, so no "completed" notice.
        const startsAtEntry = counter.starts;
        if (event.type === 'turn/start')
            counter.starts += 1;
        if (event.type === 'turn/end')
            counter.ends += 1;
        // A subagent's session is the parent's private machinery: its turns, tool
        // calls and lifecycle are never mirrored into any chat. Nothing is bound to
        // it either, so this is also what keeps `lifecycleTargets` from broadcasting
        // "subagent finished" to every chat that follows all sessions.
        if (this.isSubagentSessionId(id, session))
            return;
        const targets = [...this.bindings.values()].filter((b) => b.sessionId === id);
        const lifecycle = this.lifecycleTargets(id);
        // Content (assistant text, tool progress) stays bound-only; lifecycle goes wider.
        if (targets.length === 0 && !(lifecycle.length > 0 && event.type === 'turn/end'))
            return;
        if (event.type === 'turn/start') {
            // Typing heartbeat — one sendChatAction expires in ~5s, so refresh it
            // for the whole turn instead of only at start.
            this.busySessions.add(id);
            for (const b of targets) {
                // `stream` mode has no card; it sends per-process messages instead.
                if (this.pushMode !== 'stream')
                    this.startActivity(b.chatId, '⏳ 思考中…');
                this.startTypingHeartbeat(b.chatId);
            }
            return;
        }
        if (event.type === 'turn/end') {
            await this.flushReasoning(id);
            this.busySessions.delete(id);
            this.thinkingSessions.delete(id);
            for (const b of targets)
                this.stopTypingHeartbeat(b.chatId);
            if (!this.lastCatalog?.sessionsById.has(id))
                this.prefetchCatalog();
            const label = await this.sessionLabelFor(id);
            // Abnormal endings (API failure / abort / crash-recovery) must be
            // visible on the phone — previously they ended in silence.
            const reason = event.data?.reason;
            const kind = reason?.kind;
            const lifecycleSet = new Set(lifecycle);
            for (const chatId of lifecycleSet) {
                // Card modes finish here: drop the silent progress card and send the
                // accumulated answer as one notifying message (Markdown rendered).
                if (this.pushMode !== 'stream') {
                    const card = this.activityCards.get(chatId);
                    if (card !== undefined) {
                        const finalText = card.stream;
                        await this.disposeCard(chatId);
                        if (finalText.trim().length > 0)
                            await this.deliver(chatId, finalText);
                    }
                }
                const mode = this.notificationMode(chatId);
                if (mode === 'off')
                    continue;
                if (kind === 'error') {
                    this.enqueueNotice(chatId, `${this.describeTurnError(reason?.error)}\n会话：${label}`, this.turnNoticeKeyboard(id, 'error', chatId));
                }
                else if (kind === 'completed') {
                    if (mode === 'all')
                        this.scheduleCompletionNotice(id, chatId, label, startsAtEntry);
                }
                else if (kind === 'max-tokens') {
                    this.enqueueNotice(chatId, `⚠️ 已达到输出 Token 上限 —— 本轮已结束\n会话：${label}`, this.turnNoticeKeyboard(id, 'max-tokens', chatId));
                }
                else if (kind === 'blocked') {
                    this.enqueueNotice(chatId, `⛔ 本轮被宿主阻止（会话已归档或工作已停止）\n会话：${label}`);
                }
                else if (kind === 'aborted') {
                    const manual = reason?.reason?.kind === 'user';
                    if (mode === 'all')
                        this.enqueueNotice(chatId, manual ? `⏹ 本轮已手动停止 — ${label}` : `⏹ 本轮已中断 — ${label}`);
                }
                else if (kind === 'interrupted') {
                    this.enqueueNotice(chatId, `⚠️ 会话意外中断：异常终止（崩溃后恢复），本轮标记为中断\n会话：${label}`);
                }
            }
            return;
        }
        if (event.type === 'step/end') {
            await this.flushReasoning(id);
            return;
        }
        if (event.type === 'tool/call') {
            // Progress summary; ask_user is owned by the provider hook (avoids duplicates).
            const name = event.data?.name ?? 'tool';
            if (name === 'ask_user_question')
                return;
            boundedSet(this.thinkingSessions, id, false, CACHE_LIMIT);
            if (event.data?.callId !== undefined) {
                boundedSet(this.callNames, String(event.data.callId), String(name), CACHE_LIMIT);
            }
            // Subagent bookkeeping (spawn / steer / list / stop) stays off the phone:
            // the owner asked not to be told about subagent status, and the spoiler
            // would dump the whole subagent prompt into the chat. Recorded above so a
            // later error notice can still name the tool, then dropped here.
            if (SUBAGENT_TOOLS.has(String(name)))
                return;
            const rawArgs = typeof event.data?.arguments === 'string'
                ? event.data.arguments
                : JSON.stringify(event.data?.arguments ?? {}, null, 2);
            const callId = event.data?.callId !== undefined ? String(event.data.callId) : undefined;
            const detail = rawArgs?.trim() ? rawArgs : '（无参数）';
            for (const b of targets) {
                if (this.pushMode === 'stream') {
                    // Per-process mode: every tool call is its own message.
                    await this.sendHtml(b.chatId, this.spoilerBlock(`🛠 ${String(name)}`, detail));
                }
                else if (this.pushMode === 'edit') {
                    // One line first; the result fills in the summary when it arrives.
                    await this.addActivityBlock(b.chatId, this.spoilerBlock(`🛠 ${String(name)}`, detail), callId, detail);
                    this.activityFor(b.chatId).toolCount += 1;
                }
                else {
                    // result mode: the card stays a single silent status line.
                    const card = this.activityCards.get(b.chatId);
                    if (card !== undefined)
                        card.toolCount += 1;
                }
            }
            return;
        }
        if (event.type === 'assistant/message') {
            const content = event.data.message.content;
            const text = contentToText(content);
            boundedSet(this.thinkingSessions, id, false, CACHE_LIMIT);
            // Reasoning rides on the finalized message (see `reasoningToText`); a
            // streamed prefix in the buffer is the fallback, never both at once.
            const streamed = this.reasoningBuffers.get(id);
            this.reasoningBuffers.delete(id);
            const reasoning = reasoningToText(content).trim() || (streamed ?? '').trim();
            if (reasoning.length > 0) {
                for (const b of targets) {
                    if (!this.showReasoning(b.chatId))
                        continue;
                    if (this.pushMode === 'stream') {
                        await this.sendHtml(b.chatId, this.spoilerBlock(MSG.REASONING_TITLE, reasoning));
                    }
                    else if (this.pushMode === 'edit') {
                        await this.addActivityBlock(b.chatId, this.spoilerBlock(MSG.REASONING_TITLE, reasoning));
                        this.activityFor(b.chatId).reasoningCount += 1;
                    }
                    else {
                        const card = this.activityCards.get(b.chatId);
                        if (card !== undefined)
                            card.reasoningCount += 1;
                    }
                }
            }
            if (!text)
                return;
            if (this.pushMode === 'stream') {
                // Per-process mode: the answer is its own notifying message, right away.
                await Promise.all(targets.map((b) => this.deliver(b.chatId, text)));
                return;
            }
            // Card modes: the text rides on the silent card (typewriter in `edit`) and
            // is delivered as a notifying message once the turn ends (see turn/end).
            for (const b of targets) {
                const card = this.activityCards.get(b.chatId);
                if (card === undefined)
                    continue;
                card.stream = text;
                if (this.pushMode === 'edit')
                    this.scheduleActivity(b.chatId);
            }
            return;
        }
        // `assistant/chunk` and `todo/write` exist at runtime but are missing from the
        // narrowed SessionEvent union of @deepseek-ai/dsh-session, so widen once.
        if (event.type === 'assistant/chunk') {
            // Thinking indicator: once per reasoning phase, status only (no content).
            const chunk = event.data?.chunk;
            const ctype = String(chunk?.type ?? '');
            const btype = String(chunk?.block?.type ?? '');
            const isReasoning = ctype.includes('reasoning') || btype.includes('reasoning') || btype.includes('think');
            const delta = typeof chunk?.text === 'string' ? chunk.text : '';
            // Sample the chunk shapes once so the exact ctype/btype can be read off
            // a real host instead of guessed.
            if (delta.length > 0 && this.chunkShapes.size < 16) {
                const shape = `${ctype}/${btype}`;
                if (!this.chunkShapes.has(shape)) {
                    this.chunkShapes.add(shape);
                    debugLog(`assistant/chunk shape: ctype="${ctype}" btype="${btype}" len=${delta.length}`);
                }
            }
            if (isReasoning) {
                if (delta.length > 0) {
                    this.reasoningBuffers.set(id, (this.reasoningBuffers.get(id) ?? '') + delta);
                }
                if (this.thinkingSessions.get(id) !== true) {
                    boundedSet(this.thinkingSessions, id, true, CACHE_LIMIT);
                    for (const b of targets)
                        this.setActivityStatus(b.chatId, '⏳ 思考中…');
                }
                return;
            }
            // Text deltas grow the card like a typewriter — only in `edit` mode;
            // `result` keeps the card silent until the final answer, `stream` has none.
            if (delta.length > 0 && this.pushMode === 'edit') {
                for (const b of targets) {
                    const card = this.activityCards.get(b.chatId);
                    if (card === undefined)
                        continue;
                    card.stream += delta;
                    this.scheduleActivity(b.chatId);
                }
            }
            return;
        }
        if (event.type === 'tool/result') {
            const data = event.data;
            const callKey = String(data?.message?.tool_use_id ?? data?.message?.callId ?? '');
            const name = this.callNames.get(callKey) ?? 'tool';
            // Subagent bookkeeping stays off the phone, like the call itself.
            if (SUBAGENT_TOOLS.has(name))
                return;
            if (data?.error) {
                const outcome = `错误：${String(data.error.name ?? 'Error')}${data.error.code ? `/${String(data.error.code)}` : ''}`;
                for (const b of targets)
                    this.updateActivityTool(b.chatId, callKey, `${name} —— 错误`, outcome);
            }
            else {
                // One line is enough: the folded detail keeps the arguments.
                for (const b of targets)
                    this.updateActivityTool(b.chatId, callKey, `${name} → 完成`, '完成');
            }
            return;
        }
        if (event.type === 'todo/write') {
            const todoData = event.data;
            const todos = Array.isArray(todoData?.todos) ? todoData.todos : [];
            boundedSet(this.lastTodos, id, todos, CACHE_LIMIT);
            if (todos.length === 0)
                return;
            const done = todos.filter((t) => t?.status === 'completed').length;
            const current = todos.find((t) => t?.status === 'in_progress') ?? todos.find((t) => t?.status === 'pending');
            const cur = current ? String(current.content ?? '').slice(0, 50) : '';
            for (const b of targets)
                this.setActivityStatus(b.chatId, `⏳ 进度 ${done}/${todos.length}${cur ? `：${cur}` : ''}`);
            return;
        }
    }
    // ── /rich: per-chat rendering mode (persisted) ──
    //
    // Rich messages (Bot API sendRichMessage) only render on recent Telegram
    // clients; old ones (10.x) show the message as “not supported”. The bot cannot
    // detect the recipient's client version, so the choice is per-chat and manual,
    // remembered forever. HTML mode is the compat default and works everywhere.
    async handleRichCommand(chatId, arg) {
        const key = String(chatId);
        const setAndReply = async (mode) => {
            this.renderPrefs.set(key, mode);
            this.saveBindings();
            await this.client.sendMessage(chatId, MSG.RICH_SET(mode));
        };
        switch (arg) {
            case 'on':
            case 'rich':
                await setAndReply('rich');
                return;
            case 'off':
            case 'html':
            case 'compat':
                await setAndReply('html');
                return;
            case 'auto':
            case 'default':
            case 'reset':
                this.renderPrefs.delete(key);
                this.saveBindings();
                await this.client.sendMessage(chatId, MSG.RICH_STATE(this.renderingMode));
                return;
            case undefined:
                await this.client.sendMessage(chatId, MSG.RICH_STATE(this.modeFor(chatId)));
                return;
            default:
                await this.client.sendMessage(chatId, MSG.RICH_USAGE);
        }
    }
    async deliver(chatId, markdown) {
        if (this.modeFor(chatId) !== 'html') {
            let sentAny = false;
            try {
                const chunks = splitRichMarkdown(markdown);
                for (const chunk of chunks) {
                    try {
                        // Per-chunk retry: transient network blips must not drop a reply.
                        await this.withRetry(() => this.client.sendRichMessage(chatId, chunk));
                        sentAny = true;
                    }
                    catch (err) {
                        if (!sentAny && isRichUnsupportedError(err)) {
                            this.ctx.logger.warn('dsh-telegram-channel: Rich Message API unavailable, falling back to HTML rendering');
                            this.renderingMode = 'html';
                            // Rich API being gone is a server-wide fact: per-chat rich overrides
                            // must not bypass the global downgrade (modeFor prefers the override).
                            for (const [key, mode] of this.renderPrefs) {
                                if (mode === 'rich')
                                    this.renderPrefs.delete(key);
                            }
                            this.saveBindings();
                            await this.deliverHtml(chatId, markdown);
                            return;
                        }
                        throw err;
                    }
                }
                return;
            }
            catch (err) {
                // Persistent rich failure → HTML fallback instead of dropping the message.
                this.ctx.logger.warn(`dsh-telegram-channel: rich deliver failed (${this.redact(err)}), falling back to HTML`);
            }
        }
        await this.deliverHtml(chatId, markdown);
    }
    async deliverHtml(chatId, markdown) {
        // M7：先渲染后切分。renderHtmlChunks 保证每块 UTF-16 长度 ≤ maxMessageLength，
        // 避免「先切 markdown 再渲染」时 HTML 转义膨胀超限、被 Telegram 拒收而整条丢失。
        const chunks = renderHtmlChunks(markdown, this.maxMessageLength);
        for (const chunk of chunks) {
            try {
                await this.withRetry(() => this.client.sendMessage(chatId, chunk, 'HTML'));
            }
            catch {
                try {
                    // HTML 发送失败：去标签降级为纯文本兜底（与 sendHtml 的 fallback 一致），不丢内容。
                    await this.withRetry(() => this.client.sendMessage(chatId, chunk.replace(/<[^>]+>/g, '')));
                }
                catch (err) {
                    this.ctx.logger.error(this.redact(err));
                }
            }
        }
    }
    // ── Stability & interactivity helpers ──
    /** Retry an outbound call with capped linear backoff (500ms, 1s, 2s… max 4s). */
    async withRetry(fn, tries = 3) {
        let lastErr;
        for (let attempt = 1; attempt <= tries; attempt++) {
            try {
                return await fn();
            }
            catch (err) {
                lastErr = err;
                if (attempt < tries)
                    await this.sleep(Math.min(500 * 2 ** (attempt - 1), 4000));
            }
        }
        throw lastErr;
    }
    /**
     * Send a notice; a leading `> ` keeps the quote look via a plain-text `> `
     * prefix. NB: NOT `<blockquote>` HTML — older Telegram clients cannot render
     * the blockquote entity at all and show the whole message as “not supported”.
     * Falls back to plain text when the send fails — a notice is never lost.
     */
    async deliverNotice(chatId, text, keyboard) {
        const quoted = text.startsWith('> ');
        const body = quoted ? text.slice(2) : text;
        try {
            await this.withRetry(() => this.client.sendMessage(chatId, quoted ? `> ${body}` : body, undefined, keyboard));
            return;
        }
        catch (err) {
            this.ctx.logger.error(this.redact(err));
        }
    }
    /** Serialized per-chat notice chain — bursts can't race into Telegram 429s. */
    enqueueNotice(chatId, text, keyboard) {
        const key = String(chatId);
        const prev = this.noticeQueue.get(key) ?? Promise.resolve();
        const next = prev.then(() => this.deliverNotice(chatId, text, keyboard)).catch(() => { });
        this.noticeQueue.set(key, next);
        return next;
    }
    startTypingHeartbeat(chatId) {
        this.stopTypingHeartbeat(chatId);
        const send = () => {
            void this.client.sendChatAction(chatId, 'typing').catch(() => { });
        };
        send();
        this.heartbeats.set(String(chatId), setInterval(send, 4000));
    }
    stopTypingHeartbeat(chatId) {
        const h = this.heartbeats.get(String(chatId));
        if (h) {
            clearInterval(h);
            this.heartbeats.delete(String(chatId));
        }
    }
    stopAllHeartbeats() {
        for (const h of this.heartbeats.values())
            clearInterval(h);
        this.heartbeats.clear();
    }
    // ── ask_user_question: TG answering via dual-path race with the UI ──
    /**
     * Mirror the host's agent-scoped waterfall request to Telegram. The next
     * handler remains the Web answer path; NO_PROVIDER means no Web answerer is
     * available, so keep waiting for Telegram instead of failing the request.
     */
    async onUserQuestionRequest(request, next) {
        const sessionId = request?.agent?.id !== undefined ? String(request.agent.id) : undefined;
        // A subagent asking a question is not the owner's business on the phone: the
        // parent decides. Learn the origin from the live header here, before the
        // catalog (the only other source) has had a chance to list the child.
        if (sessionId !== undefined && this.isSubagentSessionId(sessionId, request?.agent?.session))
            return next();
        // H4: the question is offered only to chats actually bound to that session —
        // answerable buttons must not reach broadcast observers (/notify every).
        // Compute the target set once (off-chats excluded); when it is empty, hand
        // straight back to the Web path instead of registering a pending that could
        // never settle from Telegram.
        const targets = sessionId !== undefined
            ? this.boundChatsFor(sessionId).filter((chatId) => this.notificationMode(chatId) !== 'off')
            : [];
        if (targets.length === 0 || !Array.isArray(request.questions) || request.questions.length === 0) {
            return next();
        }
        const tg = this.registerTgAsk(request, targets);
        let gui;
        try {
            gui = next();
        }
        catch (err) {
            this.discardTgAsk(request);
            tg.reject(err instanceof Error ? err : new Error(String(err)));
            throw err;
        }
        const guiSafe = gui.catch((err) => {
            if (isNoQuestionAnswererError(err)) {
                return new Promise(() => { });
            }
            this.discardTgAsk(request);
            tg.reject(err instanceof Error ? err : new Error(String(err)));
            throw err;
        });
        void gui.then(() => this.settleGuiSide(request), (err) => {
            if (!isNoQuestionAnswererError(err))
                this.discardTgAsk(request);
        });
        return Promise.race([tg.promise, guiSafe]);
    }
    /**
     * H4: register the Telegram answer path for one ask. `targets` is the set of
     * bound (and non-off) chats computed by the caller — broadcast observers are
     * already excluded, this never widens the audience.
     */
    registerTgAsk(request, targets) {
        let resolveFn = () => { };
        let rejectFn = () => { };
        const promise = new Promise((resolve, reject) => {
            resolveFn = resolve;
            rejectFn = reject;
        });
        const ask = { resolve: resolveFn, reject: rejectFn, answered: false };
        const req = request;
        const sessionId = req.agent?.id !== undefined ? String(req.agent.id) : undefined;
        const questions = Array.isArray(req.questions) ? req.questions : [];
        const onAbort = () => {
            for (const [chatId, p] of [...this.pendingAsks]) {
                if (p.ask !== ask)
                    continue;
                this.pendingAsks.delete(chatId);
                this.clearAskReminder(p);
                this.clearAskKeyboards(Number(chatId), p);
            }
            rejectFn(new Error('ask aborted'));
        };
        if (req.signal?.aborted) {
            rejectFn(new Error('ask aborted'));
            return { promise, reject: rejectFn };
        }
        req.signal?.addEventListener('abort', onAbort, { once: true });
        if (sessionId !== undefined && questions.length > 0) {
            const label = this.sessionLabel(sessionId);
            let asked = false;
            for (const chatId of targets) {
                // Keep the historical off-skip; targets are already filtered upstream,
                // this is belt-and-braces.
                if (this.notificationMode(chatId) === 'off')
                    continue;
                const pending = {
                    req: request,
                    sessionId,
                    questions,
                    ask,
                    at: Date.now(),
                    messageIds: questions.map(() => undefined),
                    selected: questions.map(() => []),
                    custom: questions.map(() => undefined),
                    final: questions.map(() => false),
                };
                this.pendingAsks.set(String(chatId), pending);
                this.armAskReminder(chatId, pending);
                void this.offerAskChat(chatId, pending, label);
                asked = true;
            }
            if (asked)
                return { promise, reject: rejectFn };
        }
        // No bound TG chat: never settle — the UI remains the only answer path.
        return { promise, reject: rejectFn };
    }
    /** Send one message per question, each with its own inline keyboard. */
    async offerAskChat(chatId, pending, label) {
        for (let i = 0; i < pending.questions.length; i++) {
            if (pending.ask.answered || !this.pendingAsks.has(String(chatId)))
                return;
            try {
                const keyboard = this.askKeyboard(pending, i);
                const message = await this.client.sendMessage(chatId, this.formatAskQuestion(pending.questions, i, label), undefined, keyboard);
                pending.messageIds[i] = message?.message_id;
            }
            catch (err) {
                this.ctx.logger.warn(`dsh-telegram-channel: ask prompt failed: ${this.redact(err)}`);
            }
        }
    }
    /** `A. label ✓` buttons; multiSelect adds «Готово», every question adds «Свой ответ». */
    askKeyboard(pending, index) {
        const opts = Array.isArray(pending.questions[index]?.options) ? pending.questions[index].options : [];
        if (opts.length === 0)
            return undefined;
        const chosen = pending.selected[index] ?? [];
        const rows = opts.map((option, j) => ([{
                text: truncateButton(`${String.fromCharCode(65 + j)}. ${option.label}${chosen.includes(option.label) ? ' ✓' : ''}`),
                callback_data: `${ASK_CB}${index}:${j}`,
            }]));
        rows.push([{ text: MSG.ASK_CUSTOM_BUTTON, callback_data: `${ASK_CB}${index}:c` }]);
        if (pending.questions[index]?.multiSelect) {
            rows.push([{ text: MSG.ASK_DONE_BUTTON, callback_data: `${ASK_CB}${index}:d` }]);
        }
        return { inline_keyboard: rows };
    }
    formatAskQuestion(questions, index, label) {
        const q = questions[index];
        const multi = questions.length > 1;
        const lines = [];
        if (index === 0) {
            lines.push(`${MSG.ASK_HEADER}${multi ? `（问题数：${questions.length}）` : ''}`);
            lines.push(`会话：${label}`);
            lines.push('');
        }
        else {
            lines.push(`❓ 问题 ${index + 1}/${questions.length} · ${label}`);
            lines.push('');
        }
        lines.push(`${multi ? `Q${index + 1}. ` : ''}${q.question ?? ''}`);
        const opts = Array.isArray(q.options) ? q.options : [];
        if (opts.length === 0) {
            lines.push(`  ${MSG.ASK_OPEN}`);
        }
        else {
            opts.forEach((o, j) => lines.push(`  [${String.fromCharCode(65 + j)}] ${o.label}${o.description ? ` — ${o.description}` : ''}`));
            if (q.multiSelect)
                lines.push(`  ${MSG.ASK_MULTI_TIP}`);
        }
        if (index === 0)
            lines.push(MSG.ASK_HINT);
        return lines.join('\n');
    }
    settleGuiSide(request) {
        for (const [chatId, p] of [...this.pendingAsks]) {
            if (p.req !== request)
                continue;
            this.pendingAsks.delete(chatId);
            this.clearAskReminder(p);
            if (!p.ask.answered) {
                this.clearAskKeyboards(Number(chatId), p);
                this.enqueueNotice(Number(chatId), '该问题已在 Web 中回答 —— TG 的回答通道已关闭');
            }
        }
    }
    discardTgAsk(request) {
        for (const [chatId, pending] of [...this.pendingAsks]) {
            if (pending.req !== request)
                continue;
            this.pendingAsks.delete(chatId);
            this.clearAskReminder(pending);
            this.clearAskKeyboards(Number(chatId), pending);
        }
    }
    /** Answer arrives from a button or a typed answer: mark the message, check completion. */
    async markAskAnswered(chatId, pending, index, selected, custom) {
        const messageId = pending.messageIds[index];
        const edit = this.client.editMessageText;
        if (messageId === undefined || !edit)
            return;
        const prefix = pending.questions.length > 1 ? `Q${index + 1}. ` : '';
        const answer = custom !== undefined ? custom : selected.join(', ');
        try {
            await edit.call(this.client, chatId, messageId, `✅ ${prefix}${pending.questions[index]?.question ?? ''}\n回答：${answer}`, undefined, null);
        }
        catch (err) {
            this.ctx.logger.warn(`dsh-telegram-channel: ask edit failed: ${this.redact(err)}`);
        }
    }
    async refreshAskKeyboard(chatId, pending, index) {
        const messageId = pending.messageIds[index];
        const keyboard = this.askKeyboard(pending, index);
        const edit = this.client.editMessageReplyMarkup;
        if (messageId === undefined || !edit || !keyboard)
            return;
        try {
            await edit.call(this.client, chatId, messageId, keyboard);
        }
        catch (err) {
            this.ctx.logger.warn(`dsh-telegram-channel: ask keyboard edit failed: ${this.redact(err)}`);
        }
    }
    /** Drop inline keyboards that can no longer be used (answered in Web, /cancel, abort). */
    clearAskKeyboards(chatId, pending) {
        const edit = this.client.editMessageReplyMarkup;
        if (!edit)
            return;
        for (const messageId of pending.messageIds) {
            if (messageId === undefined)
                continue;
            void edit.call(this.client, chatId, messageId, null).catch(() => { });
        }
    }
    /** One gentle reminder; never repeats, never keeps the process alive. */
    armAskReminder(chatId, pending) {
        const timer = setTimeout(() => {
            if (this.pendingAsks.get(String(chatId)) !== pending || pending.ask.answered)
                return;
            void this.enqueueNotice(chatId, MSG.ASK_REMINDER(pending.questions.length));
        }, ASK_REMINDER_MS);
        timer.unref?.();
        pending.reminder = timer;
    }
    clearAskReminder(pending) {
        if (pending.reminder === undefined)
            return;
        clearTimeout(pending.reminder);
        pending.reminder = undefined;
    }
    async maybeResolveAsk(chatId, pending) {
        if (pending.ask.answered)
            return;
        if (!pending.questions.every((_, i) => pending.final[i]))
            return;
        this.clearAskReminder(pending);
        pending.ask.answered = true;
        for (const [cid, p] of [...this.pendingAsks]) {
            if (p.ask !== pending.ask)
                continue;
            this.pendingAsks.delete(cid);
            this.clearAskReminder(p);
            if (cid !== String(chatId))
                this.clearAskKeyboards(Number(cid), p);
        }
        const answers = pending.questions.map((q, i) => {
            const custom = pending.custom[i];
            if (custom !== undefined)
                return { id: q.id, selected: [], custom };
            return { id: q.id, selected: pending.selected[i] ?? [] };
        });
        pending.ask.resolve({ answers });
        await this.enqueueNotice(chatId, MSG.ASK_ANSWERED);
    }
    async handleAskCallback(chatId, callbackId, data) {
        const pending = this.pendingAsks.get(String(chatId));
        if (!pending || pending.ask.answered) {
            await this.client.answerCallbackQuery(callbackId, MSG.ASK_CLOSED);
            return;
        }
        const rest = data.slice(ASK_CB.length);
        const sep = rest.indexOf(':');
        const index = Number(sep >= 0 ? rest.slice(0, sep) : rest);
        const action = sep >= 0 ? rest.slice(sep + 1) : '';
        const question = Number.isInteger(index) ? pending.questions[index] : undefined;
        if (!question) {
            await this.client.answerCallbackQuery(callbackId, MSG.ASK_CLOSED);
            return;
        }
        if (pending.final[index]) {
            await this.client.answerCallbackQuery(callbackId, MSG.ASK_ALREADY);
            return;
        }
        if (action === 'c') {
            pending.awaitingCustom = index;
            await this.client.answerCallbackQuery(callbackId, '等待文本');
            await this.enqueueNotice(chatId, MSG.ASK_CUSTOM_PROMPT(index + 1));
            return;
        }
        if (action === 'd') {
            const chosen = pending.selected[index] ?? [];
            if (chosen.length === 0) {
                await this.client.answerCallbackQuery(callbackId, MSG.ASK_NONE_SELECTED);
                return;
            }
            pending.final[index] = true;
            await this.client.answerCallbackQuery(callbackId, MSG.ASK_DONE_BUTTON);
            await this.markAskAnswered(chatId, pending, index, chosen);
            await this.maybeResolveAsk(chatId, pending);
            return;
        }
        const options = Array.isArray(question.options) ? question.options : [];
        const option = options[Number(action)];
        if (!option) {
            await this.client.answerCallbackQuery(callbackId, '选项已过期');
            return;
        }
        if (question.multiSelect) {
            const chosen = pending.selected[index] ?? [];
            pending.selected[index] = chosen.includes(option.label)
                ? chosen.filter((label) => label !== option.label)
                : [...chosen, option.label];
            await this.refreshAskKeyboard(chatId, pending, index);
            const now = pending.selected[index].length;
            await this.client.answerCallbackQuery(callbackId, now > 0 ? `已选择 ${now} 项 —「✅ 完成」` : '已取消全部选择');
            return;
        }
        pending.selected[index] = [option.label];
        pending.final[index] = true;
        pending.awaitingCustom = undefined;
        await this.client.answerCallbackQuery(callbackId, `✅ ${option.label}`);
        await this.markAskAnswered(chatId, pending, index, [option.label]);
        await this.maybeResolveAsk(chatId, pending);
    }
    /** Text typed after «✏️ Свой ответ» answers exactly that question. */
    async handleAskCustomText(chatId, pending, text) {
        const index = pending.awaitingCustom;
        if (index === undefined)
            return;
        const cleaned = text.trim();
        if (!cleaned) {
            await this.enqueueNotice(chatId, MSG.ASK_CUSTOM_PROMPT(index + 1));
            return;
        }
        pending.awaitingCustom = undefined;
        if (pending.final[index]) {
            await this.enqueueNotice(chatId, MSG.ASK_ALREADY);
            return;
        }
        pending.custom[index] = cleaned;
        pending.selected[index] = [];
        pending.final[index] = true;
        await this.markAskAnswered(chatId, pending, index, [], cleaned);
        await this.maybeResolveAsk(chatId, pending);
    }
    async handleTgAnswer(chatId, pending, text) {
        const { questions, ask } = pending;
        let parts;
        if (questions.length === 1) {
            parts = [[0, text.trim()]];
        }
        else {
            parts = [];
            const lines = text.split(/\n|；|;/).map((s) => s.trim()).filter(Boolean);
            for (const line of lines) {
                const m = line.match(/^([0-9]+)\s*[:：.、)]\s*(.+)$/);
                if (m)
                    parts.push([Number(m[1]) - 1, m[2].trim()]);
                else
                    parts.push([null, line]);
            }
            if (parts.some(([idx]) => idx === null)) {
                await this.enqueueNotice(chatId, `问题数：${questions.length} —— 请逐行回答并加前缀 1:/2:`);
                return;
            }
        }
        const answers = [];
        for (const [idx, raw] of parts) {
            if (idx === null || idx < 0 || idx >= questions.length) {
                await this.enqueueNotice(chatId, `没有第 ${(idx ?? 0) + 1} 个问题（共 ${questions.length} 个）`);
                return;
            }
            const q = questions[idx];
            const cleaned = raw.replace(/^\[+/, '').replace(/\]+$/, '').trim();
            const letters = cleaned.split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean);
            const opts = Array.isArray(q.options) ? q.options : [];
            const isLetterChoice = letters.length > 0
                && letters.every((s) => /^[a-zA-Z]$/.test(s))
                && opts.length > 0;
            if (isLetterChoice) {
                const selected = [];
                for (const s of letters) {
                    const i = s.toUpperCase().charCodeAt(0) - 65;
                    if (i < 0 || i >= opts.length) {
                        await this.enqueueNotice(chatId, `没有选项 ${s.toUpperCase()}（可用 A-${String.fromCharCode(64 + opts.length)}）。请重新回答或 /cancel`);
                        return;
                    }
                    selected.push(opts[i].label);
                }
                answers.push({ id: q.id, selected });
            }
            else {
                answers.push({ id: q.id, selected: [], custom: cleaned });
            }
        }
        ask.answered = true;
        this.clearAskReminder(pending);
        for (const [cid, p] of [...this.pendingAsks]) {
            if (p.ask !== ask)
                continue;
            this.pendingAsks.delete(cid);
            this.clearAskReminder(p);
            if (cid !== String(chatId))
                this.clearAskKeyboards(Number(cid), p);
        }
        this.clearAskKeyboards(chatId, pending);
        ask.resolve({ answers });
        await this.enqueueNotice(chatId, MSG.ASK_ANSWERED);
    }
    // ── approval: TG answering via dual-path race on the request waterfall ──
    async onApprovalRequest(req, next) {
        const sessionId = req?.agent?.id !== undefined ? String(req.agent.id) : undefined;
        const targets = sessionId !== undefined
            ? [...this.bindings.values()].filter((b) => b.sessionId === sessionId).map((b) => String(b.chatId))
            : [];
        let resolveFn = () => { };
        let rejectFn = () => { };
        const promise = new Promise((resolve, reject) => {
            resolveFn = resolve;
            rejectFn = reject;
        });
        const ask = { resolve: resolveFn, reject: rejectFn, answered: false };
        const onAbort = () => {
            for (const [chatId, p] of this.pendingApprovalsTG) {
                if (p.ask !== ask)
                    continue;
                this.pendingApprovalsTG.delete(chatId);
                this.clearApprovalKeyboard(Number(chatId), p);
            }
            rejectFn(new Error('approval withdrawn'));
        };
        if (req?.signal?.aborted) {
            rejectFn(new Error('approval withdrawn'));
            return next();
        }
        req?.signal?.addEventListener('abort', onAbort, { once: true });
        if (targets.length > 0) {
            const toolName = String(req?.toolName ?? 'tool');
            const reason = req?.reason ? String(req.reason).slice(0, 200) : '';
            for (const chatId of targets) {
                let messageId;
                try {
                    const message = await this.client.sendMessage(Number(chatId), `🔐 ${MSG.APPROVAL_HEADER}: ${toolName}${reason ? `\n(${reason})` : ''}\n${MSG.APPROVAL_TIP}`, undefined, {
                        inline_keyboard: [[
                                { text: MSG.APPROVAL_ALLOW_BUTTON, callback_data: `${APPROVAL_CB}1` },
                                { text: MSG.APPROVAL_DENY_BUTTON, callback_data: `${APPROVAL_CB}0` },
                            ]],
                    });
                    messageId = message?.message_id;
                }
                catch (err) {
                    this.ctx.logger.warn(`dsh-telegram-channel: approval prompt failed: ${this.redact(err)}`);
                }
                this.pendingApprovalsTG.set(chatId, { toolName, ask, messageId });
            }
        }
        // No bound TG chat: promise never settles — the UI remains the only answer path.
        const gui = next();
        void gui.then(() => {
            for (const [chatId, p] of [...this.pendingApprovalsTG]) {
                if (p.ask !== ask)
                    continue;
                this.pendingApprovalsTG.delete(chatId);
                this.clearApprovalKeyboard(Number(chatId), p);
                if (!p.ask.answered) {
                    p.ask.reject(new Error('superseded-by-gui'));
                    this.enqueueNotice(Number(chatId), '该权限请求已在 Web 中处理');
                }
            }
        }, () => {
            for (const [chatId, p] of [...this.pendingApprovalsTG]) {
                if (p.ask !== ask)
                    continue;
                this.pendingApprovalsTG.delete(chatId);
                this.clearApprovalKeyboard(Number(chatId), p);
            }
        });
        return Promise.race([promise, gui]);
    }
    async handleTgApproval(chatId, approval, text) {
        const cleaned = text.trim().replace(/^\[+/, '').replace(/\]+$/, '').toUpperCase();
        if (cleaned === 'A' || cleaned === 'B') {
            approval.ask.answered = true;
            for (const [cid, p] of this.pendingApprovalsTG) {
                if (p.ask === approval.ask)
                    this.pendingApprovalsTG.delete(cid);
            }
            this.clearApprovalKeyboard(chatId, approval);
            if (cleaned === 'A') {
                approval.ask.resolve('allowed-once');
                await this.enqueueNotice(chatId, MSG.APPROVAL_ALLOWED(approval.toolName));
            }
            else {
                approval.ask.resolve('rejected');
                await this.enqueueNotice(chatId, MSG.APPROVAL_REJECTED);
            }
            return;
        }
        await this.enqueueNotice(chatId, MSG.APPROVAL_TIP);
    }
    clearApprovalKeyboard(chatId, pending) {
        const edit = this.client.editMessageReplyMarkup;
        if (pending.messageId === undefined || !edit)
            return;
        void edit.call(this.client, chatId, pending.messageId, null).catch(() => { });
    }
    async handleApprovalCallback(chatId, callbackId, data) {
        const pending = this.pendingApprovalsTG.get(String(chatId));
        if (!pending || pending.ask.answered) {
            await this.client.answerCallbackQuery(callbackId, MSG.APPROVAL_CLOSED);
            return;
        }
        const allow = data.slice(APPROVAL_CB.length) === '1';
        pending.ask.answered = true;
        for (const [cid, p] of [...this.pendingApprovalsTG]) {
            if (p.ask !== pending.ask)
                continue;
            this.pendingApprovalsTG.delete(cid);
            if (cid !== String(chatId))
                this.clearApprovalKeyboard(Number(cid), p);
        }
        this.clearApprovalKeyboard(chatId, pending);
        if (allow) {
            pending.ask.resolve('allowed-once');
            await this.client.answerCallbackQuery(callbackId, '✅ 已允许');
            await this.enqueueNotice(chatId, MSG.APPROVAL_ALLOWED(pending.toolName));
        }
        else {
            pending.ask.resolve('rejected');
            await this.client.answerCallbackQuery(callbackId, '⛔ 已拒绝');
            await this.enqueueNotice(chatId, MSG.APPROVAL_REJECTED);
        }
    }
    // ── /stop /mission /new commands ──
    async stopBound(chatId) {
        const binding = this.bindings.get(String(chatId));
        if (!binding) {
            await this.client.sendMessage(chatId, MSG.NEED_BIND);
            return;
        }
        const agent = this.findLiveAgent(binding.sessionId);
        if (!agent) {
            await this.client.sendMessage(chatId, '会话中没有正在执行的任务');
            return;
        }
        try {
            agent.cancel({ kind: 'user' });
        }
        catch (err) {
            this.ctx.logger.warn(`dsh-telegram-channel: stop failed: ${this.redact(err)}`);
        }
        await this.enqueueNotice(chatId, '已请求停止当前轮次…');
    }
    async sendMission(chatId) {
        const binding = this.bindings.get(String(chatId));
        if (!binding) {
            await this.client.sendMessage(chatId, MSG.NEED_BIND);
            return;
        }
        const todos = this.lastTodos.get(binding.sessionId) ?? [];
        const lines = ['任务列表'];
        if (todos.length === 0) {
            lines.push('（暂无记录 —— 当 agent 使用 todo 后会出现在这里）');
        }
        else {
            const mark = { completed: '✓', in_progress: '⟳', pending: '·' };
            todos.forEach((t, i) => lines.push(`${mark[t?.status ?? ''] ?? '·'} ${i + 1}. ${String(t?.content ?? '')}`));
            const done = todos.filter((t) => t?.status === 'completed').length;
            lines.push(`— 已完成 ${done}/${todos.length}`);
        }
        lines.push(this.busySessions.has(binding.sessionId) ? '（有任务在跑：/stop 可中断）' : '（空闲）');
        await this.client.sendMessage(chatId, lines.join('\n'));
    }
    /** /history [beforeSeq] | /history tools on|off: история сессии и её настройки. */
    async handleHistoryCommand(chatId, arg) {
        const words = (arg ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
        if (words[0] === 'tools' || words[0] === 'tool' || words[0] === 'calls') {
            await this.handleHistoryToolsCommand(chatId, words[1]);
            return;
        }
        const binding = this.bindings.get(String(chatId));
        if (!binding) {
            await this.client.sendMessage(chatId, MSG.NEED_BIND);
            return;
        }
        const raw = Number(words[0] ?? '');
        await this.sendHistoryPage(chatId, binding.sessionId, Number.isFinite(raw) && raw > 0 ? raw : undefined);
    }
    /** `/history tools [on|off]` — помнить, показывать ли вызовы инструментов. */
    async handleHistoryToolsCommand(chatId, mode) {
        const key = String(chatId);
        switch (mode) {
            case 'on':
            case 'show':
            case 'yes':
                this.historyToolPrefs.set(key, true);
                this.saveBindings();
                await this.client.sendMessage(chatId, MSG.HISTORY_TOOLS_SET(true));
                return;
            case 'off':
            case 'hide':
            case 'no':
                this.historyToolPrefs.set(key, false);
                this.saveBindings();
                await this.client.sendMessage(chatId, MSG.HISTORY_TOOLS_SET(false));
                return;
            case 'auto':
            case 'default':
            case 'reset':
                this.historyToolPrefs.delete(key);
                this.saveBindings();
                await this.client.sendMessage(chatId, MSG.HISTORY_TOOLS_STATE(true));
                return;
            case undefined:
                await this.client.sendMessage(chatId, MSG.HISTORY_TOOLS_STATE(this.showHistoryTools(chatId)));
                return;
            default:
                await this.client.sendMessage(chatId, MSG.HISTORY_USAGE);
        }
    }
    /** /find <text>: search session titles and folders, then bind with a button. */
    async handleFindCommand(chatId, query) {
        const q = (query ?? '').trim();
        if (q.length === 0) {
            await this.client.sendMessage(chatId, MSG.FIND_USAGE);
            return;
        }
        const catalog = await this.resolveCatalog();
        const needle = q.toLowerCase();
        const rows = [...catalog.sessionsById.values()]
            .filter((row) => !isArchived(catalog.archivedIds, row.sessionId) && !row.blank)
            .filter((row) => (row.title ?? '').toLowerCase().includes(needle)
            || (row.cwd ?? '').toLowerCase().includes(needle))
            .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
            .slice(0, MAX_BUTTONS);
        if (rows.length === 0) {
            await this.client.sendMessage(chatId, MSG.FIND_NONE(q));
            return;
        }
        const state = this.setPicker(chatId, { workspaces: [], sessions: rows, catalog });
        const keyboard = {
            inline_keyboard: rows.map((row, i) => ([{
                    text: truncateButton(this.sessionButtonText(row, i)),
                    callback_data: `${SID_CB}${state.token}:${i}`,
                }])),
        };
        const body = [
            MSG.FIND_HEADER(q, rows.length),
            '',
            ...rows.map((row, i) => `${i + 1}. ${row.title ?? row.sessionId}\n   ${row.cwd ?? ''}`),
        ].join('\n');
        await this.client.sendMessage(chatId, body, undefined, keyboard);
    }
    /** /new: create a session in the bound session's workspace and attach to it. */
    async newSessionHere(chatId) {
        const binding = this.bindings.get(String(chatId));
        if (!binding) {
            await this.client.sendMessage(chatId, MSG.NEED_BIND);
            return;
        }
        let workspaceId;
        let fallbackCwd;
        try {
            const catalog = await this.resolveCatalog();
            for (const ws of catalog?.workspaces ?? []) {
                if ((ws.sessionIds ?? []).includes(binding.sessionId)) {
                    workspaceId = ws.id;
                    break;
                }
            }
            if (workspaceId === undefined)
                fallbackCwd = catalog?.sessionsById?.get(binding.sessionId)?.cwd;
        }
        catch {
            // Catalog unavailable → fall back to the host default workspace.
        }
        await this.createSessionInTarget(chatId, { workspaceId, cwd: fallbackCwd });
    }
    /**
     * Create a session in a workspace (or a directory) and bind the chat to it.
     * Works on both host generations: `sessionController.create` on DSH 0.2 and
     * `apiProxy.sessions.create` on 0.1.x.
     */
    async createSessionInTarget(chatId, target) {
        const proxy = resolveApiProxy(this.ctx);
        const payload = target.workspaceId !== undefined
            ? { workspaceId: target.workspaceId }
            : (target.cwd ? { cwd: target.cwd } : {});
        let newId;
        if (!proxy?.sessions?.create) {
            // dsh 0.2: no apiProxy — `sessionController.create` is the host's own route.
            const controller = hostService(this.ctx, 'sessionController');
            if (typeof controller?.create !== 'function') {
                await this.client.sendMessage(chatId, '宿主不支持创建会话');
                return;
            }
            try {
                const created = await controller.create.call(controller, payload);
                newId = created?.sessionId;
                if (!newId)
                    throw new Error('宿主未返回会话标识');
            }
            catch (err) {
                await this.client.sendMessage(chatId, `创建失败：${this.redact(err)}`);
                return;
            }
        }
        else {
            let res;
            try {
                res = await proxy.sessions.create({
                    rpcId: `tg-${Date.now()}-${Math.random().toString(36).slice(2)}`,
                    payload,
                });
            }
            catch (err) {
                await this.client.sendMessage(chatId, `创建失败：${this.redact(err)}`);
                return;
            }
            newId = res?.result?.ok ? res.result.value?.sessionId : undefined;
            if (!newId) {
                const detail = res?.result?.error?.message ?? JSON.stringify(res?.result ?? res);
                await this.client.sendMessage(chatId, `创建失败：${String(detail).slice(0, 200)}`);
                return;
            }
        }
        const stale = this.pendingAsks.get(String(chatId));
        if (stale && stale.sessionId !== String(newId))
            this.pendingAsks.delete(String(chatId));
        const label = target.workspaceId !== undefined
            ? (this.pickers.get(String(chatId))?.workspaces.find((w) => w.id === target.workspaceId)?.title ?? '新会话')
            : (target.cwd ?? '新会话');
        this.bindings.set(String(chatId), { chatId, sessionId: String(newId), label });
        this.saveBindings();
        const where = target.workspaceId !== undefined
            ? `工作区 ${label}`
            : (target.cwd ? `项目目录 ${target.cwd}` : '默认工作区');
        await this.client.sendMessage(chatId, `新对话已创建并绑定（${where}）：\n${String(newId)}\n直接发送消息即可`);
    }
    /** /newproject: add a directory to the workspace registry (DSH 0.2). */
    async createWorkspaceFromText(chatId, raw) {
        const text = raw.trim();
        if (!text) {
            await this.client.sendMessage(chatId, MSG.NEWPROJECT_USAGE);
            return;
        }
        const sep = text.indexOf(' | ');
        const pathPart = (sep >= 0 ? text.slice(0, sep) : text).trim();
        const titlePart = sep >= 0 ? text.slice(sep + 3).trim() : '';
        if (!pathPart) {
            await this.client.sendMessage(chatId, MSG.NEWPROJECT_USAGE);
            return;
        }
        // M3：先做路径语法与目录存在性预检（/newproject 参数与 pendingProject 文本输入
        // 都经此函数，故两处共用同一校验）；宿主 workspaceRegistry 仍是最终把关。
        const syntax = validateWorkspacePathSyntax(pathPart);
        if (!syntax.ok) {
            await this.client.sendMessage(chatId, MSG.NEWPROJECT_INVALID(syntax.detail));
            return;
        }
        const dir = checkWorkspaceDir(pathPart);
        if (!dir.ok) {
            await this.client.sendMessage(chatId, MSG.NEWPROJECT_INVALID(dir.detail));
            return;
        }
        const registry = hostService(this.ctx, 'workspaceRegistry');
        if (typeof registry?.create !== 'function') {
            await this.client.sendMessage(chatId, MSG.NEWPROJECT_FAILED('宿主无法创建工作区（没有 workspaceRegistry）'));
            return;
        }
        try {
            const created = await registry.create.call(registry, pathPart, titlePart || undefined);
            this.pickers.delete(String(chatId));
            await this.client.sendMessage(chatId, MSG.NEWPROJECT_CREATED(created?.title ?? titlePart ?? pathPart, created?.path ?? pathPart));
        }
        catch (err) {
            await this.client.sendMessage(chatId, MSG.NEWPROJECT_FAILED(this.redact(err)));
        }
    }
    /** /archive: move the bound session to the archive and unbind the chat. */
    async archiveBound(chatId) {
        const binding = this.bindings.get(String(chatId));
        if (!binding) {
            await this.client.sendMessage(chatId, MSG.ARCHIVE_NONE);
            return;
        }
        await this.archiveSessionById(chatId, binding.sessionId, binding.label);
    }
    /**
     * Archive one session through the host registry. `stopActivity` is requested
     * so a running session is stopped instead of being refused: an archived
     * session must not keep burning tokens.
     */
    async archiveSessionById(chatId, sessionId, label) {
        const registry = hostService(this.ctx, 'workspaceRegistry');
        const call = registry?.archiveSession;
        if (typeof call !== 'function') {
            await this.client.sendMessage(chatId, MSG.ARCHIVE_FAILED('宿主无法归档（没有 workspaceRegistry）'));
            return false;
        }
        try {
            await call.call(registry, sessionId, { stopActivity: true });
        }
        catch (err) {
            await this.client.sendMessage(chatId, MSG.ARCHIVE_FAILED(this.redact(err)));
            return false;
        }
        const binding = this.bindings.get(String(chatId));
        if (binding?.sessionId === sessionId) {
            this.bindings.delete(String(chatId));
            this.pendingAsks.delete(String(chatId));
            this.saveBindings();
        }
        await this.client.sendMessage(chatId, MSG.ARCHIVE_DONE(label ?? sessionId));
        return true;
    }
    /** /notify: what this chat receives, and about which sessions. */
    async handleNotifyCommand(chatId, arg) {
        const current = this.notificationMode(chatId);
        const wanted = (arg ?? '').trim().toLowerCase();
        if (wanted === 'every' || wanted === 'all-sessions' || wanted === 'watch') {
            this.notifyScope.set(String(chatId), 'every');
            if (this.notificationMode(chatId) === 'off')
                this.notifyPrefs.set(String(chatId), 'all');
            this.saveBindings();
            await this.client.sendMessage(chatId, '通知：我会跟踪所有会话（包括从电脑端启动的）。');
            return;
        }
        if (wanted === 'bound' || wanted === 'session') {
            this.notifyScope.set(String(chatId), 'bound');
            this.saveBindings();
            await this.client.sendMessage(chatId, '通知：只跟踪已绑定的会话。');
            return;
        }
        if (wanted === 'on' || wanted === 'all') {
            this.notifyPrefs.set(String(chatId), 'all');
            this.saveBindings();
            await this.client.sendMessage(chatId, MSG.NOTIFY_SET('all'));
            return;
        }
        if (wanted === 'errors' || wanted === 'error') {
            this.notifyPrefs.set(String(chatId), 'errors');
            this.saveBindings();
            await this.client.sendMessage(chatId, MSG.NOTIFY_SET('errors'));
            return;
        }
        if (wanted === 'off' || wanted === 'none') {
            this.notifyPrefs.set(String(chatId), 'off');
            this.saveBindings();
            await this.client.sendMessage(chatId, MSG.NOTIFY_SET('off'));
            return;
        }
        const scope = this.notifyScopeFor(chatId) === 'every' ? '所有会话' : '仅已绑定会话';
        await this.client.sendMessage(chatId, `${MSG.NOTIFY_STATE(current)}\n范围：${scope}。\n切换：/notify every | bound`);
    }
    notificationMode(chatId) {
        return this.notifyPrefs.get(String(chatId)) ?? 'all';
    }
    /** Human explanation for a failed turn, with a hint for the usual causes. */
    describeTurnError(error) {
        const raw = String(error?.message ?? '').replace(/\s+/g, ' ').trim();
        const code = String(error?.code ?? '').trim();
        const probe = `${code} ${raw}`.toLowerCase();
        let hint = '';
        if (/quota|credit|balance|insufficient|402|payment|token.?limit/.test(probe)) {
            hint = '看起来是 Token 或供应商额度用完了';
        }
        else if (/429|rate.?limit|too many requests|overload/.test(probe)) {
            hint = '看起来是触发了请求频率限制 —— 请稍后再试';
        }
        else if (/404|model.?not.?found|no such model|model.*(unavailable|not available|disabled)/.test(probe)) {
            hint = '看起来是模型不可用 —— 请用 /model 更换';
        }
        else if (/context|too long|maximum.*token|overflow/.test(probe)) {
            hint = '看起来是上下文已满 —— 可用 /compact 压缩';
        }
        else if (/timeout|timed out|econnreset|econnrefused|network|fetch failed|dns/.test(probe)) {
            hint = '看起来是网络异常或供应商不可达';
        }
        else if (/401|403|unauthor|forbidden|api.?key|credential/.test(probe)) {
            hint = '看起来是密钥或供应商访问权限未被接受';
        }
        const tail = [code ? `代码：${code}` : '', hint ? `看起来：${hint}` : ''].filter(Boolean).join(' · ');
        const head = raw || code || '未说明原因';
        return `⚠️ 会话失败：${head}${tail ? `\n${tail}` : ''}`;
    }
    /** «1 сессия / 2 сессии / 5 сессий» */
    ruCount(n, one, few, many) {
        const mod10 = n % 10;
        const mod100 = n % 100;
        const word = mod10 === 1 && mod100 !== 11
            ? one
            : mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)
                ? few
                : many;
        return `${n} ${word}`;
    }
    // ── вывод: HTML, спойлеры, архив, история ──
    /** Send pre-built HTML; if Telegram rejects the markup, fall back to plain. */
    // ── The live card: one message per turn, updated in place ──
    /** The card of a chat, created on demand. */
    activityFor(chatId) {
        const existing = this.activityCards.get(chatId);
        if (existing !== undefined)
            return existing;
        const card = {
            status: '⏳ 工作中…',
            stream: '',
            blocks: [],
            lastEditAt: 0,
            settled: false,
            toolBlocks: new Map(),
            lastBody: '',
            startedAt: Date.now(),
            toolCount: 0,
            reasoningCount: 0,
        };
        this.activityCards.set(chatId, card);
        return card;
    }
    /**
     * Start a fresh card for a new turn. The previous card stays in the chat as
     * history — one card per turn keeps the thread readable and stops the body
     * from growing past Telegram's 4096-character limit.
     */
    startActivity(chatId, status) {
        const previous = this.activityCards.get(chatId);
        if (previous !== undefined) {
            // Flush whatever the previous turn had, then let it be history.
            void this.flushActivity(chatId);
            this.activityCards.delete(chatId);
        }
        const card = this.activityFor(chatId);
        card.status = status;
        this.scheduleActivity(chatId);
        return card;
    }
    /** Render the card body: `result` keeps a bare status line, `edit` shows everything. */
    renderActivityBody(card) {
        if (this.pushMode === 'result')
            return card.status;
        const parts = [`<b>${escapeHtml(card.status)}</b>`];
        if (card.stream.length > 0)
            parts.push(escapeHtml(card.stream));
        for (const block of card.blocks)
            parts.push(block);
        if (card.metrics !== undefined)
            parts.push(`<i>${escapeHtml(card.metrics)}</i>`);
        return parts.join('\n\n');
    }
    /**
     * Write the card to Telegram, throttled to roughly one edit per second —
     * that is the practical limit for editing a single message. The newest state
     * wins: a burst of events coalesces into one write.
     */
    scheduleActivity(chatId) {
        const card = this.activityCards.get(chatId);
        if (card === undefined)
            return;
        const wait = ACTIVITY_EDIT_INTERVAL_MS - (Date.now() - card.lastEditAt);
        if (wait <= 0) {
            void this.flushActivity(chatId);
            return;
        }
        if (card.timer !== undefined)
            return;
        card.timer = setTimeout(() => {
            card.timer = undefined;
            void this.flushActivity(chatId);
        }, wait);
        if (typeof card.timer.unref === 'function') {
            card.timer.unref();
        }
    }
    /**
     * Send or edit the card. A failed edit (the message was deleted, or Telegram
     * rejected it) falls back to a fresh card so the work is never lost.
     */
    async flushActivity(chatId, retried = false) {
        const card = this.activityCards.get(chatId);
        if (card === undefined)
            return;
        if (card.timer !== undefined) {
            clearTimeout(card.timer);
            card.timer = undefined;
        }
        const body = this.renderActivityBody(card);
        if (body.length === 0 || body === card.lastBody)
            return;
        const parseMode = 'HTML';
        try {
            if (card.messageId === undefined) {
                // The progress card is silent on purpose: it must not ping the phone.
                // The final answer is delivered as a notifying message at turn/end.
                const sent = await this.client.sendMessage(chatId, body, parseMode, undefined, true);
                const id = sent?.message_id;
                if (typeof id !== 'number')
                    return;
                card.messageId = id;
            }
            else {
                const edited = await this.client.editMessageText?.(chatId, card.messageId, body, parseMode);
                if (edited === false) {
                    // The message is gone (deleted, or too old to edit): start over.
                    card.messageId = undefined;
                    if (!retried) {
                        await this.flushActivity(chatId, true);
                        return;
                    }
                }
            }
            card.lastBody = body;
            card.lastEditAt = Date.now();
        }
        catch (err) {
            this.ctx.logger.warn(`dsh-telegram-channel: activity card update failed: ${this.redact(err)}`);
        }
    }
    /** Replace the status line of the card. */
    setActivityStatus(chatId, status) {
        const card = this.activityCards.get(chatId);
        if (card === undefined)
            return;
        // Only `edit` rewrites the card mid-turn; `result` keeps its first status.
        if (this.pushMode !== 'edit')
            return;
        if (card.status === status)
            return;
        card.status = status;
        this.scheduleActivity(chatId);
    }
    /**
     * Append a collapsible block (reasoning, tool call) to the card. The oldest
     * blocks are dropped when the card would grow too long.
     */
    async addActivityBlock(chatId, html, callId, args) {
        // A tool call may arrive without a turn/start (a resumed session, a host
        // quirk): create the card on demand rather than dropping the event.
        const isNew = this.activityCards.get(chatId) === undefined;
        const card = this.activityFor(chatId);
        card.blocks.push(html);
        while (card.blocks.length > ACTIVITY_MAX_BLOCKS) {
            const dropped = card.blocks.shift();
            if (dropped === undefined)
                break;
            for (const [key, entry] of card.toolBlocks) {
                if (entry.index === 0)
                    card.toolBlocks.delete(key);
                else
                    card.toolBlocks.set(key, { index: entry.index - 1, args: entry.args });
            }
        }
        if (callId !== undefined) {
            card.toolBlocks.set(callId, { index: card.blocks.length - 1, args: args ?? '' });
        }
        // The first block creates the message: that send is awaited, so the caller
        // knows the card exists. Later edits are throttled and fire-and-forget.
        if (isNew)
            await this.flushActivity(chatId);
        else
            this.scheduleActivity(chatId);
    }
    /**
     * Update the summary line of a tool call once its result arrives: one line
     * that says what happened, with the arguments kept in the folded detail.
     */
    updateActivityTool(chatId, callId, summary, outcome) {
        const card = this.activityCards.get(chatId);
        if (card === undefined)
            return;
        const entry = card.toolBlocks.get(callId);
        if (entry === undefined)
            return;
        const detail = [entry.args, outcome].filter((part) => part.length > 0).join('\n\n');
        card.blocks[entry.index] = this.spoilerBlock(`🛠 ${summary}`, detail);
        this.scheduleActivity(chatId);
    }
    /** Drop a chat's card (the chat is gone, or the plugin is stopping). */
    clearActivity(chatId) {
        const card = this.activityCards.get(chatId);
        if (card?.timer !== undefined)
            clearTimeout(card.timer);
        this.activityCards.delete(chatId);
    }
    /** End-of-turn cleanup: forget the card and delete its silent Telegram message. */
    async disposeCard(chatId) {
        const card = this.activityCards.get(chatId);
        this.clearActivity(chatId);
        if (card?.messageId !== undefined && this.client.deleteMessage !== undefined) {
            try {
                await this.client.deleteMessage(chatId, card.messageId);
            }
            catch {
                // The message may already be gone (deleted by the user); nothing to do.
            }
        }
    }
    async sendHtml(chatId, html, keyboard) {
        try {
            await this.withRetry(() => this.client.sendMessage(chatId, html, 'HTML', keyboard));
        }
        catch (err) {
            this.ctx.logger.warn(`dsh-telegram-channel: HTML send failed, falling back: ${this.redact(err)}`);
            await this.client.sendMessage(chatId, html.replace(/<[^>]+>/g, ''), undefined, keyboard);
        }
    }
    /** Collapsible block: Telegram shows it as "expandable quote", hidden by default. */
    spoilerBlock(title, body, limit = 3000) {
        const text = body.length > limit ? `${body.slice(0, limit)}\n…（已截断）` : body;
        // B6：title 在此统一转义——调用方传原始文本，既防漏转义也防双重转义。
        return `<blockquote expandable>${escapeHtml(title)}\n<pre>${escapeHtml(text)}</pre></blockquote>`;
    }
    /** Whether this chat wants the model's reasoning as a spoiler (default: yes). */
    showReasoning(chatId) {
        return this.reasoningPrefs.get(String(chatId)) !== false;
    }
    /** Flush streamed reasoning of one session as a spoiler block (fallback path). */
    async flushReasoning(sessionId) {
        const buffered = this.reasoningBuffers.get(sessionId);
        this.reasoningBuffers.delete(sessionId);
        if (!buffered || buffered.trim().length === 0)
            return;
        const targets = [...this.bindings.values()].filter((b) => b.sessionId === sessionId);
        for (const b of targets) {
            if (!this.showReasoning(b.chatId))
                continue;
            const html = this.spoilerBlock(MSG.REASONING_TITLE, buffered.trim());
            if (this.pushMode === 'stream')
                await this.sendHtml(b.chatId, html);
            else if (this.pushMode === 'edit')
                await this.addActivityBlock(b.chatId, html);
            // result mode does not surface reasoning during the turn.
        }
    }
    /** `/reasoning [on|off]` — remember whether reasoning is mirrored into this chat. */
    async handleReasoningCommand(chatId, arg) {
        const key = String(chatId);
        switch (arg) {
            case 'on':
            case 'yes':
            case 'show':
                this.reasoningPrefs.set(key, true);
                this.saveBindings();
                await this.client.sendMessage(chatId, MSG.REASONING_SET(true));
                return;
            case 'off':
            case 'no':
            case 'hide':
                this.reasoningPrefs.set(key, false);
                this.saveBindings();
                await this.client.sendMessage(chatId, MSG.REASONING_SET(false));
                return;
            case 'auto':
            case 'default':
            case 'reset':
                this.reasoningPrefs.delete(key);
                this.saveBindings();
                await this.client.sendMessage(chatId, MSG.REASONING_STATE(true));
                return;
            case undefined:
                await this.client.sendMessage(chatId, MSG.REASONING_STATE(this.showReasoning(chatId)));
                return;
            default:
                await this.client.sendMessage(chatId, MSG.REASONING_USAGE);
        }
    }
    /** List archived sessions with one-tap restore. */
    async sendArchivedPicker(chatId) {
        const catalog = await this.resolveCatalog();
        const rows = [];
        for (const rawId of catalog.archivedIds) {
            const row = catalog.sessionsById.get(rawId);
            if (row)
                rows.push(row);
            else
                rows.push({
                    sessionId: rawId,
                    title: `会话 …${String(rawId).slice(-8)}`,
                    named: false,
                    blank: false,
                    running: false,
                    updatedAt: 0,
                });
        }
        rows.sort((a, b) => b.updatedAt - a.updatedAt);
        if (rows.length === 0) {
            await this.client.sendMessage(chatId, '归档为空。');
            return;
        }
        const shown = rows.slice(0, MAX_BUTTONS);
        const state = this.setPicker(chatId, { workspaces: [], sessions: shown, catalog });
        const keyboard = {
            inline_keyboard: shown.map((row, i) => ([{
                    text: truncateButton(`↩ ${i + 1}. ${row.title}`),
                    callback_data: `${UNARC_CB}${state.token}:${i}`,
                }])),
        };
        const body = [
            `归档：${this.ruCount(rows.length, '会话', '会话', '会话')}${rows.length > MAX_BUTTONS ? `（显示前 ${MAX_BUTTONS} 条）` : ''}。`,
            '',
            ...shown.map((row, i) => {
                const project = this.projectLabel(row.sessionId, row.cwd);
                return `${i + 1}. ${row.title}${project ? ` · 项目 ${project}` : ''}`;
            }),
            '',
            '点击按钮可从归档中恢复会话。',
        ].join('\n');
        await this.client.sendMessage(chatId, body, undefined, keyboard);
    }
    /** Restore one session from the archive (host registry, DSH 0.2). */
    async unarchiveSessionById(chatId, sessionId, label) {
        const registry = hostService(this.ctx, 'workspaceRegistry');
        const call = registry?.unarchiveSession;
        if (typeof call !== 'function') {
            await this.client.sendMessage(chatId, '宿主无法从归档中恢复会话（没有 workspaceRegistry）。');
            return false;
        }
        try {
            await call.call(registry, sessionId);
        }
        catch (err) {
            await this.client.sendMessage(chatId, `从归档恢复失败：${this.redact(err)}`);
            return false;
        }
        this.lastCatalog = undefined;
        await this.client.sendMessage(chatId, `↩ 会话已从归档恢复：${label ?? `…${sessionId.slice(-8)}`}`);
        return true;
    }
    /**
     * One page of real session history: user/assistant messages, the model's
     * reasoning (spoiler) and — when the chat wants them — tool calls as spoilers.
     *
     * The whole trick is the cursor. `page({throughSeq: -1})` is NOT "latest" on
     * DSH 0.2: the host computes `end = min(throughSeq + 1, …) = 0` and returns an
     * empty page. That is the "Нет истории" bug — 0.12.x asked for `-1` and every
     * session answered "Сообщений в сессии пока нет". A page needs the Session's
     * log cursor, which comes from `sessionQuery.observeSession()` — the same
     * non-activating read `page()` itself does. Only when that service is out of
     * reach do we fall back to the `follow()` snapshot frame, because `follow()`
     * promotes a cold session into a live Agent.
     */
    async fetchHistoryPage(sessionId, beforeSeq, maxMessages = 10, opts = { tools: true, reasoning: true }, cursor) {
        const controller = hostService(this.ctx, 'sessionController');
        if (!controller) {
            debugLog('fetchHistoryPage: no sessionController on this host');
            return undefined;
        }
        const { page, follow } = controller;
        if (typeof page !== 'function' && typeof follow !== 'function') {
            debugLog('fetchHistoryPage: sessionController has neither page() nor follow()');
            return undefined;
        }
        const address = { kind: 'session', sessionId };
        const logCursor = typeof cursor === 'number' ? cursor : await this.sessionLogCursor(sessionId);
        // The cheap, non-activating read — newest page or an older one via beforeSeq.
        if (typeof page === 'function' && logCursor !== undefined) {
            try {
                const res = await page.call(controller, {
                    address,
                    throughSeq: logCursor,
                    maxMessages,
                    ...(beforeSeq === undefined ? {} : { beforeSeq }),
                }, AbortSignal.timeout(HOST_CALL_TIMEOUT_MS));
                return this.renderHistoryPage(res?.records, Boolean(res?.hasMore), logCursor, opts);
            }
            catch (err) {
                // Compacted/rotated log or a stale cursor: re-derive it and retry once.
                debugLog(`history page(throughSeq=${logCursor}, beforeSeq=${beforeSeq}) failed: ${String(err)}`);
            }
        }
        // Last resort: the host's snapshot frame carries the cursor, but follow()
        // activates a cold session, so this path is deliberately second.
        if (typeof follow === 'function') {
            try {
                const stream = follow.call(controller, { address, maxMessages }, AbortSignal.timeout(HOST_CALL_TIMEOUT_MS));
                for await (const frame of stream) {
                    if (frame?.type !== 'snapshot')
                        continue;
                    return this.renderHistoryPage(frame.records, Boolean(frame.hasMore), frame.cursor, opts);
                }
                debugLog('history follow: stream ended without a snapshot frame');
                return undefined;
            }
            catch (err) {
                this.ctx.logger.warn(`dsh-telegram-channel: history snapshot failed: ${this.redact(err)}`);
                debugLog(`history follow failed: ${String(err)}`);
                return undefined;
            }
        }
        // Host with page() but neither a cursor source nor follow(): the old call.
        // On DSH 0.2 this yields an empty page (see the comment above), but a host
        // that accepts -1 still answers instead of failing the command.
        if (typeof page === 'function') {
            try {
                const res = await page.call(controller, {
                    address,
                    throughSeq: -1,
                    maxMessages,
                    ...(beforeSeq === undefined ? {} : { beforeSeq }),
                }, AbortSignal.timeout(HOST_CALL_TIMEOUT_MS));
                return this.renderHistoryPage(res?.records, Boolean(res?.hasMore), cursor, opts);
            }
            catch (err) {
                this.ctx.logger.warn(`dsh-telegram-channel: history page failed: ${this.redact(err)}`);
                debugLog(`fetchHistoryPage failed: ${String(err)}`);
                return undefined;
            }
        }
        return undefined;
    }
    /**
     * Session log cursor without activating the Agent (`page()` needs it).
     * `observeSession(id, {projectionMode: 'none'})` is the same read the host's
     * own `page()` performs, so it has no side effects on the session.
     */
    async sessionLogCursor(sessionId) {
        const query = hostService(this.ctx, 'sessionQuery');
        const observe = query?.observeSession;
        if (typeof observe !== 'function')
            return undefined;
        let observation;
        try {
            observation = await observe.call(query, sessionId, {
                signal: AbortSignal.timeout(HOST_CALL_TIMEOUT_MS),
                projectionMode: 'none',
            });
            return typeof observation?.cursor === 'number' ? observation.cursor : undefined;
        }
        catch (err) {
            debugLog(`sessionQuery.observeSession failed: ${String(err)}`);
            return undefined;
        }
        finally {
            const dispose = observation?.[Symbol.dispose];
            if (typeof dispose === 'function') {
                try {
                    dispose.call(observation);
                }
                catch { }
            }
        }
    }
    /** Turn raw page records into Telegram blocks (reasoning and tool calls per prefs). */
    renderHistoryPage(records, hasMore, cursor, opts) {
        const blocks = [];
        let earliest;
        for (const record of records ?? []) {
            const event = record?.event;
            if (!event?.type)
                continue;
            if (typeof event.seq === 'number' && (earliest === undefined || event.seq < earliest))
                earliest = event.seq;
            const data = (event.data ?? {});
            if (event.type === 'user/message') {
                if (data.source?.kind !== undefined && data.source.kind !== 'user')
                    continue;
                const text = contentToText(data.message?.content);
                if (text.trim())
                    blocks.push(`👤 <b>你</b>\n${escapeHtml(text)}`);
            }
            else if (event.type === 'assistant/message') {
                const content = data.message?.content;
                const text = contentToText(content);
                // Reasoning first, like the live mirror: thought → answer.
                const reasoning = opts.reasoning ? reasoningToText(content).trim() : '';
                if (reasoning.length > 0)
                    blocks.push(this.spoilerBlock(MSG.REASONING_TITLE, reasoning));
                if (text.trim())
                    blocks.push(`🤖 <b>助手</b>\n${markdownToHtml(text)}`);
            }
            else if (event.type === 'tool/call') {
                if (!opts.tools)
                    continue;
                const args = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? {});
                blocks.push(this.spoilerBlock(`🛠 ${String(data.name ?? 'tool')}`, args));
            }
        }
        return { blocks, earliestSeq: earliest, hasMore, ...(cursor === undefined ? {} : { cursor }) };
    }
    /** Send a history page to the chat: paging plus a tool-calls on/off toggle. */
    async sendHistoryPage(chatId, sessionId, beforeSeq) {
        // H4 defense-in-depth: history is readable only by the chat bound to the
        // session — a nonce or legacy button from anywhere else goes stale here.
        if (!this.ownsSession(chatId, sessionId)) {
            await this.client.sendMessage(chatId, MSG.PICKER_STALE);
            return;
        }
        const tools = this.showHistoryTools(chatId);
        // M6：每页一个新 token，开头就建条目——空页/无更多页也带可校验的 token。
        const token = newPickerToken();
        const known = this.historyCursors.get(String(chatId));
        boundedSet(this.historyCursors, String(chatId), {
            sessionId,
            token,
            ...(known?.sessionId === sessionId
                ? { beforeSeq: known.beforeSeq, prevBeforeSeq: known.prevBeforeSeq, cursor: known.cursor }
                : {}),
        }, CACHE_LIMIT);
        // The host's page() reader needs the session log cursor, and only the
        // snapshot frame hands it out: keep it per session for "earlier" pages.
        const cursor = known?.sessionId === sessionId ? known.cursor : undefined;
        const page = await this.fetchHistoryPage(sessionId, beforeSeq, 10, {
            tools,
            reasoning: this.showReasoning(chatId),
        }, cursor);
        if (!page) {
            await this.client.sendMessage(chatId, '历史不可用：宿主未返回会话页面。');
            return;
        }
        if (page.blocks.length === 0) {
            const empty = beforeSeq === undefined ? '该会话还没有消息。' : '没有更早的消息。';
            // Nothing rendered, but the toggle still has to be reachable (the last page
            // may hold nothing except hidden tool calls).
            await this.client.sendMessage(chatId, empty, undefined, this.historyKeyboard(false, tools, undefined, token));
            return;
        }
        // Group events into messages below the Telegram limit.
        let buffer = '';
        const flush = async () => {
            if (!buffer.trim())
                return;
            await this.sendHtml(chatId, buffer);
            buffer = '';
        };
        for (const block of page.blocks) {
            if (buffer.length + block.length > 3500)
                await flush();
            buffer = buffer ? `${buffer}\n\n${block}` : block;
        }
        await flush();
        boundedSet(this.historyCursors, String(chatId), {
            sessionId,
            token,
            beforeSeq: page.earliestSeq,
            prevBeforeSeq: beforeSeq,
            ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
        }, CACHE_LIMIT);
        await this.client.sendMessage(chatId, page.hasMore ? '已显示最新消息。更早的：' : '已显示全部会话历史。', undefined, this.historyKeyboard(page.hasMore, tools, page.earliestSeq, token));
    }
    /** Controls under a history page: "earlier" (when known) + tool-calls toggle. */
    historyKeyboard(hasMore, tools, earliestSeq, token) {
        const rows = [];
        if (hasMore && earliestSeq !== undefined) {
            rows.push([{ text: MSG.HISTORY_EARLIER, callback_data: `${HIST_CB}${token}:${earliestSeq}` }]);
        }
        rows.push([{
                text: tools ? MSG.HISTORY_TOOLS_ON : MSG.HISTORY_TOOLS_OFF,
                callback_data: `${HIST_TOOLS_CB}${token}:${tools ? 'off' : 'on'}`,
            }]);
        return { inline_keyboard: rows };
    }
    /** Whether this chat wants tool calls in /history (default: yes). */
    showHistoryTools(chatId) {
        return this.historyToolPrefs.get(String(chatId)) !== false;
    }
    bindingsPath() {
        // DSH_TELEGRAM_BINDINGS_FILE overrides the location (tests must isolate
        // from the real profile data — parallel test files share this file).
        const override = process.env.DSH_TELEGRAM_BINDINGS_FILE;
        if (override)
            return override;
        const home = process.env.DSH_HOME ?? join(homedir(), '.dsh');
        return join(home, 'telegram-channel-bindings.json');
    }
    /**
     * M5：持久化绑定与联系人状态——原子写。先写临时文件再 rename 替换，写一半
     * 失败也不会截断旧文件；旧版先备份为 .bak（备份失败不致命，丢备份好过不保存）；
     * POSIX 上权限收紧到 0600（Windows 上 chmod 不保证生效，失败仅 warn）。
     * people 只序列化未过期项，与加载/响应裁剪共用 PEOPLE_TTL_MS。
     */
    saveBindings() {
        if (this.stopped)
            return;
        const path = this.bindingsPath();
        const tmpPath = `${path}.tmp-${process.pid}-${(bindingsSaveSeq += 1)}`;
        try {
            const obj = {
                bindings: Object.fromEntries(this.bindings),
                renderPrefs: Object.fromEntries(this.renderPrefs),
                reasoningPrefs: Object.fromEntries([...this.reasoningPrefs].map(([chatId, on]) => [chatId, on ? 'on' : 'off'])),
                historyTools: Object.fromEntries([...this.historyToolPrefs].map(([chatId, on]) => [chatId, on ? 'on' : 'off'])),
                notifyPrefs: Object.fromEntries(this.notifyPrefs),
                notifyScope: Object.fromEntries(this.notifyScope),
                knownChats: [...this.knownChats],
                // Names for the Web settings page (who wrote to the bot) and the last
                // confirmed update offset, so a restart does not answer old updates twice.
                // M5：过期联系人不序列化（与加载/响应裁剪同一 TTL）。
                people: Object.fromEntries([...this.people]
                    .filter(([, person]) => this.isPersonFresh(person))
                    .map(([id, person]) => [String(id), person])),
                ...(this.offset === undefined ? {} : { offset: this.offset }),
            };
            mkdirSync(dirname(path), { recursive: true });
            // 旧版备份：失败只 warn，不阻断保存（备份丢失好过不保存）。
            if (existsSync(path)) {
                try {
                    copyFileSync(path, `${path}.bak`);
                    this.tightenPermissions(`${path}.bak`);
                }
                catch (err) {
                    this.ctx.logger.warn(`dsh-telegram-channel: bindings backup failed: ${this.redact(err)}`);
                }
            }
            // 先写临时文件（0600）再原子 rename：中途失败旧文件保持完整。
            writeFileSync(tmpPath, JSON.stringify(obj, null, 2), { mode: 0o600 });
            renameSync(tmpPath, path);
            // M5：权限收紧。POSIX 生效；Windows 上 chmod 不保证权限位，失败仅 warn。
            this.tightenPermissions(path);
        }
        catch (err) {
            // 失败路径清理临时文件；rename 未发生，旧文件保持完整。
            try {
                if (existsSync(tmpPath))
                    unlinkSync(tmpPath);
            }
            catch {
                // 清理失败只意味着残留一个 tmp 文件，不叠加 warn。
            }
            this.ctx.logger.warn(`dsh-telegram-channel: saveBindings failed: ${this.redact(err)}`);
        }
    }
    /** M5：把文件权限收紧到 0600。Windows 上 chmod 不保证生效，失败仅 warn。 */
    tightenPermissions(filePath) {
        try {
            chmodSync(filePath, 0o600);
        }
        catch (err) {
            this.ctx.logger.warn(`dsh-telegram-channel: bindings permission tightening failed: ${this.redact(err)}`);
        }
    }
    /** M5：联系人是否在 TTL 内（at 非有限按过期处理）。 */
    isPersonFresh(person) {
        return Number.isFinite(person.at) && person.at >= Date.now() - PEOPLE_TTL_MS;
    }
    /** M5：写入后裁剪 people——过期项删除，超上限按 at 最旧淘汰，防止无界增长。 */
    prunePeople() {
        for (const [id, person] of this.people) {
            if (!this.isPersonFresh(person))
                this.people.delete(id);
        }
        if (this.people.size > PEOPLE_MAX) {
            // at 升序（最旧在前）；V8 的 sort 稳定，at 相同时保持插入序。
            const ordered = [...this.people.entries()].sort((a, b) => a[1].at - b[1].at);
            const excess = this.people.size - PEOPLE_MAX;
            for (let i = 0; i < excess; i += 1)
                this.people.delete(ordered[i][0]);
        }
    }
    /**
     * M5：加载持久化状态。首次运行（ENOENT）静默；其他读取/解析错误 warn 后尝试
     * .bak 恢复——备份可解析则加载、warn 已从备份恢复，并把损坏文件改名
     * .corrupt-<ts> 保留证据；备份也无效则 warn 后以空状态启动（不立刻写盘覆盖
     * 损坏文件，留待人工处理）。
     */
    loadBindings() {
        const path = this.bindingsPath();
        let raw;
        try {
            raw = readFileSync(path, 'utf8');
        }
        catch (err) {
            if (err.code === 'ENOENT')
                return; // 首次运行：还没有文件。
            this.ctx.logger.warn(`dsh-telegram-channel: bindings file unreadable (${this.redact(err)}), trying backup`);
            this.loadBindingsFromBackup(path, err);
            return;
        }
        let parsed;
        try {
            parsed = JSON.parse(raw);
        }
        catch (err) {
            this.ctx.logger.warn(`dsh-telegram-channel: bindings file is not valid JSON (${this.redact(err)}), trying backup`);
            this.loadBindingsFromBackup(path, err);
            return;
        }
        try {
            this.applyBindingsData(parsed);
        }
        catch (err) {
            // 结构异常（如顶层不是对象）同样视为损坏，走备份回退。
            this.ctx.logger.warn(`dsh-telegram-channel: bindings file is malformed (${this.redact(err)}), trying backup`);
            this.loadBindingsFromBackup(path, err);
        }
    }
    /** M5：主文件不可用时尝试 .bak。备份可解析则加载并隔离损坏文件；否则空状态启动。 */
    loadBindingsFromBackup(path, cause) {
        const bakPath = `${path}.bak`;
        let parsed;
        try {
            parsed = JSON.parse(readFileSync(bakPath, 'utf8'));
        }
        catch {
            // 备份不存在或同样损坏：warn 后以空状态启动，不动损坏文件（保留证据）。
            this.ctx.logger.warn(`dsh-telegram-channel: no usable bindings backup (${this.redact(cause)}); starting with empty state`);
            return;
        }
        try {
            this.applyBindingsData(parsed);
        }
        catch (err) {
            this.ctx.logger.warn(`dsh-telegram-channel: bindings backup is also malformed (${this.redact(err)}); starting with empty state`);
            return;
        }
        this.ctx.logger.warn(`dsh-telegram-channel: restored bindings from backup ${bakPath}`);
        // 损坏文件改名保留证据（不覆盖）；改名失败仅 warn。
        try {
            renameSync(path, `${path}.corrupt-${Date.now()}`);
        }
        catch (err) {
            this.ctx.logger.warn(`dsh-telegram-channel: failed to quarantine corrupt bindings file: ${this.redact(err)}`);
        }
    }
    /** 把解析后的持久化数据应用到内存状态（loadBindings 的主文件与 .bak 共用）。 */
    applyBindingsData(parsed) {
        const data = parsed;
        // Legacy files (pre-renderPrefs) stored the bindings flat at the top level.
        const flat = parsed;
        const bindingEntries = data.bindings ?? flat;
        let n = 0;
        for (const [chatId, b] of Object.entries(bindingEntries ?? {})) {
            if (!b || !b.sessionId)
                continue;
            // H5: a non-positive chat id can never be a real private chat; skip it
            // instead of restoring a binding that could never receive a reply.
            const resolvedChatId = b.chatId ?? Number(chatId);
            if (!Number.isFinite(resolvedChatId) || resolvedChatId <= 0)
                continue;
            this.bindings.set(String(chatId), {
                chatId: resolvedChatId,
                sessionId: String(b.sessionId),
                label: b.label ?? String(b.sessionId),
            });
            n += 1;
        }
        for (const [chatId, mode] of Object.entries(data.renderPrefs ?? {})) {
            if (mode === 'rich' || mode === 'html') {
                this.renderPrefs.set(String(chatId), mode);
            }
        }
        for (const [chatId, mode] of Object.entries(data.reasoningPrefs ?? {})) {
            if (mode === 'on')
                this.reasoningPrefs.set(String(chatId), true);
            else if (mode === 'off')
                this.reasoningPrefs.set(String(chatId), false);
        }
        for (const [chatId, mode] of Object.entries(data.historyTools ?? {})) {
            if (mode === 'on')
                this.historyToolPrefs.set(String(chatId), true);
            else if (mode === 'off')
                this.historyToolPrefs.set(String(chatId), false);
        }
        for (const [chatId, mode] of Object.entries(data.notifyPrefs ?? {})) {
            if (mode === 'all' || mode === 'errors' || mode === 'off') {
                this.notifyPrefs.set(String(chatId), mode);
            }
        }
        for (const [chatId, scope] of Object.entries(data.notifyScope ?? {})) {
            if (scope === 'every' || scope === 'bound') {
                this.notifyScope.set(String(chatId), scope);
            }
        }
        for (const chatId of data.knownChats ?? []) {
            // H5: skip non-positive chat ids (groups are not served).
            if (Number.isFinite(chatId) && chatId > 0)
                this.knownChats.add(Number(chatId));
        }
        // M5：people 加载裁剪——at 非有限按过期处理；过期丢弃；超上限按 at 最旧淘汰。
        const cutoff = Date.now() - PEOPLE_TTL_MS;
        const candidates = [];
        for (const [key, person] of Object.entries(data.people ?? {})) {
            const id = Number(person?.id ?? key);
            if (!Number.isFinite(id) || id <= 0)
                continue;
            const at = typeof person?.at === 'number' && Number.isFinite(person.at) ? person.at : Number.NaN;
            if (!Number.isFinite(at) || at < cutoff)
                continue;
            candidates.push({
                id,
                at,
                ...(typeof person?.name === 'string' && person.name.length > 0 ? { name: person.name } : {}),
                ...(typeof person?.username === 'string' && person.username.length > 0 ? { username: person.username } : {}),
            });
        }
        candidates.sort((a, b) => b.at - a.at);
        for (const person of candidates.slice(0, PEOPLE_MAX)) {
            this.people.set(person.id, person);
        }
        if (typeof data.offset === 'number' && Number.isFinite(data.offset) && data.offset > 0) {
            // Constructor-provided offset wins: a live config reload passes the
            // offset of the bridge it replaces, which is newer than the file.
            this.offset = this.offset ?? data.offset;
        }
        if (n > 0)
            this.ctx.logger.info(`dsh-telegram-channel: restored ${n} binding(s) from disk`);
    }
    /** H4: lazily drop expired nonce entries (called on every write and read). */
    pruneNoticeActions() {
        const now = Date.now();
        for (const [nonce, entry] of this.noticeActions) {
            if (entry.expiresAt <= now)
                this.noticeActions.delete(nonce);
        }
    }
    /**
     * H4: issue an opaque nonce for a notification action button. The button
     * carries only this token; owner chat, target session and kind live in the
     * table. TTL 24h; the table is capped (expired entries are pruned first,
     * then the oldest inserted entry is evicted).
     */
    issueNoticeNonce(chatId, sessionId, kind) {
        this.pruneNoticeActions();
        while (this.noticeActions.size >= NOTICE_ACTIONS_MAX) {
            const oldest = this.noticeActions.keys().next().value;
            if (oldest === undefined)
                break;
            this.noticeActions.delete(oldest);
        }
        const nonce = randomUUID().replace(/-/g, '').slice(0, 12);
        this.noticeActions.set(nonce, { chatId, sessionId, kind, expiresAt: Date.now() + NOTICE_ACTIONS_TTL_MS });
        return nonce;
    }
    turnNoticeKeyboard(sessionId, kind, chatId) {
        const rows = [];
        // H4: actionable buttons are only issued to the chat actually bound to the
        // session. Broadcast observers (/notify every) get the read-only
        // "last answer" button and nothing that could act on a session they do
        // not own. Buttons carry an opaque nonce, never the raw sessionId.
        const owns = this.ownsSession(chatId, sessionId);
        if (kind === 'error' && owns && this.lastPromptBySession.has(sessionId)) {
            rows.push([{ text: MSG.RETRY_BUTTON, callback_data: `${NOTICE_ACT_CB}${this.issueNoticeNonce(chatId, sessionId, 'retry')}` }]);
        }
        if (kind === 'max-tokens' && owns) {
            rows.push([{ text: MSG.CONTINUE_BUTTON, callback_data: `${NOTICE_ACT_CB}${this.issueNoticeNonce(chatId, sessionId, 'continue')}` }]);
        }
        rows.push([{ text: MSG.NTF_LAST_BUTTON, callback_data: LAST_CB }]);
        if (kind === 'completed' && owns) {
            rows.push([{ text: MSG.NTF_HIST_BUTTON, callback_data: `${NOTICE_ACT_CB}${this.issueNoticeNonce(chatId, sessionId, 'hist')}` }]);
        }
        return { inline_keyboard: rows };
    }
    redact(value) {
        const message = value instanceof Error ? value.message : String(value);
        return message.split(this.token).join('***');
    }
}
/** normalize 后路径长度上限（UTF-16 字符）。 */
const MAX_WORKSPACE_PATH_LENGTH = 4096;
/** NUL 与控制字符（\u0000-\u001f 及 \u007f）。 */
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
/** 独立 `..` 段：同时按 `/` 与 `\` 分段判定（前后须为分隔符或字符串边界）。 */
const DOTDOT_SEGMENT_RE = /(^|[/\\])\.\.([/\\]|$)/;
/** Windows 盘符绝对路径（`C:\` 或 `C:/`）。 */
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
/**
 * M3：/newproject 路径的语法预检（最终把关仍由宿主 workspaceRegistry 负责，符号链接、
 * 尾部空格/点、Windows 保留设备名等不在此判定）。拒绝：空、NUL/控制字符、非绝对路径、
 * `..` 段、根路径、normalize 后超长。绝对路径判定：POSIX `^/`、Windows 盘符
 * `^[A-Za-z]:[\\/]`、UNC `^\\\\`；normalize 按路径形态选 win32/posix 实现。
 */
export function validateWorkspacePathSyntax(raw) {
    const text = raw.trim();
    if (text.length === 0)
        return { ok: false, detail: '路径不能为空' };
    if (CONTROL_CHARS_RE.test(text)) {
        return { ok: false, detail: '路径不能包含 NUL 或控制字符' };
    }
    const isUnc = text.startsWith('\\\\');
    const isWindowsDrive = WINDOWS_DRIVE_RE.test(text);
    const isPosix = text.startsWith('/');
    if (!isUnc && !isWindowsDrive && !isPosix) {
        return { ok: false, detail: '路径必须是绝对路径（以 /、盘符如 C:\\ 或 \\\\ 开头）' };
    }
    if (DOTDOT_SEGMENT_RE.test(text)) {
        return { ok: false, detail: '路径不能包含 .. 目录段' };
    }
    const useWin32 = isUnc || isWindowsDrive;
    const normalized = useWin32 ? win32.normalize(text) : posix.normalize(text);
    if (isWindowsDrive) {
        if (/^[A-Za-z]:\\$/.test(normalized)) {
            return { ok: false, detail: '路径不能是盘符根目录（如 C:\\）' };
        }
    }
    else if (isUnc) {
        const parts = normalized.split('\\').filter((p) => p.length > 0);
        if (parts.length <= 2) {
            return { ok: false, detail: '路径不能是 UNC 共享根（\\\\server\\share）' };
        }
    }
    else if (normalized.replace(/\/+$/, '') === '') {
        return { ok: false, detail: '路径不能是根目录 /' };
    }
    if (normalized.length > MAX_WORKSPACE_PATH_LENGTH) {
        return { ok: false, detail: `路径过长（normalize 后上限 ${MAX_WORKSPACE_PATH_LENGTH} 字符）` };
    }
    return { ok: true };
}
/**
 * M3：目录存在性预检（statSync + isDirectory，try/catch 兜底）。只拦截明显不存在
 * 或不是目录的路径；最终把关仍由宿主 workspaceRegistry.create 负责。
 */
export function checkWorkspaceDir(p) {
    try {
        const stats = statSync(p);
        if (!stats.isDirectory())
            return { ok: false, detail: `路径存在但不是目录：${p}` };
        return { ok: true };
    }
    catch {
        return { ok: false, detail: `目录不存在或无法访问：${p}` };
    }
}
