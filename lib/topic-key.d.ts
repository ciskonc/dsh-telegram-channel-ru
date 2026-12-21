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
export declare function convKey(chatId: number, threadId?: number): string;
/**
 * One conversation as a delivery target: a private chat plus an optional
 * topic (Bot API 10.5). `threadId === undefined` is the main/General thread
 * (the legacy slot, convKey `chatId:0`). Every cross-module "where do I send
 * this" parameter uses this shape.
 */
export interface ChatRef {
    chatId: number;
    threadId?: number;
}
/** A binding (or anything carrying chatId/threadId) → its delivery target. */
export declare function targetOf(b: {
    chatId: number;
    threadId?: number;
}): ChatRef;
/**
 * Recover a `ChatRef` from a `convKey`. Thread slot `0` means "main thread",
 * so it comes back as `undefined` (the two are equivalent for convKey).
 */
export declare function refOf(key: string): ChatRef;
/**
 * Parse a `convKey` back into its parts. Only the exact shape `convKey`
 * produces is accepted (`<non-negative integer>:<non-negative integer>`);
 * anything else throws. A malformed key means corrupted state — silently
 * mapping it somewhere would hide the bug, so callers that load untrusted
 * files catch this and fall back, the way the bindings store handles
 * corrupt JSON.
 */
export declare function parseConvKey(key: string): {
    chatId: number;
    threadId: number;
};
/**
 * The topic id carried by an update/message, when it has a usable one
 * (positive integer). `undefined` = the main/General thread (legacy slot).
 */
export declare function threadOf(x: {
    message_thread_id?: number;
} | undefined): number | undefined;
/**
 * Normalize an inbound thread id for the topic runtime (D13):
 * - `topicsActive === false` → always `undefined` (the legacy slot; no
 *   thread is ever sent outbound even if a binding still carries one);
 * - otherwise a positive integer stays as-is, everything else → `undefined`.
 *
 * Phase-0 G2: private-chat main-thread messages carry no `message_thread_id`
 * at all, so there is no `generalThreadId` value to compare against.
 */
export declare function normalizeThread(raw: number | undefined, topicsActive: boolean): number | undefined;
/** Telegram's topic-name cap, in Unicode code points (createForumTopic/editForumTopic). */
export declare const TOPIC_NAME_MAX_CODE_POINTS = 128;
/**
 * Build a topic name `${emoji} ${title}` capped at 128 Unicode code points
 * (D9): a surrogate-pair emoji counts as one (`Array.from` iterates code
 * points, not UTF-16 units), CJK counts one per character, newlines in the
 * title become spaces, and an over-long title is cut so the WHOLE string
 * (ellipsis included) stays ≤128. An empty/blank title falls back to the
 * emoji alone.
 */
export declare function truncateTopicName(emoji: string, title: string): string;
