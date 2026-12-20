export function contentToText(content) {
    if (!Array.isArray(content))
        return '';
    return content
        .filter((block) => block?.type === 'text')
        .map((block) => block.text)
        .join('');
}
/**
 * Reasoning text of one durable assistant message. DSH 0.2 records the model's
 * thinking as `reasoning` content blocks of the finalized `assistant/message`;
 * the streaming `assistant/chunk` events the bridge also understands never reach
 * a `session/event` listener on this host, so this is the reliable source.
 */
export function reasoningToText(content) {
    if (!Array.isArray(content))
        return '';
    return content
        .filter((block) => block?.type === 'reasoning')
        .map((block) => (typeof block.text === 'string' ? block.text : ''))
        .filter((text) => text.length > 0)
        .join('\n\n');
}
