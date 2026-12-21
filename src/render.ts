/**
 * render.ts —— Telegram 发送层收敛模块（Track R 阶段 1，迁自 bridge.ts）。
 *
 * 职责：把出站发送的公共层从 bridge 抽出——deliverHtml（M7 先渲染后分块）、sendHtml、
 * withRetry、deliverNotice、enqueueNotice（per-chat 串行队列）、spoilerBlock（B6 统一转义）
 * 与 redact 脱敏。client.sendMessage 直调在此收敛；bridge 保留同名薄代理，公共行为不变。
 *
 * 约束：本模块不依赖 bridge（避免循环依赖）；只依赖 format/client 的类型与纯函数。
 */
import { escapeHtml, renderHtmlChunks } from './format.js'
import { splitRichMarkdown } from './rich-format.js'
import type { InlineKeyboardMarkup, TelegramClientLike } from './client.js'

/**
 * token 脱敏纯函数：把错误信息中的 token 全部替换为 `***`。
 * 发送层与 bridge 日志共用同一脱敏实现（迁移自 bridge 的 redact）。
 */
export function redactToken(value: unknown, token: string): string {
  const message = value instanceof Error ? value.message : String(value)
  return message.split(token).join('***')
}

/**
 * Collapsible block: Telegram shows it as "expandable quote", hidden by default.
 * B6：title 在此统一转义——调用方传原始文本，既防漏转义也防双重转义。
 */
export function spoilerBlock(title: string, body: string, limit = 3000): string {
  const text = body.length > limit ? `${body.slice(0, limit)}\n…（已截断）` : body
  return `<blockquote expandable>${escapeHtml(title)}\n<pre>${escapeHtml(text)}</pre></blockquote>`
}

/**
 * Rich Message API（Bot API sendRichMessage）不可用的错误识别。迁自 bridge.ts
 * （Track R 阶段 3）：deliverRich 依赖它决定是否整体降级到 HTML。
 */
export function isRichUnsupportedError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err)
  return /method not found|unknown method|not found|404|bad request|can't parse|rich message/i.test(message)
}

/** 发送层所需的宿主能力缝隙：bridge 注入自己的 client/sleep/长度上限/脱敏/logger。 */
export interface DeliveryContext {
  /** sendMessage 用于 HTML/notice；sendRichMessage 用于 rich 降级（Track R 阶段 3）。 */
  client: Pick<TelegramClientLike, 'sendMessage' | 'sendRichMessage'>
  sleep: (ms: number) => Promise<void>
  maxMessageLength: number
  redact(value: unknown): string
  logger: { warn(message: unknown): void; error(message: unknown): void }
  /**
   * Track R 阶段 3（自 bridge.deliver 迁入）：rich 降级所需的渲染模式缝隙。
   * modeFor 决定该聊天用 rich 还是 html；renderPrefs 为降级时清掉的 per-chat
   * 覆盖；saveBindings 持久化降级；setRenderingMode 设置全局回退。
   */
  modeFor: (chatId: number) => 'rich' | 'html'
  renderPrefs: Map<string, 'rich' | 'html'>
  saveBindings: () => void
  setRenderingMode: (mode: 'rich' | 'html') => void
}

/**
 * 发送层：封装出站消息的重试、分块、降级与 per-chat 串行通知队列。
 * noticeQueue 状态随迁（原 bridge.noticeQueue），stop() 经 clearNotices() 清空。
 */
export class DeliveryLayer {
  private readonly ctx: DeliveryContext
  /** chatId → serialized notice chain (prevents 429 storms)。 */
  private readonly noticeQueue = new Map<string, Promise<unknown>>()

  constructor(ctx: DeliveryContext) {
    this.ctx = ctx
  }

  /** Retry an outbound call with capped linear backoff (500ms, 1s, 2s… max 4s). */
  async withRetry<T>(fn: () => Promise<T>, tries = 3): Promise<T> {
    let lastErr: unknown
    for (let attempt = 1; attempt <= tries; attempt++) {
      try {
        return await fn()
      } catch (err) {
        lastErr = err
        if (attempt < tries) await this.ctx.sleep(Math.min(500 * 2 ** (attempt - 1), 4000))
      }
    }
    throw lastErr
  }

  /**
   * M7：先渲染后切分。renderHtmlChunks 保证每块 UTF-16 长度 ≤ maxMessageLength，
   * 避免「先切 markdown 再渲染」时 HTML 转义膨胀超限、被 Telegram 拒收而整条丢失。
   */
  async deliverHtml(chatId: number, markdown: string, messageThreadId?: number): Promise<void> {
    const chunks = renderHtmlChunks(markdown, this.ctx.maxMessageLength)
    for (const chunk of chunks) {
      try {
        await this.withRetry(() => this.ctx.client.sendMessage(chatId, chunk, 'HTML', undefined, undefined, messageThreadId))
      } catch {
        try {
          // HTML 发送失败：去标签降级为纯文本兜底（与 sendHtml 的 fallback 一致），不丢内容。
          await this.withRetry(() => this.ctx.client.sendMessage(chatId, chunk.replace(/<[^>]+>/g, ''), undefined, undefined, undefined, messageThreadId))
        } catch (err) {
          this.ctx.logger.error(this.ctx.redact(err))
        }
      }
    }
  }

