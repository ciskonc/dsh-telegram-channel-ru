/**
 * activity-card.ts —— 活动卡编排（Track R 阶段 2，迁自 bridge.ts）。
 *
 * 职责：
 * - ActivityCard 状态与每对话一张卡的 Map 所有权（原 bridge.activityCards）；
 * - pushMode 三模式的发送编排：result（卡只留状态行）、edit（打字机卡就地编辑）、
 *   stream（无卡，调用方按步发送）；
 * - 去抖（ACTIVITY_EDIT_INTERVAL_MS 约每秒一次编辑）、消息顺序（首块建消息并
 *   await，后续编辑节流 fire-and-forget）、去重（lastBody 未变不重写）行为不变；
 * - B4/B5a 已合入逻辑原样保留：进度卡静默（disable_notification），最终回答由
 *   调用方在 turn/end 经 deliver 发出；编辑失败（消息被删）回落为新建卡。
 *
 * 约束：本模块不得 import bridge（避免循环依赖）；client / pushMode / logger /
 * redact 经构造显式注入。卡片字段（stream/toolCount/reasoningCount/
 * reasoningBlocks/messageId）供 event-mirror 读取，经 get(ref) 暴露。
 *
 * 阶段 2（话题化）：cards 以 convKey 为键，方法参数为 ChatRef——同 chatId 的
 * 不同话题各一张卡，互不覆盖；发送（sendMessage）带 threadId，编辑/删除
 * （editMessageText/deleteMessage）仍用 chatId+messageId 定位（R2，消息本就
 * 在话题内，Bot API 这些方法不接受 message_thread_id）。
 */
import { escapeHtml } from './format.js'
import { spoilerBlock } from './render.js'
import type { TelegramClientLike } from './client.js'
import type { PushMode } from './config.js'
import { convKey, type ChatRef } from './topic-key.js'

/**
 * One live card per conversation: the single message that the agent's work
 * updates in place, instead of a dozen separate messages.
 *
 * `stream` holds the assistant text as it arrives (`assistant/chunk` carries
 * deltas at runtime even though the typed event union does not list it), so
 * the card can grow like a typewriter. `blocks` holds the collapsible pieces
 * (reasoning, tool calls) that are folded away by default.
 */
export interface ActivityCard {
  /** Telegram message id of the card; undefined until the first send. */
  messageId?: number
  /** Status line — always visible. */
  status: string
  /** Assistant text accumulated so far (plain text while streaming). */
  stream: string
  /** Collapsible HTML blocks, newest last. */
  blocks: string[]
  /** Metrics footer (full card style only). */
  metrics?: string
  /** When the card was last written to Telegram. */
  lastEditAt: number
  /** Pending flush timer (Telegram allows ~1 edit per second per message). */
  timer?: ReturnType<typeof setTimeout>
  /** Set once the turn finished; the next turn starts a fresh card. */
  settled: boolean
  /** Tool call id → index in `blocks`, so a result can update its call line. */
  toolBlocks: Map<string, { index: number; args: string }>
  /** The body last written to Telegram; an unchanged body is not rewritten. */
  lastBody: string
  /** When the current turn started, for the elapsed-time line. */
  startedAt: number
  /** Tool calls seen in this turn. */
  toolCount: number
  /** Reasoning blocks seen in this turn. */
  reasoningCount: number
  /**
   * Reasoning HTML collected in this turn, in arrival order. `edit` mode keeps
   * them here so turn/end can re-send them as durable messages before the
   * silent progress card (and its throttled edits) are removed.
   */
  reasoningBlocks: string[]
}

/** Minimum gap between two writes to the same Telegram message. */
const ACTIVITY_EDIT_INTERVAL_MS = 900

/** Blocks kept on a card before the oldest ones are dropped. */
const ACTIVITY_MAX_BLOCKS = 12

