import type { Context } from '@deepseek-ai/cordis';
import type { TelegramUserEntry } from './config.js';
import { type PushMode } from './config.js';
import { type TelegramClientLike, type TelegramUpdate } from './client.js';
export interface TelegramBridgeOptions {
    token: string;
    allowedUserIds: number[];
    allowAllUsers: boolean;
    /** GUI-managed allowlist; `allowedUserIds` already carries the effective ids. */
    users?: TelegramUserEntry[];
    client?: TelegramClientLike;
    sleep?: (ms: number) => Promise<void>;
    maxMessageLength?: number;
    pollingTimeoutSec?: number;
    rendering?: 'rich' | 'html';
    /** Bot API base URL (Cloudflare proxy or the official endpoint). */
    baseUrl?: string;
    /** How much of the agent's work the card shows. */
    pushMode?: PushMode;
    /**
     * How long a finished session must stay idle before the bot announces it.
     * Tests set this to 0; production uses the default.
     */
    completionNoticeDelayMs?: number;
    /** `getUpdates` offset carried over from the previous bridge instance. */
    offset?: number;
    /**
     * Upper bound (ms) on how long stop() waits for the polling loop before
     * giving up and continuing the shutdown. A test seam — not a Config field.
     */
    stopTimeoutMs?: number;
}
/** One person the bot has seen in an update (kept for the Web settings page). */
export interface KnownPerson {
    id: number;
    name?: string;
    username?: string;
    /** Unix ms of the last update from this person. */
    at: number;
}
/** Bot identity reported by `getMe`, cached for the Web settings page. */
export interface BotIdentity {
    id: number;
    username?: string;
    name?: string;
}
/** Cap on a document we inline into a prompt (a phone should not paste a book). */
export declare const MAX_TEXT_FILE_BYTES: number;
/** Cap on image media (photos / image documents) — mirrors the client download cap. */
export declare const MAX_MEDIA_BYTES: number;
/** One-shot reminder if a mirrored question is still unanswered after 5 minutes. */
export declare const ASK_REMINDER_MS: number;
/**
 * B6：会话/聊天级内存缓存的统一上限（titleCache、chatLookupFailed、
 * historyCursors、pendingModels、thinkingSessions、callNames、lastTodos、
 * lastPromptBySession 等）。正常负载远小于此值；超限按插入序淘汰最旧。
 * 淘汰只影响未被正常清理的陈旧条目（重读即恢复），不改变正常语义。
 * 导出供测试直接引用，避免测试硬编码阈值。
 */
export declare const CACHE_LIMIT = 500;
/** B6：相册累积（mediaGroups）兜底上限；正常流程 timer 触发即清。 */
export declare const MEDIA_GROUP_LIMIT = 100;
/**
 * M5：联系人（people）保留策略。超过 30 天没再出现的联系人视为过期，加载、
 * 写入、响应与序列化都不再保留；总量超过上限时按 at 最旧淘汰。导出供
 * tests/bindings-store.test.ts 直接引用，避免测试硬编码阈值。
 */
