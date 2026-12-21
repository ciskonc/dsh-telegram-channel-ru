export interface TelegramUser {
    id: number;
    is_bot?: boolean;
    first_name?: string;
    username?: string;
}
export interface TelegramChat {
    id: number;
    type: string;
    title?: string;
    username?: string;
}
/** `getChat` result for a private chat: the user's display fields ride on the chat. */
export interface TelegramChatInfo extends TelegramChat {
    first_name?: string;
    last_name?: string;
}
export interface TelegramPhotoSize {
    file_id: string;
    file_unique_id: string;
    width: number;
    height: number;
    file_size?: number;
}
export interface TelegramDocument {
    file_id: string;
    file_unique_id: string;
    file_name?: string;
    mime_type?: string;
    file_size?: number;
}
export interface TelegramMessage {
    message_id: number;
    date: number;
    chat: TelegramChat;
    from?: TelegramUser;
    text?: string;
    /** Media caption (photos/documents); TG puts it here, not in `text`. */
    caption?: string;
    photo?: TelegramPhotoSize[];
    document?: TelegramDocument;
    /** Album grouping id: several photo updates share one media_group_id. */
    media_group_id?: string;
    /** Private-chat topic (Bot API 10.5): the topic this message belongs to.
     *  Absent on main-thread/legacy messages (phase-0 G2). */
    message_thread_id?: number;
    /** `true` when the message lives inside a topic (Bot API 10.5). */
    is_topic_message?: boolean;
}
export interface TelegramFile {
    file_id: string;
    file_unique_id: string;
    file_size?: number;
    file_path?: string;
}
export interface TelegramCallbackQuery {
    id: string;
    from: TelegramUser;
    message?: TelegramMessage;
    data?: string;
}
export interface TelegramUpdate {
    update_id: number;
    message?: TelegramMessage;
    callback_query?: TelegramCallbackQuery;
}
export interface InlineKeyboardButton {
    text: string;
    /** 回调按钮数据；与 `url` 二选一（Telegram 限制：每个按钮只能有一种动作）。 */
    callback_data?: string;
    /** URL 按钮（阶段 3 话题深链「打开话题」等）。 */
    url?: string;
}
export interface InlineKeyboardMarkup {
    inline_keyboard: InlineKeyboardButton[][];
}
export interface TelegramBotCommand {
    command: string;
    description: string;
}
/** A private-chat topic (Bot API 10.5), as returned by `createForumTopic`. */
export interface ForumTopic {
    message_thread_id: number;
    name: string;
    icon_color?: number;
    icon_custom_emoji_id?: string;
}
/**
 * `setMySettings` payload — the bot-wide private-topics switches
 * (Bot API 10.5). Flipping these affects EVERY private chat of the bot;
 * any other settings fields a future API adds pass through untouched.
 */