/** Elapsed time, compact: `13s`, `2m14s`, `1h05m`. */
export function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`
  return `${Math.floor(seconds / 3600)}h${String(Math.floor((seconds % 3600) / 60)).padStart(2, '0')}m`
}

export interface ActivityCardDeps {
  /** Telegram client used for the silent send / in-place edit / delete. */
  client: TelegramClientLike
  /** How progress and the final answer reach the chat (fixed at construction). */
  pushMode: PushMode
  /** Warn-level diagnostics (card update failures). */
  warn: (message: string) => void
  /** Error redaction before logging (token never reaches the log). */
  redact: (value: unknown) => string
}

/**
 * The live-card board: one card per conversation, created on demand, updated
 * in place. Ownership of the card Map moved here from bridge (Track R 阶段 2);
 * every former bridge method keeps its exact semantics.
 */
export class ActivityCardBoard {
  /** convKey → 该对话的活动卡（阶段 2 话题化：同 chatId 不同话题各一张）。 */
  private readonly cards = new Map<string, ActivityCard>()
  private readonly deps: ActivityCardDeps

  constructor(deps: ActivityCardDeps) {
    this.deps = deps
  }

  /** The card of a conversation, if any; the event mirror reads card fields via this. */
  get(ref: ChatRef): ActivityCard | undefined {
    return this.cards.get(convKey(ref.chatId, ref.threadId))
  }

  /** The card of a conversation, created on demand. */
  activityFor(ref: ChatRef): ActivityCard {
    const key = convKey(ref.chatId, ref.threadId)
    const existing = this.cards.get(key)
    if (existing !== undefined) return existing
    const card: ActivityCard = {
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
      reasoningBlocks: [],
    }
    this.cards.set(key, card)
    return card
  }

  /**
   * Start a fresh card for a new turn. The previous card stays in the chat as
   * history — one card per turn keeps the thread readable and stops the body
   * from growing past Telegram's 4096-character limit.
   */
  startActivity(ref: ChatRef, status: string): ActivityCard {
    const key = convKey(ref.chatId, ref.threadId)
    const previous = this.cards.get(key)
    if (previous !== undefined) {
      // Flush whatever the previous turn had, then let it be history.
      void this.flushActivity(ref)
      this.cards.delete(key)
    }
    const card = this.activityFor(ref)
    card.status = status
    this.scheduleActivity(ref)
    return card
  }

  /** Render the card body: `result` keeps a bare status line, `edit` shows everything. */
  renderActivityBody(card: ActivityCard): string {
    if (this.deps.pushMode === 'result') return card.status
    const parts: string[] = [`<b>${escapeHtml(card.status)}</b>`]
    if (card.stream.length > 0) parts.push(escapeHtml(card.stream))
    for (const block of card.blocks) parts.push(block)
    if (card.metrics !== undefined) parts.push(`<i>${escapeHtml(card.metrics)}</i>`)
    return parts.join('\n\n')
  }

  /**
   * Write the card to Telegram, throttled to roughly one edit per second —
   * that is the practical limit for editing a single message. The newest state
   * wins: a burst of events coalesces into one write.
   */
  scheduleActivity(ref: ChatRef): void {
    const card = this.cards.get(convKey(ref.chatId, ref.threadId))
    if (card === undefined) return
    const wait = ACTIVITY_EDIT_INTERVAL_MS - (Date.now() - card.lastEditAt)
    if (wait <= 0) {
      void this.flushActivity(ref)
      return
    }
    if (card.timer !== undefined) return
    card.timer = setTimeout(() => {
      card.timer = undefined
      void this.flushActivity(ref)
    }, wait)
    if (typeof (card.timer as { unref?: () => void }).unref === 'function') {
      (card.timer as { unref: () => void }).unref()
    }
  }

  /**
   * Send or edit the card. A failed edit (the message was deleted, or Telegram
   * rejected it) falls back to a fresh card so the work is never lost.
   */
  async flushActivity(ref: ChatRef, retried = false): Promise<void> {
    const card = this.cards.get(convKey(ref.chatId, ref.threadId))
    if (card === undefined) return
    if (card.timer !== undefined) {
      clearTimeout(card.timer)
      card.timer = undefined
    }
    const body = this.renderActivityBody(card)
    if (body.length === 0 || body === card.lastBody) return
    const parseMode = 'HTML'
    try {
      if (card.messageId === undefined) {
        // The progress card is silent on purpose: it must not ping the phone.
        // The final answer is delivered as a notifying message at turn/end.
        const sent = await this.deps.client.sendMessage(ref.chatId, body, parseMode, undefined, true, ref.threadId)
        const id = sent?.message_id
        if (typeof id !== 'number') return
        card.messageId = id
      } else {
        // R2：edit 用 chatId+messageId 定位（消息本就在话题内），不带 thread。
        const edited = await this.deps.client.editMessageText?.(ref.chatId, card.messageId, body, parseMode)
        if (edited === false) {
          // The message is gone (deleted, or too old to edit): start over.
          card.messageId = undefined
          if (!retried) {
            await this.flushActivity(ref, true)
            return
          }
        }
      }
      card.lastBody = body
      card.lastEditAt = Date.now()
    } catch (err) {
      this.deps.warn(`dsh-telegram-channel: activity card update failed: ${this.deps.redact(err)}`)
    }
  }

  /** Replace the status line of the card. */
  setActivityStatus(ref: ChatRef, status: string): void {
    const card = this.cards.get(convKey(ref.chatId, ref.threadId))
    if (card === undefined) return
    // Only `edit` rewrites the card mid-turn; `result` keeps its first status.
    if (this.deps.pushMode !== 'edit') return
    if (card.status === status) return
    card.status = status
    this.scheduleActivity(ref)
  }

  /**
   * Append a collapsible block (reasoning, tool call) to the card. The oldest
   * blocks are dropped when the card would grow too long.
   */
  async addActivityBlock(
    ref: ChatRef,
    html: string,
    callId?: string,
    args?: string,
  ): Promise<void> {
    // A tool call may arrive without a turn/start (a resumed session, a host
    // quirk): create the card on demand rather than dropping the event.
    const isNew = this.cards.get(convKey(ref.chatId, ref.threadId)) === undefined
    const card = this.activityFor(ref)
    card.blocks.push(html)
    while (card.blocks.length > ACTIVITY_MAX_BLOCKS) {
      const dropped = card.blocks.shift()
      if (dropped === undefined) break
      for (const [key, entry] of card.toolBlocks) {
        if (entry.index === 0) card.toolBlocks.delete(key)
        else card.toolBlocks.set(key, { index: entry.index - 1, args: entry.args })
      }
    }
    if (callId !== undefined) {
      card.toolBlocks.set(callId, { index: card.blocks.length - 1, args: args ?? '' })
    }
    // The first block creates the message: that send is awaited, so the caller
    // knows the card exists. Later edits are throttled and fire-and-forget.
    if (isNew) await this.flushActivity(ref)
    else this.scheduleActivity(ref)
  }

  /**
   * Update the summary line of a tool call once its result arrives: one line
   * that says what happened, with the arguments kept in the folded detail.
   */
  updateActivityTool(ref: ChatRef, callId: string, summary: string, outcome: string): void {
    const card = this.cards.get(convKey(ref.chatId, ref.threadId))
    if (card === undefined) return
    const entry = card.toolBlocks.get(callId)
    if (entry === undefined) return
    const detail = [entry.args, outcome].filter((part) => part.length > 0).join('\n\n')
    card.blocks[entry.index] = spoilerBlock(`🛠 ${summary}`, detail)
    this.scheduleActivity(ref)
  }

  /** Drop a conversation's card (the conversation is gone, or the plugin is stopping). */
  clearActivity(ref: ChatRef): void {
    const key = convKey(ref.chatId, ref.threadId)
    const card = this.cards.get(key)
    if (card?.timer !== undefined) clearTimeout(card.timer)
    this.cards.delete(key)
  }

  /** End-of-turn cleanup: forget the card and delete its silent Telegram message. */
  async disposeCard(ref: ChatRef): Promise<void> {
    const card = this.cards.get(convKey(ref.chatId, ref.threadId))
    this.clearActivity(ref)
    if (card?.messageId !== undefined && this.deps.client.deleteMessage !== undefined) {
      try {
        // R2：delete 用 chatId+messageId 定位（消息本就在话题内），不带 thread。
        await this.deps.client.deleteMessage(ref.chatId, card.messageId)
      } catch {
        // The message may already be gone (deleted by the user); nothing to do.
      }
    }
  }
}
