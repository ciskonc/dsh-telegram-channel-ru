/**
 * approvals.ts —— 工具审批镜像（Track R 阶段 3，迁自 bridge.ts）。
 *
 * 职责：
 * - 把宿主的工具审批请求（approval/request 瀑布）镜像到 Telegram，允许/拒绝
 *   按钮经 APPROVAL_CB 回调；
 * - 双路径竞速：TG 回答路径与 Web/UI 路径用 Promise.race 竞争，先处理者胜；
 *   GUI 先处理时 reject TG 侧（superseded-by-gui）并提示；
 * - H4：审批按钮只发给实际绑定该会话的聊天（targets 由 bindings 计算）；
 *   无绑定 TG 聊天时 promise 永不 settle，UI 是唯一回答路径；
 * - 文本回答 'A'/'B'（允许/拒绝）与按钮回答共用 settle 逻辑。
 *
 * 状态所有权：pendingApprovalsTG Map 随迁至本模块；bindings 以 bridge 拥有的
 * 引用注入（targets 计算）。本模块不得 import bridge（避免循环依赖）。
 * TgAnswerHandle 与 questions.ts 共用（import type）。
 */
import type { ApprovalRequest } from './host-api.js';
import type { TelegramClientLike } from './client.js';
import type { TgAnswerHandle } from './questions.js';
import { type ChatRef } from './topic-key.js';
/** chatId → pending approval request mirrored to Telegram. */
export interface TgPendingApproval {
    toolName: string;
    ask: TgAnswerHandle;
    messageId?: number;
    /**
     * 该审批投递到的对话（阶段 2 话题化）：entry 自带 chatId/threadId，后续
     * 发送/清理都用它，绝不从 convKey 反解。
     */
    chatId: number;
    threadId?: number;
}
export interface ApprovalsDeps {
    /** Telegram client used to send approval prompts and edit keyboards. */
    client: TelegramClientLike;
    /**
     * 会话的出站目标（绑定聊天，H4）：bridge 注入，已按 topicsActive 归一化
     * （false 时 threadId 一律 undefined）。阶段 2 话题化：每个绑定对话一个
     * ChatRef（带 Binding.threadId）。
     */
    targetsFor: (sessionId: string) => ChatRef[];
    /** Serialized per-chat notice chain (bridge DeliveryLayer); thread-aware. */
    enqueueNotice: (ref: ChatRef, text: string) => Promise<void>;
    /** Warn-level diagnostics (approval prompt failures). */
    warn: (message: string) => void;
    /** Error redaction before logging (token never reaches the log). */
    redact: (value: unknown) => string;
}
/**
 * The approvals board: mirrors host tool approvals to Telegram and races the TG
 * answer path against the Web path. Ownership of pendingApprovalsTG moved here.
 */
export declare class ApprovalsBoard {
    private readonly deps;
    /** convKey → pending approval mirrored to Telegram（阶段 2 话题化）. */
    private readonly pendingApprovalsTG;
    constructor(deps: ApprovalsDeps);
    /**
     * Mirror the host's tool-approval waterfall to Telegram. The next handler
     * remains the Web answer path; whichever settles first wins.
     */
    handleRequest(req: ApprovalRequest, next: () => Promise<string>): Promise<string>;
    /** entry → 投递目标（chatId/threadId 存在 entry 里，绝不从 convKey 反解）。 */
    private refOf;
    private handleTgApproval;
    private clearApprovalKeyboard;
    /** handleCallback 的 APPROVAL_CB 分支（原 handleApprovalCallback）。 */
    handleCallback(ref: ChatRef, callbackId: string, data: string): Promise<void>;
    /**
     * processUpdate 的 'plain' 分支：若该聊天有待审批请求，'A'/'B' 文本回答允许/
     * 拒绝，其余提示用法。返回是否消费了该文本。
     */
    consumeText(ref: ChatRef, text: string): Promise<boolean>;
    /**
     * processUpdate 的 'cancel' 分支：关闭该聊天的 TG 审批通道（清 pending + 键盘）。
     * 返回是否确实有审批被关闭。
     */
    cancelForChat(ref: ChatRef): boolean;
    /** stop() cleanup: drop all pending approvals. */
    clear(): void;
}
