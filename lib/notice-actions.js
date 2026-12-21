/**
 * notice-actions.ts —— 通知动作（Track R 阶段 3，迁自 bridge.ts）。
 *
 * 职责：
 * - H4 nonce 表：通知操作按钮（nt:act:<nonce>）的不透明 nonce 存储、过期清理
 *   与上限淘汰；按钮只携带 nonce，归属（chatId）、目标会话（sessionId）与动作
 *   类型（kind）都记在表里，点击时查表校验归属与有效期。重启/热重载后表清空，
 *   旧 nonce 必然查表失败 → 按 PICKER_STALE 处理。
 * - turnNoticeKeyboard：轮次结束通知键盘——可操作按钮（重试/继续/历史）只发给
 *   实际绑定该会话的聊天（H4），广播观察者（/notify every）只拿只读的「上次
 *   回答」按钮；按钮一律携带 nonce，绝不携带裸 sessionId。
 * - scheduleCompletionNotice / cancelCompletionNotice：「会话已完成」通知的空闲
 *   窗口调度——会话持续工作（新 turn 开始）时不通知，避免每轮刷屏。
 * - lifecycleTargets：会话生命周期事件的目标聊天集合（绑定聊天 + /notify every
 *   观察者；子代理会话只达显式绑定它的聊天）。
 * - notifyScopeFor：聊天的通知范围（bound 默认 / every 显式 opt-in，H4）。
 *
 * 状态所有权：noticeActions / completionNotices 两张表随迁至本模块；
 * bindings / knownChats / notifyPrefs / notifyScope / turnCounters /
 * lastPromptBySession 仍以 bridge 拥有的引用显式注入（避免共享黑板与循环依赖）。
 * 本模块不得 import bridge。
 */
import { randomUUID } from 'node:crypto';
import { MSG, LAST_CB, NOTICE_ACT_CB } from './commands.js';
import { convKey, targetOf } from './topic-key.js';
/**
 * H4：通知操作按钮（nt:act:<nonce>）的 nonce 表策略。nonce 不透明、不内嵌
 * sessionId；24 小时过期；表上限 500（超限先清过期再按插入序淘汰最旧）。
 * 重启/热重载后表清空，旧 nonce 查表失败 → 按 PICKER_STALE 处理。
 */
const NOTICE_ACTIONS_TTL_MS = 24 * 60 * 60 * 1000;
const NOTICE_ACTIONS_MAX = 500;
/**
 * 通知动作板：nonce 表、完成通知调度、生命周期目标计算。所有权与语义自
 * bridge 原样迁出，行为不变。
 */
