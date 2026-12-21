import { EnvHttpProxyAgent, fetch as undiciFetch } from 'undici'

export interface TelegramUser {
  id: number
  is_bot?: boolean
  first_name?: string
  username?: string
}

export interface TelegramChat {
  id: number
  type: string
  title?: string
  username?: string
}

/** `getChat` result for a private chat: the user's display fields ride on the chat. */
export interface TelegramChatInfo extends TelegramChat {
  first_name?: string
  last_name?: string
}
export interface TelegramPhotoSize {
  file_id: string
  file_unique_id: string
  width: number
  height: number
  file_size?: number
}

export interface TelegramDocument {
  file_id: string
  file_unique_id: string
  file_name?: string
  mime_type?: string
  file_size?: number
}

export interface TelegramMessage {
  message_id: number
  date: number
  chat: TelegramChat
  from?: TelegramUser
  text?: string
  /** Media caption (photos/documents); TG puts it here, not in `text`. */
  caption?: string
  photo?: TelegramPhotoSize[]
  document?: TelegramDocument
  /** Album grouping id: several photo updates share one media_group_id. */
  media_group_id?: string
  /** Private-chat topic (Bot API 10.5): the topic this message belongs to.
   *  Absent on main-thread/legacy messages (phase-0 G2). */
  message_thread_id?: number
  /** `true` when the message lives inside a topic (Bot API 10.5). */
  is_topic_message?: boolean
}

export interface TelegramFile {
  file_id: string
  file_unique_id: string
  file_size?: number
  file_path?: string
}

export interface TelegramCallbackQuery {
  id: string
  from: TelegramUser
  message?: TelegramMessage
  data?: string
}

export interface TelegramUpdate {
  update_id: number
  message?: TelegramMessage
  callback_query?: TelegramCallbackQuery
}

export interface InlineKeyboardButton {
  text: string
  /** 回调按钮数据；与 `url` 二选一（Telegram 限制：每个按钮只能有一种动作）。 */
  callback_data?: string
  /** URL 按钮（阶段 3 话题深链「打开话题」等）。 */
  url?: string
}

export interface InlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][]
}

export interface TelegramBotCommand {
  command: string
  description: string
}

/** A private-chat topic (Bot API 10.5), as returned by `createForumTopic`. */
export interface ForumTopic {
  message_thread_id: number
  name: string
  icon_color?: number
  icon_custom_emoji_id?: string
}

/**
 * `setMySettings` payload — the bot-wide private-topics switches
 * (Bot API 10.5). Flipping these affects EVERY private chat of the bot;
 * any other settings fields a future API adds pass through untouched.
 */
export interface TelegramBotSettings {
  has_topics_enabled?: boolean
  has_topic_sidebar?: boolean
  allows_users_to_create_topics?: boolean
}

export interface TelegramInputRichMessage {
  markdown: string
  skip_entity_detection?: boolean
}

export interface TelegramClientOptions {
  fetch?: typeof fetch
  baseUrl?: string
  pollingTimeoutSec?: number
  /** Per-attempt deadline for regular Bot API calls (default 30s). */
  requestTimeoutMs?: number
  /** Deadline for a single file download attempt (default 120s). */
  fileTimeoutMs?: number
  /** Hard cap on bytes a single downloadFile may accumulate (default 20 MiB). */
  maxDownloadBytes?: number
  /** How many downloadFile calls may run at once (default 2). */
  maxDownloadConcurrency?: number
}

/**
 * An error the Bot API itself reported (`ok: false`). Retrying it would be
 * pointless — the same request would fail the same way.
 */
class TelegramApiError extends Error {}

/** Cap on the messageThreads fallback map (design D5): oldest entries evict first. */
const MESSAGE_THREADS_LIMIT = 2_000

