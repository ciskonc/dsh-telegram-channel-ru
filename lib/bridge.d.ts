import type { Context } from '@deepseek-ai/cordis';
import type { TelegramUserEntry } from './config.js';
import { type PushMode } from './config.js';
import { type KnownPerson } from './bindings-store.js';
import { TopicsWorkbench } from './topics.js';
export { PEOPLE_MAX, PEOPLE_TTL_MS } from './bindings-store.js';
export type { KnownPerson } from './bindings-store.js';
export { CACHE_LIMIT } from './bounded.js';
export { MAX_TEXT_FILE_BYTES, MAX_MEDIA_BYTES, MEDIA_GROUP_LIMIT } from './media.js';
export { validateWorkspacePathSyntax, checkWorkspaceDir } from './workspace-path.js';
export type { WorkspacePathCheck } from './workspace-path.js';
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
     * Private-chat topics mode (Bot API 10.5). Stage 1 only stores it; the
     * topic runtime (activation, boards, migration) lands in a later stage.
     */
    topicsMode?: boolean;
    /**
     * 私聊话题运行时是否激活（D2）。阶段 2 默认 false——入站 thread 一律归一为
     * undefined，行为与旧版逐字一致；阶段 3 激活成功后置 true。测试可经此构造
     * 项直接置 true 模拟话题路由（生产路径不传，由激活逻辑决定）。
     */
    topicsActive?: boolean;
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
/** Bot identity reported by `getMe`, cached for the Web settings page. */
export interface BotIdentity {
    id: number;
    username?: string;
    name?: string;
}
/** ── Stability & interactivity additions: local types (host seam shapes mirrored structurally) ── */
export { ASK_REMINDER_MS } from './questions.js';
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
    /** 选择器（Track R 阶段 2）：pickers/pendingModels/titleCache 所有权与选择器发送已迁至 PickersBoard。 */
    private readonly pickers;
    /** 部署全局默认模型工作台（/model_global，v3 §4.8）：gmd:/geff:/gmb/gok:/gx: 状态机。 */
    private readonly globalModels;
    /**
     * convKey → ждём путь нового проекта следующим сообщением（阶段 2 话题化：
     * /newproject 等待路径按当前对话 convKey，主线程为 `chatId:0`）。
     */
    private readonly pendingProject;
    /**
     * 私聊话题状态（阶段 2 引入，随 bindings 文件 `topics` 键持久化）。阶段 2
     * 只读写；阶段 3 的话题运行时（激活/总览板/迁移）才使用。
     */
    private topics?;
    /**
     * 私聊话题运行时是否激活（D2）。默认 false；阶段 3 由 topics.activate() 成功
     * 置 true、回滚/降级置 false。false 时入站 thread 归一为 undefined、出站强制
     * 不带 thread（normalizeRef）。可变：经 TopicsWorkbench 的 setActive 回调写入。
     */
    private topicsActive;
    /**
     * 私聊话题工作台（阶段 3）：激活/总览话题/状态板/D8 迁移/改名节流/tb: 回调。
     * 编排器不 import bridge（注入回调）；公开供 UpdateRouter 分发 tb: 与测试访问。
     */
    readonly topicsRuntime: TopicsWorkbench;
    /** topics 懒激活重试标记：首个私聊更新触发一次（start 时 chatId 未知的情形）。 */
    private topicsActivateTried;
    /** chatId → какие события присылать: всё, только ошибки или ничего. */
    private readonly notifyPrefs;
    /** chatId → за какими сессиями следить: только за привязанной или за всеми. */
    private readonly notifyScope;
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
    /** 会话操作（Track R 阶段 3）：agent/目录辅助与 lastCatalog/subagentSessions/probedOrigins 状态已迁至 SessionOps。 */
    private readonly sessionOps;
    /** 通知动作（Track R 阶段 3）：nonce 表、完成通知调度、生命周期目标已迁至 NoticeActions。 */
    private readonly notice;
    /** 活动卡编排（Track R 阶段 2）：activityCards Map 所有权与三模式发送编排已迁至 ActivityCardBoard。 */
    private readonly activity;
    /** How progress and the final answer reach the chat. */
    private readonly pushMode;
    /** Private-chat topics mode (Bot API 10.5). Stage 1: stored, not yet used —
     *  the topic runtime (setMySettings/boards/migration) lands in a later stage. */
    private readonly topicsMode;
    /** Turn counters per session, used to tell "finished" from "kept working". */
    private readonly turnCounters;
    /** Idle window before a finished session is announced. */
    private readonly completionNoticeDelayMs;
    /** 历史页（Track R 阶段 2）：historyCursors 所有权、M6 token 与历史页发送已迁至 HistoryPages。 */
    private readonly history;
    /** 事件镜像（Track R 阶段 2）：onSessionEvent 归一化与生命周期/工具/推理镜像已迁至 EventMirror；turnCounters/busySessions/lastTodos 显式注入。 */
    private readonly eventMirror;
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
    /** 轮询循环运行器（Track R 阶段 1）：pollLoop/interruptibleDelay/Sleep 已迁至 polling.ts。 */
    private readonly pollRunner;
    private disposeSessionListener;
    private disposeQuestionHook;
    /** sessionIds mid-turn (busy feedback, /stop state) */
    private readonly busySessions;
    /** typing 心跳（Track R 阶段 3）：heartbeats Map 所有权与 start/stop/stopAll 已迁至 TypingHeartbeats。 */
    private readonly heartbeats;
    /** 发送层收敛（Track R 阶段 1）：noticeQueue 等发送状态已迁入 DeliveryLayer。 */
    private readonly delivery;
    /** 提问镜像（Track R 阶段 3）：pendingAsks 所有权、双路径竞速与 H4 广播收敛已迁至 QuestionsBoard。 */
    private readonly questions;
    /** 审批镜像（Track R 阶段 3）：pendingApprovalsTG 所有权与双路径竞速已迁至 ApprovalsBoard。 */
    private readonly approvals;
    /** 更新路由（Track R 阶段 3）：processUpdate/handleCallback 分发与命令处理已迁至 UpdateRouter。 */
    private readonly router;
    private disposeApprovalHook;
    /** sessionId → latest todo snapshot (/mission) */
    private readonly lastTodos;
    /** sessionId → in-flight manual compaction (dedup /compact) */
    private readonly compacting;
    /** sessionId → compaction abort controller (cancelled on bridge stop) */
    private readonly compactAborts;
    /** 媒体处理（Track R 阶段 2）：mediaGroups 状态与下载/投递逻辑已迁至 MediaHandler。 */
    private readonly media;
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
    /** Chat remembering: any authorized contact may receive notifications. */
    private rememberChat;
    /**
     * H4: does this conversation actually own (is bound to) this session? The
     * single ownership predicate every notification action is checked against —
     * callback buttons, entry-point guards and the nonce table alike.
     *
     * 阶段 2 话题化：按当前对话 convKey 精确查。D16 回滚折叠：topicsActive=false
     * 且主线程槽位（:0）无绑定时，退回同 chatId 下 threadId 最小的话题绑定（仅
     * 运行时解析，不写回磁盘）——阶段 2 默认无话题绑定，该分支实际不触发；阶段 3
     * 话题绑定存在时为 legacy 按钮/命令提供兼容。
     */
    private ownsSession;
    /**
     * 出站目标归一化（D2）：topicsActive=false 时强制 threadId=undefined——即使
     * Binding 残留 threadId 也不带 message_thread_id（话题未开/已关时避免报错，
     * 退回主线程槽位）。激活后原样返回。所有「从 Binding 派生出站目标」的注入
     * （targetsFor/boundChatsFor/lifecycleTargets）都经此归一化，保证关闭话题时
     * 行为与旧版逐字一致。
     */
    private normalizeRef;
    private pollLoop;
    /**
     * Send a notice; a leading `> ` keeps the quote look via a plain-text `> `
     * prefix. NB: NOT `<blockquote>` HTML — older Telegram clients cannot render
     * the blockquote entity at all and show the whole message as “not supported”.
     * Falls back to plain text when the send fails — a notice is never lost.
     * （实现已迁至 render.ts。）
     */
    private deliverNotice;
    /** Serialized per-chat notice chain — bursts can't race into Telegram 429s.（实现已迁至 render.ts。） */
    private enqueueNotice;
    private notificationMode;
    /** 话题模式激活用的 chatId：topics 状态 → 首个绑定 → 首个 knownChat（阶段 3）。 */
    private resolveTopicsChatId;
    /** tb:new 候选会话（D4 ③）：未映射话题、非归档、非空；按目录序最多 max 个。 */
    private topicSessionOptions;
    /** Send pre-built HTML; if Telegram rejects the markup, fall back to plain. */
    private sendHtml;
    /** Whether this chat wants the model's reasoning as a spoiler (default: yes). */
    private showReasoning;
    /** Whether this chat wants tool calls in /history (default: yes). */
    private showHistoryTools;
    /** 持久化状态视图：把 bridge 各字段聚合为 bindings-store 的容器（offset 用回调显式交接）。 */
    private persistView;
    /** 日志 + 脱敏缝隙：bindings-store 通过它输出已脱敏的诊断。 */
    private storeLog;
    private bindingsPath;
    /**
     * M5：持久化绑定与联系人状态——原子写、.bak 备份、0600、people 裁剪全部在
     * bindings-store。bridge 仅保留 stopped 守卫：stop() 之后的 saveBindings() 不落盘。
     */
    private saveBindings;
    /** M5：联系人是否在 TTL 内（委托 bindings-store）。 */
    private isPersonFresh;
    /** M5：写入后裁剪 people（委托 bindings-store）。 */
    private prunePeople;
    /**
     * M5：加载持久化状态——ENOENT 静默、.bak 恢复、损坏文件隔离全部在 bindings-store。
     */
    private loadBindings;
    private redact;
}
