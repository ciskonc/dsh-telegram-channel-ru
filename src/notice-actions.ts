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
import { randomUUID } from 'node:crypto'
import { MSG, LAST_CB, NOTICE_ACT_CB } from './commands.js'
import type { InlineKeyboardMarkup } from './client.js'
import type { Binding } from './bindings-store.js'
import { convKey, targetOf, type ChatRef } from './topic-key.js'

/**
 * H4：通知操作按钮（nt:act:<nonce>）的 nonce 表策略。nonce 不透明、不内嵌
 * sessionId；24 小时过期；表上限 500（超限先清过期再按插入序淘汰最旧）。
 * 重启/热重载后表清空，旧 nonce 查表失败 → 按 PICKER_STALE 处理。
 */
const NOTICE_ACTIONS_TTL_MS = 24 * 60 * 60 * 1000
const NOTICE_ACTIONS_MAX = 500

/** nonce → 通知按钮承诺的动作（H4 表条目）。 */
export interface NoticeActionEntry {
  chatId: number
  /**
   * 发按钮时的话题（阶段 2 话题化）：H4 点击校验必须 chatId 与 threadId
   * 同时匹配——A 话题发的 nonce 在 B 话题点击按过期处理。主线程为 undefined。
   */
  threadId?: number
  sessionId: string
  kind: 'retry' | 'continue' | 'hist'
  expiresAt: number
}

export interface NoticeActionsDeps {
  /** 绑定表（chatId 键）：lifecycleTargets 与归属判断的数据源。 */
  bindings: Map<string, Binding>
  /** 曾给机器人发过消息的聊天（可接收通知）。 */
  knownChats: Set<number>
  /** chatId → 通知模式（lifecycleTargets 跳过 'off'）。 */
  notifyPrefs: Map<string, 'all' | 'errors' | 'off'>
  /** chatId → 通知范围（bound / every）。 */
  notifyScope: Map<string, 'bound' | 'every'>
  /** 会话轮次计数（scheduleCompletionNotice 判断会话是否仍在干活）。 */
  turnCounters: Map<string, { ends: number; starts: number }>
  /** sessionId → 最近文本 prompt（error 通知是否给重试按钮）。 */
  lastPromptBySession: Map<string, string>
  /** 完成通知的空闲窗口（ms）。 */
  completionNoticeDelayMs: number
  /** 是否子代理会话（bridge subagentSessions/catalog；子代理不广播）。 */
  isSubagentSession: (sessionId: string) => boolean
  /**
   * 总览话题 id（阶段 3 / D14）：/notify every 观察者的生命周期通知目标。
   * 可选——未注入（旧测试/未激活）时观察者退到主线程（threadId undefined）。
   */
  getOverviewThreadId?: () => number | undefined
  /** 串行通知链（bridge DeliveryLayer.enqueueNotice）；thread-aware。 */
  enqueueNotice: (ref: ChatRef, text: string, keyboard?: InlineKeyboardMarkup) => Promise<void>
}

/**
 * 通知动作板：nonce 表、完成通知调度、生命周期目标计算。所有权与语义自
 * bridge 原样迁出，行为不变。
 */
export class NoticeActions {
  private readonly deps: NoticeActionsDeps
  /**
   * H4：nonce → 通知按钮承诺的动作。按钮只携带不透明 nonce，归属（chatId）、
   * 目标会话（sessionId）与动作类型（kind）都记在这里；点击时查表校验归属与
   * 有效期。重启/热重载后表清空，旧 nonce 必然查表失败。
   */
  private readonly noticeActions = new Map<string, NoticeActionEntry>()
  /**
   * Pending "session completed" announcements, per session. A session that
   * keeps working produces one turn/end per turn, and announcing each of them
   * floods the chat; the announcement waits until the session stays idle.
   */
  private readonly completionNotices = new Map<string, Set<ReturnType<typeof setTimeout>>>()

  constructor(deps: NoticeActionsDeps) {
    this.deps = deps
  }

  // ── H4 nonce 表 ────────────────────────────────────────────────────────────

  /** H4: lazily drop expired nonce entries (called on every write and read). */
  private pruneNoticeActions(): void {
    const now = Date.now()
    for (const [nonce, entry] of this.noticeActions) {
      if (entry.expiresAt <= now) this.noticeActions.delete(nonce)
    }
  }

  /**
   * H4: resolve a button nonce through the table (expired entries are pruned
   * first). Returns undefined for unknown / expired nonces — the caller answers
   * with the stale notice and never acts.
   */
  resolveNonce(nonce: string): NoticeActionEntry | undefined {
    this.pruneNoticeActions()
    return this.noticeActions.get(nonce)
  }

  /**
   * H4: issue an opaque nonce for a notification action button. The button
   * carries only this token; owner chat, target session and kind live in the
   * table. TTL 24h; the table is capped (expired entries are pruned first,
   * then the oldest inserted entry is evicted).
   */
  private issueNoticeNonce(ref: ChatRef, sessionId: string, kind: 'retry' | 'continue' | 'hist'): string {
    this.pruneNoticeActions()
    while (this.noticeActions.size >= NOTICE_ACTIONS_MAX) {
      const oldest = this.noticeActions.keys().next().value
      if (oldest === undefined) break
      this.noticeActions.delete(oldest)
    }
    const nonce = randomUUID().replace(/-/g, '').slice(0, 12)
    this.noticeActions.set(nonce, {
      chatId: ref.chatId,
      ...(ref.threadId === undefined ? {} : { threadId: ref.threadId }),
      sessionId,
      kind,
      expiresAt: Date.now() + NOTICE_ACTIONS_TTL_MS,
    })
    return nonce
  }

