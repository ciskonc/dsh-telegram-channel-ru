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

/** 发送层所需的宿主能力缝隙：bridge 注入自己的 client/sleep/长度上限/脱敏/logger。 */
export interface DeliveryContext {
  /** 仅用到 sendMessage；其余 client 能力仍归 bridge。 */
  client: Pick<TelegramClientLike, 'sendMessage'>
  sleep: (ms: number) => Promise<void>
  maxMessageLength: number
  redact(value: unknown): string
  logger: { warn(message: unknown): void; error(message: unknown): void }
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
  async deliverHtml(chatId: number, markdown: string): Promise<void> {
    const chunks = renderHtmlChunks(markdown, this.ctx.maxMessageLength)
    for (const chunk of chunks) {
      try {
        await this.withRetry(() => this.ctx.client.sendMessage(chatId, chunk, 'HTML'))
      } catch {
        try {
          // HTML 发送失败：去标签降级为纯文本兜底（与 sendHtml 的 fallback 一致），不丢内容。
          await this.withRetry(() => this.ctx.client.sendMessage(chatId, chunk.replace(/<[^>]+>/g, '')))
        } catch (err) {
          this.ctx.logger.error(this.ctx.redact(err))
        }
      }
    }
  }

  /** HTML 发送；失败去标签降级为纯文本（与 deliverHtml 的 fallback 一致）。 */
  async sendHtml(chatId: number, html: string, keyboard?: InlineKeyboardMarkup): Promise<void> {
    try {
      await this.withRetry(() => this.ctx.client.sendMessage(chatId, html, 'HTML', keyboard))
    } catch (err) {
      this.ctx.logger.warn(`dsh-telegram-channel: HTML send failed, falling back: ${this.ctx.redact(err)}`)
      await this.ctx.client.sendMessage(chatId, html.replace(/<[^>]+>/g, ''), undefined, keyboard)
    }
  }

  /**
   * Send a notice; a leading `> ` keeps the quote look via a plain-text `> `
   * prefix. NB: NOT `<blockquote>` HTML — older Telegram clients cannot render
   * the blockquote entity at all and show the whole message as “not supported”.
   * Falls back to plain text when the send fails — a notice is never lost.
   */
  async deliverNotice(chatId: number, text: string, keyboard?: InlineKeyboardMarkup): Promise<void> {
    const quoted = text.startsWith('> ')
    const body = quoted ? text.slice(2) : text
    try {
      await this.withRetry(() => this.ctx.client.sendMessage(chatId, quoted ? `> ${body}` : body, undefined, keyboard))
      return
    } catch (err) {
      this.ctx.logger.error(this.ctx.redact(err))
    }
  }

  /** Serialized per-chat notice chain — bursts can't race into Telegram 429s. */
  enqueueNotice(chatId: number, text: string, keyboard?: InlineKeyboardMarkup): Promise<void> {
    const key = String(chatId)
    const prev = this.noticeQueue.get(key) ?? Promise.resolve()
    const next = prev.then(() => this.deliverNotice(chatId, text, keyboard)).catch(() => {})
    this.noticeQueue.set(key, next)
    return next
  }

  /** bridge stop() 时清空通知队列（原 bridge.noticeQueue.clear()）。 */
  clearNotices(): void {
    this.noticeQueue.clear()
  }
}