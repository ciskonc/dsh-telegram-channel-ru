import type { InlineKeyboardMarkup } from './client.js';
import type { Binding } from './bindings-store.js';
import { type ChatRef } from './topic-key.js';
/** nonce → 通知按钮承诺的动作（H4 表条目）。 */
export interface NoticeActionEntry {
    chatId: number;
    /**
     * 发按钮时的话题（阶段 2 话题化）：H4 点击校验必须 chatId 与 threadId
     * 同时匹配——A 话题发的 nonce 在 B 话题点击按过期处理。主线程为 undefined。
     */
    threadId?: number;
    sessionId: string;
    kind: 'retry' | 'continue' | 'hist';
    expiresAt: number;
}
export interface NoticeActionsDeps {
    /** 绑定表（chatId 键）：lifecycleTargets 与归属判断的数据源。 */
    bindings: Map<string, Binding>;
    /** 曾给机器人发过消息的聊天（可接收通知）。 */
    knownChats: Set<number>;
    /** chatId → 通知模式（lifecycleTargets 跳过 'off'）。 */
    notifyPrefs: Map<string, 'all' | 'errors' | 'off'>;
    /** chatId → 通知范围（bound / every）。 */
    notifyScope: Map<string, 'bound' | 'every'>;
    /** 会话轮次计数（scheduleCompletionNotice 判断会话是否仍在干活）。 */
    turnCounters: Map<string, {
        ends: number;
        starts: number;
    }>;
    /** sessionId → 最近文本 prompt（error 通知是否给重试按钮）。 */
    lastPromptBySession: Map<string, string>;
    /** 完成通知的空闲窗口（ms）。 */
    completionNoticeDelayMs: number;
    /** 是否子代理会话（bridge subagentSessions/catalog；子代理不广播）。 */
    isSubagentSession: (sessionId: string) => boolean;
    /**
     * 总览话题 id（阶段 3 / D14）：/notify every 观察者的生命周期通知目标。
     * 可选——未注入（旧测试/未激活）时观察者退到主线程（threadId undefined）。
     */
    getOverviewThreadId?: () => number | undefined;
    /** 串行通知链（bridge DeliveryLayer.enqueueNotice）；thread-aware。 */
    enqueueNotice: (ref: ChatRef, text: string, keyboard?: InlineKeyboardMarkup) => Promise<void>;
}
/**
 * 通知动作板：nonce 表、完成通知调度、生命周期目标计算。所有权与语义自
 * bridge 原样迁出，行为不变。
 */
export declare class NoticeActions {
    private readonly deps;
    /**
     * H4：nonce → 通知按钮承诺的动作。按钮只携带不透明 nonce，归属（chatId）、
     * 目标会话（sessionId）与动作类型（kind）都记在这里；点击时查表校验归属与
     * 有效期。重启/热重载后表清空，旧 nonce 必然查表失败。
     */
    private readonly noticeActions;
    /**
     * Pending "session completed" announcements, per session. A session that
     * keeps working produces one turn/end per turn, and announcing each of them
     * floods the chat; the announcement waits until the session stays idle.
     */
    private readonly completionNotices;
    constructor(deps: NoticeActionsDeps);
    /** H4: lazily drop expired nonce entries (called on every write and read). */
    private pruneNoticeActions;
    /**
     * H4: resolve a button nonce through the table (expired entries are pruned
     * first). Returns undefined for unknown / expired nonces — the caller answers
     * with the stale notice and never acts.
     */
    resolveNonce(nonce: string): NoticeActionEntry | undefined;
    /**
     * H4: issue an opaque nonce for a notification action button. The button
     * carries only this token; owner chat, target session and kind live in the
     * table. TTL 24h; the table is capped (expired entries are pruned first,
     * then the oldest inserted entry is evicted).
     */
    private issueNoticeNonce;
    turnNoticeKeyboard(sessionId: string, kind: 'error' | 'completed' | 'max-tokens', ref: ChatRef): InlineKeyboardMarkup | undefined;
    /** Cancel a pending "session completed" announcement — the session kept working. */
    cancelCompletionNotice(sessionId: string): void;
    /**
     * Announce "session completed" only once the session stays idle.
     *
     * A session that runs several turns — or a sweep of subagent sessions —
     * produces one turn/end per turn, and announcing each of them floods the
     * chat with the same line. The announcement waits for an idle window; if a
     * new turn started in the meantime (`starts` moved past `startsAtSchedule`),
     * the session was not finished after all and nothing is announced.
     */
    scheduleCompletionNotice(sessionId: string, ref: ChatRef, label: string, startsAtSchedule: number): void;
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
    /**
     * Lifecycle targets as conversation refs (阶段 2 话题化): bound chats carry
     * their Binding.threadId (the topic the session is bound in); broadcast
     * observers (/notify every) target the main thread (threadId undefined —
     * 阶段 3 会改投总览话题). Deduplicated by convKey so the same conversation
     * is never notified twice.
     */
    lifecycleTargets(sessionId: string): ChatRef[];
    notifyScopeFor(chatId: number): 'bound' | 'every';
    /** stop() cleanup: drop pending completion timers and the nonce table (M1/H4). */
    clearNotices(): void;
}
