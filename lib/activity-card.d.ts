import type { TelegramClientLike } from './client.js';
import type { PushMode } from './config.js';
import { type ChatRef } from './topic-key.js';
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
    messageId?: number;
    /** Status line — always visible. */
    status: string;
    /** Assistant text accumulated so far (plain text while streaming). */
    stream: string;
    /** Collapsible HTML blocks, newest last. */
    blocks: string[];
    /** Metrics footer (full card style only). */
    metrics?: string;
    /** When the card was last written to Telegram. */
    lastEditAt: number;
    /** Pending flush timer (Telegram allows ~1 edit per second per message). */
    timer?: ReturnType<typeof setTimeout>;
    /** Set once the turn finished; the next turn starts a fresh card. */
    settled: boolean;
    /** Tool call id → index in `blocks`, so a result can update its call line. */
    toolBlocks: Map<string, {
        index: number;
        args: string;
    }>;
    /** The body last written to Telegram; an unchanged body is not rewritten. */
    lastBody: string;
    /** When the current turn started, for the elapsed-time line. */
    startedAt: number;
    /** Tool calls seen in this turn. */
    toolCount: number;
    /** Reasoning blocks seen in this turn. */
    reasoningCount: number;
    /**
     * Reasoning HTML collected in this turn, in arrival order. `edit` mode keeps
     * them here so turn/end can re-send them as durable messages before the
     * silent progress card (and its throttled edits) are removed.
     */
    reasoningBlocks: string[];
}
/** Elapsed time, compact: `13s`, `2m14s`, `1h05m`. */
export declare function formatElapsed(seconds: number): string;
export interface ActivityCardDeps {
    /** Telegram client used for the silent send / in-place edit / delete. */
    client: TelegramClientLike;
    /** How progress and the final answer reach the chat (fixed at construction). */
    pushMode: PushMode;
    /** Warn-level diagnostics (card update failures). */
    warn: (message: string) => void;
    /** Error redaction before logging (token never reaches the log). */
    redact: (value: unknown) => string;
}
/**
 * The live-card board: one card per conversation, created on demand, updated
 * in place. Ownership of the card Map moved here from bridge (Track R 阶段 2);
 * every former bridge method keeps its exact semantics.
 */
export declare class ActivityCardBoard {
    /** convKey → 该对话的活动卡（阶段 2 话题化：同 chatId 不同话题各一张）。 */
    private readonly cards;
    private readonly deps;
    constructor(deps: ActivityCardDeps);
    /** The card of a conversation, if any; the event mirror reads card fields via this. */
    get(ref: ChatRef): ActivityCard | undefined;
    /** The card of a conversation, created on demand. */
    activityFor(ref: ChatRef): ActivityCard;
    /**
     * Start a fresh card for a new turn. The previous card stays in the chat as
     * history — one card per turn keeps the thread readable and stops the body
     * from growing past Telegram's 4096-character limit.
     */
    startActivity(ref: ChatRef, status: string): ActivityCard;
    /** Render the card body: `result` keeps a bare status line, `edit` shows everything. */
    renderActivityBody(card: ActivityCard): string;
    /**
     * Write the card to Telegram, throttled to roughly one edit per second —
     * that is the practical limit for editing a single message. The newest state
     * wins: a burst of events coalesces into one write.
     */
    scheduleActivity(ref: ChatRef): void;
    /**
     * Send or edit the card. A failed edit (the message was deleted, or Telegram
     * rejected it) falls back to a fresh card so the work is never lost.
     */
    flushActivity(ref: ChatRef, retried?: boolean): Promise<void>;
    /** Replace the status line of the card. */
    setActivityStatus(ref: ChatRef, status: string): void;
    /**
     * Append a collapsible block (reasoning, tool call) to the card. The oldest
     * blocks are dropped when the card would grow too long.
     */
    addActivityBlock(ref: ChatRef, html: string, callId?: string, args?: string): Promise<void>;
    /**
     * Update the summary line of a tool call once its result arrives: one line
     * that says what happened, with the arguments kept in the folded detail.
     */
    updateActivityTool(ref: ChatRef, callId: string, summary: string, outcome: string): void;
    /** Drop a conversation's card (the conversation is gone, or the plugin is stopping). */
    clearActivity(ref: ChatRef): void;
    /** End-of-turn cleanup: forget the card and delete its silent Telegram message. */
    disposeCard(ref: ChatRef): Promise<void>;
}