export class NoticeActions {
    deps;
    /**
     * H4：nonce → 通知按钮承诺的动作。按钮只携带不透明 nonce，归属（chatId）、
     * 目标会话（sessionId）与动作类型（kind）都记在这里；点击时查表校验归属与
     * 有效期。重启/热重载后表清空，旧 nonce 必然查表失败。
     */
    noticeActions = new Map();
    /**
     * Pending "session completed" announcements, per session. A session that
     * keeps working produces one turn/end per turn, and announcing each of them
     * floods the chat; the announcement waits until the session stays idle.
     */
    completionNotices = new Map();
    constructor(deps) {
        this.deps = deps;
    }
    // ── H4 nonce 表 ────────────────────────────────────────────────────────────
    /** H4: lazily drop expired nonce entries (called on every write and read). */
    pruneNoticeActions() {
        const now = Date.now();
        for (const [nonce, entry] of this.noticeActions) {
            if (entry.expiresAt <= now)
                this.noticeActions.delete(nonce);
        }
    }
    /**
     * H4: resolve a button nonce through the table (expired entries are pruned
     * first). Returns undefined for unknown / expired nonces — the caller answers
     * with the stale notice and never acts.
     */
    resolveNonce(nonce) {
        this.pruneNoticeActions();
        return this.noticeActions.get(nonce);
    }
    /**
     * H4: issue an opaque nonce for a notification action button. The button
     * carries only this token; owner chat, target session and kind live in the
     * table. TTL 24h; the table is capped (expired entries are pruned first,
     * then the oldest inserted entry is evicted).
     */
    issueNoticeNonce(ref, sessionId, kind) {
        this.pruneNoticeActions();
        while (this.noticeActions.size >= NOTICE_ACTIONS_MAX) {
            const oldest = this.noticeActions.keys().next().value;
            if (oldest === undefined)
                break;
            this.noticeActions.delete(oldest);
        }
        const nonce = randomUUID().replace(/-/g, '').slice(0, 12);
        this.noticeActions.set(nonce, {
            chatId: ref.chatId,
            ...(ref.threadId === undefined ? {} : { threadId: ref.threadId }),
            sessionId,
            kind,
            expiresAt: Date.now() + NOTICE_ACTIONS_TTL_MS,
        });
        return nonce;
    }
    turnNoticeKeyboard(sessionId, kind, ref) {
        const rows = [];
        // H4: actionable buttons are only issued to the conversation actually
        // bound to the session (convKey 精确匹配，阶段 2 话题化). Broadcast
        // observers (/notify every) get the read-only "last answer" button and
        // nothing that could act on a session they do not own. Buttons carry an
        // opaque nonce, never the raw sessionId.
        const owns = this.deps.bindings.get(convKey(ref.chatId, ref.threadId))?.sessionId === sessionId;
        if (kind === 'error' && owns && this.deps.lastPromptBySession.has(sessionId)) {
            rows.push([{ text: MSG.RETRY_BUTTON, callback_data: `${NOTICE_ACT_CB}${this.issueNoticeNonce(ref, sessionId, 'retry')}` }]);
        }
        if (kind === 'max-tokens' && owns) {
            rows.push([{ text: MSG.CONTINUE_BUTTON, callback_data: `${NOTICE_ACT_CB}${this.issueNoticeNonce(ref, sessionId, 'continue')}` }]);
        }
        rows.push([{ text: MSG.NTF_LAST_BUTTON, callback_data: LAST_CB }]);
        if (kind === 'completed' && owns) {
            rows.push([{ text: MSG.NTF_HIST_BUTTON, callback_data: `${NOTICE_ACT_CB}${this.issueNoticeNonce(ref, sessionId, 'hist')}` }]);
        }
        return { inline_keyboard: rows };
    }
    // ── 完成通知调度 ────────────────────────────────────────────────────────────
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
    scheduleCompletionNotice(sessionId, ref, label, startsAtSchedule) {
        const pending = this.completionNotices.get(sessionId) ?? new Set();
        this.completionNotices.set(sessionId, pending);
        const timer = setTimeout(() => {
            pending.delete(timer);
            if (pending.size === 0)
                this.completionNotices.delete(sessionId);
            const counter = this.deps.turnCounters.get(sessionId);
            if (counter !== undefined && counter.starts > startsAtSchedule)
                return;
            this.deps.enqueueNotice(ref, `✅ 会话已完成 — ${label}`, this.turnNoticeKeyboard(sessionId, 'completed', ref));
        }, this.deps.completionNoticeDelayMs);
        if (typeof timer.unref === 'function') {
            timer.unref();
        }
        pending.add(timer);
    }
    // ── 生命周期目标与通知范围 ──────────────────────────────────────────────────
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
    lifecycleTargets(sessionId) {
        const targets = new Map();
        for (const b of this.deps.bindings.values()) {
            // H5: never notify a non-positive chat id.
            if (b.sessionId === sessionId && b.chatId > 0) {
                targets.set(convKey(b.chatId, b.threadId), targetOf(b));
            }
        }
        const broadcast = !this.deps.isSubagentSession(sessionId);
        for (const chatId of this.deps.knownChats) {
            if (chatId <= 0)
                continue;
            if (this.deps.notifyPrefs.get(String(chatId)) === 'off')
                continue;
            if (broadcast && this.notifyScopeFor(chatId) === 'every') {
                // D14：/notify every 观察者的生命周期通知目标 = 总览话题（overviewThreadId
                // 存在则用它，否则主线程槽位）。绑定聊天的通知仍发到其绑定 thread。
                const overview = this.deps.getOverviewThreadId?.();
                targets.set(convKey(chatId, overview), { chatId, ...(overview === undefined ? {} : { threadId: overview }) });
            }
        }
        return [...targets.values()];
    }
    notifyScopeFor(chatId) {
        // H4: default is bound-only — a chat only hears about sessions it is
        // bound to. `/notify every` is an explicit opt-in to broadcasts.
        return this.deps.notifyScope.get(String(chatId)) ?? 'bound';
    }
    /** stop() cleanup: drop pending completion timers and the nonce table (M1/H4). */
    clearNotices() {
        for (const pendingNotices of this.completionNotices.values()) {
            for (const timer of pendingNotices)
                clearTimeout(timer);
        }
        this.completionNotices.clear();
        // H4: the nonce table dies with the bridge — buttons from a previous
        // instance resolve to nothing and are answered with PICKER_STALE.
        this.noticeActions.clear();
    }
}
