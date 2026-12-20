// randomUUID 已随 issueNoticeNonce 迁至 notice-actions.ts（Track R 阶段 3）。
import { statSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { createUserMessage } from '@deepseek-ai/dsh-llm/message';
import { SessionId } from '@deepseek-ai/dsh-session/types';
import { isAuthorized } from './auth.js';
import { DEFAULT_PUSH_MODE } from './config.js';
import { resolveApiProxy } from './apiproxy.js';
import { catalogFromLiveAgents, resolveSessionTitle, loadCatalog, } from './catalog.js';
import { debugLog, hostService, serviceOf, } from './host-api.js';
import { boundedSet, CACHE_LIMIT } from './bounded.js';
import { isPersonFresh, loadBindingsFile, prunePeople, resolveBindingsPath, saveBindingsFile, } from './bindings-store.js';
import { DeliveryLayer, redactToken } from './render.js';
import { PollLoopRunner } from './polling.js';
import { ActivityCardBoard } from './activity-card.js';
import { MediaHandler, isImageDocument } from './media.js';
import { PickersBoard, parseTokenCallback, parseIndexPayload, WS_CB, SID_CB, BACK_WS_CB, MODEL_CB, EFFORT_CB, BACK_MODEL_CB, ARC_CB, NEW_SID_CB, NEW_WS_CB, UNARC_CB, ARCLIST_CB, BACK_SESS_CB, } from './pickers.js';
import { HistoryPages, HIST_CB, HIST_TOOLS_CB } from './history-page.js';
import { EventMirror } from './event-mirror.js';
import { NoticeActions } from './notice-actions.js';
import { QuestionsBoard } from './questions.js';
// PEOPLE_TTL_MS / PEOPLE_MAX / KnownPerson 已迁至 bindings-store.ts（Track R 阶段 1）；
// 此处 re-export 保持 tests/bindings-store.test.ts 等既有导入路径（from '../src/bridge.ts'）不变。
export { PEOPLE_MAX, PEOPLE_TTL_MS } from './bindings-store.js';
// CACHE_LIMIT / boundedSet 已迁至 bounded.ts（Track R 阶段 2）；此处 re-export
// 保持公共导出键集合不变（index.ts `export * from './bridge.js'`）。
export { CACHE_LIMIT } from './bounded.js';
// MAX_TEXT_FILE_BYTES / MAX_MEDIA_BYTES / MEDIA_GROUP_LIMIT 已迁至 media.ts
// （Track R 阶段 2）；此处 re-export 保持公共导出键集合不变。
export { MAX_TEXT_FILE_BYTES, MAX_MEDIA_BYTES, MEDIA_GROUP_LIMIT } from './media.js';
import { TelegramClient, } from './client.js';
import { MSG, LAST_CB, ASK_CB, APPROVAL_CB, RETRY_CB, CONTINUE_CB, NTF_HIST_CB, NOTICE_ACT_CB, BIND_CB_PREFIX, parseCommand } from './commands.js';
import { splitRichMarkdown } from './rich-format.js';
import { formatLastTurn, loadLastTurn } from './history.js';
import { describeAgent, displayLabel, isSubagentSession, workspaceName } from './label.js';
import { loadSessionModels } from './models.js';
import { formatStatusText, } from './status.js';
// WireContentPart 已迁至 host-api.ts（Track R 阶段 1：宿主线格式集中）。
// 媒体常量（IMAGE_MEDIA_TYPES / TEXT_FILE_EXTENSIONS / TEXT_FILE_MIME_EXACT /
// MAX_TEXT_FILE_BYTES / MAX_MEDIA_BYTES / MEDIA_GROUP_WINDOW_MS / MEDIA_GROUP_LIMIT）
// 已迁至 media.ts（Track R 阶段 2）；MAX_TEXT_FILE_BYTES / MAX_MEDIA_BYTES /
// MEDIA_GROUP_LIMIT 经文件顶部 re-export 保持公共导出键集合不变。
// ASK_REMINDER_MS 已迁至 questions.ts（Track R 阶段 3）；此处 re-export 保持
// 公共导出键集合不变（index.ts `export * from './bridge.js'`）。
export { ASK_REMINDER_MS } from './questions.js';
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
// HOST_CALL_TIMEOUT_MS 已迁至 host-api.ts（Track R 阶段 2：宿主调用超时，media/history-page 共用）。
// picker 回调前缀与 M6 token 工具（WS_CB/SID_CB/BACK_WS_CB/MODEL_CB/EFFORT_CB/
// BACK_MODEL_CB/ARC_CB/NEW_SID_CB/NEW_WS_CB/UNARC_CB/ARCLIST_CB/BACK_SESS_CB/
// MAX_BUTTONS/newPickerToken/parseTokenCallback/parseIndexPayload/TokenCallback）
// 已迁至 pickers.ts（Track R 阶段 2）；bridge 的 handleCallback 经 import 使用。
// HIST_CB / HIST_TOOLS_CB 已迁至 history-page.ts（Track R 阶段 2），经 import 使用。
// SUBAGENT_TOOLS 已迁至 event-mirror.ts（Track R 阶段 2：子代理 bookkeeping 不上手机）。
/** Cap for the learned subagent-session ids; a session list, not a log. */
const SUBAGENT_CACHE_LIMIT = 500;
/**
 * How long a finished session must stay idle before the bot announces it.
 * Turns that follow within this window are merged into one announcement.
 */
const COMPLETION_NOTICE_DELAY_MS = 60_000;
// NOTICE_ACTIONS_TTL_MS / NOTICE_ACTIONS_MAX 已迁至 notice-actions.ts（Track R 阶段 3）。
// CACHE_LIMIT / boundedSet 已迁至 bounded.ts（Track R 阶段 2）；CACHE_LIMIT 经
// 文件顶部 re-export 保持公共导出键集合不变。
// MEDIA_GROUP_LIMIT 已迁至 media.ts（Track R 阶段 2），经文件顶部 re-export。
// PEOPLE_TTL_MS / PEOPLE_MAX / bindingsSaveSeq 已迁至 bindings-store.ts（文件顶部 re-export）。
function lastContextKeyboard() {
    return {
        inline_keyboard: [[{ text: '上次对话', callback_data: LAST_CB }]],
    };
}
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// contentToText / reasoningToText 已迁至 content.ts（Track R 阶段 2：宿主消息
// 内容解析纯函数，event-mirror / history-page 共用）。
function isRichUnsupportedError(err) {
    const message = err instanceof Error ? err.message : String(err);
    return /method not found|unknown method|not found|404|bad request|can't parse|rich message/i.test(message);
}
// isNoQuestionAnswererError 已迁至 questions.ts（Track R 阶段 3：仅提问镜像使用）。
// ActivityCard 接口 / ACTIVITY_EDIT_INTERVAL_MS / ACTIVITY_MAX_BLOCKS /
// formatElapsed 已迁至 activity-card.ts（Track R 阶段 2：活动卡编排）。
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
    /** 选择器（Track R 阶段 2）：pickers/pendingModels/titleCache 所有权与选择器发送已迁至 PickersBoard。 */
    pickers;
    /** chatId → ждём путь нового проекта следующим сообщением. */
    pendingProject = new Set();
    /** chatId → какие события присылать: всё, только ошибки или ничего. */
    notifyPrefs = new Map();
    /** chatId → за какими сессиями следить: только за привязанной или за всеми. */
    notifyScope = new Map();
    // noticeActions（H4 nonce 表）已迁至 NoticeActions（Track R 阶段 3）。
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
    // completionNotices（完成通知调度）已迁至 NoticeActions（Track R 阶段 3）。
    /** 通知动作（Track R 阶段 3）：nonce 表、完成通知调度、生命周期目标已迁至 NoticeActions。 */
    notice;
    /** 活动卡编排（Track R 阶段 2）：activityCards Map 所有权与三模式发送编排已迁至 ActivityCardBoard。 */
    activity;
    // chunkShapes 已迁至 EventMirror（Track R 阶段 2：事件镜像内部状态）。
    /** How progress and the final answer reach the chat. */
    pushMode;
    /** Turn counters per session, used to tell "finished" from "kept working". */
    turnCounters = new Map();
    /** Idle window before a finished session is announced. */
    completionNoticeDelayMs;
    // reasoningBuffers 已迁至 EventMirror（Track R 阶段 2：推理缓冲内部状态）。
    /** 历史页（Track R 阶段 2）：historyCursors 所有权、M6 token 与历史页发送已迁至 HistoryPages。 */
    history;
    /** 事件镜像（Track R 阶段 2）：onSessionEvent 归一化与生命周期/工具/推理镜像已迁至 EventMirror；turnCounters/busySessions/lastTodos 显式注入。 */
    eventMirror;
    // pendingModels 已迁至 PickersBoard（Track R 阶段 2）。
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
    /** 轮询循环运行器（Track R 阶段 1）：pollLoop/interruptibleDelay/Sleep 已迁至 polling.ts。 */
    pollRunner;
    disposeSessionListener;
    disposeQuestionHook;
    // ── Stability & interactivity additions ──
    /** sessionIds mid-turn (busy feedback, /stop state) */
    busySessions = new Set();
    /** chatId → typing heartbeat interval handle */
    heartbeats = new Map();
    /** 发送层收敛（Track R 阶段 1）：noticeQueue 等发送状态已迁入 DeliveryLayer。 */
    delivery;
    /** 提问镜像（Track R 阶段 3）：pendingAsks 所有权、双路径竞速与 H4 广播收敛已迁至 QuestionsBoard。 */
    questions;
    pendingApprovalsTG = new Map();
    disposeApprovalHook;
    // thinkingSessions / callNames 已迁至 EventMirror（Track R 阶段 2：事件镜像内部状态）。
    /** sessionId → latest todo snapshot (/mission) */
    lastTodos = new Map();
    /** sessionId → in-flight manual compaction (dedup /compact) */
    compacting = new Set();
    /** sessionId → compaction abort controller (cancelled on bridge stop) */
    compactAborts = new Map();
    /** 媒体处理（Track R 阶段 2）：mediaGroups 状态与下载/投递逻辑已迁至 MediaHandler。 */
    media;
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
        // 发送层收敛（Track R 阶段 1）：client / sleep / 长度上限 / 脱敏 / logger 注入 DeliveryLayer。
        this.delivery = new DeliveryLayer({
            client: this.client,
            sleep: this.sleep,
            maxMessageLength: this.maxMessageLength,
            redact: (value) => this.redact(value),
            logger: this.ctx.logger,
        });
        // 活动卡收敛（Track R 阶段 2）：activityCards Map 与 pushMode 三模式发送编排
        // （去抖/消息顺序/去重）迁入 ActivityCardBoard；client / pushMode / logger /
        // redact 显式注入，行为不变。
        this.activity = new ActivityCardBoard({
            client: this.client,
            pushMode: this.pushMode,
            warn: (message) => { this.ctx.logger.warn(message); },
            redact: (value) => this.redact(value),
        });
        // 媒体层收敛（Track R 阶段 2）：mediaGroups 状态、文本/图片文档识别、下载
        // 预检（M2）、相册去抖（B6 上限+timer 清理）与宿主 prompt RPC 投递迁入
        // MediaHandler；绑定读取 / ensureLiveAgent / busy 判定 / enqueueNotice /
        // followupBound 显式注入，行为不变。
        this.media = new MediaHandler({
            client: this.client,
            ctx: this.ctx,
            bindingFor: (chatId) => this.bindings.get(String(chatId)),
            onBindingStale: (chatId) => { this.bindings.delete(String(chatId)); },
            ensureLiveAgent: (sessionId) => this.ensureLiveAgent(sessionId),
            isBusy: (sessionId, agent) => this.busySessions.has(sessionId)
                || Boolean(agent?.phase?.kind
                    && agent?.phase?.kind !== 'idle'),
            deliverBoundText: (chatId, text) => this.followupBound(chatId, text),
            enqueueNotice: (chatId, text) => this.enqueueNotice(chatId, text),
            redact: (value) => this.redact(value),
            logError: (message) => { this.ctx.logger.error(message); },
        });
        // 选择器收敛（Track R 阶段 2）：pickers/pendingModels/titleCache 所有权、M6
        // token 生命周期与六类选择器的按钮构建/发送迁入 PickersBoard；client / ctx /
        // resolveCatalog / bindingFor / ensureLiveAgent / projectLabel 显式注入，
        // 回调的分发与带宿主副作用的动作（绑定/归档/恢复/建会话）仍留在 bridge。
        this.pickers = new PickersBoard({
            client: this.client,
            ctx: this.ctx,
            resolveCatalog: () => this.resolveCatalog(),
            projectLabel: (sessionId, cwd) => this.projectLabel(sessionId, cwd),
            bindingFor: (chatId) => this.bindings.get(String(chatId)),
            onBindingStale: (chatId) => { this.bindings.delete(String(chatId)); },
            ensureLiveAgent: (sessionId) => this.ensureLiveAgent(sessionId),
            warn: (message) => { this.ctx.logger.warn(message); },
            redact: (value) => this.redact(value),
        });
        // 历史页收敛（Track R 阶段 2）：historyCursors 所有权、M6 token（B5a hist/ht）
        // 与历史页发送/读取迁入 HistoryPages；H4 入口归属校验经 ownsSession 回调注入，
        // showHistoryTools/showReasoning/sendHtml 显式注入，行为不变。
        this.history = new HistoryPages({
            client: this.client,
            ctx: this.ctx,
            ownsSession: (chatId, sessionId) => this.ownsSession(chatId, sessionId),
            showHistoryTools: (chatId) => this.showHistoryTools(chatId),
            showReasoning: (chatId) => this.showReasoning(chatId),
            sendHtml: (chatId, html) => this.sendHtml(chatId, html),
            redact: (value) => this.redact(value),
            warn: (message) => { this.ctx.logger.warn(message); },
        });
        // 通知动作收敛（Track R 阶段 3）：H4 nonce 表、完成通知调度、生命周期目标
        // 计算迁入 NoticeActions；noticeActions/completionNotices 两张表所有权随迁，
        // bindings/knownChats/notifyPrefs/notifyScope/turnCounters/lastPromptBySession
        // 以 bridge 拥有的引用显式注入。行为不变。
        this.notice = new NoticeActions({
            bindings: this.bindings,
            knownChats: this.knownChats,
            notifyPrefs: this.notifyPrefs,
            notifyScope: this.notifyScope,
            turnCounters: this.turnCounters,
            lastPromptBySession: this.lastPromptBySession,
            completionNoticeDelayMs: this.completionNoticeDelayMs,
            isSubagentSession: (sessionId) => this.isSubagentSessionId(sessionId),
            enqueueNotice: (chatId, text, keyboard) => this.enqueueNotice(chatId, text, keyboard),
        });
        // 事件镜像收敛（Track R 阶段 2）：onSessionEvent 归一化与生命周期/工具/推理
        // 镜像迁入 EventMirror；reasoningBuffers/thinkingSessions/callNames/chunkShapes
        // 状态随迁；turnCounters/busySessions/lastTodos 以 bridge 拥有的引用显式注入；
        // 通知触发经 NoticeActions 注入（Track R 阶段 3）。行为不变。
        this.eventMirror = new EventMirror({
            pushMode: this.pushMode,
            activity: this.activity,
            turnCounters: this.turnCounters,
            busySessions: this.busySessions,
            lastTodos: this.lastTodos,
            isStopped: () => this.stopped,
            isSubagentSession: (sessionId, session) => this.isSubagentSessionId(sessionId, session),
            targetsFor: (sessionId) => [...this.bindings.values()].filter((b) => b.sessionId === sessionId),
            lifecycleTargetsFor: (sessionId) => this.notice.lifecycleTargets(sessionId),
            startTypingHeartbeat: (chatId) => this.startTypingHeartbeat(chatId),
            stopTypingHeartbeat: (chatId) => this.stopTypingHeartbeat(chatId),
            showReasoning: (chatId) => this.showReasoning(chatId),
            notificationMode: (chatId) => this.notificationMode(chatId),
            scheduleCompletionNotice: (sessionId, chatId, label, startsAtSchedule) => this.notice.scheduleCompletionNotice(sessionId, chatId, label, startsAtSchedule),
            turnNoticeKeyboard: (sessionId, kind, chatId) => this.notice.turnNoticeKeyboard(sessionId, kind, chatId),
            sessionLabelFor: (sessionId) => this.sessionLabelFor(sessionId),
            catalogHasSession: (sessionId) => Boolean(this.lastCatalog?.sessionsById.has(sessionId)),
            prefetchCatalog: () => this.prefetchCatalog(),
            enqueueNotice: (chatId, text, keyboard) => this.enqueueNotice(chatId, text, keyboard),
            deliver: (chatId, markdown) => this.deliver(chatId, markdown),
            sendHtml: (chatId, html) => this.sendHtml(chatId, html),
        });
        // 提问镜像收敛（Track R 阶段 3）：ask_user_question 镜像、双路径竞速、
        // pendingAsks 所有权与 H4 广播收敛迁入 QuestionsBoard；isSubagentSessionId /
        // boundChatsFor / notificationMode / sessionLabel / enqueueNotice 经回调注入。
        // 行为不变（abort 监听器生命周期的修复在后续单独 commit）。
        this.questions = new QuestionsBoard({
            client: this.client,
            isSubagentSession: (sessionId, session) => this.isSubagentSessionId(sessionId, session),
            boundChatsFor: (sessionId) => this.boundChatsFor(sessionId),
            notificationMode: (chatId) => this.notificationMode(chatId),
            sessionLabel: (sessionId) => this.sessionLabel(sessionId),
            enqueueNotice: (chatId, text) => this.enqueueNotice(chatId, text),
            warn: (message) => { this.ctx.logger.warn(message); },
            redact: (value) => this.redact(value),
        });
        // 轮询循环收敛（Track R 阶段 1）：offset/polling/processUpdate/日志/sleep 注入 PollLoopRunner。
        // offset 所有权显式化——runner 经 getOffset/setOffset 回调读写 this.offset，
        // currentOffset 交接语义、H2 毒丸与 B2 stopped/超时行为由这些回调原样保留。
        this.pollRunner = new PollLoopRunner({
            client: this.client,
            getOffset: () => this.offset,
            setOffset: (offset) => { this.offset = offset; },
            shouldRun: () => this.polling,
            processUpdate: (update) => this.processUpdate(update),
            onPoison: (err, update) => {
                this.ctx.logger.error(`dsh-telegram-channel: update ${update.update_id} failed: ${this.redact(err)}`);
            },
            onError: (err) => {
                this.ctx.logger.error(this.redact(err));
            },
            sleep: this.sleep,
        });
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
            void this.eventMirror.handle(session, event).catch((err) => {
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
        this.disposeQuestionHook = this.ctx.on('user-questions/request', (request, next) => this.questions.handleRequest(request, next));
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
        // 完成通知 timer 与 H4 nonce 表清理委托 NoticeActions（Track R 阶段 3）。
        this.notice.clearNotices();
        this.disposeQuestionHook?.();
        this.disposeQuestionHook = undefined;
        // Never dispose host agents — only clear remote bindings.
        this.bindings.clear();
        this.renderPrefs.clear();
        this.reasoningPrefs.clear();
        this.historyToolPrefs.clear();
        this.pickers.clear();
        this.stopAllHeartbeats();
        this.busySessions.clear();
        this.delivery.clearNotices();
        this.questions.clear();
        this.pendingApprovalsTG.clear();
        // H4 nonce 表清理已并入 this.notice.clearNotices()（Track R 阶段 3）。
        // thinkingSessions / callNames 清理委托 EventMirror（Track R 阶段 2）。
        this.eventMirror.clearEventMirrors();
        this.lastTodos.clear();
        for (const controller of this.compactAborts.values())
            controller.abort();
        this.compactAborts.clear();
        this.compacting.clear();
        this.media.clear();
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
        if (message.document && !isImageDocument(message.document)) {
            await this.media.handleTextDocument(chatId, message);
            return;
        }
        // Media messages: photos / image documents (optionally with a caption) are
        // admitted into the bound session; other media get an explicit notice.
        // A caption is treated as accompanying text — never parsed as a command.
        const mediaParts = await this.media.collectMediaParts(chatId, message);
        if (mediaParts !== undefined) {
            if (mediaParts.length > 0) {
                if (message.media_group_id)
                    this.media.accumulateMediaGroup(chatId, message.media_group_id, mediaParts);
                else
                    await this.media.sendImageFollowup(chatId, mediaParts);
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
                await this.pickers.sendWorkspacePicker(chatId);
                return;
            case 'last':
                await this.sendLastTurn(chatId);
                return;
            case 'model':
                await this.pickers.sendModelPicker(chatId);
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
                this.pickers.deletePicker(chatId);
                this.questions.dropForChat(chatId);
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
                await this.pickers.sendWorkspacePicker(chatId);
                return;
            case 'archived':
                await this.pickers.sendArchivedPicker(chatId);
                return;
            case 'history':
                await this.handleHistoryCommand(chatId, parsed.arg);
                return;
            case 'retry':
                await this.retryLastPrompt(chatId);
                return;
            case 'find':
                await this.pickers.sendFindResults(chatId, parsed.arg);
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
                // 提问通道关闭委托 QuestionsBoard（Track R 阶段 3）。
                if (this.questions.cancelForChat(chatId))
                    cancelled = true;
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
                // 待答提问消费文本委托 QuestionsBoard（Track R 阶段 3）。
                if (await this.questions.consumeText(chatId, parsed.text))
                    return;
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
        const picker = this.pickers.get(chatId);
        if (data.startsWith(ASK_CB)) {
            // 提问回调处理委托 QuestionsBoard（Track R 阶段 3）。
            await this.questions.handleCallback(chatId, cq.id, data);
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
            // H4：查表（先清过期）委托 NoticeActions（Track R 阶段 3）。
            const entry = this.notice.resolveNonce(nonce);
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
                await this.history.sendPage(chatId, entry.sessionId);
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
            await this.history.sendPage(chatId, sessionId);
            return;
        }
        if (data === LAST_CB) {
            await this.client.answerCallbackQuery(cq.id);
            await this.sendLastTurn(chatId);
            return;
        }
        if (data === BACK_WS_CB) {
            await this.client.answerCallbackQuery(cq.id);
            await this.pickers.sendWorkspacePicker(chatId, picker?.catalog);
            return;
        }
        if (data === BACK_MODEL_CB) {
            await this.client.answerCallbackQuery(cq.id);
            await this.pickers.sendModelPicker(chatId);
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
            await this.pickers.sendSessionPicker(chatId, index);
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
            const cursor = this.history.getCursor(chatId);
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
            await this.history.sendPage(chatId, cursor.sessionId, cursor.prevBeforeSeq);
            return;
        }
        if (data.startsWith(HIST_CB)) {
            // M6：hist:<token>:<beforeSeq>——token 必须命中 historyCursors 的当前页。
            const parsed = parseTokenCallback(data, HIST_CB);
            const beforeSeq = parsed ? parseIndexPayload(parsed.payload) : undefined;
            const cursor = this.history.getCursor(chatId);
            if (!parsed || beforeSeq === undefined || cursor?.token !== parsed.token) {
                await this.answerStale(chatId, cq.id);
                return;
            }
            await this.client.answerCallbackQuery(cq.id);
            await this.history.sendPage(chatId, cursor.sessionId, beforeSeq);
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
                await this.pickers.sendArchivedPicker(chatId);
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
            await this.pickers.sendArchivedInWorkspace(chatId, index);
            return;
        }
        if (data === BACK_SESS_CB) {
            const index = picker?.workspaceIndex ?? 0;
            await this.client.answerCallbackQuery(cq.id);
            await this.pickers.sendSessionPicker(chatId, index);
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
                await this.pickers.sendSessionPicker(chatId, wsIndex ?? 0);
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
                await this.pickers.applyModel(chatId, cq.id, { ...option, efforts }, efforts[0].id);
                return;
            }
            if (efforts.length > 1) {
                const pending = { ...option, efforts };
                // M6：pendingModel 写入 PickersBoard（pendingModels Map + 当前 picker 快照）。
                this.pickers.setPendingModel(chatId, pending);
                await this.client.answerCallbackQuery(cq.id);
                await this.pickers.sendEffortPicker(chatId, pending);
                return;
            }
            await this.pickers.applyModel(chatId, cq.id, option);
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
            await this.pickers.applyModel(chatId, cq.id, pending, effort.id);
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
    // setPicker / invalidatePicker（M6 token 语义）已迁至 PickersBoard
    // （Track R 阶段 2）；bridge 不再直接写 picker 快照。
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
    // notifyScopeFor 已迁至 NoticeActions（Track R 阶段 3）。
    /**
     * H4: does this chat actually own (is bound to) this session? The single
     * ownership predicate every notification action is checked against —
     * callback buttons, entry-point guards and the nonce table alike.
     */
    ownsSession(chatId, sessionId) {
        return this.bindings.get(String(chatId))?.sessionId === sessionId;
    }
    // cancelCompletionNotice / scheduleCompletionNotice（完成通知调度）已迁至
    // NoticeActions（Track R 阶段 3）。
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
    // lifecycleTargets（生命周期目标计算）已迁至 NoticeActions（Track R 阶段 3）。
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
    // 选择器发送（sendWorkspacePicker/sessionButtonText/ensureSessionNames/
    // sendSessionPicker/sendArchivedInWorkspace）已迁至 PickersBoard
    // （Track R 阶段 2）；bridge 经 this.pickers 调用，回调动作（bindSession 等）保留。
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
        this.questions.dropIfStaleForChat(chatId, String(agent.id));
        this.saveBindings();
        await this.client.answerCallbackQuery(callbackId, '已绑定');
        await this.client.sendMessage(chatId, MSG.BOUND(label), undefined, lastContextKeyboard());
        // Show where we left off: the last page of the conversation.
        await this.history.sendPage(chatId, String(agent.id));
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
    // 模型/推理深度选择器（sendModelPicker/sendEffortPicker/applyModel）已迁至
    // PickersBoard（Track R 阶段 2）；bridge 的 handleCallback 经 this.pickers 调用。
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
        const registry = serviceOf(this.ctx, 'sessionProjections');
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
    // serviceOf 已迁至 host-api.ts（Track R 阶段 1：统一宿主服务解析）；调用点改为导入的模块函数。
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
        const commands = serviceOf(this.ctx, 'commands');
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
    // 媒体识别与文档/图片处理（isImageDocument/isTextDocument/handleTextDocument/
    // collectMediaParts/downloadImagePart/accumulateMediaGroup/sendImageFollowup）
    // 已迁至 media.ts（Track R 阶段 2）；bridge 经 this.media（MediaHandler）调用。
    pollLoop() {
        // 实现已迁至 polling.ts（PollLoopRunner.run）；offset 经 getOffset/setOffset 回调显式交接，
        // H2 毒丸与 B2 stopped/超时行为由 bridge 注入的回调原样保留。
        return this.pollRunner.run(this.pollAbort?.signal);
    }
    // onSessionEvent（事件归一化与生命周期/工具/推理镜像）已迁至 event-mirror.ts
    // 的 EventMirror.handle（Track R 阶段 2）；bridge 经 this.eventMirror 调用，
    // turnCounters/busySessions/lastTodos 显式注入，通知触发经回调注入。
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
        // M7：先渲染后切分——实现已迁至 render.ts（DeliveryLayer.deliverHtml）。
        await this.delivery.deliverHtml(chatId, markdown);
    }
    // ── Stability & interactivity helpers ──
    /** Retry an outbound call with capped linear backoff（实现已迁至 render.ts）。 */
    async withRetry(fn, tries = 3) {
        return this.delivery.withRetry(fn, tries);
    }
    /**
     * Send a notice; a leading `> ` keeps the quote look via a plain-text `> `
     * prefix. NB: NOT `<blockquote>` HTML — older Telegram clients cannot render
     * the blockquote entity at all and show the whole message as “not supported”.
     * Falls back to plain text when the send fails — a notice is never lost.
     * （实现已迁至 render.ts。）
     */
    async deliverNotice(chatId, text, keyboard) {
        await this.delivery.deliverNotice(chatId, text, keyboard);
    }
    /** Serialized per-chat notice chain — bursts can't race into Telegram 429s.（实现已迁至 render.ts。） */
    enqueueNotice(chatId, text, keyboard) {
        return this.delivery.enqueueNotice(chatId, text, keyboard);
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
    // ask_user_question 镜像（onUserQuestionRequest/registerTgAsk/offerAskChat/askKeyboard/
    // formatAskQuestion/settleGuiSide/discardTgAsk/markAskAnswered/refreshAskKeyboard/
    // clearAskKeyboards/armAskReminder/clearAskReminder/maybeResolveAsk/handleAskCallback/
    // handleAskCustomText/handleTgAnswer 与 pendingAsks Map）已迁至 questions.ts 的
    // QuestionsBoard（Track R 阶段 3）；bridge 经 this.questions 调用，行为不变。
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
        await this.history.sendPage(chatId, binding.sessionId, Number.isFinite(raw) && raw > 0 ? raw : undefined);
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
    // /find 选择器（handleFindCommand）已迁至 PickersBoard.sendFindResults
    // （Track R 阶段 2）；processUpdate 的 'find' 分支经 this.pickers 调用。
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
        this.questions.dropIfStaleForChat(chatId, String(newId));
        const label = target.workspaceId !== undefined
            ? (this.pickers.get(chatId)?.workspaces.find((w) => w.id === target.workspaceId)?.title ?? '新会话')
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
            this.pickers.deletePicker(chatId);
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
            this.questions.dropForChat(chatId);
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
        const scope = this.notice.notifyScopeFor(chatId) === 'every' ? '所有会话' : '仅已绑定会话';
        await this.client.sendMessage(chatId, `${MSG.NOTIFY_STATE(current)}\n范围：${scope}。\n切换：/notify every | bound`);
    }
    notificationMode(chatId) {
        return this.notifyPrefs.get(String(chatId)) ?? 'all';
    }
    // describeTurnError 已迁至 event-mirror.ts（Track R 阶段 2：仅 onSessionEvent 使用）。
    // ruCount（俄语复数文案辅助）已迁至 pickers.ts（Track R 阶段 2）。
    // ── вывод: HTML, спойлеры, архив, история ──
    /** Send pre-built HTML; if Telegram rejects the markup, fall back to plain. */
    // 活动卡编排（activityFor/startActivity/renderActivityBody/scheduleActivity/
    // flushActivity/setActivityStatus/addActivityBlock/updateActivityTool/
    // clearActivity/disposeCard 与 activityCards Map）已迁至 activity-card.ts
    // （Track R 阶段 2）；bridge 经 this.activity（ActivityCardBoard）调用，行为不变。
    async sendHtml(chatId, html, keyboard) {
        // 实现已迁至 render.ts（DeliveryLayer.sendHtml）。
        await this.delivery.sendHtml(chatId, html, keyboard);
    }
    // spoilerBlock 方法已删除：实现一直在 render.ts，onSessionEvent/flushReasoning/
    // renderHistoryPage 迁出后 bridge 不再有调用点，各拆分模块直接 import render.ts。
    /** Whether this chat wants the model's reasoning as a spoiler (default: yes). */
    showReasoning(chatId) {
        return this.reasoningPrefs.get(String(chatId)) !== false;
    }
    // flushReasoning（推理缓冲兜底刷新）已迁至 EventMirror（Track R 阶段 2）。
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
    // 归档选择器（sendArchivedPicker）已迁至 PickersBoard（Track R 阶段 2）；
    // processUpdate 的 'archived' 分支与 UNARC_CB 恢复后的重绘经 this.pickers 调用。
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
    // 历史页读取（fetchHistoryPage/sessionLogCursor/renderHistoryPage/sendHistoryPage/
    // historyKeyboard）已迁至 history-page.ts 的 HistoryPages（Track R 阶段 2）；
    // bridge 经 this.history 调用，H4 归属校验经 ownsSession 回调注入。
    /** Whether this chat wants tool calls in /history (default: yes). */
    showHistoryTools(chatId) {
        return this.historyToolPrefs.get(String(chatId)) !== false;
    }
    /** 持久化状态视图：把 bridge 各字段聚合为 bindings-store 的容器（offset 用回调显式交接）。 */
    persistView() {
        return {
            bindings: this.bindings,
            renderPrefs: this.renderPrefs,
            reasoningPrefs: this.reasoningPrefs,
            historyToolPrefs: this.historyToolPrefs,
            notifyPrefs: this.notifyPrefs,
            notifyScope: this.notifyScope,
            knownChats: this.knownChats,
            people: this.people,
            getOffset: () => this.offset,
            setOffset: (offset) => { this.offset = offset; },
        };
    }
    /** 日志 + 脱敏缝隙：bindings-store 通过它输出已脱敏的诊断。 */
    storeLog() {
        return {
            info: (message) => { this.ctx.logger.info(message); },
            warn: (message) => { this.ctx.logger.warn(message); },
            redact: (value) => this.redact(value),
        };
    }
    bindingsPath() {
        return resolveBindingsPath();
    }
    /**
     * M5：持久化绑定与联系人状态——原子写、.bak 备份、0600、people 裁剪全部在
     * bindings-store。bridge 仅保留 stopped 守卫：stop() 之后的 saveBindings() 不落盘。
     */
    saveBindings() {
        if (this.stopped)
            return;
        saveBindingsFile(this.bindingsPath(), this.persistView(), this.storeLog());
    }
    /** M5：联系人是否在 TTL 内（委托 bindings-store）。 */
    isPersonFresh(person) {
        return isPersonFresh(person);
    }
    /** M5：写入后裁剪 people（委托 bindings-store）。 */
    prunePeople() {
        prunePeople(this.persistView());
    }
    /**
     * M5：加载持久化状态——ENOENT 静默、.bak 恢复、损坏文件隔离全部在 bindings-store。
     */
    loadBindings() {
        loadBindingsFile(this.bindingsPath(), this.persistView(), this.storeLog());
    }
    // pruneNoticeActions / issueNoticeNonce / turnNoticeKeyboard（H4 nonce 表与
    // 通知键盘）已迁至 NoticeActions（Track R 阶段 3）。
    redact(value) {
        // 脱敏实现已迁至 render.ts（redactToken）；bridge 注入 token。
        return redactToken(value, this.token);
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
