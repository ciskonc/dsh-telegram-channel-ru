/** chatId → bound live session id (string form of SessionId) */
export interface Binding {
    chatId: number;
    sessionId: string;
    label: string;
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
