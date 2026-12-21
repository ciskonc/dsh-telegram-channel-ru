/**
 * history-page.ts —— 会话历史页（Track R 阶段 2，迁自 bridge.ts）。
 *
 * 职责：
 * - fetchHistoryPage：会话历史页读取（page() 优先、observeSession 日志游标、
 *   follow() snapshot 帧兜底——DSS 0.2 的 page({throughSeq:-1}) 返回空页的坑）；
 * - sessionLogCursor：不激活 Agent 的日志游标读取（sessionQuery.observeSession）；
 * - renderHistoryPage：原始记录 → Telegram 块（推理/工具调用按偏好折叠）；
 * - sendHistoryPage：发送一页历史 + 翻页/工具开关键盘；
 * - historyCursors Map 所有权与 M6 token（每页一个新 token，B5a hist/ht 回调
 *   校验）；H4 入口归属校验经 ownsSession 回调注入（不通过一律按过期处理）。
 *
 * 约束：本模块不得 import bridge（避免循环依赖）；client / ctx / ownsSession /
 * showHistoryTools / showReasoning / sendHtml / redact 经构造显式注入。
 * M7 范围说明：sendHistoryPage 不纳入 M7（历史页分块发送沿用 3500 字符缓冲，
 * 与 M7 的 deliverHtml 先渲染后切分路径无关）。
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  debugLog,
  hostService,
  HOST_CALL_TIMEOUT_MS,
  type HistoryAddress,
  type SessionControllerHost,
  type SessionQueryHost,
} from './host-api.js'
import { contentToText, reasoningToText } from './content.js'
import { escapeHtml, markdownToHtml } from './format.js'
import { spoilerBlock } from './render.js'
import { MSG } from './commands.js'
import { boundedSet, CACHE_LIMIT } from './bounded.js'
import { newPickerToken } from './pickers.js'
import type { InlineKeyboardButton, InlineKeyboardMarkup, TelegramClientLike } from './client.js'
import { convKey, type ChatRef } from './topic-key.js'

/** Пролистать историю назад: hist:<token>:<beforeSeq>. */
export const HIST_CB = 'hist:'
/** Переключить вызовы инструментов в истории: ht:<token>:on | ht:<token>:off. */
export const HIST_TOOLS_CB = 'ht:'

/** chatId → 历史页游标快照（M6 token + 翻页/日志游标）。 */
export interface HistoryCursor {
  sessionId: string
  /** M6：本页历史回调的 token（8 位 hex），sendPage 每次生成。 */
  token: string
  /** Курсор для кнопки «Раньше» (earliestSeq показанной страницы). */
  beforeSeq?: number
  /** beforeSeq, с которым была показана текущая страница: нужен для перерисовки. */
  prevBeforeSeq?: number
  /** Лог-курсор сессии из snapshot-кадра: `page()` без него отдаёт пустую страницу. */
  cursor?: number
}

export interface HistoryPageDeps {
  /** Telegram client used to send the page and its keyboard. */
  client: TelegramClientLike
  /** Cordis context for sessionController / sessionQuery host resolution. */
  ctx: Context
  /**
   * H4：history is readable only by the conversation bound to the session. Injected so
   * the ownership predicate stays owned by bridge (bindings map).
   */
  ownsSession: (ref: ChatRef, sessionId: string) => boolean
  /** Whether this chat wants tool calls in /history (bridge reasoningPrefs/historyToolPrefs). */
  showHistoryTools: (chatId: number) => boolean
  /** Whether this chat mirrors the model's reasoning (bridge reasoningPrefs). */
  showReasoning: (chatId: number) => boolean
  /** Send pre-rendered HTML (bridge DeliveryLayer.sendHtml); thread-aware. */
  sendHtml: (ref: ChatRef, html: string) => Promise<void>
  /** Error redaction before logging (token never reaches the log). */
  redact: (value: unknown) => string
  /** Warn-level diagnostics (history page / snapshot failures). */
  warn: (message: string) => void
}

/**
 * The history-page controller: owns the per-chat cursor snapshots (and their
 * M6 tokens) and sends one page of real session history at a time.
 */
export class HistoryPages {
  private readonly deps: HistoryPageDeps
  /** convKey → курсор для листания истории (beforeSeq) и признак «есть ещё»（阶段 2 话题化）. */
  private readonly cursors = new Map<string, HistoryCursor>()

  constructor(deps: HistoryPageDeps) {
    this.deps = deps
  }

  /** The current cursor snapshot of a conversation, if any (handleCallback reads it). */
  getCursor(ref: ChatRef): HistoryCursor | undefined {
    return this.cursors.get(convKey(ref.chatId, ref.threadId))
  }