export interface TelegramBotSettings {
    has_topics_enabled?: boolean;
    has_topic_sidebar?: boolean;
    allows_users_to_create_topics?: boolean;
}
export interface TelegramInputRichMessage {
    markdown: string;
    skip_entity_detection?: boolean;
}
export interface TelegramClientOptions {
    fetch?: typeof fetch;
    baseUrl?: string;
    pollingTimeoutSec?: number;
    /** Per-attempt deadline for regular Bot API calls (default 30s). */
    requestTimeoutMs?: number;
    /** Deadline for a single file download attempt (default 120s). */
    fileTimeoutMs?: number;
    /** Hard cap on bytes a single downloadFile may accumulate (default 20 MiB). */
    maxDownloadBytes?: number;
    /** How many downloadFile calls may run at once (default 2). */
    maxDownloadConcurrency?: number;
}
export interface TelegramClientLike {
    getMe(): Promise<TelegramUser>;
    /** `getChat` — resolves an id or `@username`; optional so partial mocks still satisfy the type. */
    getChat?(chatId: number | string): Promise<TelegramChatInfo>;
    getUpdates(offset?: number, signal?: AbortSignal): Promise<TelegramUpdate[]>;
    sendMessage(chatId: number, text: string, parseMode?: string, replyMarkup?: InlineKeyboardMarkup, 
    /** `true` for the silent progress card: it must not ping the phone. */
    disableNotification?: boolean, 
    /** Private-chat topic (Bot API 10.5): deliver into this thread.
     *  Omitted (or not a positive integer) = the chat's default thread,
     *  i.e. the legacy behavior. */
    messageThreadId?: number): Promise<TelegramMessage>;
    /** Rewrite a sent message (used to mark an answered question). */
    editMessageText?(chatId: number, messageId: number, text: string, parseMode?: string, replyMarkup?: InlineKeyboardMarkup | null): Promise<TelegramMessage | boolean>;
    /** Replace/remove the inline keyboard of a sent message. */
    editMessageReplyMarkup?(chatId: number, messageId: number, replyMarkup?: InlineKeyboardMarkup | null): Promise<boolean>;
    /** Delete a message the bot sent (cleanup of the silent progress card). */
    deleteMessage?(chatId: number, messageId: number): Promise<boolean>;
    sendRichMessage(chatId: number, markdown: string, messageThreadId?: number): Promise<TelegramMessage>;
    sendChatAction(chatId: number, action: string, messageThreadId?: number): Promise<boolean>;
    answerCallbackQuery(callbackQueryId: string, text?: string): Promise<boolean>;
    setMyCommands(commands: TelegramBotCommand[]): Promise<boolean>;
    /** Russian profile text shown on the bot's card before the first message. */
    setMyDescription(description: string): Promise<boolean>;
    /** One-line blurb used in bot lists and shares. */
    setMyShortDescription(shortDescription: string): Promise<boolean>;
    /** Bot API 10.5: flip the bot-wide private-topics switches (affects every private chat). */
    setMySettings?(settings: TelegramBotSettings): Promise<boolean>;
    /** Create a private-chat topic; the result carries its `message_thread_id`. */
    createForumTopic?(chatId: number, name: string, opts?: {
        icon_color?: number;
        icon_custom_emoji_id?: string;
    }): Promise<ForumTopic>;
    /** Rename a topic (the whole name must stay ≤128 Unicode code points). */
    editForumTopic?(chatId: number, messageThreadId: number, name: string): Promise<boolean>;
    /** Pin a message in the chat (the pin bar is chat-level; phase-0 G9). */
    pinChatMessage?(chatId: number, messageId: number): Promise<boolean>;
    /** Remove the pin from a message. */
    unpinChatMessage?(chatId: number, messageId: number): Promise<boolean>;
    /** Topic id of a message this client sent into a topic — a defensive
     *  fallback for callbacks whose `message` lacks `message_thread_id` (D5). */
    threadOfMessage?(chatId: number, messageId: number): number | undefined;
    /** Resolve a file_id to a file_path (downloadable URL suffix). */
    getFile(fileId: string): Promise<TelegramFile>;
    /** Download file bytes from the Bot API file endpoint (GET, proxy-aware). */
    downloadFile(filePath: string): Promise<Uint8Array>;
}
export declare class TelegramClient implements TelegramClientLike {
    private readonly token;
    private readonly fetchImpl;
    private readonly baseUrl;
    private readonly pollingTimeoutSec;
    private readonly requestTimeoutMs;
    private readonly fileTimeoutMs;
    private readonly maxDownloadBytes;
    private readonly maxDownloadConcurrency;
    /** downloadFile semaphore: currently running downloads + FIFO waiter queue. */
    private downloadActive;
    private readonly downloadWaiters;
    /**
     * `${chatId}:${messageId}` → topic id, for messages this client sent into a
     * topic. Only a fallback for callbacks whose `message` lacks the thread id
     * (phase-0 G4: they carry it, so this stays defensive); lost on restart.
     * Bounded: past the cap the oldest registration (Map insertion order) goes.
     */
    private readonly messageThreads;
    constructor(token: string, options?: TelegramClientOptions);
    private redact;
    /** Register a message sent into a topic so a thread-less callback can find it (D5). */
    private rememberThread;
    /** Topic id of a message this client sent into a topic, when remembered. */
    threadOfMessage(chatId: number, messageId: number): number | undefined;
    private call;
    getMe(): Promise<TelegramUser>;
    getChat(chatId: number | string): Promise<TelegramChatInfo>;
    getUpdates(offset?: number, signal?: AbortSignal): Promise<TelegramUpdate[]>;
    sendMessage(chatId: number, text: string, parseMode?: string, replyMarkup?: InlineKeyboardMarkup, disableNotification?: boolean, messageThreadId?: number): Promise<TelegramMessage>;
    editMessageText(chatId: number, messageId: number, text: string, parseMode?: string, replyMarkup?: InlineKeyboardMarkup | null): Promise<TelegramMessage | boolean>;
    editMessageReplyMarkup(chatId: number, messageId: number, replyMarkup?: InlineKeyboardMarkup | null): Promise<boolean>;
    deleteMessage(chatId: number, messageId: number): Promise<boolean>;
    sendRichMessage(chatId: number, markdown: string, messageThreadId?: number): Promise<TelegramMessage>;
    sendChatAction(chatId: number, action: string, messageThreadId?: number): Promise<boolean>;
    answerCallbackQuery(callbackQueryId: string, text?: string): Promise<boolean>;
    setMyCommands(commands: TelegramBotCommand[]): Promise<boolean>;
    setMyDescription(description: string): Promise<boolean>;
    setMyShortDescription(shortDescription: string): Promise<boolean>;
    setMySettings(settings: TelegramBotSettings): Promise<boolean>;
    createForumTopic(chatId: number, name: string, opts?: {
        icon_color?: number;
        icon_custom_emoji_id?: string;
    }): Promise<ForumTopic>;
    editForumTopic(chatId: number, messageThreadId: number, name: string): Promise<boolean>;
    pinChatMessage(chatId: number, messageId: number): Promise<boolean>;
    unpinChatMessage(chatId: number, messageId: number): Promise<boolean>;
    getFile(fileId: string): Promise<TelegramFile>;
    /**
     * Reject anything that is not a plain relative TG file path: traversal (`..`),
     * absolute paths, drive letters, scheme-bearing URLs (http:/https:/file:) and
     * control characters all leave the `file/bot<token>/` prefix we control and
     * could redirect the request or escape the intended directory.
     */
    private validateDownloadPath;
    private acquireDownloadSlot;
    private releaseDownloadSlot;
    /** Read a response body without ever buffering more than maxDownloadBytes. */
    private readBoundedBody;
    downloadFile(filePath: string): Promise<Uint8Array>;
}