/** A usable topic id: a positive integer. Anything else means "no thread". */
function isTopicThreadId(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

export interface TelegramClientLike {
  getMe(): Promise<TelegramUser>
  /** `getChat` — resolves an id or `@username`; optional so partial mocks still satisfy the type. */
  getChat?(chatId: number | string): Promise<TelegramChatInfo>
  getUpdates(offset?: number, signal?: AbortSignal): Promise<TelegramUpdate[]>
  sendMessage(
    chatId: number,
    text: string,
    parseMode?: string,
    replyMarkup?: InlineKeyboardMarkup,
    /** `true` for the silent progress card: it must not ping the phone. */
    disableNotification?: boolean,
    /** Private-chat topic (Bot API 10.5): deliver into this thread.
     *  Omitted (or not a positive integer) = the chat's default thread,
     *  i.e. the legacy behavior. */
    messageThreadId?: number,
  ): Promise<TelegramMessage>
  /** Rewrite a sent message (used to mark an answered question). */
  editMessageText?(
    chatId: number,
    messageId: number,
    text: string,
    parseMode?: string,
    replyMarkup?: InlineKeyboardMarkup | null,
  ): Promise<TelegramMessage | boolean>
  /** Replace/remove the inline keyboard of a sent message. */
  editMessageReplyMarkup?(
    chatId: number,
    messageId: number,
    replyMarkup?: InlineKeyboardMarkup | null,
  ): Promise<boolean>
  /** Delete a message the bot sent (cleanup of the silent progress card). */
  deleteMessage?(chatId: number, messageId: number): Promise<boolean>
  sendRichMessage(chatId: number, markdown: string, messageThreadId?: number): Promise<TelegramMessage>
  sendChatAction(chatId: number, action: string, messageThreadId?: number): Promise<boolean>
  answerCallbackQuery(callbackQueryId: string, text?: string): Promise<boolean>
  setMyCommands(commands: TelegramBotCommand[]): Promise<boolean>
  /** Russian profile text shown on the bot's card before the first message. */
  setMyDescription(description: string): Promise<boolean>
  /** One-line blurb used in bot lists and shares. */
  setMyShortDescription(shortDescription: string): Promise<boolean>
  /** Bot API 10.5: flip the bot-wide private-topics switches (affects every private chat). */
  setMySettings?(settings: TelegramBotSettings): Promise<boolean>
  /** Create a private-chat topic; the result carries its `message_thread_id`. */
  createForumTopic?(
    chatId: number,
    name: string,
    opts?: { icon_color?: number; icon_custom_emoji_id?: string },
  ): Promise<ForumTopic>
  /** Rename a topic (the whole name must stay ≤128 Unicode code points). */
  editForumTopic?(chatId: number, messageThreadId: number, name: string): Promise<boolean>
  /** Pin a message in the chat (the pin bar is chat-level; phase-0 G9). */
  pinChatMessage?(chatId: number, messageId: number): Promise<boolean>
  /** Remove the pin from a message. */
  unpinChatMessage?(chatId: number, messageId: number): Promise<boolean>
  /** Topic id of a message this client sent into a topic — a defensive
   *  fallback for callbacks whose `message` lacks `message_thread_id` (D5). */
  threadOfMessage?(chatId: number, messageId: number): number | undefined
  /** Resolve a file_id to a file_path (downloadable URL suffix). */
  getFile(fileId: string): Promise<TelegramFile>
  /** Download file bytes from the Bot API file endpoint (GET, proxy-aware). */
  downloadFile(filePath: string): Promise<Uint8Array>
}

function resolveProxyUrl(): string | undefined {
  return (
    process.env.HTTPS_PROXY
    || process.env.HTTP_PROXY
    || process.env.https_proxy
    || process.env.http_proxy
    || undefined
  )
}

/**
 * Node's global `fetch` ignores HTTP(S)_PROXY unless `NODE_USE_ENV_PROXY=1`.
 * Undici's EnvHttpProxyAgent honors the env vars (and NO_PROXY).
 */
function createDefaultFetch(): typeof fetch {
  if (!resolveProxyUrl()) return globalThis.fetch
  const agent = new EnvHttpProxyAgent()
  const proxied = ((input: RequestInfo | URL, init?: RequestInit) =>
    undiciFetch(input as string | URL, {
      ...(init as Record<string, unknown>),
      dispatcher: agent,
    })) as unknown as typeof fetch
  return proxied
}

export class TelegramClient implements TelegramClientLike {
  private readonly token: string
  private readonly fetchImpl: typeof fetch
  private readonly baseUrl: string
  private readonly pollingTimeoutSec: number
  private readonly requestTimeoutMs: number
  private readonly fileTimeoutMs: number
  private readonly maxDownloadBytes: number
  private readonly maxDownloadConcurrency: number
  /** downloadFile semaphore: currently running downloads + FIFO waiter queue. */
  private downloadActive = 0
  private readonly downloadWaiters: Array<() => void> = []
  /**
   * `${chatId}:${messageId}` → topic id, for messages this client sent into a
   * topic. Only a fallback for callbacks whose `message` lacks the thread id
   * (phase-0 G4: they carry it, so this stays defensive); lost on restart.
   * Bounded: past the cap the oldest registration (Map insertion order) goes.
   */
  private readonly messageThreads = new Map<string, number>()

  constructor(token: string, options: TelegramClientOptions = {}) {
    if (!token) {
      throw new Error('bot token is required')
    }
    this.token = token
    this.fetchImpl = options.fetch ?? createDefaultFetch()
    this.baseUrl = options.baseUrl ?? 'https://api.telegram.org'
    this.pollingTimeoutSec = options.pollingTimeoutSec ?? 30
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000
    this.fileTimeoutMs = options.fileTimeoutMs ?? 120_000
    this.maxDownloadBytes = options.maxDownloadBytes ?? 20 * 1024 * 1024
    this.maxDownloadConcurrency = Math.max(1, options.maxDownloadConcurrency ?? 2)
  }

  private redact(message: string): string {
    return message.split(this.token).join('***')
  }

  /** Register a message sent into a topic so a thread-less callback can find it (D5). */
  private rememberThread(chatId: number, messageId: number, threadId: number): void {
    const key = `${chatId}:${messageId}`
    // Re-setting an existing key keeps its position, so delete first: the
    // eviction below then drops the least recently registered entry first.
    this.messageThreads.delete(key)
    this.messageThreads.set(key, threadId)
    while (this.messageThreads.size > MESSAGE_THREADS_LIMIT) {
      const oldest = this.messageThreads.keys().next()
      if (oldest.done === true) break
      this.messageThreads.delete(oldest.value)
    }
  }

  /** Topic id of a message this client sent into a topic, when remembered. */
  threadOfMessage(chatId: number, messageId: number): number | undefined {
    return this.messageThreads.get(`${chatId}:${messageId}`)
  }

  private async call<T>(method: string, body?: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const url = `${this.baseUrl}/bot${this.token}/${method}`
    // A long poll holds the request open for `pollingTimeoutSec`; give it a grace
    // margin so a healthy poll is never cut short, while a wedged connection
    // still times out instead of pinning the bridge forever. Every other method
    // gets the plain per-request deadline.
    const deadlineMs = method === 'getUpdates'
      ? (this.pollingTimeoutSec + 15) * 1000
      : this.requestTimeoutMs
    let lastError: unknown
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      // Each attempt gets a FRESH deadline: a retry must not inherit the
      // previous attempt's (already spent) timeout.
      const attemptController = new AbortController()
      const timer = setTimeout(() => attemptController.abort(), deadlineMs)
      try {
        const init: RequestInit = {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        }
        if (body !== undefined) {
          init.body = JSON.stringify(body)
        }
        // Merge the per-attempt deadline with the caller's signal: a shutdown or
        // config reload aborts the request immediately; only the deadline fires
        // on its own when Telegram goes quiet.
        init.signal = signal === undefined
          ? attemptController.signal
          : AbortSignal.any([attemptController.signal, signal])
        const response = await this.fetchImpl(url, init)
        const json = (await response.json()) as { ok: boolean; result: T; description?: string }
        if (!json.ok) {
          throw new TelegramApiError(json.description ?? 'Telegram API error')
        }
        return json.result
      } catch (err) {
        lastError = err
        // A Bot API error (bad token, unknown method) will not fix itself.
        if (err instanceof TelegramApiError) break
        // Shutting down or reloading the bridge must not be retried.
        if (signal?.aborted) break
        // An internal deadline expiry or a transport failure is worth one more
        // try: a reverse proxy that closes an idle keep-alive connection makes
        // the next request on that socket fail with ECONNRESET, and undici dials
        // a fresh one on retry.
        if (attempt < 2) continue
      } finally {
        clearTimeout(timer)
      }
    }
    const message = lastError instanceof Error ? lastError.message : String(lastError)
    throw new Error(this.redact(message))
  }

  async getMe(): Promise<TelegramUser> {
    return this.call<TelegramUser>('getMe')
  }

  async getChat(chatId: number | string): Promise<TelegramChatInfo> {
    return this.call<TelegramChatInfo>('getChat', { chat_id: chatId })
  }

  async getUpdates(offset?: number, signal?: AbortSignal): Promise<TelegramUpdate[]> {
    const body: Record<string, unknown> = {
      timeout: this.pollingTimeoutSec,
      allowed_updates: ['message', 'callback_query'],
    }
    if (offset !== undefined) {
      body.offset = offset
    }
    return this.call<TelegramUpdate[]>('getUpdates', body, signal)
  }

  async sendMessage(
    chatId: number,
    text: string,
    parseMode?: string,
    replyMarkup?: InlineKeyboardMarkup,
    disableNotification?: boolean,
    messageThreadId?: number,
  ): Promise<TelegramMessage> {
    const body: Record<string, unknown> = { chat_id: chatId, text }
    if (parseMode !== undefined) {
      body.parse_mode = parseMode
    }
    if (replyMarkup !== undefined) {
      body.reply_markup = replyMarkup
    }
    if (disableNotification !== undefined) {
      body.disable_notification = disableNotification
    }
    const threadId = isTopicThreadId(messageThreadId) ? messageThreadId : undefined
    if (threadId !== undefined) {
      body.message_thread_id = threadId
    }
    const message = await this.call<TelegramMessage>('sendMessage', body)
    if (threadId !== undefined && typeof message.message_id === 'number') {
      this.rememberThread(chatId, message.message_id, threadId)
    }
    return message
  }

  async editMessageText(
    chatId: number,
    messageId: number,
    text: string,
    parseMode?: string,
    replyMarkup?: InlineKeyboardMarkup | null,
  ): Promise<TelegramMessage | boolean> {
    const body: Record<string, unknown> = { chat_id: chatId, message_id: messageId, text }
    if (parseMode !== undefined) body.parse_mode = parseMode
    if (replyMarkup !== undefined) body.reply_markup = replyMarkup ?? { inline_keyboard: [] }
    return this.call<TelegramMessage | boolean>('editMessageText', body)
  }

  async editMessageReplyMarkup(
    chatId: number,
    messageId: number,
    replyMarkup?: InlineKeyboardMarkup | null,
  ): Promise<boolean> {
    return this.call<boolean>('editMessageReplyMarkup', {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: replyMarkup ?? { inline_keyboard: [] },
    })
  }

  async deleteMessage(chatId: number, messageId: number): Promise<boolean> {
    return this.call<boolean>('deleteMessage', { chat_id: chatId, message_id: messageId })
  }

  async sendRichMessage(chatId: number, markdown: string, messageThreadId?: number): Promise<TelegramMessage> {
    const body: Record<string, unknown> = {
      chat_id: chatId,
      rich_message: {
        markdown,
        skip_entity_detection: true,
      },
    }
    const threadId = isTopicThreadId(messageThreadId) ? messageThreadId : undefined
    if (threadId !== undefined) {
      body.message_thread_id = threadId
    }
    const message = await this.call<TelegramMessage>('sendRichMessage', body)
    if (threadId !== undefined && typeof message.message_id === 'number') {
      this.rememberThread(chatId, message.message_id, threadId)
    }
    return message
  }

  async sendChatAction(chatId: number, action: string, messageThreadId?: number): Promise<boolean> {
    const body: Record<string, unknown> = { chat_id: chatId, action }
    if (isTopicThreadId(messageThreadId)) {
      body.message_thread_id = messageThreadId
    }
    return this.call<boolean>('sendChatAction', body)
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<boolean> {
    const body: Record<string, unknown> = { callback_query_id: callbackQueryId }
    if (text !== undefined) body.text = text
    return this.call<boolean>('answerCallbackQuery', body)
  }

  async setMyCommands(commands: TelegramBotCommand[]): Promise<boolean> {
    return this.call<boolean>('setMyCommands', { commands })
  }

  async setMyDescription(description: string): Promise<boolean> {
    return this.call<boolean>('setMyDescription', { description })
  }

  async setMyShortDescription(shortDescription: string): Promise<boolean> {
    return this.call<boolean>('setMyShortDescription', { short_description: shortDescription })
  }

  async setMySettings(settings: TelegramBotSettings): Promise<boolean> {
    return this.call<boolean>('setMySettings', { ...settings })
  }

  async createForumTopic(
    chatId: number,
    name: string,
    opts?: { icon_color?: number; icon_custom_emoji_id?: string },
  ): Promise<ForumTopic> {
    return this.call<ForumTopic>('createForumTopic', {
      chat_id: chatId,
      name,
      ...(opts === undefined ? {} : opts),
    })
  }

  async editForumTopic(chatId: number, messageThreadId: number, name: string): Promise<boolean> {
    return this.call<boolean>('editForumTopic', {
      chat_id: chatId,
      message_thread_id: messageThreadId,
      name,
    })
  }

  async pinChatMessage(chatId: number, messageId: number): Promise<boolean> {
    return this.call<boolean>('pinChatMessage', { chat_id: chatId, message_id: messageId })
  }

  async unpinChatMessage(chatId: number, messageId: number): Promise<boolean> {
    return this.call<boolean>('unpinChatMessage', { chat_id: chatId, message_id: messageId })
  }

  async getFile(fileId: string): Promise<TelegramFile> {
    return this.call<TelegramFile>('getFile', { file_id: fileId })
  }

  /**
   * Reject anything that is not a plain relative TG file path: traversal (`..`),
   * absolute paths, drive letters, scheme-bearing URLs (http:/https:/file:) and
   * control characters all leave the `file/bot<token>/` prefix we control and
   * could redirect the request or escape the intended directory.
   */
  private validateDownloadPath(filePath: string): void {
    const invalid = 'Telegram file path must be a plain relative path'
    if (typeof filePath !== 'string' || filePath.length === 0) throw new Error(invalid)
    if (/[\u0000-\u001f\u007f?#]/.test(filePath)) throw new Error(invalid)
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(filePath)) throw new Error(invalid)
    if (filePath.startsWith('/') || filePath.startsWith('\\')) throw new Error(invalid)
    for (const segment of filePath.split(/[/\\]/)) {
      if (segment === '..' || segment === '.') throw new Error(invalid)
    }
  }

  private async acquireDownloadSlot(): Promise<void> {
    if (this.downloadActive < this.maxDownloadConcurrency) {
      this.downloadActive += 1
      return
    }
    await new Promise<void>((resolve) => {
      this.downloadWaiters.push(resolve)
    })
    // The slot is handed over directly by the releaser; no counter bump here.
  }

  private releaseDownloadSlot(): void {
    const next = this.downloadWaiters.shift()
    if (next !== undefined) {
      // Hand the slot straight to the next waiter; the counter stays put.
      next()
    } else {
      this.downloadActive -= 1
    }
  }

  /** Read a response body without ever buffering more than maxDownloadBytes. */
  private async readBoundedBody(response: Response): Promise<Uint8Array> {
    const tooBig = `Telegram file exceeds the ${String(this.maxDownloadBytes)}-byte download limit`
    const body = response.body
    if (body === null || typeof body.getReader !== 'function') {
      const buf = new Uint8Array(await response.arrayBuffer())
      if (buf.byteLength > this.maxDownloadBytes) throw new Error(tooBig)
      return buf
    }
    const reader = body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      total += value.byteLength
      if (total > this.maxDownloadBytes) {
        // Cancel instead of waiting for arrayBuffer(): a hostile or misconfigured
        // server must not be able to drive unbounded memory growth.
        await reader.cancel().catch(() => {})
        throw new Error(tooBig)
      }
      chunks.push(value)
    }
    const out = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      out.set(chunk, offset)
      offset += chunk.byteLength
    }
    return out
  }

  async downloadFile(filePath: string): Promise<Uint8Array> {
    let slotAcquired = false
    try {
      this.validateDownloadPath(filePath)
      await this.acquireDownloadSlot()
      slotAcquired = true
      const url = `${this.baseUrl}/file/bot${this.token}/${filePath}`
      const attemptController = new AbortController()
      const timer = setTimeout(() => attemptController.abort(), this.fileTimeoutMs)
      try {
        const response = await this.fetchImpl(url, { signal: attemptController.signal })
        if (!response.ok) {
          throw new Error(`Telegram file download failed: HTTP ${String(response.status)}`)
        }
        const declared = Number(response.headers.get('content-length'))
        if (Number.isFinite(declared) && declared > this.maxDownloadBytes) {
          throw new Error(`Telegram file exceeds the ${String(this.maxDownloadBytes)}-byte download limit`)
        }
        return await this.readBoundedBody(response)
      } finally {
        clearTimeout(timer)
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      throw new Error(this.redact(message))
    } finally {
      if (slotAcquired) this.releaseDownloadSlot()
    }
  }
}
