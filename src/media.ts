/**
 * media.ts —— 媒体消息处理（Track R 阶段 2，迁自 bridge.ts）。
 *
 * 职责：
 * - 文本/图片文档的识别与下载预检（M2：getFile 报告的 file_size 先校验，
 *   超限不启动下载；下载后再按字节与 base64 线格式双重设限）；
 * - 相册（media_group_id）去抖累积：TG 把相册每张照片作为独立 update 发出，
 *   这里在 MEDIA_GROUP_WINDOW_MS 窗口内合并成一条 prompt（B6：mediaGroups
 *   有上限，被淘汰条目清掉未触发 timer，防迟到重复发送）；
 * - 图片经宿主 prompt RPC（apiProxy.sessions.prompt 或 sessionController.prompt，
 *   mode 'queue'）投递到绑定会话——与 Web composer 同一通道。
 *
 * 约束：本模块不得 import bridge；client / 绑定读取 / ensureLiveAgent /
 * enqueueNotice / followupBound 等经构造显式注入。mediaGroups 状态所有权在此。
 */
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { resolveApiProxy } from './apiproxy.js'
import { hostService, HOST_CALL_TIMEOUT_MS, type SessionControllerHost, type WireContentPart } from './host-api.js'
import { MSG } from './commands.js'
import type { Binding } from './bindings-store.js'
import type { TelegramClientLike, TelegramMessage } from './client.js'
import type { ChatRef } from './topic-key.js'

/** Host-admitted raster media types (@deepseek-ai/dsh-attachment). */
const IMAGE_MEDIA_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

/** Documents we can read as text: mime first, extension as a fallback. */
const TEXT_FILE_EXTENSIONS: readonly string[] = [
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.yaml', '.yml', '.csv', '.tsv', '.log',
  '.html', '.htm', '.xml', '.toml', '.ini', '.cfg', '.conf', '.gd', '.ts', '.tsx', '.js',
  '.jsx', '.py', '.sh', '.rs', '.go', '.java', '.kt', '.c', '.h', '.cpp', '.hpp', '.cs',
  '.lua', '.sql', '.css',
]
const TEXT_FILE_MIME_EXACT: readonly string[] = [
  'application/json', 'application/jsonl', 'application/xml', 'application/yaml',
  'application/x-yaml', 'application/toml', 'application/javascript', 'application/typescript',
  'application/x-sh', 'application/sql',
]
/** Cap on a document we inline into a prompt (a phone should not paste a book). */
export const MAX_TEXT_FILE_BYTES = 128 * 1024

/** Cap on image media (photos / image documents) — mirrors the client download cap. */
export const MAX_MEDIA_BYTES = 20 * 1024 * 1024

/** Album debounce window: TG emits each photo of an album as its own update. */
const MEDIA_GROUP_WINDOW_MS = 1200

/** B6：相册累积（mediaGroups）兜底上限；正常流程 timer 触发即清。 */
export const MEDIA_GROUP_LIMIT = 100

export function isImageDocument(doc: NonNullable<TelegramMessage['document']>): boolean {
  return typeof doc.mime_type === 'string' && IMAGE_MEDIA_TYPES.includes(doc.mime_type)
}

export function isTextDocument(doc: NonNullable<TelegramMessage['document']>): boolean {
  const mime = (doc.mime_type ?? '').toLowerCase()
  if (mime.startsWith('text/') || TEXT_FILE_MIME_EXACT.includes(mime)) return true
  const name = (doc.file_name ?? '').toLowerCase()
  return TEXT_FILE_EXTENSIONS.some((ext) => name.endsWith(ext))
}

