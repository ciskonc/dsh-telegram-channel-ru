/**
 * update-router.ts —— Telegram 更新路由与命令处理（Track R 阶段 3，迁自 bridge.ts）。
 *
 * 职责：
 * - route(update)：processUpdate 的入口分发——callback_query 走 routeCallback，
 *   消息走 routeMessage；
 * - routeMessage：H5 私聊检查与 M10 鉴权保留在入口（群聊静默丢弃、未授权拒绝），
 *   随后文本/媒体/pendingProject/命令分发；命令分发用显式 switch（parseCommand）；
 * - routeCallback：H5 私聊检查与 M10 鉴权保留在入口，随后是显式前缀路由表
 *   （ASK/APPROVAL/nonce/legacy/picker/history/model/effort 等 20+ 前缀），
 *   消除原 handleCallback 的长 if-else 链；
 * - 命令处理函数（sendLastTurn/sendStatus/requestCompact/.../unarchiveSessionById）
 *   原样自 bridge 迁出，行为不变。
 *
 * 约束：本模块不得 import bridge（避免循环依赖）；与 session-ops 等模块之间用
 * 注入的实例/回调，不互相 import。状态（bindings/pendingProject/各 prefs Map）以
 * bridge 拥有的引用注入，方法（saveBindings/enqueueNotice/deliver/redact/...）经回调注入。
 */
import type { Context } from '@deepseek-ai/cordis';
import type { Binding } from './bindings-store.js';
import { type PickersBoard } from './pickers.js';
import { type HistoryPages } from './history-page.js';
import { type QuestionsBoard } from './questions.js';
import { type ApprovalsBoard } from './approvals.js';
import { type MediaHandler } from './media.js';
import { type NoticeActions } from './notice-actions.js';
import { type SessionOps } from './session-ops.js';
import type { InlineKeyboardMarkup, TelegramClientLike, TelegramUpdate } from './client.js';
import { type ChatRef } from './topic-key.js';
import type { TopicsWorkbench } from './topics.js';
import { type GlobalModelBoard } from './global-model.js';
export interface UpdateRouterDeps {
    client: TelegramClientLike;
    ctx: Context;
    allowAllUsers: boolean;
    allowedUserIds: number[];
    /**
     * 私聊话题运行时是否激活（阶段 3 才置 true）。false 时入站 thread 一律归一
     * 为 undefined（:0 槽位），行为与旧版逐字一致（D1/D2）。
     */
    topicsActive: () => boolean;
    /** convKey → Binding（阶段 2 话题化：键为 `${chatId}:${threadId ?? 0}`）。 */
    bindings: Map<string, Binding>;
    /** 等待路径输入的对话集合（convKey，阶段 2 话题化）。 */
    pendingProject: Set<string>;
    busySessions: Set<string>;
    lastPromptBySession: Map<string, string>;
    compacting: Set<string>;
    compactAborts: Map<string, AbortController>;
    lastTodos: Map<string, Array<{
        content?: string;
        status?: string;
    }>>;
    notifyPrefs: Map<string, 'all' | 'errors' | 'off'>;
    notifyScope: Map<string, 'bound' | 'every'>;
    renderPrefs: Map<string, 'rich' | 'html'>;
    reasoningPrefs: Map<string, boolean>;
    historyToolPrefs: Map<string, boolean>;
    pickers: PickersBoard;
    questions: QuestionsBoard;
    approvals: ApprovalsBoard;
    history: HistoryPages;
    media: MediaHandler;
    notice: NoticeActions;
    sessionOps: SessionOps;
    /** 私聊话题工作台（阶段 3）：tb: 回调分发、D4/D11/D12 绑定规则、/board。 */
    topics: TopicsWorkbench;
    /** 部署全局默认模型工作台（/model_global）：gmd:/geff:/gmb/gok:/gx: 回调与命令。 */
    globalModels: GlobalModelBoard;
    isStopped: () => boolean;
    rememberChat: (chatId: number) => void;
    rememberPerson: (from: {
        id?: number;
        first_name?: string;
        last_name?: string;
        username?: string;
    } | undefined) => void;
    saveBindings: () => void;
    enqueueNotice: (ref: ChatRef, text: string, keyboard?: InlineKeyboardMarkup) => Promise<void>;
    deliver: (ref: ChatRef, markdown: string) => Promise<void>;
    redact: (value: unknown) => string;
    notificationMode: (chatId: number) => 'all' | 'errors' | 'off';
    showReasoning: (chatId: number) => boolean;
    showHistoryTools: (chatId: number) => boolean;
    modeFor: (chatId: number) => 'rich' | 'html';
    getRenderingMode: () => 'rich' | 'html';
    setRenderingMode: (mode: 'rich' | 'html') => void;
    ownsSession: (ref: ChatRef, sessionId: string) => boolean;
}
/**
 * 更新路由器：processUpdate/handleCallback 的分发与命令处理。路由入口保留
 * H5 私聊检查与 M10 鉴权；命令处理函数原样自 bridge 迁出，行为不变。
 */
