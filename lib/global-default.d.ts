/**
 * global-default.ts —— 部署全局默认模型的唯一宿主适配（方案 v3 §4.8.4）。
 *
 * 职责：
 * - `readGlobalDefaultAndCatalog`：读 `agentDefaultModel.currentSelection()` +
 *   `modelController.catalog()`，能力预检（严格 `ctx.get`）；
 * - `saveGlobalDefault`：单次保存 task——能力预检 → 归一化 → 基线漂移比对 →
 *   已是当前短路 → `llm` 校验 → `agentDefaultModel.saveSelection` → 回读确认；
 * - `enqueueGlobalSave`：进程内**部署级串行队列**（跨 convKey、跨 hot reload 共享），
 *   落实护栏 N2（超时下沉到 task 内部、覆盖校验+保存+回读整段、槽位最迟超时释放）
 *   与 N3（超时后若可能已写入则冻结新保存，直到迟到 op settle，审计 timeout-late）；
 * - `auditGlobalResult`：结构化审计（D21，字段白名单，不含凭据/路径/原始消息）。
 *
 * **无会话写**：本模块不出现 `agent.model.select` / `resolveAgent` / `session.append`；
 * 实际持久化由 `agentDefaultModel.saveSelection` 经宿主 `configEditor` 完成，插件
 * 不直接调用 `configEditor.edit`、不操作 profile 路径。
 */
import type { Context } from '@deepseek-ai/cordis';
import { ModelSelectionError, type ModelOption, type ModelSelectionLike } from './models.js';
/** 全局默认目录快照（读取时刻）。 */
export interface GlobalDefaultSnapshot {
    current: ModelSelectionLike;
    options: ModelOption[];
    failures: Array<{
        id: string;
        name: string;
        message: string;
    }>;
    routable: boolean;
    currentAvailable: boolean;
    readAt: number;
}
/** 全局默认保存总超时（覆盖队列等待 + 校验 + 保存 + 回读全程）。 */
export declare const GLOBAL_SAVE_TIMEOUT_MS = 90000;
/** 带观测值的错误（before/after 供审计与文案；超时后 after 为 null 表示未观测）。 */
export declare class GlobalDefaultError extends ModelSelectionError {
    readonly observed?: {
        before?: ModelSelectionLike | null;
        after?: ModelSelectionLike | null;
    } | undefined;
    constructor(code: string, message: string, observed?: {
        before?: ModelSelectionLike | null;
        after?: ModelSelectionLike | null;
    } | undefined);
}
/** 全局默认显示：`provider/model` + effort；无 effort 标「适配器默认」。 */
export declare function formatGlobalSelection(sel: ModelSelectionLike): string;
/**
 * 读全局默认与目录；能力预检失败抛 `GlobalDefaultError`：
 * - 缺 `agentDefaultModel`/`llm` 校验/`modelController` → `model/global-unsupported`；
 * - 缺严格 `ctx.get('configEditor')` → `model/global-no-persist`（saveSelection 会静默不落盘）；
 * - 目录调用异常 → 原样上抛（board 映射为 MODEL_UNAVAILABLE）。
 */
export declare function readGlobalDefaultAndCatalog(ctx: Context): Promise<GlobalDefaultSnapshot>;
/** task 在 saveSelection 前调用：标记「可能已写入」。 */
export declare function markWriteInProgress(): void;
/** 当前冻结状态（board 诊断/测试用）。 */
export declare function globalSaveState(): {
    frozen: boolean;
    reason: string;
};
export interface GlobalSaveHooks {
    /** 超时后迟到的 op 最终 settle（成功或失败）时回调——board 据此审计 timeout-late。 */
    onLateSettle?: (outcome: {
        ok: boolean;
    }) => void;
}
/**
 * 部署级串行执行一次全局保存 task（N2）：
 * - 超时**下沉到 task 内部**并覆盖「校验 + 保存 + 回读」整段（task body 由调用方
 *   提供，`saveGlobalDefault` 即整段），链槽位最迟在超时后释放——校验步永久挂起
 *   也不会堵死后续保存（此时 `writeInFlight=false`，不冻结）；
 * - 外层 `run` 的 reject 只限制本次调用方等待；链推进用 catch 吞错，前序失败不阻断后续。
 *
 * N3：若超时时 `writeInFlight=true`（saveSelection 已调用、可能已写入），冻结新保存
 * 直到迟到 op settle（`frozen`），避免迟到写入倒序覆盖后续；settle 后解冻并回调
 * `onLateSettle`（board 审计 timeout-late）。
 */
export declare function enqueueGlobalSave<T>(task: () => Promise<T>, timeoutMs?: number, hooks?: GlobalSaveHooks): Promise<T>;
/**
 * 全局默认保存的完整 task（在 `enqueueGlobalSave` 的超时覆盖内执行）：
 * 能力预检 → 归一化 → 基线漂移比对 → 已是当前短路 → llm 校验 → saveSelection → 回读。
 * 各失败抛 `GlobalDefaultError`（带 observed）；成功返回 `{before, after, target}`。
 */
export declare function saveGlobalDefault(ctx: Context, target: ModelSelectionLike, expectedCurrent: ModelSelectionLike): Promise<{
    before: ModelSelectionLike;
    after: ModelSelectionLike;
    target: ModelSelectionLike;
}>;
/** 审计条目（字段白名单：不含 token/凭据/路径/原始消息/callback_data）。 */
export interface GlobalAuditEntry {
    audit: 'model_global';
    at: string;
    tgUserId: number;
    result: 'success' | 'validation-failed' | 'drift' | 'failed' | 'not-confirmed' | 'timeout' | 'timeout-late' | 'already' | 'refused-disabled';
    errorCode?: string;
    before: ModelSelectionLike | null;
    after: ModelSelectionLike | null;
    target: ModelSelectionLike | null;
}
/**
 * 写一行结构化审计（append-only，单行）。success/already 用 info，其余用 warn。
 * 任何抛错只吞（审计失败不破坏主流程）。
 */
export declare function auditGlobalResult(logger: {
    info?: (m: string) => void;
    warn?: (m: string) => void;
} | undefined, entry: GlobalAuditEntry): void;
/** 错误码 → 审计 result 映射。 */
export declare function auditResultForCode(code: string): GlobalAuditEntry['result'];