export interface MediaDeps {
  /** Telegram client used for getFile / downloadFile / plain notices. */
  client: TelegramClientLike
  /** Cordis context for resolveApiProxy / hostService host resolution. */
  ctx: Context
  /** Binding of a conversation, if any; undefined when unbound（阶段 2 话题化）. */
  bindingFor: (ref: ChatRef) => Binding | undefined
  /** Drop a conversation's binding when its session can no longer be resumed. */
  onBindingStale: (ref: ChatRef) => void
  /** Resume / fetch the live agent of a session; undefined on failure. */
  ensureLiveAgent: (sessionId: string) => Promise<Agent | undefined>
  /** Mid-turn check: busySessions membership or a non-idle agent phase. */
  isBusy: (sessionId: string, agent: Agent | undefined) => boolean
  /** Deliver prompt text to the bound session (the text path's followupBound); thread-aware. */
  deliverBoundText: (ref: ChatRef, text: string) => Promise<void>
  /** Serialized per-chat notice chain (never lost, 429-safe); thread-aware. */
  enqueueNotice: (ref: ChatRef, text: string) => Promise<void>
  /** Error redaction before logging / user notices (token never leaks). */
  redact: (value: unknown) => string
  /** Error-level diagnostics (media-group timer failures). */
  logError: (message: string) => void
}

/**
 * Media handler: text documents inlined as prompt text, images admitted into
 * the bound session through the host prompt RPC, albums debounced into one
 * prompt. Ownership of the mediaGroups buffer moved here from bridge.
 */
export class MediaHandler {
  private readonly deps: MediaDeps
  /**
   * Album accumulation: `${chatId}:${media_group_id}` → parts buffered into one
   * prompt. 键保持 chat 级（media_group_id 由 Telegram 全局分配，跨话题唯一；
   * 阶段 2 话题化不改变该键——方案 §3.4）。entry 携带入站 ref（含 threadId），
   * timer 触发时按原话题投递。
   */
  private readonly mediaGroups = new Map<string, { ref: ChatRef; parts: WireContentPart[]; timer?: ReturnType<typeof setTimeout> }>()

  constructor(deps: MediaDeps) {
    this.deps = deps
  }

  /**
   * Download a text document and deliver it as prompt text (with the caption).
   * Binary documents are refused with an explicit notice — they would arrive as
   * mojibake, and there is no attachment seam for arbitrary files.
   */
  async handleTextDocument(ref: ChatRef, message: TelegramMessage): Promise<void> {
    const doc = message.document
    if (!doc) return
    if (!isTextDocument(doc)) {
      await this.deps.enqueueNotice(ref, MSG.FILE_UNSUPPORTED)
      return
    }
    if (this.deps.bindingFor(ref) === undefined) {
      await this.deps.client.sendMessage(ref.chatId, MSG.NEED_BIND, undefined, undefined, undefined, ref.threadId)
      return
    }
    if ((doc.file_size ?? 0) > MAX_TEXT_FILE_BYTES) {
      await this.deps.enqueueNotice(ref, MSG.FILE_TOO_LARGE(Math.floor(MAX_TEXT_FILE_BYTES / 1024)))
      return
    }
    try {
      const file = await this.deps.client.getFile(doc.file_id)
      if (!file.file_path) throw new Error('Telegram 未返回文件路径')
      // M2: pre-check the size getFile reports — do not even start the download
      // for an oversized document (the message-level check above can be stale).
      if (file.file_size !== undefined && file.file_size > MAX_TEXT_FILE_BYTES) {
        await this.deps.enqueueNotice(ref, MSG.FILE_TOO_LARGE(Math.floor(MAX_TEXT_FILE_BYTES / 1024)))
        return
      }
      const bytes = await this.deps.client.downloadFile(file.file_path)
      if (bytes.length > MAX_TEXT_FILE_BYTES) {
        await this.deps.enqueueNotice(ref, MSG.FILE_TOO_LARGE(Math.floor(MAX_TEXT_FILE_BYTES / 1024)))
        return
      }
      const text = Buffer.from(bytes).toString('utf8')
      const name = doc.file_name ?? '文件'
      const caption = message.caption?.trim()
      const body = [caption, `${MSG.FILE_HEADER(name)}\n\`\`\`\n${text}\n\`\`\``].filter(Boolean).join('\n\n')
      await this.deps.deliverBoundText(ref, body)
    } catch (err) {
      await this.deps.enqueueNotice(ref, MSG.FILE_FAILED(this.deps.redact(err)))
    }
  }