export declare class UpdateRouter {
    private readonly deps;
    /** F-2：已记录过群聊丢弃 warn 的 chatId（一次性去重；集合按 CACHE_LIMIT 封顶）。 */
    private readonly groupDropLogged;
    constructor(deps: UpdateRouterDeps);
    /**
     * F-2（审查 P2）：H5 把群聊更新静默丢弃（不暴露机器人存在感、不写持久化），
     * 但完全无声会让「机器人怎么不回群消息」难以排查。这里按 chatId 记一次性
     * warn（同一群的消息风暴只记一次），去重集合按 CACHE_LIMIT 封顶防无界增长。
     * 永不向群发送任何内容（H5 静默行为不变）；只记 chatId 与类型，不记群标题
     * （可能含敏感信息）。chatId 是数字、类型是字面量，无需脱敏。
     */
    private logGroupDrop;
    /**
     * 命令回复统一出口（阶段 2 话题化）：所有 client.sendMessage 走这里，自动带
     * 当前对话的 threadId（ref.threadId；undefined = 主线程，旧行为）。避免 ~60
     * 处直调漏传第 6 参。answerCallbackQuery 不经此（它不接受 thread）。
     */
    private say;
    /** processUpdate 的入口：callback_query 走 routeCallback，消息走 routeMessage。 */
    route(update: TelegramUpdate): Promise<void>;
    /** 消息分发：H5 私聊检查与 M10 鉴权保留在入口。 */
    private routeMessage;
    /** 回调分发：H5 私聊检查与 M10 鉴权保留在入口，随后是显式前缀路由表。 */
    private routeCallback;
    /**
     * M6：所有旧格式 / token 不符 / 快照缺失回调的统一应答——不执行任何副作用
     * （不绑定、不归档、不翻页、不写状态），只告诉用户列表已过期。
     */
    private answerStale;
    private bindSession;
    private sendLastTurn;
    private sendStatus;
    private requestCompact;
    /** 等待压缩落定并汇报结果（不阻塞轮询循环）。 */
    private runCompaction;
    /**
     * 投递文本到绑定会话。public：MediaHandler.handleTextDocument 经 bridge 注入的
     * 延迟回调使用（Track R 阶段 3）；processUpdate 的 'plain' 分支亦调用。
     */
    followupBound(ref: ChatRef, text: string): Promise<void>;
    /** Send text to an explicit session (H4: only a session this chat owns). */
    private followupSession;
    private deliverPrompt;
    /** /retry: re-send the last text prompt of this chat's session. */
    private retryLastPrompt;
    private handleRichCommand;
    private stopBound;
    private sendMission;
    /** /history [beforeSeq] | /history tools on|off: история сессии и её настройки. */
    private handleHistoryCommand;
    /** `/history tools [on|off]` — помнить, показывать ли вызовы инструментов. */
    private handleHistoryToolsCommand;
    /** /new: create a session in the bound session's workspace and attach to it. */
    private newSessionHere;
    /**
     * Create a session in a workspace (or a directory) and bind the chat to it.
     * Works on both host generations: `sessionController.create` on DSH 0.2 and
     * `apiProxy.sessions.create` on 0.1.x.
     */
    private createSessionInTarget;
    /** 经宿主建会话（apiProxy 或 sessionController）；返回 id 或错误文案（阶段 3 提取，/new 与总览 /new 共用）。 */
    private createSessionRaw;
    /** D4：总览话题里 /new —— 新建会话 + 建新话题（ensureTopicForSession）+ 回带「打开话题」链接的消息。 */
    private newSessionInOverview;
    /** /newproject: add a directory to the workspace registry (DSH 0.2). */
    private createWorkspaceFromText;
    /** /archive: move the bound session to the archive and unbind the chat. */
    private archiveBound;
    /**
     * Archive one session through the host registry. `stopActivity` is requested
     * so a running session is stopped instead of being refused: an archived
     * session must not keep burning tokens.
     */
    private archiveSessionById;
    /** /notify: what this chat receives, and about which sessions. */
    private handleNotifyCommand;
    /** `/reasoning [on|off]` — remember whether reasoning is mirrored into this chat. */
    private handleReasoningCommand;
    /** Restore one session from the archive (host registry, DSH 0.2). */
    private unarchiveSessionById;
}
