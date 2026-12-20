import type { InlineKeyboardMarkup, TelegramClientLike } from './client.js';
/**
 * token 脱敏纯函数：把错误信息中的 token 全部替换为 `***`。
 * 发送层与 bridge 日志共用同一脱敏实现（迁移自 bridge 的 redact）。
 */
export declare function redactToken(value: unknown, token: string): string;
/**
 * Collapsible block: Telegram shows it as "expandable quote", hidden by default.
 * B6：title 在此统一转义——调用方传原始文本，既防漏转义也防双重转义。
 */
export declare function spoilerBlock(title: string, body: string, limit?: number): string;
/** 发送层所需的宿主能力缝隙：bridge 注入自己的 client/sleep/长度上限/脱敏/logger。 */
export interface DeliveryContext {
    /** 仅用到 sendMessage；其余 client 能力仍归 bridge。 */
    client: Pick<TelegramClientLike, 'sendMessage'>;
    sleep: (ms: number) => Promise<void>;
    maxMessageLength: number;
    redact(value: unknown): string;
    logger: {
        warn(message: unknown): void;
        error(message: unknown): void;
    };
}
/**
 * 发送层：封装出站消息的重试、分块、降级与 per-chat 串行通知队列。
 * noticeQueue 状态随迁（原 bridge.noticeQueue），stop() 经 clearNotices() 清空。
 */
export declare class DeliveryLayer {
    private readonly ctx;
    /** chatId → serialized notice chain (prevents 429 storms)。 */
    private readonly noticeQueue;
    constructor(ctx: DeliveryContext);
    /** Retry an outbound call with capped linear backoff (500ms, 1s, 2s… max 4s). */
    withRetry<T>(fn: () => Promise<T>, tries?: number): Promise<T>;
    /**
     * M7：先渲染后切分。renderHtmlChunks 保证每块 UTF-16 长度 ≤ maxMessageLength，
     * 避免「先切 markdown 再渲染」时 HTML 转义膨胀超限、被 Telegram 拒收而整条丢失。
     */
    deliverHtml(chatId: number, markdown: string): Promise<void>;
    /** HTML 发送；失败去标签降级为纯文本（与 deliverHtml 的 fallback 一致）。 */
    sendHtml(chatId: number, html: string, keyboard?: InlineKeyboardMarkup): Promise<void>;
    /**
     * Send a notice; a leading `> ` keeps the quote look via a plain-text `> `
     * prefix. NB: NOT `<blockquote>` HTML — older Telegram clients cannot render
     * the blockquote entity at all and show the whole message as “not supported”.
     * Falls back to plain text when the send fails — a notice is never lost.
     */
    deliverNotice(chatId: number, text: string, keyboard?: InlineKeyboardMarkup): Promise<void>;
    /** Serialized per-chat notice chain — bursts can't race into Telegram 429s. */
    enqueueNotice(chatId: number, text: string, keyboard?: InlineKeyboardMarkup): Promise<void>;
    /** bridge stop() 时清空通知队列（原 bridge.noticeQueue.clear()）。 */
    clearNotices(): void;
}
