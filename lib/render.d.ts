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
/**
 * Rich Message API（Bot API sendRichMessage）不可用的错误识别。迁自 bridge.ts
 * （Track R 阶段 3）：deliverRich 依赖它决定是否整体降级到 HTML。
 */
export declare function isRichUnsupportedError(err: unknown): boolean;
/** 发送层所需的宿主能力缝隙：bridge 注入自己的 client/sleep/长度上限/脱敏/logger。 */
export interface DeliveryContext {
    /** sendMessage 用于 HTML/notice；sendRichMessage 用于 rich 降级（Track R 阶段 3）。 */
    client: Pick<TelegramClientLike, 'sendMessage' | 'sendRichMessage'>;
    sleep: (ms: number) => Promise<void>;
    maxMessageLength: number;
    redact(value: unknown): string;
    logger: {
        warn(message: unknown): void;
        error(message: unknown): void;
    };
    /**
     * Track R 阶段 3（自 bridge.deliver 迁入）：rich 降级所需的渲染模式缝隙。
     * modeFor 决定该聊天用 rich 还是 html；renderPrefs 为降级时清掉的 per-chat
     * 覆盖；saveBindings 持久化降级；setRenderingMode 设置全局回退。
     */
    modeFor: (chatId: number) => 'rich' | 'html';
    renderPrefs: Map<string, 'rich' | 'html'>;
    saveBindings: () => void;
    setRenderingMode: (mode: 'rich' | 'html') => void;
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
    deliverHtml(chatId: number, markdown: string, messageThreadId?: number): Promise<void>;
    /**
     * 渲染 markdown 并以 rich 优先投递；Rich Message API 不可用或持久失败时整体
     * 降级 HTML。迁自 bridge.deliver（Track R 阶段 3），行为逐字不变：
     * - 非 html 模式先试 rich（splitRichMarkdown 分块 + withRetry）；
     * - 首块即报「rich 不支持」→ 全局降级（renderingMode=html、清 per-chat rich
     *   覆盖、saveBindings），改走 deliverHtml；
     * - rich 持久失败 → 记日志后降级 HTML，不丢消息。
     */
    deliverRich(chatId: number, markdown: string, messageThreadId?: number): Promise<void>;
    /** HTML 发送；失败去标签降级为纯文本（与 deliverHtml 的 fallback 一致）。 */
    sendHtml(chatId: number, html: string, keyboard?: InlineKeyboardMarkup, messageThreadId?: number): Promise<void>;
    /**
     * Send a notice; a leading `> ` keeps the quote look via a plain-text `> `
     * prefix. NB: NOT `<blockquote>` HTML — older Telegram clients cannot render
     * the blockquote entity at all and show the whole message as “not supported”.
     * Falls back to plain text when the send fails — a notice is never lost.
     */
    deliverNotice(chatId: number, text: string, keyboard?: InlineKeyboardMarkup, messageThreadId?: number): Promise<void>;
    /**
     * Serialized per-chat notice chain — bursts can't race into Telegram 429s.
     * 队列键保持 chat 级（同 chat 的通知串行，防 429）；threadId 只影响投递目标。
     */
    enqueueNotice(chatId: number, text: string, keyboard?: InlineKeyboardMarkup, messageThreadId?: number): Promise<void>;
    /** bridge stop() 时清空通知队列（原 bridge.noticeQueue.clear()）。 */
    clearNotices(): void;
}