export declare const PEOPLE_TTL_MS: number;
export declare const PEOPLE_MAX = 200;
export declare class TelegramBridge {
    private readonly ctx;
    private readonly token;
    private readonly allowedUserIds;
    private readonly allowAllUsers;
    /** Normalized GUI-managed allowlist (may be empty on legacy configs). */
    private readonly users;
    private readonly client;
    private readonly sleep;
    private readonly maxMessageLength;
    /** Global rendering mode: follows config; flipped to 'html' permanently when the
     *  Rich Message API itself is unavailable (a server-wide fact, not per-chat). */
    private renderingMode;
    /** Per-chat rendering override (persisted): rich messages need a recent Telegram
     *  client — old ones (e.g. 10.x) cannot render them and show “unsupported”. */
    private readonly renderPrefs;
    /** chatId → присылать рассуждения спойлером (по умолчанию да; persisted). */
    private readonly reasoningPrefs;
    /** chatId → показывать вызовы инструментов в /history (по умолчанию да; persisted). */
    private readonly historyToolPrefs;
    private readonly bindings;
    private readonly pickers;
    /** Session names fetched from host projections, keyed by id and updatedAt. */
    private readonly titleCache;
    /** chatId → ждём путь нового проекта следующим сообщением. */
    private readonly pendingProject;
    /** chatId → какие события присылать: всё, только ошибки или ничего. */
    private readonly notifyPrefs;
    /** chatId → за какими сессиями следить: только за привязанной или за всеми. */
    private readonly notifyScope;
    /**
     * H4：nonce → 通知按钮承诺的动作。按钮只携带不透明 nonce，归属（chatId）、
     * 目标会话（sessionId）与动作类型（kind）都记在这里；点击时查表校验归属与
     * 有效期。重启/热重载后表清空，旧 nonce 必然查表失败。
     */
    private readonly noticeActions;
    /** Чаты, которые вообще писали боту: им можно присылать уведомления. */
    private readonly knownChats;
    /** People seen in updates: filled for the Web settings page (names, usernames). */
    private readonly people;
    /** Bot identity from `getMe`; refreshed on start and on demand. */
    private botInfo?;
    /** Why `getMe` failed (bad token, offline) — surfaced in the Web settings. */
    private botError?;
    /** When `botInfo`/`botError` was last written (ms). */
    private botCheckedAt;
    /** id → ms of a failed `getChat`, so a settings page refresh cannot hammer the API. */
    private readonly chatLookupFailed;
    /** Последний загруженный каталог — источник имён сессий для уведомлений. */
    private lastCatalog?;
    /**
     * Session ids the bridge has learned are a subagent's own log. `session.header.origin`
     * answers this synchronously for a live session; the catalog's `origin` is the
     * fallback for an id seen only on disk. Remembered so one look suffices.
     */
    private readonly subagentSessions;
    /** Session ids already inspected for a subagent marker (diagnostics only). */
    private readonly probedOrigins;
    /**
     * Pending "session completed" announcements, per session. A session that
     * keeps working produces one turn/end per turn, and announcing each of them
     * floods the chat; the announcement waits until the session stays idle.
     */
    private readonly completionNotices;
    /** The live card per chat: one message the agent's work updates in place. */
    private readonly activityCards;
    /** Sampled `assistant/chunk` shapes, for diagnosing the host's stream format. */
    private readonly chunkShapes;
    /** How progress and the final answer reach the chat. */
    private readonly pushMode;
    /** Turn counters per session, used to tell "finished" from "kept working". */
    private readonly turnCounters;
    /** Idle window before a finished session is announced. */
    private readonly completionNoticeDelayMs;
    /** sessionId → накопленные рассуждения текущего шага (уходят спойлером). */
    private readonly reasoningBuffers;
    /** chatId → курсор для листания истории (beforeSeq) и признак «есть ещё». */
    private readonly historyCursors;
    /** chatId → model awaiting reasoning-effort pick (kept outside picker so list refreshes won't drop it). */
    private readonly pendingModels;
    private polling;
    /** M1: flipped by stop(); entries guarded by this stop side effects and disk writes. */
    private stopped;
    /** Memoized stop sequence — repeated or concurrent stop() calls share it. */
    private stopPromise;
    /** Bounded wait for the poll loop in stop(); a test seam, not a Config field. */
    private readonly stopTimeoutMs;
    private offset;
    private pollPromise;
    private pollAbort;
    private disposeSessionListener;
    private disposeQuestionHook;
    /** sessionIds mid-turn (busy feedback, /stop state) */
    private readonly busySessions;
    /** chatId → typing heartbeat interval handle */
    private readonly heartbeats;
    /** chatId → serialized notice chain (prevents 429 storms) */
    private readonly noticeQueue;
    private readonly pendingAsks;
    private readonly pendingApprovalsTG;
    private disposeApprovalHook;
    /** sessionId → thinking indicator state (one notice per reasoning phase) */
    private readonly thinkingSessions;
    /** callId → tool name (tool/result failure notices) */
    private readonly callNames;
    /** sessionId → latest todo snapshot (/mission) */
    private readonly lastTodos;
    /** sessionId → in-flight manual compaction (dedup /compact) */
    private readonly compacting;
    /** sessionId → compaction abort controller (cancelled on bridge stop) */
    private readonly compactAborts;
    /** Album accumulation: chatId:media_group_id → parts buffered into one prompt. */
    private readonly mediaGroups;
    /** sessionId → last text prompt sent from Telegram (for /retry and the 🔁 button). */
    private readonly lastPromptBySession;
    constructor(ctx: Context, options: TelegramBridgeOptions);
    /** Effective rendering mode for a chat: per-chat override, else the global mode. */
    private modeFor;
    start(): void;
    /**
     * Idempotent and concurrency-safe: repeated or parallel calls share one stop
     * sequence. See runStop() for the M1/M2 ordering.
     */
    stop(): Promise<void>;
    /**
     * M1 ordering — first flip the stopped flag and abort the poll, then wait for
     * the poll loop with a bound, and only then clear in-memory state. That way an
     * in-flight processUpdate resuming after stop() is blocked at its saveBindings()
     * entry guard instead of writing a half-cleared state over the persisted file.
     * M2 — the wait is bounded, so a wedged getUpdates can never pin shutdown.
     */
    private runStop;
    /** Last confirmed `getUpdates` offset — carried into the next bridge instance. */
    get currentOffset(): number | undefined;
    /** Whether the long-poll loop is running (the Web settings page shows this). */
    get running(): boolean;
    /**
     * Ask Telegram who this token belongs to and cache the answer.
     * A rejected token is a normal outcome here — it is reported, not thrown, so
     * the settings page can say “Telegram did not accept this token”.
     * @param force - bypass the cache (the settings page's Refresh button).
     */
    refreshBotInfo(force?: boolean): Promise<void>;
    /** The cached bot identity / error, refreshing once when nothing is cached yet. */
    selectedBot(): Promise<{
        bot?: BotIdentity;
        error?: string;
        checkedAt: number;
    }>;
    /**
     * Everything the Web settings page shows about the running bot: identity,
     * the allowlist as configured, and the people the bot has actually seen.
     * The token itself never crosses this boundary.
     */
    describeSettings(): Promise<{
        running: boolean;
        tokenSet: boolean;
        bot?: BotIdentity;
        error?: string;
        allowAllUsers: boolean;
        users: Array<TelegramUserEntry & {
            name?: string;
            username?: string;
            bound: boolean;
        }>;
        people: KnownPerson[];
        bindings: Array<{
            chatId: number;
            sessionId: string;
            label: string;
        }>;
    }>;
    /**
     * Resolve one person the owner typed: a numeric id or an `@username`.
     * `getChat` is the only Bot API call that finds a user by handle, and it only
     * answers for users the bot has interacted with.
     * @param query - `@name`, `name`, or a numeric Telegram user id.
     */
    resolvePerson(query: string): Promise<{
        id: number;
        name?: string;
        username?: string;
    }>;
    /** Configured people, with the legacy flat list presented as entries of its own. */
    private effectiveEntries;
    /** Record the person behind an update (name and @username for the settings page). */
    private rememberPerson;
    processUpdate(update: TelegramUpdate): Promise<void>;
    private handleCallback;
    /**
     * M6：所有旧格式 / token 不符 / 快照缺失回调的统一应答——不执行任何副作用
     * （不绑定、不归档、不翻页、不写状态），只告诉用户列表已过期。
     */
    private answerStale;
    /**
     * M6：所有 picker 快照写入的唯一入口——每次写入生成新 token，旧按钮全部
     * 按过期处理。返回写入的快照（生成按钮时用它的 token）。
     */
    private setPicker;
    /** M6：保留内容、刷新 token——模型切换成功后旧 mdl:/eff: 按钮全部失效。 */
    private invalidatePicker;
    private resolveCatalog;
    /** Chat remembering: any authorized contact may receive notifications. */
    private rememberChat;
    private notifyScopeFor;
    /**
     * H4: does this chat actually own (is bound to) this session? The single
     * ownership predicate every notification action is checked against —
     * callback buttons, entry-point guards and the nonce table alike.
     */
    private ownsSession;
    /** Cancel a pending "session completed" announcement — the session kept working. */
    private cancelCompletionNotice;
    /**
     * Announce "session completed" only once the session stays idle.
     *
     * A session that runs several turns — or a sweep of subagent sessions —
     * produces one turn/end per turn, and announcing each of them floods the
     * chat with the same line. The announcement waits for an idle window; if a
     * new turn started in the meantime (`starts` moved past `startsAtSchedule`),
     * the session was not finished after all and nothing is announced.
     */
    private scheduleCompletionNotice;
    /** Human name of a session for lifecycle notifications. */
    /**
     * Async label for notifications: when the catalog row has no real title yet
     * (`named === false`), ask the host for the session projections — that yields
     * the session title or its first message instead of an id tail. The result is
     * cached back into the catalog row so later events are cheap.
     */
    private sessionLabelFor;
    private sessionLabel;
    /** Project (workspace) a session belongs to: registry match, else cwd basename. */
    private projectLabel;
    /** Warm the catalog so notifications can name sessions and projects. */
    private prefetchCatalog;
    /**
     * Is this the log of a subagent's own run? Such a session is real and durable
     * but it is *not* a conversation: nothing is ever bound to it, nobody asks it
     * questions from Telegram, and its lifecycle ("started / running / finished")
     * is exactly the noise the owner does not want on the phone — the parent's
     * turn already reports the outcome. The header is authoritative for a live
     * session; the catalog row (filled from `sessionController.list()`, where the
     * picker already hides these) covers an id seen only on disk.
     */
    private isSubagentSessionId;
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
    private lifecycleTargets;
    /**
     * H4: chats actually bound to this session — the answer surface for
     * ask_user_question and approvals. Broadcast observers (/notify every) are
     * deliberately excluded: answerable buttons must never reach a chat that
     * does not own the session.
     */
    private boundChatsFor;
    private sendWorkspacePicker;
    /**
     * Button caption for one session: `N. <name> <state>`. The name is the Web
     * session title (the catalog falls back to `workspace · date`), so the phone
     * list reads like the desktop sidebar instead of bare numbers.
     * ▶ = the session is live in memory, ▷ = parked (resumed on attach).
     */
    private sessionButtonText;
    /**
     * Fill in real session names for the rows the picker is about to show.
     * `sessions.list` leaves cold sessions without a projection block, so ask the
     * host per session (cached by updatedAt) — that is what makes a button read
     * like the Web sidebar instead of "workspace · date".
     */
    private ensureSessionNames;
    private sendSessionPicker;
    /** Archived sessions of one workspace, each with a restore button. */
    private sendArchivedInWorkspace;
    private bindSession;
    private sendLastTurn;
    private sendModelPicker;
    private sendEffortPicker;
    private applyModel;
    private liveAgents;
    private findLiveAgent;
    /** Resume cold sessions when needed; never dispose the returned handle. */
    private ensureLiveAgent;
    private sendStatus;
    /** 按 sessionId 解析工作区：apiProxy 目录优先，冷/热会话均可用；退化为 agent cwd。 */
    private workspaceOf;
    /** 从 sessionProjections 快照读 Web 底部同款统计（sessionStats/tokenUsage/contextPressure）。 */
    private readRuntimeValues;
    /** 按名称解析宿主服务（Cordis 需 ctx.get；mock/plain ctx 走自有属性兜底）。 */
    private serviceOf;
    private requestCompact;
    /** 等待压缩落定并汇报结果（不阻塞轮询循环）。 */
    private runCompaction;
    private followupBound;
    /** Send text to an explicit session (H4: only a session this chat owns). */
    private followupSession;
    private deliverPrompt;
    /** /retry: re-send the last text prompt of this chat's session. */
    private retryLastPrompt;
    /**
     * Extract wire prompt parts from a media message.
     * Returns undefined when the message carries no media at all; returns [] for
     * an unsupported media type (the user was already notified); otherwise the
     * caption text part (when present) followed by the image part.
     */
    private isImageDocument;
    private isTextDocument;
    /**
     * Download a text document and deliver it as prompt text (with the caption).
     * Binary documents are refused with an explicit notice — they would arrive as
     * mojibake, and there is no attachment seam for arbitrary files.
     */
    private handleTextDocument;
    private collectMediaParts;
    /** Download one TG file and encode it as a canonical-base64 wire image part. */
    private downloadImagePart;
    /**
     * Album photos arrive as separate updates sharing a media_group_id — debounce
     * them into ONE prompt so an album does not spawn N sequential turns.
     */
    private accumulateMediaGroup;
    /**
     * Dispatch an image-bearing message to the bound session through the host
     * prompt RPC — the exact channel the Web composer uses. The host checks
     * whether the current model accepts image input, admits the bytes into the
     * durable attachment store, then queues the message on the agent (mode
     * 'queue' — same semantics as the text path's agent.followup).
     */
    private sendImageFollowup;
    private pollLoop;
    private interruptibleDelay;
    private interruptibleSleep;
    private onSessionEvent;
    private handleRichCommand;
    private deliver;
    private deliverHtml;
    /** Retry an outbound call with capped linear backoff (500ms, 1s, 2s… max 4s). */
    private withRetry;
    /**
     * Send a notice; a leading `> ` keeps the quote look via a plain-text `> `
     * prefix. NB: NOT `<blockquote>` HTML — older Telegram clients cannot render
     * the blockquote entity at all and show the whole message as “not supported”.
     * Falls back to plain text when the send fails — a notice is never lost.
     */
    private deliverNotice;
    /** Serialized per-chat notice chain — bursts can't race into Telegram 429s. */
    private enqueueNotice;
    private startTypingHeartbeat;
    private stopTypingHeartbeat;
    private stopAllHeartbeats;
    /**
     * Mirror the host's agent-scoped waterfall request to Telegram. The next
     * handler remains the Web answer path; NO_PROVIDER means no Web answerer is
     * available, so keep waiting for Telegram instead of failing the request.
     */
    private onUserQuestionRequest;
    /**
     * H4: register the Telegram answer path for one ask. `targets` is the set of
     * bound (and non-off) chats computed by the caller — broadcast observers are
     * already excluded, this never widens the audience.
     */
    private registerTgAsk;
    /** Send one message per question, each with its own inline keyboard. */
    private offerAskChat;
    /** `A. label ✓` buttons; multiSelect adds «Готово», every question adds «Свой ответ». */
    private askKeyboard;
    private formatAskQuestion;
    private settleGuiSide;
    private discardTgAsk;
    /** Answer arrives from a button or a typed answer: mark the message, check completion. */
    private markAskAnswered;
    private refreshAskKeyboard;
    /** Drop inline keyboards that can no longer be used (answered in Web, /cancel, abort). */
    private clearAskKeyboards;
    /** One gentle reminder; never repeats, never keeps the process alive. */
    private armAskReminder;
    private clearAskReminder;
    private maybeResolveAsk;
    private handleAskCallback;
    /** Text typed after «✏️ Свой ответ» answers exactly that question. */
    private handleAskCustomText;
    private handleTgAnswer;
    private onApprovalRequest;
    private handleTgApproval;
    private clearApprovalKeyboard;
    private handleApprovalCallback;
    private stopBound;
    private sendMission;
    /** /history [beforeSeq] | /history tools on|off: история сессии и её настройки. */
    private handleHistoryCommand;
    /** `/history tools [on|off]` — помнить, показывать ли вызовы инструментов. */
    private handleHistoryToolsCommand;
    /** /find <text>: search session titles and folders, then bind with a button. */
    private handleFindCommand;
    /** /new: create a session in the bound session's workspace and attach to it. */
    private newSessionHere;
    /**
     * Create a session in a workspace (or a directory) and bind the chat to it.
     * Works on both host generations: `sessionController.create` on DSH 0.2 and
     * `apiProxy.sessions.create` on 0.1.x.
     */
    private createSessionInTarget;
    /** /newproject: add a directory to the workspace registry (DSH 0.2). */
    private createWorkspaceFromText;
    /** /archive: move the bound session to the archive and unbind the chat. */
    private archiveBound;
    /**
     * Archive one session through the host registry. `stopActivity` is requested
     * so a running session is stopped instead of being refused: an archived
     * session must not keep burning tokens.
     */
    private archiveSessionById;
    /** /notify: what this chat receives, and about which sessions. */
    private handleNotifyCommand;
    private notificationMode;
    /** Human explanation for a failed turn, with a hint for the usual causes. */
    private describeTurnError;
    /** «1 сессия / 2 сессии / 5 сессий» */
    private ruCount;
    /** Send pre-built HTML; if Telegram rejects the markup, fall back to plain. */
    /** The card of a chat, created on demand. */
    private activityFor;
    /**
     * Start a fresh card for a new turn. The previous card stays in the chat as
     * history — one card per turn keeps the thread readable and stops the body
     * from growing past Telegram's 4096-character limit.
     */
    private startActivity;
    /** Render the card body: `result` keeps a bare status line, `edit` shows everything. */
    private renderActivityBody;
    /**
     * Write the card to Telegram, throttled to roughly one edit per second —
     * that is the practical limit for editing a single message. The newest state
     * wins: a burst of events coalesces into one write.
     */
    private scheduleActivity;
    /**
     * Send or edit the card. A failed edit (the message was deleted, or Telegram
     * rejected it) falls back to a fresh card so the work is never lost.
     */
    private flushActivity;
    /** Replace the status line of the card. */
    private setActivityStatus;
    /**
     * Append a collapsible block (reasoning, tool call) to the card. The oldest
     * blocks are dropped when the card would grow too long.
     */
    private addActivityBlock;
    /**
     * Update the summary line of a tool call once its result arrives: one line
     * that says what happened, with the arguments kept in the folded detail.
     */
    private updateActivityTool;
    /** Drop a chat's card (the chat is gone, or the plugin is stopping). */
    private clearActivity;
    /** End-of-turn cleanup: forget the card and delete its silent Telegram message. */
    private disposeCard;
    private sendHtml;
    /** Collapsible block: Telegram shows it as "expandable quote", hidden by default. */
    private spoilerBlock;
    /** Whether this chat wants the model's reasoning as a spoiler (default: yes). */
    private showReasoning;
    /** Flush streamed reasoning of one session as a spoiler block (fallback path). */
    private flushReasoning;
    /** `/reasoning [on|off]` — remember whether reasoning is mirrored into this chat. */
    private handleReasoningCommand;
    /** List archived sessions with one-tap restore. */
    private sendArchivedPicker;
    /** Restore one session from the archive (host registry, DSH 0.2). */
    private unarchiveSessionById;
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
    private fetchHistoryPage;
    /**
     * Session log cursor without activating the Agent (`page()` needs it).
     * `observeSession(id, {projectionMode: 'none'})` is the same read the host's
     * own `page()` performs, so it has no side effects on the session.
     */
    private sessionLogCursor;
    /** Turn raw page records into Telegram blocks (reasoning and tool calls per prefs). */
    private renderHistoryPage;
    /** Send a history page to the chat: paging plus a tool-calls on/off toggle. */
    private sendHistoryPage;
    /** Controls under a history page: "earlier" (when known) + tool-calls toggle. */
    private historyKeyboard;
    /** Whether this chat wants tool calls in /history (default: yes). */
    private showHistoryTools;
    private bindingsPath;
    /**
     * M5：持久化绑定与联系人状态——原子写。先写临时文件再 rename 替换，写一半
     * 失败也不会截断旧文件；旧版先备份为 .bak（备份失败不致命，丢备份好过不保存）；
     * POSIX 上权限收紧到 0600（Windows 上 chmod 不保证生效，失败仅 warn）。
     * people 只序列化未过期项，与加载/响应裁剪共用 PEOPLE_TTL_MS。
     */
    private saveBindings;
    /** M5：把文件权限收紧到 0600。Windows 上 chmod 不保证生效，失败仅 warn。 */
    private tightenPermissions;
    /** M5：联系人是否在 TTL 内（at 非有限按过期处理）。 */
    private isPersonFresh;
    /** M5：写入后裁剪 people——过期项删除，超上限按 at 最旧淘汰，防止无界增长。 */
    private prunePeople;
    /**
     * M5：加载持久化状态。首次运行（ENOENT）静默；其他读取/解析错误 warn 后尝试
     * .bak 恢复——备份可解析则加载、warn 已从备份恢复，并把损坏文件改名
     * .corrupt-<ts> 保留证据；备份也无效则 warn 后以空状态启动（不立刻写盘覆盖
     * 损坏文件，留待人工处理）。
     */
    private loadBindings;
    /** M5：主文件不可用时尝试 .bak。备份可解析则加载并隔离损坏文件；否则空状态启动。 */
    private loadBindingsFromBackup;
    /** 把解析后的持久化数据应用到内存状态（loadBindings 的主文件与 .bak 共用）。 */
    private applyBindingsData;
    /** H4: lazily drop expired nonce entries (called on every write and read). */
    private pruneNoticeActions;
    /**
     * H4: issue an opaque nonce for a notification action button. The button
     * carries only this token; owner chat, target session and kind live in the
     * table. TTL 24h; the table is capped (expired entries are pruned first,
     * then the oldest inserted entry is evicted).
     */
    private issueNoticeNonce;
    private turnNoticeKeyboard;
    private redact;
}
/** 路径校验结果：ok=true 通过；ok=false 时 detail 为拒绝原因。 */
export type WorkspacePathCheck = {
    ok: true;
} | {
    ok: false;
    detail: string;
};
/**
 * M3：/newproject 路径的语法预检（最终把关仍由宿主 workspaceRegistry 负责，符号链接、
 * 尾部空格/点、Windows 保留设备名等不在此判定）。拒绝：空、NUL/控制字符、非绝对路径、
 * `..` 段、根路径、normalize 后超长。绝对路径判定：POSIX `^/`、Windows 盘符
 * `^[A-Za-z]:[\\/]`、UNC `^\\\\`；normalize 按路径形态选 win32/posix 实现。
 */
export declare function validateWorkspacePathSyntax(raw: string): WorkspacePathCheck;
/**
 * M3：目录存在性预检（statSync + isDirectory，try/catch 兜底）。只拦截明显不存在
 * 或不是目录的路径；最终把关仍由宿主 workspaceRegistry.create 负责。
 */
export declare function checkWorkspaceDir(p: string): WorkspacePathCheck;
