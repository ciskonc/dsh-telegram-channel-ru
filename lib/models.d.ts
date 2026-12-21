/**
 * models.ts —— 会话模型切换（DSH 0.3 仅会话路径，方案 v3）。
 *
 * 职责（v3 §4.4）：
 * - `loadSessionModels`：经 `modelController.catalog()` 读模型目录（0.3 形状：
 *   default/routableProviders/groups/failures）；current = `agent.model.current()`
 *   ?? catalog.default；
 * - `selectSessionModel`：**仅会话**写原语——公开 `sessionController.resolveAgent`
 *   解析 agent → `llm.isModelInCatalog` + `llm.resolveCallConfig` 校验 →
 *   `agent.model.select(normalized)`（同步追加 `model/selection`，同值 no-op）。
 *   返回**裸 normalized**（不是 `{selected}`）。
 * - `hasSessionOnlyHost` / `resolveModelSessionAgent`：S 态门禁与解析。
 * - `describeModelError` / `describeSessionResolveError`：错误 → 用户文案映射。
 * - 纯函数 `normalizeSelection` / `sameSelection`（global-default 复用）。
 *
 * **零全局副作用**：本模块不出现 `agentDefaultModel` / `saveSelection` /
 * `configEditor`，不调用 `sessionController.selectModel`（官方会后台保存全局默认）
 * 或旧 `apiProxy.sessions.selectModel` / `modelCatalog`。静态门禁
 * `tests/model-scope.test.ts` 强制。
 *
 * 约束：本模块不得 import bridge / pickers / global-*；只依赖 host-api 类型镜像、
 * commands 文案与 Node 内建。
 */
import type { Context } from '@deepseek-ai/cordis';
/** 一个模型选择（reasoningEffort 仅非空字符串时有意义）。 */
export interface ModelSelectionLike {
    provider: string;
    model: string;
    reasoningEffort?: string;
}
export interface ModelOption {
    provider: string;
    model: string;
    label: string;
    efforts?: Array<{
        id: string;
        name: string;
    }>;
    /** 目录标注的默认 effort（若有）。 */
    defaultEffort?: string;
}
export interface ModelSnapshot {
    current: ModelSelectionLike;
    routable: boolean;
    options: ModelOption[];
    /** 目录来源（0.3 固定 modelController.catalog）。 */
    source: 'modelController.catalog';
    /** current 的 route 是否在目录 options 中（false → 追加「当前模型不在可用目录」提示）。 */
    currentAvailable: boolean;
    /** 目录枚举部分失败的 provider（不展示 message）。 */
    failures: Array<{
        id: string;
        name: string;
        message: string;
    }>;
}
/** 带错误码的模型选择错误（code 供 describeModelError 映射文案）。 */
export declare class ModelSelectionError extends Error {
    readonly code: string;
    constructor(code: string, message: string);
}
export interface SelectSessionModelOptions {
    /**
     * 纯通知，不改变返回值：`changed=false` 表示 `AgentModel.select` 同值 no-op
     * （`agent.session.seq` 未变）。调用包 try/catch，异常不影响返回。
     */
    onOutcome?: (outcome: {
        changed: boolean;
    }) => void;
}
/** 只保留非空 string 的 provider/model；reasoningEffort 仅非空 string 时带上。 */
export declare function normalizeSelection(sel: {
    provider?: unknown;
    model?: unknown;
    reasoningEffort?: unknown;
}): ModelSelectionLike;
/** provider/model/effort 比较（undefined 与缺失等价）。 */
export declare function sameSelection(a: ModelSelectionLike, b: ModelSelectionLike): boolean;
export declare function formatModel(sel: {
    provider: string;
    model: string;
    reasoningEffort?: string;
}): string;
/**
 * S 态入口门禁：仅检查公开 `sessionController.resolveAgent` 是否为函数。
 * 不读 binding、不探测其它服务；C/L 态（旧宿主/仅 catalog 的中间版本）返回 false。
 */
export declare function hasSessionOnlyHost(ctx: Context): boolean;
/**
 * 经公开 `resolveAgent` 解析会话 agent（热会话返回 live、冷会话 resume、子代理拒绝）。
 * 失败抛 `ModelSelectionError`（保留宿主错误码）；成功返回 agent 对象。
 */
export declare function resolveModelSessionAgent(ctx: Context, sessionId: string): Promise<unknown>;
/** 从 catalog.groups 归一化候选（带 defaultEffort）；global-default 复用。 */
export declare function optionsFromCatalog(catalog: {
    groups?: unknown;
}): ModelOption[];
/**
 * 读取会话模型目录（DSH 0.3：`modelController.catalog()`）。
 * `agent` 可选：传入时用 `agent.model.current()` 作为 current（更实时），否则用
 * catalog.default。目录服务缺失/调用失败抛 `ModelSelectionError('model/unavailable')`。
 */
export declare function loadSessionModels(ctx: Context, sessionId: string, agent?: unknown): Promise<ModelSnapshot>;
/**
 * 仅会话切换模型（DSH 0.3）：resolveAgent → llm 校验 → `agent.model.select`。
 * 返回**裸 normalized** selection。任何失败抛 `ModelSelectionError`（零全局写）。
 */
export declare function selectSessionModel(ctx: Context, sessionId: string, selection: {
    provider: string;
    model: string;
    reasoningEffort?: string;
}, options?: SelectSessionModelOptions): Promise<ModelSelectionLike>;
/** 选择阶段（applyModel catch）错误映射（v3 §4.9 B）。 */
export declare function describeModelError(err: unknown): string;
/** 目录/解析阶段（sendModelPicker）错误映射（v3 §4.9 A）。 */
export declare function describeSessionResolveError(err: unknown): string;
