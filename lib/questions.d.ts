import type { QuestionItem, UserQuestionRequest } from './host-api.js';
import type { TelegramClientLike } from './client.js';
import { type ChatRef } from './topic-key.js';
/** One-shot reminder if a mirrored question is still unanswered after 5 minutes. */
export declare const ASK_REMINDER_MS: number;
/** 一个已 resolve/reject 的答案句柄（ask 与 approval 共用）。 */
export interface TgAnswerHandle {
    resolve: (answer: unknown) => void;
    reject: (err: Error) => void;
    answered: boolean;
    /**
     * Track R 阶段 3：移除本 ask/approval 注册在宿主 AbortSignal 上的监听器。
     * settle（resolve/reject）与 TG 侧清理路径都会调用；幂等。修复原先监听器
     * 不随 settle 移除、宿主复用 signal 时累积的问题。
     */
    detach?: () => void;
}
/** chatId → pending ask_user_question mirrored to Telegram. */
export interface TgPendingAsk {
    req: unknown;
    sessionId: string;
    questions: QuestionItem[];
    ask: TgAnswerHandle;
    at: number;
    /** Telegram message id per question (inline keyboards are edited in place). */
    messageIds: Array<number | undefined>;
    /** Selected option labels per question (button answers). */
    selected: string[][];
    /** Typed free-form answer per question. */
    custom: Array<string | undefined>;
    /** Question already answered (button, «Готово» or typed custom answer). */
    final: boolean[];
    /** Question index whose "✏️ Свой ответ" is waiting for the next text message. */
    awaitingCustom?: number;
    /** One-shot "still waiting" reminder while the question is unanswered. */
    reminder?: ReturnType<typeof setTimeout>;
    /**
     * 该提问投递到的对话（阶段 2 话题化）：entry 自带 chatId/threadId，所有
     * 后续发送/清理都用它，绝不从 convKey 反解（键里反解会丢话题维度）。
     */
    chatId: number;
    threadId?: number;
}
export interface QuestionsDeps {
    /** Telegram client used to send question messages and edit keyboards. */
    client: TelegramClientLike;
    /** Is this the log of a subagent's own run (bridge subagentSessions/catalog). */
    isSubagentSession: (sessionId: string, session?: unknown) => boolean;
    /** Conversations actually bound to a session (H4 answer surface, broadcast excluded). */
    boundChatsFor: (sessionId: string) => ChatRef[];
    /** Per-chat notification mode (off chats never get answerable buttons). */
    notificationMode: (chatId: number) => 'all' | 'errors' | 'off';
    /** Human name of a session for the question header (bridge catalog/bindings). */
    sessionLabel: (sessionId: string) => string;
    /** Serialized per-chat notice chain (bridge DeliveryLayer); thread-aware. */
    enqueueNotice: (ref: ChatRef, text: string) => Promise<void>;
    /** Warn-level diagnostics (ask prompt / edit failures). */
    warn: (message: string) => void;
    /** Error redaction before logging (token never reaches the log). */
    redact: (value: unknown) => string;
}
/**
 * The ask board: mirrors host questions to Telegram and races the TG answer
 * path against the Web path. Ownership of pendingAsks moved here from bridge.
 */
export declare class QuestionsBoard {
    private readonly deps;
    /** convKey → pending ask mirrored to Telegram（阶段 2 话题化）. */
    private readonly pendingAsks;
    constructor(deps: QuestionsDeps);
    /**
     * Mirror the host's agent-scoped waterfall request to Telegram. The next
     * handler remains the Web answer path; NO_PROVIDER means no Web answerer is
     * available, so keep waiting for Telegram instead of failing the request.
     */
    handleRequest(request: UserQuestionRequest, next: () => Promise<unknown>): Promise<unknown>;
    /**
     * H4: register the Telegram answer path for one ask. `targets` is the set of
     * bound (and non-off) chats computed by the caller — broadcast observers are
     * already excluded, this never widens the audience.
     */
    private registerTgAsk;
    /** Send one message per question, each with its own inline keyboard. */
    private offerAskChat;
    /** `A. label ✓` buttons; multiSelect adds «Готово», every question adds «Свой ответ». */
    private askKeyboard;
    private formatAskQuestion;
    private settleGuiSide;
    private discardTgAsk;
    /** Answer arrives from a button or a typed answer: mark the message, check completion. */
    private markAskAnswered;
    private refreshAskKeyboard;
    /** Drop inline keyboards that can no longer be used (answered in Web, /cancel, abort). */
    private clearAskKeyboards;
    /** One gentle reminder; never repeats, never keeps the process alive. */
    private armAskReminder;
    private clearAskReminder;
    /** entry → 投递目标（chatId/threadId 存在 entry 里，绝不从 convKey 反解）。 */
    private refOf;
    private maybeResolveAsk;
    /** handleCallback 的 ASK_CB 分支（原 handleAskCallback）。 */
    handleCallback(ref: ChatRef, callbackId: string, data: string): Promise<void>;
    /**
     * processUpdate 的 'plain' 分支：若该聊天有待答提问，按 awaitingCustom 分流
     * 自定义文本回答或逐行/字母编号文本回答。返回是否消费了该文本（消费后 bridge
     * 不再把它当作 followup）。
     */
    consumeText(ref: ChatRef, text: string): Promise<boolean>;
    /**
     * processUpdate 的 'cancel' 分支：关闭该聊天的 TG 提问通道（清 pending +
     * 提醒 + 键盘）。返回是否确实有提问被关闭。
     */
    cancelForChat(ref: ChatRef): boolean;
    /** unbind / archive：丢弃该聊天的待答提问。 */
    dropForChat(ref: ChatRef): void;
    /** bindSession / createSessionInTarget：重绑到另一会话时丢弃过期提问。 */
    dropIfStaleForChat(ref: ChatRef, sessionId: string): void;
    /** stop() cleanup: drop all pending asks (reminders are timers, unref'd). */
    clear(): void;
    /** Text typed after «✏️ Свой ответ» answers exactly that question. */
    private handleAskCustomText;
    private handleTgAnswer;
}
