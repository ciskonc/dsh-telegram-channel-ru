import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
/**
 * Diagnostics land in a file: the cordis logger does not reach the journal, so
 * a silent fallback would otherwise be invisible.
 */
export declare function debugLog(line: string): void;
/**
 * Read a host service through every route cordis offers: strict `get`, loose
 * `get(name, false)` (returns services whose providing fiber is not ACTIVE),
 * the plain property, and the root context. Each attempt is logged, so a
 * fallback is explainable after the fact instead of silent.
 */
export declare function hostService<T>(ctx: Context, name: string): T | undefined;
/**
 * 按名称解析宿主服务（迁自 bridge 的 serviceOf 私有方法）。
 * Cordis 需 ctx.get；mock/plain ctx 走自有属性兜底。与 hostService 的差别：
 * 只走 loose get + 自有属性两条路径，且不写诊断日志（/compact、/status 的热路径）。
 */
export declare function serviceOf<T>(ctx: Context, name: string): T | undefined;
/**
 * Deadline for one host `sessionController` / `sessionQuery` call that requires
 * an AbortSignal. The host starts such methods with `signal.throwIfAborted()`,
 * so a signal is mandatory; the bound only stops a wedged persistence read from
 * hanging the call forever. 阶段 2 起由 media / history-page 等拆分模块共用
 * （迁自 bridge.ts，Track R 阶段 2）。
 */
export declare const HOST_CALL_TIMEOUT_MS = 20000;
/** Wire prompt content part (mirrors host PromptContentPart): text or base64 image. */
export type WireContentPart = {
    type: 'text';
    text: string;
} | {
    type: 'image';
    mediaType: string;
    data: string;
    name?: string;
};
/** 历史页寻址：固定指向一个会话。 */
export interface HistoryAddress {
    kind: 'session';
    sessionId: string;
}
/** 历史页一条原始记录（user/assistant/reasoning/tool 事件的载体）。 */
export interface HistoryRecord {
    event?: {
        type?: string;
        seq?: number;
        data?: Record<string, unknown>;
    };
}
/** sessionController.projections 返回的投影块（标题来源）。 */
export interface ProjectionBlock {
    kind?: string;
    values?: {
        title?: string | null;
        titleInput?: {
            first?: {
                text?: string;
            } | null;
        } | null;
    };
}
/** sessionController.list 返回的一条会话记录。 */
export interface SessionListItem {
    sessionId: string;
    updatedAt?: number;
    running?: boolean;
    blank?: boolean;
    origin?: string;
    cwd?: string;
    projections?: ProjectionBlock;
}
/** sessionController.modelCatalog 返回的模型目录形状。 */
export interface ModelCatalogShape {
    default?: {
        provider: string;
        model: string;
        reasoningEffort?: string;
    };
    routableProviders?: string[];
    groups?: Array<{
        id: string;
        name: string;
        models: Array<{
            id: string;
            name: string;
            reasoning?: {
                efforts?: Array<{
                    id: string;
                    name: string;
                }>;
            };
        }>;
    }>;
}
/**
 * `sessionController`：DSH 0.2 的会话控制缝隙。同一服务在不同调用点只用到一部分
 * 方法（prompt/create/page/follow 在 bridge，list/projections 在 catalog，
 * modelCatalog/selectModel 在 models），此处统一为一个结构镜像接口，方法全部可选。
 */