  /**
   * Extract wire prompt parts from a media message.
   * Returns undefined when the message carries no media at all; returns [] for
   * an unsupported media type (the user was already notified); otherwise the
   * caption text part (when present) followed by the image part.
   */
  async collectMediaParts(ref: ChatRef, message: TelegramMessage): Promise<WireContentPart[] | undefined> {
    const caption = message.caption?.trim()
    const textPart: WireContentPart | undefined = caption ? { type: 'text', text: caption } : undefined
    const withText = (part: WireContentPart): WireContentPart[] =>
      textPart ? [textPart, part] : [part]

    if (message.photo && message.photo.length > 0) {
      // TG photo sizes are ordered smallest → largest; the last is the best quality.
      const best = message.photo[message.photo.length - 1]!
      const part = await this.downloadImagePart(ref, best.file_id, 'image/jpeg')
      return part ? withText(part) : []
    }

    const doc = message.document
    if (doc) {
      if (!doc.mime_type || !IMAGE_MEDIA_TYPES.includes(doc.mime_type)) {
        await this.deps.enqueueNotice(ref, MSG.MEDIA_UNSUPPORTED)
        return []
      }
      const part = await this.downloadImagePart(ref, doc.file_id, doc.mime_type, doc.file_name)
      return part ? withText(part) : []
    }

    return undefined
  }

  /** Download one TG file and encode it as a canonical-base64 wire image part. */
  private async downloadImagePart(
    ref: ChatRef,
    fileId: string,
    mediaType: string,
    name?: string,
  ): Promise<WireContentPart | undefined> {
    try {
      const file = await this.deps.client.getFile(fileId)
      if (!file.file_path) throw new Error('Telegram 未返回文件路径')
      // M2: pre-check the size getFile reports — an oversized image is refused
      // before the download even starts.
      if (file.file_size !== undefined && file.file_size > MAX_MEDIA_BYTES) {
        await this.deps.enqueueNotice(
          ref,
          MSG.IMAGE_FAILED(`图片超过 ${Math.floor(MAX_MEDIA_BYTES / 1024 / 1024)}MB 上限`),
        )
        return undefined
      }
      const bytes = await this.deps.client.downloadFile(file.file_path)
      // Buffer base64 is canonical (standard alphabet, no whitespace) — the host
      // attachment admission rejects non-canonical forms outright.
      const data = Buffer.from(bytes).toString('base64')
      // M2 secondary cap: the base64 wire form must stay within the media budget
      // (~27MB for a 20MB source) even when the declared file_size was lying.
      if (data.length > Math.ceil(MAX_MEDIA_BYTES / 3) * 4 + 4) {
        await this.deps.enqueueNotice(
          ref,
          MSG.IMAGE_FAILED(`图片编码后超过 ${Math.floor(MAX_MEDIA_BYTES / 1024 / 1024)}MB 上限`),
        )
        return undefined
      }
      return { type: 'image', mediaType, data, ...(name === undefined ? {} : { name }) }
    } catch (err) {
      await this.deps.enqueueNotice(ref, MSG.IMAGE_FAILED(this.deps.redact(err)))
      return undefined
    }
  }

  /**
   * Album photos arrive as separate updates sharing a media_group_id — debounce
   * them into ONE prompt so an album does not spawn N sequential turns.
   */
  accumulateMediaGroup(ref: ChatRef, groupId: string, parts: WireContentPart[]): void {
    const key = `${String(ref.chatId)}:${groupId}`
    const existing = this.mediaGroups.get(key)
    if (existing) {
      clearTimeout(existing.timer)
      existing.parts.push(...parts)
    }
    const entry = existing ?? { ref, parts: [...parts] }
    entry.timer = setTimeout(() => {
      this.mediaGroups.delete(key)
      this.sendImageFollowup(entry.ref, entry.parts).catch((err) => {
        this.deps.logError(this.deps.redact(err))
      })
    }, MEDIA_GROUP_WINDOW_MS)
    // B6：有界写入 + 兜底淘汰；被淘汰条目须清掉未触发的 timer，防迟到重复发送。
    this.mediaGroups.delete(key)
    this.mediaGroups.set(key, entry)
    while (this.mediaGroups.size > MEDIA_GROUP_LIMIT) {
      const oldest = this.mediaGroups.keys().next().value
      if (oldest === undefined) break
      const stale = this.mediaGroups.get(oldest)
      if (stale?.timer !== undefined) clearTimeout(stale.timer)
      this.mediaGroups.delete(oldest)
    }
  }

