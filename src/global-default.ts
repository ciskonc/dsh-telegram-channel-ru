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
 * **无会话写**：本模块只编排全局默认的读取、确认、保存与审计，不触碰任何会话
 * 日志或会话模型写原语；实际持久化经宿主的全局默认服务完成，插件不直接编辑配置、
 * 不操作 profile 路径。
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Context } from '@deepseek-ai/cordis'
import {
  strictService,
  type AgentDefaultModelHost,
  type ConfigEditorHost,
  type LlmHost,
  type ModelControllerHost,
} from './host-api.js'
import {
  ModelSelectionError,
  normalizeSelection,
  optionsFromCatalog,
  sameSelection,
  type ModelOption,
  type ModelSelectionLike,
} from './models.js'

/** 全局默认目录快照（读取时刻）。 */
export interface GlobalDefaultSnapshot {
  current: ModelSelectionLike
  options: ModelOption[]
  failures: Array<{ id: string; name: string; message: string }>
  routable: boolean
  currentAvailable: boolean
  readAt: number
}

/** 全局默认保存总超时（覆盖队列等待 + 校验 + 保存 + 回读全程）。 */
export const GLOBAL_SAVE_TIMEOUT_MS = 90_000

/** 带观测值的错误（before/after 供审计与文案；超时后 after 为 null 表示未观测）。 */
export class GlobalDefaultError extends ModelSelectionError {
  constructor(
    code: string,
    message: string,
    public readonly observed?: { before?: ModelSelectionLike | null; after?: ModelSelectionLike | null },
  ) {
    super(code, message)
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** 全局默认显示：`provider/model` + effort；无 effort 标「适配器默认」。 */
export function formatGlobalSelection(sel: ModelSelectionLike): string {
  const base = `${sel.provider}/${sel.model}`
  return sel.reasoningEffort ? `${base} (${sel.reasoningEffort})` : `${base}（推理深度：适配器默认）`
}

async function readCurrent(ad: AgentDefaultModelHost): Promise<ModelSelectionLike> {
  const raw = await ad.currentSelection?.call(ad)
  return normalizeSelection(raw ?? { provider: '', model: '' })
}

async function readCurrentSafe(ad: AgentDefaultModelHost): Promise<ModelSelectionLike | null> {
  try {
    const raw = await ad.currentSelection?.call(ad)
    if (!raw || typeof raw.provider !== 'string' || typeof raw.model !== 'string') return null
    return normalizeSelection(raw)
  } catch {
    return null
  }
}

// ── 读取全局默认 + 目录（含能力预检）─────────────────────────────────────────

/**
 * 读全局默认与目录；能力预检失败抛 `GlobalDefaultError`：
 * - 缺 `agentDefaultModel`/`llm` 校验/`modelController` → `model/global-unsupported`；
 * - 缺严格 `ctx.get('configEditor')` → `model/global-no-persist`（saveSelection 会静默不落盘）；
 * - 目录调用异常 → 原样上抛（board 映射为 MODEL_UNAVAILABLE）。
 */
export async function readGlobalDefaultAndCatalog(ctx: Context): Promise<GlobalDefaultSnapshot> {
  const ad = strictService<AgentDefaultModelHost>(ctx, 'agentDefaultModel')
  const llm = strictService<LlmHost>(ctx, 'llm')
  const mc = strictService<ModelControllerHost>(ctx, 'modelController')
  const editor = strictService<ConfigEditorHost>(ctx, 'configEditor')
  const missing: string[] = []
  if (typeof ad?.currentSelection !== 'function' || typeof ad?.saveSelection !== 'function') missing.push('agentDefaultModel')
  if (typeof llm?.isModelInCatalog !== 'function' || typeof llm?.resolveCallConfig !== 'function') missing.push('llm')
  if (typeof mc?.catalog !== 'function') missing.push('modelController')
  if (missing.length > 0) {
    throw new GlobalDefaultError(
      'model/global-unsupported',
      `当前 DSH 版本不支持修改全局默认模型（缺少 ${missing.join('、')}），请升级到 DSH 0.3。未做任何修改。`,
    )
  }
  if (editor === undefined) {
    throw new GlobalDefaultError(
      'model/global-no-persist',
      '当前部署无法持久化修改全局默认模型（未加载 configEditor）。未做任何修改。',
    )
  }
  const catalog = (await mc!.catalog!.call(mc!)) ?? {}
  const options = optionsFromCatalog(catalog)
  const routable = (catalog.routableProviders?.length ?? 0) > 0 || (catalog.groups?.length ?? 0) > 0
  const current = normalizeSelection((await ad!.currentSelection!.call(ad!)) ?? { provider: '', model: '' })
  const currentAvailable = options.some((o) => o.provider === current.provider && o.model === current.model)
  const failures = ((catalog.failures ?? []) as Array<{ id?: unknown; name?: unknown; message?: unknown }>)
    .map((f) => ({
      id: typeof f.id === 'string' ? f.id : '',
      name: typeof f.name === 'string' ? f.name : '',
      message: typeof f.message === 'string' ? f.message : '',
    }))
    .filter((f) => f.id.length > 0)
  return { current, options, failures, routable, currentAvailable, readAt: Date.now() }
}

// ── 部署级串行队列（N2 超时下沉 + N3 毒化/冻结）──────────────────────────────

/** 模块级队列：跨 convKey、跨 hot reload 实例共享；进程重启自然清空。 */
let deploymentSaveChain: Promise<unknown> = Promise.resolve()

/**
 * per-task 写状态（P2-2）：每个入队任务有独立的 writeInFlight 标志，经
 * AsyncLocalStorage 关联到 saveGlobalDefault 的 markWriteInProgress() 调用。并发
 * 任务的迟到 settle 不会误清彼此的状态（A 校验挂起后恢复不影响正在保存的 B）。
 */
interface TaskWriteState {
  writeInFlight: boolean
}
const writeStateStorage = new AsyncLocalStorage<TaskWriteState>()

/**
 * 冻结标记：迟到 op settle 前拒绝新的全局保存（N3）。frozenOwner 标识导致冻结的
 * 任务；仅该任务的迟到 settle 才解冻（避免无关任务的迟到 settle 误 thaw，P2-2）。
 */
let frozen = false
let frozenOwner: TaskWriteState | null = null
let frozenReason = ''

/** task 在 saveSelection 前调用：标记「可能已写入」（per-task，经 ALS 关联当前任务）。 */
export function markWriteInProgress(): void {
  const state = writeStateStorage.getStore()
  if (state !== undefined) state.writeInFlight = true
}

/** 当前冻结状态（board 诊断/测试用）。 */
export function globalSaveState(): { frozen: boolean; reason: string } {
  return { frozen, reason: frozenReason }
}

/** 仅当当前任务是冻结归属者时解冻（P2-2：无关任务的迟到 settle 不误 thaw）。 */
function thawIfOwner(state: TaskWriteState): void {
  if (frozenOwner === state) {
    frozen = false
    frozenOwner = null
    frozenReason = ''
  }
}

export interface GlobalSaveHooks {
  /** 超时后迟到的 op 最终 settle（成功或失败）时回调——board 据此审计 timeout-late。 */
  onLateSettle?: (outcome: { ok: boolean }) => void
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
export function enqueueGlobalSave<T>(
  task: () => Promise<T>,
  timeoutMs: number = GLOBAL_SAVE_TIMEOUT_MS,
  hooks?: GlobalSaveHooks,
): Promise<T> {
  const begin = (): Promise<T> => {
    if (frozen) {
      throw new GlobalDefaultError('model/save-frozen', frozenReason, { before: null, after: null })
    }
    return runWithTimeout(task, timeoutMs, hooks)
  }
  const run = deploymentSaveChain.then(begin, begin)
  deploymentSaveChain = run.catch(() => undefined)
  return run
}

function runWithTimeout<T>(task: () => Promise<T>, timeoutMs: number, hooks?: GlobalSaveHooks): Promise<T> {
  // per-task 写状态：与本任务隔离，其他任务的迟到 settle 不会误清（P2-2）。
  const taskState: TaskWriteState = { writeInFlight: false }
  return writeStateStorage.run(taskState, () => {
    const started = task()
    return new Promise<T>((resolve, reject) => {
      let done = false
      const timer = setTimeout(() => {
        if (done) return
        done = true
        if (taskState.writeInFlight) {
          frozen = true
          frozenOwner = taskState
          frozenReason = '上一个全局默认保存仍在收尾（超时迟到），为避免倒序覆盖已暂停新的保存；请稍后重试。'
        }
        reject(new GlobalDefaultError(
          'model/global-timeout',
          '未在预期时间内确认（保存可能仍在进行），请稍后用 /model_global 查看当前全局默认。',
          { before: null, after: null },
        ))
        // 迟到 op：挂 settle 监听——仅当本任务是冻结归属者时解冻（P2-2），并通知审计。
        started.then(
          () => { thawIfOwner(taskState); hooks?.onLateSettle?.({ ok: true }) },
          () => { thawIfOwner(taskState); hooks?.onLateSettle?.({ ok: false }) },
        )
      }, timeoutMs)
      started.then(
        (v) => { if (done) return; done = true; clearTimeout(timer); resolve(v) },
        (e) => { if (done) return; done = true; clearTimeout(timer); reject(e) },
      )
    })
  })
}

// ── 单次保存 task（校验 + 保存 + 回读）──────────────────────────────────────

/**
 * 全局默认保存的完整 task（在 `enqueueGlobalSave` 的超时覆盖内执行）：
 * 能力预检 → 归一化 → 基线漂移比对 → 已是当前短路 → llm 校验 → saveSelection → 回读。
 * 各失败抛 `GlobalDefaultError`（带 observed）；成功返回 `{before, after, target}`。
 */
export async function saveGlobalDefault(
  ctx: Context,
  target: ModelSelectionLike,
  expectedCurrent: ModelSelectionLike,
): Promise<{ before: ModelSelectionLike; after: ModelSelectionLike; target: ModelSelectionLike }> {
  const ad = strictService<AgentDefaultModelHost>(ctx, 'agentDefaultModel')
  const llm = strictService<LlmHost>(ctx, 'llm')
  const editor = strictService<ConfigEditorHost>(ctx, 'configEditor')
  if (
    typeof ad?.currentSelection !== 'function'
    || typeof ad?.saveSelection !== 'function'
    || typeof llm?.isModelInCatalog !== 'function'
    || typeof llm?.resolveCallConfig !== 'function'
  ) {
    throw new GlobalDefaultError(
      'model/global-unsupported',
      '当前 DSH 版本不支持修改全局默认模型（缺少 agentDefaultModel 或 llm 校验），请升级到 DSH 0.3。未做任何修改。',
    )
  }
  if (editor === undefined) {
    throw new GlobalDefaultError(
      'model/global-no-persist',
      '当前部署无法持久化修改全局默认模型（未加载 configEditor）。未做任何修改。',
    )
  }
  const normalized = normalizeSelection(target)
  if (normalized.provider.length === 0 || normalized.model.length === 0) {
    throw new GlobalDefaultError('session/model-unavailable', '缺少 provider 或 model。', { before: null, after: null })
  }
  // 基线漂移：实时默认 != 期望基线 → 不写。
  const before = await readCurrent(ad)
  if (!sameSelection(before, expectedCurrent)) {
    throw new GlobalDefaultError('model/global-drift', formatGlobalSelection(before), { before, after: before })
  }
  // 已是当前默认：短路，不写。
  if (sameSelection(normalized, before)) {
    throw new GlobalDefaultError('model/global-already', formatGlobalSelection(before), { before, after: before })
  }
  // llm 校验：不在目录 / 抛错 → 不写。
  let inCatalog: boolean
  try {
    inCatalog = await llm.isModelInCatalog.call(llm, normalized.provider, normalized.model)
  } catch (err) {
    throw new GlobalDefaultError('session/model-unavailable', errorMessage(err), { before, after: before })
  }
  if (!inCatalog) {
    throw new GlobalDefaultError(
      'session/model-unavailable',
      'Select an available model before sending a message.',
      { before, after: before },
    )
  }
  try {
    await llm.resolveCallConfig.call(llm, { ...normalized })
  } catch (err) {
    throw new GlobalDefaultError('session/model-unavailable', errorMessage(err), { before, after: before })
  }
  // 保存（N3：标记可能写入；超时由外层 runWithTimeout 统一覆盖）。
  markWriteInProgress()
  try {
    await ad.saveSelection.call(ad, { ...normalized })
  } catch (err) {
    throw new GlobalDefaultError('model/global-save-failed', errorMessage(err), {
      before,
      after: await readCurrentSafe(ad),
    })
  }
  // 回读确认。
  const after = await readCurrentSafe(ad)
  if (after === null || !sameSelection(after, normalized)) {
    throw new GlobalDefaultError('model/global-not-confirmed', '宿主未确认全局默认模型已保存；请稍后在 Web 设置中核对后再试。', {
      before,
      after,
    })
  }
  return { before, after, target: normalized }
}

// ── 结构化审计（D21）─────────────────────────────────────────────────────────

/** 审计条目（字段白名单：不含 token/凭据/路径/原始消息/callback_data）。 */
export interface GlobalAuditEntry {
  audit: 'model_global'
  at: string
  tgUserId: number
  result:
    | 'success'
    | 'validation-failed'
    | 'drift'
    | 'failed'
    | 'not-confirmed'
    | 'timeout'
    | 'timeout-late'
    | 'already'
    | 'refused-disabled'
  errorCode?: string
  before: ModelSelectionLike | null
  after: ModelSelectionLike | null
  target: ModelSelectionLike | null
}

const AUDIT_PREFIX = 'dsh-telegram-channel: MODEL_GLOBAL_AUDIT '

/**
 * 写一行结构化审计（append-only，单行）。success/already 用 info，其余用 warn。
 * 任何抛错只吞（审计失败不破坏主流程）。
 */
export function auditGlobalResult(
  logger: { info?: (m: string) => void; warn?: (m: string) => void } | undefined,
  entry: GlobalAuditEntry,
): void {
  try {
    const line = `${AUDIT_PREFIX}${JSON.stringify(entry)}`
    if (entry.result === 'success' || entry.result === 'already') logger?.info?.(line)
    else logger?.warn?.(line)
  } catch {
    // 审计失败不破坏主流程
  }
}

/** 错误码 → 审计 result 映射。 */
export function auditResultForCode(code: string): GlobalAuditEntry['result'] {
  switch (code) {
    case 'model/global-drift': return 'drift'
    case 'model/global-already': return 'already'
    case 'model/global-timeout': return 'timeout'
    case 'model/global-not-confirmed': return 'not-confirmed'
    case 'model/global-save-failed': return 'failed'
    case 'session/model-unavailable':
    case 'model/global-unsupported':
    case 'model/global-no-persist':
    case 'model/global-invalid-target':
      return 'validation-failed'
    default: return 'failed'
  }
}
