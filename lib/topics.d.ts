import type { TelegramClientLike } from './client.js';
import type { Binding, TopicsState } from './bindings-store.js';
/** 话题状态 emoji（D9）。completed 用 🏁（U+1F3C1）：实测 Telegram 话题图标
 * 不识别 ✅（U+2705）——API 接受但 Web 把 ✅ 从标题剥离后无法渲染，降级为
 * 文字头像；🏁 被正确提取为图片 icon（语义=终点/完成，与 🟢 区分度高）。 */
export declare const TOPIC_ICONS: {
    readonly running: "🟢";
    readonly completed: "🏁";
    readonly idle: "⚪";
    readonly error: "⚠️";
    readonly archived: "📁";
};
/** 总览话题的固定名称（D3）。 */
export declare const OVERVIEW_TOPIC_NAME = "\uD83D\uDCCC DSH \u603B\u89C8";
export interface TopicsWorkbenchDeps {
    client: TelegramClientLike;
    /** 当前服务的私聊 chatId（激活目标）；bridge 从 topics 状态/绑定/knownChats 解析。 */
    chatId: () => number | undefined;
    /** topics 状态读写（bridge 拥有 this.topics，经回调交接）。 */
    getTopics: () => TopicsState | undefined;
    setTopics: (state: TopicsState | undefined) => void;
    /** 绑定表（convKey 键）：迁移与绑定改写直接操作。 */
    bindings: Map<string, Binding>;
    /** 持久化（bridge.saveBindings）。 */
    persist: () => void;
    /** 置 topicsActive（bridge 字段；activate 成功 true，降级/回退 false）。 */
    setActive: (active: boolean) => void;
    /** 会话标题（bridge sessionOps.sessionLabel）。 */
    sessionTitle: (sessionId: string) => string;
    /**
     * 可新建话题的会话候选（未映射、非归档、非空；最多 max 个）。tb:new 用。
     * bridge 从 catalog 注入。
     */
    sessionOptions: (mappedSessionIds: Set<string>, max: number) => Promise<Array<{
        sessionId: string;
        title: string;
    }>>;
    warn: (message: string) => void;
    redact: (value: unknown) => string;
    /** 改名节流窗口（ms），默认 10s；测试可注入小值。 */
    renameThrottleMs?: number;
    /** 板子编辑节流窗口（ms），默认 1.5s。 */
    boardThrottleMs?: number;
}
export declare class TopicsWorkbench {
    private static readonly DEFAULT_RENAME_THROTTLE_MS;
    private static readonly DEFAULT_BOARD_THROTTLE_MS;
    /** D15：状态板最多列 8 个会话话题。 */
    private static readonly MAX_BOARD_ROWS;
    /** D15：板子文本字节上限（4096 留余量）。 */
    private static readonly MAX_BOARD_BYTES;
    private readonly deps;
    private readonly renameThrottleMs;
    private readonly boardThrottleMs;
    /** 话题运行时是否激活（bridge.topicsActive 的镜像；activate 成功置 true）。 */
    private active;
    /** 激活并发保护：进行中的 activate 复用同一 promise。 */
    private activating;
    /** getMe 缓存的 bot username（deep link 用）。 */
    private botUsername;
    /** 改名节流：threadId(字符串) → 待执行的最终话题名。 */
    private readonly pendingRenames;
    private readonly renameTimers;
    /** 板子编辑节流定时器。 */
    private boardTimer;
    /** 总览板「➕ 新话题」的稳定 token（per chat，不随板子刷新变）。 */
    private readonly boardNewTokens;
    /** tb:new 点击后的会话选择器快照（per chat）：一次性 token + 候选会话（含标题）。 */
    private readonly pickSnapshots;
    constructor(deps: TopicsWorkbenchDeps);
    isActive(): boolean;
    getState(): TopicsState | undefined;
    getOverviewThreadId(): number | undefined;
    getBoardMessageId(): number | undefined;
    getBotUsername(): string | undefined;
    /** 话题深链（D10）：`https://t.me/<bot>/<threadId>`；username 缺失则 undefined。 */
    deepLink(threadId: number): string | undefined;
    /** 该 thread 是否为总览话题（D11：总览话题只读 + tb: 按钮只在总览生效）。 */
    isOverviewThread(threadId: number | undefined): boolean;
    /** 会话已映射的话题（D4 冲突检测用）。 */
    topicForSession(sessionId: string): {
        threadId: number;
    } | undefined;
    /**
     * 激活话题模式（D2/D3）。幂等 + 并发安全：已激活直接 true；进行中的调用复用
     * 同一 promise。任一步失败回滚 setMySettings(关) 并返回 false（降级 legacy）。
     */
    activate(chatId?: number): Promise<boolean>;
    private doActivate;
    /** D2 回滚：best-effort 关闭话题 + 清 enabled（不抛）。 */
    private rollback;
    /**
     * 回退（D2/回滚）：关闭 bot 级话题 + topicsActive=false。bridge 在
     * topicsMode=false 且 topics.enabled===true 时调一次（并清 enabled）。
     */
    deactivate(): Promise<void>;
    /** stop() 清理：清所有节流定时器与快照（不关话题——重启不应关话题）。 */
    dispose(): void;
    /**
     * 把 `chatId:0` 的旧绑定迁到话题：为每个旧绑定建话题、记 bySession、把 Binding
     * 改写到 `chatId:threadId`（删 `:0`）、写 migratedAt。创建失败保留旧绑定并
     * warn、不写 migratedAt（下次重试）；已迁移的会话（bySession 有）只补写绑定，
     * 不重复建话题。无旧绑定 → 直接标记 migratedAt（幂等）。
     */
    private migrateLegacy;
    /**
     * 旧 state 兼容：bySession 里持久化的 '✅'（旧 completed icon，Telegram 话题
     * 图标不识别）归一化为 TOPIC_ICONS.completed（🏁），并直接 editForumTopic 把
     * 对应话题名改成 `🏁 <title>`——失败只 warn，不阻止激活（icon 已归一化并
     * persist，重启后不再重试改名；板子由 activate 末尾的 scheduleBoardEdit 刷新）。
     * 幂等：归一化后再次 activate 不会重复改名。
     */
    private normalizeLegacyIcons;
    onTurnStart(sessionId: string): void;
    onTurnEnd(sessionId: string, kind: string): void;
    private iconForTurnEnd;
    /**
     * 排一次改名：合并到该话题的待执行最终态，节流窗口内最多发一次 editForumTopic。
     * 首次也等一个窗口（debounce），确保 burst 合并；窗口过期执行最新 pending。
     */
    private scheduleRename;
    /** 排一次板子刷新：节流窗口内合并多次请求为一次 editMessageText。 */
    scheduleBoardEdit(): void;
    /**
     * 立即刷新状态板（用户在总览话题里显式 /board 用）：清掉待执行的节流定时器，
     * 马上 flushBoard——显式请求不应再等一个节流窗口。容错与降级同 flushBoard。
     */
    refreshBoardNow(): void;
    /**
     * 把状态板写回 Telegram：优先 edit 已有的板消息（boardMessageId）。
     * - 板消息缺失（被删 / 旧状态无 id）→ 降级重发一条并更新 boardMessageId；
     * - edit 报「message is not modified」→ 内容已是最新，静默返回（非错误）；
     * - edit 其他失败（消息被删 / 不可编辑等）→ warn + 清 boardMessageId + 降级重发。
     */
    private flushBoard;
    private sendBoardMessage;
    /**
     * 构建板子文本 + 键盘（D10/D15）：标题行 + 最多 8 个会话行（emoji+标题）+
     * 溢出提示；每会话一个「打开话题」url 深链按钮 + 末尾「➕ 新话题」（callback）。
     * 文本按 UTF-8 字节控制在 4000 内。
     */
    private buildBoard;
    /**
     * D4 冲突检测：会话已映射到话题且不是当前 thread → 返回那个 threadId（调用方
     * 回「该会话已有话题」+ 深链，不绑定）。同一话题返回 undefined（无冲突）。
     */
    findTopicConflict(threadId: number | undefined, sessionId: string): {
        threadId: number;
    } | undefined;
    /**
     * 会话话题里 /sessions 绑定（D4 ②）：把当前话题绑到 sessionId。只话题
     * （threadId 正整数）才记 bySession；旧会话若占着当前话题则移除其映射。
     */
    onSessionBound(chatId: number, threadId: number | undefined, sessionId: string): void;
    /**
     * 为一个会话确保话题存在（tb:pick / 总览里 /new）：无 bySession 则建话题 +
     * 记 bySession + 绑定到 `chatId:threadId`；已有则直接返回（不重复建）。
     */
    ensureTopicForSession(sessionId: string, title?: string): Promise<{
        threadId: number;
        created: boolean;
    } | undefined>;
    /** D12：/unbind 后移除该会话的话题映射 + 刷新板子。 */
    onSessionUnbound(sessionId: string): void;
    /** D12：/archive 后话题改名「📁 已归档 · title」+ 移除映射 + 刷新板子。 */
    onSessionArchived(sessionId: string): Promise<void>;
    /**
     * /board：在总览话题立即刷新/重绘板子（edit 原地更新，板消息丢失则降级重发）；
     * 在会话话题/主线程回一句提示（带总览深链按钮）并顺带刷新板子。
     */
    handleBoardCommand(chatId: number, threadId: number | undefined): Promise<void>;
    /** D11：总览话题里发纯文本 → 提示（不路由到任何会话）。 */
    handleOverviewText(chatId: number): Promise<void>;
    /**
     * 处理 `tb:new:<token>` / `tb:pick:<token>:<idx>`。只接受总览话题内的点击
     * （H4）；token 不符/过期按 stale 应答。返回是否处理了该回调。
     */
    handleCallback(chatId: number, threadId: number | undefined, data: string, callbackId: string): Promise<boolean>;
}