export interface SessionControllerHost {
    /** 向会话投递一条 prompt（图片/文本线格式）。 */
    prompt?: (request: {
        requestId: string;
        sessionId: string;
        mode: 'queue' | 'steer';
        content: WireContentPart[];
    }, signal?: AbortSignal) => Promise<{
        accepted?: boolean;
    }>;
    /** 新建会话（工作区或目录）。 */
    create?: (request: {
        workspaceId?: string;
        cwd?: string;
        sessionId?: string;
        agentPreset?: string;
    }) => Promise<{
        sessionId?: string;
        agentPreset?: string;
    }>;
    /** 读一页历史（需 log cursor；非激活读）。 */
    page?: (request: {
        address: HistoryAddress;
        throughSeq: number;
        maxMessages?: number;
        beforeSeq?: number;
    }, signal?: AbortSignal) => Promise<{
        records?: HistoryRecord[];
        hasMore?: boolean;
    }>;
    /** 快照帧流（会激活冷会话，故为 page 的兜底路径）。 */
    follow?: (request: {
        address: HistoryAddress;
        maxMessages?: number;
    }, signal?: AbortSignal) => AsyncIterable<{
        type?: string;
        cursor?: number;
        records?: HistoryRecord[];
        hasMore?: boolean;
    }>;
    /** 列出全部存储会话（含投影）。 */
    list?: (signal?: AbortSignal) => Promise<SessionListItem[]>;
    /** 单会话投影块（命名冷会话）。 */
    projections?: (request: {
        sessionId: string;
    }, signal?: AbortSignal) => Promise<ProjectionBlock | null>;
    /** 模型目录（DSH >= 0.2 替代旧 apiProxy 路由）。 */
    modelCatalog?: () => Promise<ModelCatalogShape>;
    /** 安装一次模型选择。 */
    selectModel?: (request: {
        sessionId: string;
        provider: string;
        model: string;
        reasoningEffort?: string;
    }) => Promise<{
        selected: {
            provider: string;
            model: string;
            reasoningEffort?: string;
        };
    }>;
}
/**
 * `workspaceRegistry`：工作区/归档缝隙。create/archiveSession/unarchiveSession 在
 * bridge 使用，list/archivedSessionIds 在 catalog 使用，统一于此。
 */
export interface WorkspaceRegistryHost {
    /** 把一个目录添加为工作区。 */
    create?: (path: string, title?: string) => Promise<{
        id?: string;
        path?: string;
        title?: string;
    }>;
    /** 归档一个会话（stopActivity 让运行中的会话先停下）。 */
    archiveSession?: (id: string, options?: {
        stopActivity?: boolean;
    }) => Promise<void>;
    /** 从归档恢复一个会话。 */
    unarchiveSession?: (id: string) => Promise<void>;
    /** 列出工作区（顺序 + 归档集）。 */
    list?: () => Array<{
        id: string;
        path: string;
        title: string;
        sessionIds: string[];
    }>;
    /** 已归档会话 id 集合。 */
    archivedSessionIds?: string[];
}
/** `sessionQuery`：非激活读会话投影/游标（page() 需要 log cursor）。 */
export interface SessionQueryHost {
    observeSession?: (id: string, options?: {
        signal?: AbortSignal;
        projectionMode?: 'none' | 'all';
    }) => Promise<Record<symbol, unknown> & {
        cursor?: number;
    }>;
}
/**
 * 命令运行时（结构镜像 ctx.commands.execute）。
 *
 * /compact 不在插件可见作用域内直接提供 compaction 服务（compaction-basic 挂载在
 * 隔离作用域，ctx.get 取不到），但宿主命令运行时可见，且 command-compact 已把
 * /compact 注册进该运行时的按 agent 作用层 —— Web 端正是用 execute() 派发它的。
 * TG 端复用同一条通道：语义、busy/错误映射、命令生命周期日志与 Web 完全一致。
 */
export interface CommandsRuntimeHost {
    find?: (agent: unknown, name: string) => unknown;
    execute?: (agent: unknown, line: string, images: readonly unknown[], signal: AbortSignal) => Promise<{
        commandId: string;
        result: {
            kind: string;
            text?: string;
        };
    } | undefined>;
}
/** 会话投影注册表（只读使用 snapshot）：对齐 Web 底部统计条的数据源。 */
export interface ProjectionRegistryHost {
    snapshot?: (session: unknown) => {
        asOfSeq: number;
        values: Record<string, unknown>;
    } | undefined;
}
/** 镜像到 TG 的一条问题（宿主 user-questions 缝隙的 questions 条目）。 */
export interface QuestionItem {
    id?: string;
    question?: string;
    options?: Array<{
        label: string;
        description?: string;
    }>;
    multiSelect?: boolean;
}
/** Structural view of the user-questions seam (types live in the host's dsh-user-questions package). */
export interface UserQuestionRequest {
    agent?: Agent;
    questions?: QuestionItem[];
    signal?: AbortSignal;
}
/** Loose view of the approval request passed through the `approval/request` waterfall hook. */
export interface ApprovalRequest {
    agent?: Agent;
    toolName?: string;
    reason?: string;
    signal?: AbortSignal;
}
