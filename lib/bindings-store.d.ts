/** chatId → bound live session id (string form of SessionId) */
export interface Binding {
    chatId: number;
    sessionId: string;
    label: string;
    /**
     * 私聊话题 id（Bot API 10.5）。`undefined` = 主线程/旧绑定（convKey
     * `chatId:0` 槽位）；正整数 = 话题内绑定。阶段 2 只持久化，阶段 3 才由
     * 话题运行时写入。
     */
    threadId?: number;
}
/**
 * 私聊话题（Bot API 10.5）的持久化状态：总览话题、迁移幂等标记、会话→话题
 * 映射。随 bindings 文件的 `topics` 顶层键读写，缺省兼容（旧文件无此键 →
 * undefined）。阶段 2 只做读写持久化；激活/建话题/迁移的运行时语义在阶段 3。
 */
export interface TopicsState {
    version: 1;
    chatId: number;
    /** 「📌 DSH 总览」话题的 message_thread_id（阶段 3 创建后写入）。 */
    overviewThreadId?: number;
    /** 状态板消息 id（阶段 3）：重启后继续编辑同一条板消息，而非重建。 */
    boardMessageId?: number;
    /** D8 迁移完成时间（ISO），幂等标记；未迁移为 undefined。 */
    migratedAt?: string;
    /**
     * 我们开过私聊话题模式（阶段 3）：供回退判断——topicsMode 改回 false 时
     * bridge 据此调一次 deactivate（setMySettings has_topics_enabled:false）。
     */
    enabled?: boolean;
    /** sessionId → 该会话的话题（threadId 必填；name=标题、icon=状态 emoji 为展示缓存）。 */
    bySession: Record<string, {
        threadId: number;
        name?: string;
        icon?: string;
    }>;
}
/** One person the bot has seen in an update (kept for the Web settings page). */
export interface KnownPerson {
    id: number;
    name?: string;
    username?: string;
    /** Unix ms of the last update from this person. */
    at: number;
}
/**
 * M5：联系人（people）保留策略。超过 30 天没再出现的联系人视为过期，加载、
 * 写入、响应与序列化都不再保留；总量超过上限时按 at 最旧淘汰。导出供
 * tests/bindings-store.test.ts 直接引用，避免测试硬编码阈值。
 */
export declare const PEOPLE_TTL_MS: number;
export declare const PEOPLE_MAX = 200;
/**
 * 持久化相关的状态容器。bridge 传入自己各字段的引用（活对象），本模块只读写
 * 这些容器；offset 通过 getOffset/setOffset 回调显式交接（所有权仍在 bridge）。
 */
export interface BindingsState {
    bindings: Map<string, Binding>;
    renderPrefs: Map<string, 'rich' | 'html'>;
    reasoningPrefs: Map<string, boolean>;
    historyToolPrefs: Map<string, boolean>;
    notifyPrefs: Map<string, 'all' | 'errors' | 'off'>;
    notifyScope: Map<string, 'bound' | 'every'>;
    knownChats: Set<number>;
    people: Map<number, KnownPerson>;
    getOffset(): number | undefined;
    setOffset(offset: number): void;
    /** 私聊话题状态（阶段 2 引入）：bridge 拥有，经回调交接（与 offset 同模式）。 */
    getTopics(): TopicsState | undefined;
    setTopics(topics: TopicsState | undefined): void;
}
/** 日志 + 脱敏缝隙：bridge 注入 ctx.logger 与 token 脱敏函数。 */
export interface StoreLog {
    info(message: string): void;
    warn(message: string): void;
    redact(value: unknown): string;
}
/** 绑定文件路径：DSH_TELEGRAM_BINDINGS_FILE 覆盖（测试隔离），否则 DSH_HOME/.dsh 下。 */
export declare function resolveBindingsPath(): string;
/** M5：联系人是否在 TTL 内（at 非有限按过期处理）。 */
export declare function isPersonFresh(person: KnownPerson): boolean;
/** M5：裁剪 people——过期项删除，超上限按 at 最旧淘汰，防止无界增长。 */
export declare function prunePeople(state: BindingsState): void;
/**
 * M5：持久化绑定与联系人状态——原子写。先写临时文件再 rename 替换，写一半
 * 失败也不会截断旧文件；旧版先备份为 .bak（备份失败不致命，丢备份好过不保存）；
 * POSIX 上权限收紧到 0600（Windows 上 chmod 不保证生效，失败仅 warn）。
 * people 只序列化未过期项，与加载/响应裁剪共用 PEOPLE_TTL_MS。
 */
export declare function saveBindingsFile(path: string, state: BindingsState, log: StoreLog): void;
/** 把解析后的持久化数据应用到内存状态（loadBindings 的主文件与 .bak 共用）。 */
export declare function applyBindingsData(parsed: unknown, state: BindingsState, log: StoreLog): void;
/**
 * M5：加载持久化状态。首次运行（ENOENT）静默；其他读取/解析错误 warn 后尝试
 * .bak 恢复——备份可解析则加载、warn 已从备份恢复，并把损坏文件改名
 * .corrupt-<ts> 保留证据；备份也无效则 warn 后以空状态启动（不立刻写盘覆盖
 * 损坏文件，留待人工处理）。
 */
export declare function loadBindingsFile(path: string, state: BindingsState, log: StoreLog): void;
