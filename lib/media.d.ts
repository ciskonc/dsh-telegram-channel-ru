import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { type WireContentPart } from './host-api.js';
import type { Binding } from './bindings-store.js';
import type { TelegramClientLike, TelegramMessage } from './client.js';
import type { ChatRef } from './topic-key.js';
/** Cap on a document we inline into a prompt (a phone should not paste a book). */
export declare const MAX_TEXT_FILE_BYTES: number;
/** Cap on image media (photos / image documents) — mirrors the client download cap. */
export declare const MAX_MEDIA_BYTES: number;
/** B6：相册累积（mediaGroups）兜底上限；正常流程 timer 触发即清。 */
export declare const MEDIA_GROUP_LIMIT = 100;
export declare function isImageDocument(doc: NonNullable<TelegramMessage['document']>): boolean;
export declare function isTextDocument(doc: NonNullable<TelegramMessage['document']>): boolean;
export interface MediaDeps {
    /** Telegram client used for getFile / downloadFile / plain notices. */
    client: TelegramClientLike;
    /** Cordis context for resolveApiProxy / hostService host resolution. */
    ctx: Context;
    /** Binding of a conversation, if any; undefined when unbound（阶段 2 话题化）. */
    bindingFor: (ref: ChatRef) => Binding | undefined;
    /** Drop a conversation's binding when its session can no longer be resumed. */
    onBindingStale: (ref: ChatRef) => void;
    /** Resume / fetch the live agent of a session; undefined on failure. */
    ensureLiveAgent: (sessionId: string) => Promise<Agent | undefined>;
    /** Mid-turn check: busySessions membership or a non-idle agent phase. */
    isBusy: (sessionId: string, agent: Agent | undefined) => boolean;
    /** Deliver prompt text to the bound session (the text path's followupBound); thread-aware. */
    deliverBoundText: (ref: ChatRef, text: string) => Promise<void>;
    /** Serialized per-chat notice chain (never lost, 429-safe); thread-aware. */
    enqueueNotice: (ref: ChatRef, text: string) => Promise<void>;
    /** Error redaction before logging / user notices (token never leaks). */
    redact: (value: unknown) => string;
    /** Error-level diagnostics (media-group timer failures). */
    logError: (message: string) => void;
}
/**
 * Media handler: text documents inlined as prompt text, images admitted into
 * the bound session through the host prompt RPC, albums debounced into one
 * prompt. Ownership of the mediaGroups buffer moved here from bridge.
 */
export declare class MediaHandler {
    private readonly deps;
    /**
     * Album accumulation: `${chatId}:${media_group_id}` → parts buffered into one
     * prompt. 键保持 chat 级（media_group_id 由 Telegram 全局分配，跨话题唯一；
     * 阶段 2 话题化不改变该键——方案 §3.4）。entry 携带入站 ref（含 threadId），
     * timer 触发时按原话题投递。
     */
    private readonly mediaGroups;
    constructor(deps: MediaDeps);
    /**
     * Download a text document and deliver it as prompt text (with the caption).
     * Binary documents are refused with an explicit notice — they would arrive as
     * mojibake, and there is no attachment seam for arbitrary files.
     */
    handleTextDocument(ref: ChatRef, message: TelegramMessage): Promise<void>;
    /**
     * Extract wire prompt parts from a media message.
     * Returns undefined when the message carries no media at all; returns [] for
     * an unsupported media type (the user was already notified); otherwise the
     * caption text part (when present) followed by the image part.
     */
    collectMediaParts(ref: ChatRef, message: TelegramMessage): Promise<WireContentPart[] | undefined>;
    /** Download one TG file and encode it as a canonical-base64 wire image part. */
    private downloadImagePart;
    /**
     * Album photos arrive as separate updates sharing a media_group_id — debounce
     * them into ONE prompt so an album does not spawn N sequential turns.
     */
    accumulateMediaGroup(ref: ChatRef, groupId: string, parts: WireContentPart[]): void;
    /**
     * Dispatch an image-bearing message to the bound session through the host
     * prompt RPC — the exact channel the Web composer uses. The host checks
     * whether the current model accepts image input, admits the bytes into the
     * durable attachment store, then queues the message on the agent (mode
     * 'queue' — same semantics as the text path's agent.followup).
     */
    sendImageFollowup(ref: ChatRef, parts: WireContentPart[]): Promise<void>;
    /** stop() cleanup: drop buffered albums and their pending timers (M1). */
    clear(): void;
}