  /**
   * 渲染 markdown 并以 rich 优先投递；Rich Message API 不可用或持久失败时整体
   * 降级 HTML。迁自 bridge.deliver（Track R 阶段 3），行为逐字不变：
   * - 非 html 模式先试 rich（splitRichMarkdown 分块 + withRetry）；
   * - 首块即报「rich 不支持」→ 全局降级（renderingMode=html、清 per-chat rich
   *   覆盖、saveBindings），改走 deliverHtml；
   * - rich 持久失败 → 记日志后降级 HTML，不丢消息。
   */
  async deliverRich(chatId: number, markdown: string, messageThreadId?: number): Promise<void> {
    if (this.ctx.modeFor(chatId) !== 'html') {
      let sentAny = false
      try {
        const chunks = splitRichMarkdown(markdown)
        for (const chunk of chunks) {
          try {
            // Per-chunk retry: transient network blips must not drop a reply.
            await this.withRetry(() => this.ctx.client.sendRichMessage(chatId, chunk, messageThreadId))
            sentAny = true
          } catch (err) {
            if (!sentAny && isRichUnsupportedError(err)) {
              this.ctx.logger.warn(
                'dsh-telegram-channel: Rich Message API unavailable, falling back to HTML rendering',
              )
              this.ctx.setRenderingMode('html')
              // Rich API being gone is a server-wide fact: per-chat rich overrides
              // must not bypass the global downgrade (modeFor prefers the override).
              for (const [key, mode] of this.ctx.renderPrefs) {
                if (mode === 'rich') this.ctx.renderPrefs.delete(key)
              }
              this.ctx.saveBindings()
              await this.deliverHtml(chatId, markdown, messageThreadId)
              return
            }
            throw err
          }
        }
        return
      } catch (err) {
        // Persistent rich failure → HTML fallback instead of dropping the message.
        this.ctx.logger.warn(`dsh-telegram-channel: rich deliver failed (${this.ctx.redact(err)}), falling back to HTML`)
      }
    }
    await this.deliverHtml(chatId, markdown, messageThreadId)
  }

  /** HTML 发送；失败去标签降级为纯文本（与 deliverHtml 的 fallback 一致）。 */
  async sendHtml(chatId: number, html: string, keyboard?: InlineKeyboardMarkup, messageThreadId?: number): Promise<void> {
    try {
      await this.withRetry(() => this.ctx.client.sendMessage(chatId, html, 'HTML', keyboard, undefined, messageThreadId))
    } catch (err) {
      this.ctx.logger.warn(`dsh-telegram-channel: HTML send failed, falling back: ${this.ctx.redact(err)}`)
      await this.ctx.client.sendMessage(chatId, html.replace(/<[^>]+>/g, ''), undefined, keyboard, undefined, messageThreadId)
    }
  }

  /**
   * Send a notice; a leading `> ` keeps the quote look via a plain-text `> `
   * prefix. NB: NOT `<blockquote>` HTML — older Telegram clients cannot render
   * the blockquote entity at all and show the whole message as “not supported”.
   * Falls back to plain text when the send fails — a notice is never lost.
   */
  async deliverNotice(chatId: number, text: string, keyboard?: InlineKeyboardMarkup, messageThreadId?: number): Promise<void> {
    const quoted = text.startsWith('> ')
    const body = quoted ? text.slice(2) : text
    try {
      await this.withRetry(() => this.ctx.client.sendMessage(chatId, quoted ? `> ${body}` : body, undefined, keyboard, undefined, messageThreadId))
      return
    } catch (err) {
      this.ctx.logger.error(this.ctx.redact(err))
    }
  }

  /**
   * Serialized per-chat notice chain — bursts can't race into Telegram 429s.
   * 队列键保持 chat 级（同 chat 的通知串行，防 429）；threadId 只影响投递目标。
   */
  enqueueNotice(chatId: number, text: string, keyboard?: InlineKeyboardMarkup, messageThreadId?: number): Promise<void> {
    const key = String(chatId)
    const prev = this.noticeQueue.get(key) ?? Promise.resolve()
    const next = prev.then(() => this.deliverNotice(chatId, text, keyboard, messageThreadId)).catch(() => {})
    this.noticeQueue.set(key, next)
    return next
  }

  /** bridge stop() 时清空通知队列（原 bridge.noticeQueue.clear()）。 */
  clearNotices(): void {
    this.noticeQueue.clear()
  }
}