  /** Send a history page to the conversation: paging plus a tool-calls on/off toggle. */
  async sendPage(ref: ChatRef, sessionId: string, beforeSeq?: number): Promise<void> {
    // H4 defense-in-depth: history is readable only by the conversation bound to the
    // session — a nonce or legacy button from anywhere else goes stale here.
    if (!this.deps.ownsSession(ref, sessionId)) {
      await this.deps.client.sendMessage(ref.chatId, MSG.PICKER_STALE, undefined, undefined, undefined, ref.threadId)
      return
    }
    const tools = this.deps.showHistoryTools(ref.chatId)
    // M6：每页一个新 token，开头就建条目——空页/无更多页也带可校验的 token。
    const token = newPickerToken()
    const key = convKey(ref.chatId, ref.threadId)
    const known = this.cursors.get(key)
    boundedSet(this.cursors, key, {
      sessionId,
      token,
      ...(known?.sessionId === sessionId
        ? { beforeSeq: known.beforeSeq, prevBeforeSeq: known.prevBeforeSeq, cursor: known.cursor }
        : {}),
    }, CACHE_LIMIT)
    // The host's page() reader needs the session log cursor. Reuse the stored
    // one ONLY when paging backwards (an "earlier" page, beforeSeq set) so it
    // keeps the snapshot it was taken from; a fresh latest-page request
    // (beforeSeq undefined) must re-derive the cursor via sessionLogCursor(),
    // otherwise events since the last /history stay invisible and the chat is
    // stuck on the very first (stale) page forever.
    const cursor = beforeSeq !== undefined && known?.sessionId === sessionId
      ? known.cursor
      : undefined
    const page = await this.fetchHistoryPage(sessionId, beforeSeq, 10, {
      tools,
      reasoning: this.deps.showReasoning(ref.chatId),
    }, cursor)
    if (!page) {
      await this.deps.client.sendMessage(ref.chatId, '历史不可用：宿主未返回会话页面。', undefined, undefined, undefined, ref.threadId)
      return
    }
    if (page.blocks.length === 0) {
      const empty = beforeSeq === undefined ? '该会话还没有消息。' : '没有更早的消息。'
      // Nothing rendered, but the toggle still has to be reachable (the last page
      // may hold nothing except hidden tool calls).
      await this.deps.client.sendMessage(ref.chatId, empty, undefined, this.historyKeyboard(false, tools, undefined, token), undefined, ref.threadId)
      return
    }
    // Group events into messages below the Telegram limit.
    let buffer = ''
    const flush = async (): Promise<void> => {
      if (!buffer.trim()) return
      await this.deps.sendHtml(ref, buffer)
      buffer = ''
    }
    for (const block of page.blocks) {
      if (buffer.length + block.length > 3500) await flush()
      buffer = buffer ? `${buffer}\n\n${block}` : block
    }
    await flush()
    boundedSet(this.cursors, key, {
      sessionId,
      token,
      beforeSeq: page.earliestSeq,
      prevBeforeSeq: beforeSeq,
      ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
    }, CACHE_LIMIT)
    await this.deps.client.sendMessage(
      ref.chatId,
      page.hasMore ? '已显示最新消息。更早的：' : '已显示全部会话历史。',
      undefined,
      this.historyKeyboard(page.hasMore, tools, page.earliestSeq, token),
      undefined,
      ref.threadId,
    )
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
  private async fetchHistoryPage(
    sessionId: string,
    beforeSeq?: number,
    maxMessages = 10,
    opts: { tools: boolean; reasoning: boolean } = { tools: true, reasoning: true },
    cursor?: number,
  ): Promise<{ blocks: string[]; earliestSeq?: number; hasMore: boolean; cursor?: number } | undefined> {
    // Records / Address 局部别名已迁至 host-api.ts（HistoryRecord / HistoryAddress）。
    const controller = hostService<SessionControllerHost>(this.deps.ctx, 'sessionController')
    if (!controller) {
      debugLog('fetchHistoryPage: no sessionController on this host')
      return undefined
    }
    const { page, follow } = controller
    if (typeof page !== 'function' && typeof follow !== 'function') {
      debugLog('fetchHistoryPage: sessionController has neither page() nor follow()')
      return undefined
    }
    const address: HistoryAddress = { kind: 'session', sessionId }
    const logCursor = typeof cursor === 'number' ? cursor : await this.sessionLogCursor(sessionId)

    // The cheap, non-activating read — newest page or an older one via beforeSeq.
    if (typeof page === 'function' && logCursor !== undefined) {
      try {
        const res = await page.call(controller, {
          address,
          throughSeq: logCursor,
          maxMessages,
          ...(beforeSeq === undefined ? {} : { beforeSeq }),
        }, AbortSignal.timeout(HOST_CALL_TIMEOUT_MS))
        return this.renderHistoryPage(res?.records, Boolean(res?.hasMore), logCursor, opts)
      } catch (err) {
        // Compacted/rotated log or a stale cursor: re-derive it and retry once.
        debugLog(`history page(throughSeq=${logCursor}, beforeSeq=${beforeSeq}) failed: ${String(err)}`)
      }
    }

    // Last resort: the host's snapshot frame carries the cursor, but follow()
    // activates a cold session, so this path is deliberately second.
    if (typeof follow === 'function') {
      try {
        const stream = follow.call(controller, { address, maxMessages },
          AbortSignal.timeout(HOST_CALL_TIMEOUT_MS))
        for await (const frame of stream) {
          if (frame?.type !== 'snapshot') continue
          return this.renderHistoryPage(frame.records, Boolean(frame.hasMore), frame.cursor, opts)
        }
        debugLog('history follow: stream ended without a snapshot frame')
        return undefined
      } catch (err) {
        this.deps.warn(`dsh-telegram-channel: history snapshot failed: ${this.deps.redact(err)}`)
        debugLog(`history follow failed: ${String(err)}`)
        return undefined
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
        }, AbortSignal.timeout(HOST_CALL_TIMEOUT_MS))
        return this.renderHistoryPage(res?.records, Boolean(res?.hasMore), cursor, opts)
      } catch (err) {
        this.deps.warn(`dsh-telegram-channel: history page failed: ${this.deps.redact(err)}`)
        debugLog(`fetchHistoryPage failed: ${String(err)}`)
        return undefined
      }
    }
    return undefined
  }

  /**
   * Session log cursor without activating the Agent (`page()` needs it).
   * `observeSession(id, {projectionMode: 'none'})` is the same read the host's
   * own `page()` performs, so it has no side effects on the session.
   */
  private async sessionLogCursor(sessionId: string): Promise<number | undefined> {
    const query = hostService<SessionQueryHost>(this.deps.ctx, 'sessionQuery')
    const observe = query?.observeSession
    if (typeof observe !== 'function') return undefined
    let observation: (Record<symbol, unknown> & { cursor?: number }) | undefined
    try {
      observation = await observe.call(query, sessionId, {
        signal: AbortSignal.timeout(HOST_CALL_TIMEOUT_MS),
        projectionMode: 'none',
      })
      return typeof observation?.cursor === 'number' ? observation.cursor : undefined
    } catch (err) {
      debugLog(`sessionQuery.observeSession failed: ${String(err)}`)
      return undefined
    } finally {
      const dispose = observation?.[Symbol.dispose]
      if (typeof dispose === 'function') {
        try { (dispose as () => void).call(observation) } catch {}
      }
    }
  }

  /** Turn raw page records into Telegram blocks (reasoning and tool calls per prefs). */
  private renderHistoryPage(
    records: Array<{ event?: { type?: string; seq?: number; data?: Record<string, unknown> } }> | undefined,
    hasMore: boolean,
    cursor: number | undefined,
    opts: { tools: boolean; reasoning: boolean },
  ): { blocks: string[]; earliestSeq?: number; hasMore: boolean; cursor?: number } {
    const blocks: string[] = []
    let earliest: number | undefined
    for (const record of records ?? []) {
      const event = record?.event
      if (!event?.type) continue
      if (typeof event.seq === 'number' && (earliest === undefined || event.seq < earliest)) earliest = event.seq
      const data = (event.data ?? {}) as {
        message?: { content?: unknown }
        source?: { kind?: string }
        name?: string
        arguments?: unknown
      }
      if (event.type === 'user/message') {
        if (data.source?.kind !== undefined && data.source.kind !== 'user') continue
        const text = contentToText(data.message?.content)
        if (text.trim()) blocks.push(`👤 <b>你</b>\n${escapeHtml(text)}`)
      } else if (event.type === 'assistant/message') {
        const content = data.message?.content
        const text = contentToText(content)
        // Reasoning first, like the live mirror: thought → answer.
        const reasoning = opts.reasoning ? reasoningToText(content).trim() : ''
        if (reasoning.length > 0) blocks.push(spoilerBlock(MSG.REASONING_TITLE, reasoning))
        if (text.trim()) blocks.push(`🤖 <b>助手</b>\n${markdownToHtml(text)}`)
      } else if (event.type === 'tool/call') {
        if (!opts.tools) continue
        const args = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? {})
        blocks.push(spoilerBlock(`🛠 ${String(data.name ?? 'tool')}`, args))
      }
    }
    return { blocks, earliestSeq: earliest, hasMore, ...(cursor === undefined ? {} : { cursor }) }
  }

  /** Controls under a history page: "earlier" (when known) + tool-calls toggle. */
  private historyKeyboard(
    hasMore: boolean,
    tools: boolean,
    earliestSeq: number | undefined,
    token: string,
  ): InlineKeyboardMarkup {
    const rows: InlineKeyboardButton[][] = []
    if (hasMore && earliestSeq !== undefined) {
      rows.push([{ text: MSG.HISTORY_EARLIER, callback_data: `${HIST_CB}${token}:${earliestSeq}` }])
    }
    rows.push([{
      text: tools ? MSG.HISTORY_TOOLS_ON : MSG.HISTORY_TOOLS_OFF,
      callback_data: `${HIST_TOOLS_CB}${token}:${tools ? 'off' : 'on'}`,
    }])
    return { inline_keyboard: rows }
  }
}
