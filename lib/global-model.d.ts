/**
 * global-model.ts —— `/model_global` 部署全局默认模型的交互编排（方案 v3 §4.8）。
 *
 * 职责：
 * - 命令入口 `handleCommand`：allowAllUsers 开放模式拒绝 → 能力预检/目录读取 →
 *   新建 choosing 快照 → 发全局模型列表（`gmd:` 按钮 + `gmb` 刷新）；
 * - 回调状态机 `handleCallback`：`gmd:`/`geff:`（choosing）→ `gok:`/`gx:`（confirming）
 *   二次确认；TTL 600s（`cq.message.date`）+ 8-hex token + stage + 固定载荷校验；
 * - 保存：per-convKey `inflight` 防重入 + 部署级串行队列 `enqueueGlobalSave`
 *   （超时覆盖校验+保存+回读，N2）+ 漂移复核 + 回读确认 + 结构化审计（D21）；
 * - N3：超时后迟到 op settle 前冻结新保存（`model/save-frozen`），审计 timeout-late。
 *
 * **无会话写**：本模块不出现 `agent.model.select` / `resolveAgent` / `session.append`；
 * 不 import `models` 的会话写函数（只用纯函数 normalizeSelection/sameSelection/formatModel
 * 与类型）。实际写入由 `global-default.saveGlobalDefault` → `agentDefaultModel.saveSelection`。
 *
 * 回调前缀（固定载荷语义，M6 token）：
 * - `gmd:<token>:<i>` 选模型候选；`geff:<token>:<i>` 选推理深度；
 * - `gmb`（精确）刷新列表/当前默认（新快照，旧按钮失效）；
 * - `gok:<token>:1` **仅确认保存**（其它 payload 无效）；`gx:<token>:0` **仅取消**。
 */
import type { Context } from '@deepseek-ai/cordis';
import type { TelegramClientLike, TelegramCallbackQuery, TelegramMessage } from './client.js';
import { type ChatRef } from './topic-key.js';
import { type ModelSelectionLike, type ModelOption } from './models.js';
/** 全局模型选择器阶段。 */
export type GlobalStage = 'choosing' | 'confirming';
/** 一个 convKey 的全局模型选择器快照（choosing / confirming 共用）。 */
export interface GlobalPickerState {
    token: string;
    stage: GlobalStage;
    /** 读取时刻的全局默认 = 漂移比对基线。 */
    current: ModelSelectionLike;
    /** 候选模型（最多 MAX_BUTTONS）。 */
    models: ModelOption[];
    /** 多档 effort 暂存（choosing）。 */
    pendingModel?: ModelOption;
    /** confirming 目标（完整 normalized）。 */
    pendingSelection?: ModelSelectionLike;
    /** 展示读取时刻（ms）。 */
    readAt: number;
}
/** choosing/confirming 通用 TTL（秒）。 */
export declare const GLOBAL_PICKER_TTL_SEC = 600;
export declare const GLOBAL_MODEL_CB = "gmd:";
export declare const GLOBAL_EFFORT_CB = "geff:";
export declare const BACK_GLOBAL_MODEL_CB = "gmb";
export declare const GLOBAL_CONFIRM_CB = "gok:";
export declare const GLOBAL_CANCEL_CB = "gx:";
export interface GlobalModelDeps {
    client: TelegramClientLike;
    ctx: Context;
    /** bridge 当前生效的 allowAllUsers（开放模式直接拒绝 /model_global）。 */
    allowAllUsers: boolean;
    warn: (message: string) => void;
    info: (message: string) => void;
    redact: (value: unknown) => string;
    /** 注入时钟（ms）：readAt/审计 at；默认 Date.now。 */
    now?: () => number;
    /** 注入时钟（秒）：TTL 判定；默认 Math.floor(Date.now()/1000)。 */
    nowSec?: () => number;
    /** 注入全局保存超时（ms）；测试用短值。 */
    timeoutMs?: number;
}
export declare class GlobalModelBoard {
    private readonly deps;
    /** convKey → 全局模型选择器快照（独立于 /model 的 pickers）。 */
    private readonly globalPickers;
    /** convKey → 正在保存（防同一确认重复入队）。 */
    private readonly inflight;
    constructor(deps: GlobalModelDeps);
    private now;
    private nowSec;
    private logger;
    /** runStop()/clear()：清快照与 inflight（模块级部署保存队列不清，在途保存继续）。 */
    clear(): void;
    private safeAck;
    private trySend;
    private audit;
    handleCommand(ref: ChatRef, message: TelegramMessage): Promise<void>;
    /** 读实时默认/目录 → 新 choosing 快照 → 发列表（gmb 与 /model_global 共用）。 */
    private openOrRefreshPicker;
    private sendPicker;
    handleCallback(ref: ChatRef, cq: TelegramCallbackQuery, data: string): Promise<void>;
    private answerStale;
    /** 解析 `<token>:<index>` 并校验 token/stage；失败返回 undefined。 */
    private parsePick;
    private handleChooseModel;
    private sendEffortPicker;
    private handleChooseEffort;
    private enterConfirm;
    private effortLine;
    private sendConfirmPage;
    private handleCancel;
    private handleConfirm;
    /** 保存失败按 code 映射（v3 §4.8.4 Board 处理）：删/留快照 + 文案 + 审计。 */
    private handleSaveError;
}
