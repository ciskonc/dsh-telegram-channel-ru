/**
 * Private-chat topic (Bot API 10.5) key helpers — pure functions only.
 *
 * `convKey` is the composite key every "one conversation" state map uses:
 * `${chatId}:${threadId ?? 0}`. The legacy bare `String(chatId)` key is
 * equivalent to `${chatId}:0` (the main/General thread slot), so old state
 * keeps resolving without a rewrite.
 *
 * Module rule (AGENTS.md): this module must NOT import `bridge`.
 */

/** The composite key of one conversation: `${chatId}:${threadId ?? 0}`. */
export function convKey(chatId: number, threadId?: number): string {
  return `${chatId}:${threadId ?? 0}`
}

/**
 * One conversation as a delivery target: a private chat plus an optional
 * topic (Bot API 10.5). `threadId === undefined` is the main/General thread
 * (the legacy slot, convKey `chatId:0`). Every cross-module "where do I send
 * this" parameter uses this shape.
 */
export interface ChatRef {
  chatId: number
  threadId?: number
}

/** A binding (or anything carrying chatId/threadId) → its delivery target. */
export function targetOf(b: { chatId: number; threadId?: number }): ChatRef {
  return b.threadId === undefined ? { chatId: b.chatId } : { chatId: b.chatId, threadId: b.threadId }
}

/**
 * Recover a `ChatRef` from a `convKey`. Thread slot `0` means "main thread",
 * so it comes back as `undefined` (the two are equivalent for convKey).
 */
export function refOf(key: string): ChatRef {
  const { chatId, threadId } = parseConvKey(key)
  return threadId === 0 ? { chatId } : { chatId, threadId }
}

/**
 * Parse a `convKey` back into its parts. Only the exact shape `convKey`
 * produces is accepted (`<non-negative integer>:<non-negative integer>`);
 * anything else throws. A malformed key means corrupted state — silently
 * mapping it somewhere would hide the bug, so callers that load untrusted
 * files catch this and fall back, the way the bindings store handles
 * corrupt JSON.
 */
export function parseConvKey(key: string): { chatId: number; threadId: number } {
  const match = /^(\d+):(\d+)$/.exec(key)
  if (match === null) {
    throw new Error(`malformed conversation key: ${JSON.stringify(key)}`)
  }
  return { chatId: Number(match[1]), threadId: Number(match[2]) }
}

/**
 * The topic id carried by an update/message, when it has a usable one
 * (positive integer). `undefined` = the main/General thread (legacy slot).
 */
export function threadOf(x: { message_thread_id?: number } | undefined): number | undefined {
  const raw = x?.message_thread_id
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : undefined
}

/**
 * Normalize an inbound thread id for the topic runtime (D13):
 * - `topicsActive === false` → always `undefined` (the legacy slot; no
 *   thread is ever sent outbound even if a binding still carries one);
 * - otherwise a positive integer stays as-is, everything else → `undefined`.
 *
 * Phase-0 G2: private-chat main-thread messages carry no `message_thread_id`
 * at all, so there is no `generalThreadId` value to compare against.
 */
export function normalizeThread(raw: number | undefined, topicsActive: boolean): number | undefined {
  if (!topicsActive) return undefined
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : undefined
}

/** Telegram's topic-name cap, in Unicode code points (createForumTopic/editForumTopic). */
export const TOPIC_NAME_MAX_CODE_POINTS = 128

/**
 * Build a topic name `${emoji} ${title}` capped at 128 Unicode code points
 * (D9): a surrogate-pair emoji counts as one (`Array.from` iterates code
 * points, not UTF-16 units), CJK counts one per character, newlines in the
 * title become spaces, and an over-long title is cut so the WHOLE string
 * (ellipsis included) stays ≤128. An empty/blank title falls back to the
 * emoji alone.
 */
export function truncateTopicName(emoji: string, title: string): string {
  const emojiPart = typeof emoji === 'string' ? emoji.trim() : ''
  const titlePart = (typeof title === 'string' ? title : '')
    .replace(/[\r\n\u2028\u2029]+/g, ' ')
    .trim()
  if (titlePart.length === 0) return emojiPart
  if (emojiPart.length === 0) return titlePart
  const full = `${emojiPart} ${titlePart}`
  const points = Array.from(full)
  if (points.length <= TOPIC_NAME_MAX_CODE_POINTS) return full
  // Keep one slot for the ellipsis so the total never exceeds the cap.
  return `${points.slice(0, TOPIC_NAME_MAX_CODE_POINTS - 1).join('')}…`
}
