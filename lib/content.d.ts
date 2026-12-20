export declare function contentToText(content: unknown): string;
/**
 * Reasoning text of one durable assistant message. DSH 0.2 records the model's
 * thinking as `reasoning` content blocks of the finalized `assistant/message`;
 * the streaming `assistant/chunk` events the bridge also understands never reach
 * a `session/event` listener on this host, so this is the reliable source.
 */
export declare function reasoningToText(content: unknown): string;