  turnNoticeKeyboard(
    sessionId: string,
    kind: 'error' | 'completed' | 'max-tokens',
    ref: ChatRef,
  ): InlineKeyboardMarkup | undefined {
    const rows: Array<Array<{ text: string; callback_data: string }>> = []
    // H4: actionable buttons are only issued to the conversation actually
    // bound to the session (convKey 精确匹配，阶段 2 话题化). Broadcast
    // observers (/notify every) get the read-only "last answer" button and
    // nothing that could act on a session they do not own. Buttons carry an
    // opaque nonce, never the raw sessionId.
    const owns = this.deps.bindings.get(convKey(ref.chatId, ref.threadId))?.sessionId === sessionId
    if (kind === 'error' && owns && this.deps.lastPromptBySession.has(sessionId)) {
      rows.push([{ text: MSG.RETRY_BUTTON, callback_data: `${NOTICE_ACT_CB}${this.issueNoticeNonce(ref, sessionId, 'retry')}` }])
    }
    if (kind === 'max-tokens' && owns) {
      rows.push([{ text: MSG.CONTINUE_BUTTON, callback_data: `${NOTICE_ACT_CB}${this.issueNoticeNonce(ref, sessionId, 'continue')}` }])
    }
    rows.push([{ text: MSG.NTF_LAST_BUTTON, callback_data: LAST_CB }])
    if (kind === 'completed' && owns) {
      rows.push([{ text: MSG.NTF_HIST_BUTTON, callback_data: `${NOTICE_ACT_CB}${this.issueNoticeNonce(ref, sessionId, 'hist')}` }])
    }
    return { inline_keyboard: rows }
  }

  // ── 完成通知调度 ────────────────────────────────────────────────────────────

  /** Cancel a pending "session completed" announcement — the session kept working. */
  cancelCompletionNotice(sessionId: string): void {
    const pending = this.completionNotices.get(sessionId)
    if (pending === undefined) return
    for (const timer of pending) clearTimeout(timer)
    pending.clear()
    this.completionNotices.delete(sessionId)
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
  scheduleCompletionNotice(
    sessionId: string,
    ref: ChatRef,
    label: string,
    startsAtSchedule: number,
  ): void {
    const pending = this.completionNotices.get(sessionId) ?? new Set<ReturnType<typeof setTimeout>>()
    this.completionNotices.set(sessionId, pending)
    const timer = setTimeout(() => {
      pending.delete(timer)
      if (pending.size === 0) this.completionNotices.delete(sessionId)
      const counter = this.deps.turnCounters.get(sessionId)
      if (counter !== undefined && counter.starts > startsAtSchedule) return
      this.deps.enqueueNotice(ref, `✅ 会话已完成 — ${label}`, this.turnNoticeKeyboard(sessionId, 'completed', ref))
    }, this.deps.completionNoticeDelayMs)
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref()
    }
    pending.add(timer)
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
  lifecycleTargets(sessionId: string): ChatRef[] {
    const targets = new Map<string, ChatRef>()
    for (const b of this.deps.bindings.values()) {
      // H5: never notify a non-positive chat id.
      if (b.sessionId === sessionId && b.chatId > 0) {
        targets.set(convKey(b.chatId, b.threadId), targetOf(b))
      }
    }
    const broadcast = !this.deps.isSubagentSession(sessionId)
    for (const chatId of this.deps.knownChats) {
      if (chatId <= 0) continue
      if (this.deps.notifyPrefs.get(String(chatId)) === 'off') continue
      if (broadcast && this.notifyScopeFor(chatId) === 'every') {
        // D14：/notify every 观察者的生命周期通知目标 = 总览话题（overviewThreadId
        // 存在则用它，否则主线程槽位）。绑定聊天的通知仍发到其绑定 thread。
        const overview = this.deps.getOverviewThreadId?.()
        targets.set(
          convKey(chatId, overview),
          { chatId, ...(overview === undefined ? {} : { threadId: overview }) },
        )
      }
    }
    return [...targets.values()]
  }

  notifyScopeFor(chatId: number): 'bound' | 'every' {
    // H4: default is bound-only — a chat only hears about sessions it is
    // bound to. `/notify every` is an explicit opt-in to broadcasts.
    return this.deps.notifyScope.get(String(chatId)) ?? 'bound'
  }

  /** stop() cleanup: drop pending completion timers and the nonce table (M1/H4). */
  clearNotices(): void {
    for (const pendingNotices of this.completionNotices.values()) {
      for (const timer of pendingNotices) clearTimeout(timer)
    }
    this.completionNotices.clear()
    // H4: the nonce table dies with the bridge — buttons from a previous
    // instance resolve to nothing and are answered with PICKER_STALE.
    this.noticeActions.clear()
  }
}