  /**
   * Dispatch an image-bearing message to the bound session through the host
   * prompt RPC — the exact channel the Web composer uses. The host checks
   * whether the current model accepts image input, admits the bytes into the
   * durable attachment store, then queues the message on the agent (mode
   * 'queue' — same semantics as the text path's agent.followup).
   */
  async sendImageFollowup(ref: ChatRef, parts: WireContentPart[]): Promise<void> {
    const binding = this.deps.bindingFor(ref)
    if (!binding) {
      await this.deps.client.sendMessage(ref.chatId, MSG.NEED_BIND, undefined, undefined, undefined, ref.threadId)
      return
    }
    const agent = await this.deps.ensureLiveAgent(binding.sessionId)
    if (!agent) {
      this.deps.onBindingStale(ref)
      await this.deps.client.sendMessage(ref.chatId, MSG.GONE, undefined, undefined, undefined, ref.threadId)
      return
    }
    const proxy = resolveApiProxy(this.deps.ctx)
    const controller = hostService<SessionControllerHost>(this.deps.ctx, 'sessionController')
    const hostPrompt = controller?.prompt
    if (!proxy?.sessions?.prompt && typeof hostPrompt !== 'function') {
      await this.deps.enqueueNotice(ref, '宿主不支持发送图片（既没有 apiProxy.sessions.prompt，也没有 sessionController.prompt）。')
      return
    }
    const busy = this.deps.isBusy(binding.sessionId, agent)
    // dsh 0.2: no apiProxy — the host session controller takes the same payload.
    if (!proxy?.sessions?.prompt) {
      try {
        const accepted = await hostPrompt!.call(controller, {
          requestId: randomUUID(),
          sessionId: binding.sessionId,
          mode: 'queue',
          content: parts,
        }, AbortSignal.timeout(HOST_CALL_TIMEOUT_MS))
        if (!accepted?.accepted) throw new Error('宿主未确认接收')
      } catch (err) {
        await this.deps.enqueueNotice(ref, MSG.IMAGE_FAILED(this.deps.redact(err)))
        return
      }
      if (busy) await this.deps.enqueueNotice(ref, '排队中：消息将在当前任务结束后处理')
      return
    }
    type PromptResponse = { result?: { ok?: boolean; value?: { accepted?: boolean }; error?: { code?: string; message?: string; details?: { reason?: string } } } }
    let res: PromptResponse | undefined
    try {
      res = await proxy.sessions.prompt({
        rpcId: randomUUID(),
        payload: { sessionId: binding.sessionId, mode: 'queue', content: parts },
      }) as PromptResponse | undefined
    } catch (err) {
      await this.deps.enqueueNotice(ref, MSG.IMAGE_FAILED(this.deps.redact(err)))
      return
    }
    const result = res?.result
    if (!result?.ok) {
      const code = result?.error?.code
      const message = String(result?.error?.message ?? '宿主未确认接收')
      if (code === 'attachment-error' && result?.error?.details?.reason === 'MODEL_DOES_NOT_SUPPORT_IMAGES') {
        await this.deps.enqueueNotice(ref, MSG.IMAGE_MODEL_UNSUPPORTED)
      } else {
        const detail = `${code ? `[${code}] ` : ''}${message}`.trim()
        await this.deps.enqueueNotice(ref, MSG.IMAGE_FAILED(detail))
      }
      return
    }
    if (busy) {
      await this.deps.enqueueNotice(ref, '排队中：消息将在当前任务结束后处理')
    }
  }

  /** stop() cleanup: drop buffered albums and their pending timers (M1). */
  clear(): void {
    for (const group of this.mediaGroups.values()) clearTimeout(group.timer)
    this.mediaGroups.clear()
  }
}
