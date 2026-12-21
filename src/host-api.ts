/**
 * host-api.ts —— 统一宿主服务解析与类型化接口（Track R 阶段 1，迁自 bridge/catalog/models）。
 *
 * 职责：
 * - 宿主服务解析：`hostService`（cordis 多路径读取）、`serviceOf`（get + 自有属性兜底）、
 *   `debugLog`（解析诊断日志）。原先并存于三处的解析机制在此收敛。
 * - 类型化接口：`SessionControllerHost` / `WorkspaceRegistryHost` / `SessionQueryHost` /
 *   `CommandsRuntimeHost` / `ProjectionRegistryHost`，以及 QuestionSeam / ApprovalSeam 的
 *   请求形状。替换 bridge×7、catalog、models 中的内联 `hostService<{...}>` 与内联接口定义。
 *
 * 约束：本模块不得 import bridge / catalog / models（避免循环依赖）；只依赖宿主类型与 Node 内建。
 * 所有类型均为结构镜像（structural mirror），避免引入额外的宿主包依赖。
 */
import { appendFileSync, mkdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'

// ── 诊断日志（迁自 catalog.ts）──────────────────────────────────────────────
// cordis logger 到不了 journal，诊断落文件；hostService 的每次解析尝试都记录，
// 使回退事后可解释而非静默。

/**
 * Diagnostics land in a file: the cordis logger does not reach the journal, so
 * a silent fallback would otherwise be invisible.
 */
export function debugLog(line: string): void {
  try {
    const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
    const file = join(home, 'telegram-channel-debug.log')
    try {
      if (statSync(file).size > 256_000) return
    } catch {
      mkdirSync(join(file, '..'), { recursive: true })
    }
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`)
  } catch {
    // diagnostics must never break the bot
  }
}

// ── 宿主服务解析（迁自 catalog.ts）──────────────────────────────────────────

type ServiceReader = Context & {
  get?: (service: string, strict?: boolean) => unknown
  root?: { get?: (service: string, strict?: boolean) => unknown }
}

/**
 * Read a host service through every route cordis offers: strict `get`, loose
 * `get(name, false)` (returns services whose providing fiber is not ACTIVE),
 * the plain property, and the root context. Each attempt is logged, so a
 * fallback is explainable after the fact instead of silent.
 */
export function hostService<T>(ctx: Context, name: string): T | undefined {
  const reader = ctx as ServiceReader
  const attempts: Array<[string, () => unknown]> = [
    ['get', () => (typeof reader.get === 'function' ? reader.get.call(ctx, name) : undefined)],
    ['get-loose', () => (typeof reader.get === 'function' ? reader.get.call(ctx, name, false) : undefined)],
    ['property', () => (reader as unknown as Record<string, unknown>)[name]],
    ['root-get-loose', () => {
      const root = reader.root
      return typeof root?.get === 'function' ? root.get.call(root, name, false) : undefined
    }],
  ]
  for (const [label, read] of attempts) {
    let value: unknown
    try {
      value = read()
    } catch (err) {
      debugLog(`hostService ${name} [${label}]: threw ${String(err)}`)
      continue
    }
    if (value !== undefined && value !== null) {
      debugLog(`hostService ${name} [${label}]: ok`)
      return value as T
    }
    debugLog(`hostService ${name} [${label}]: undefined`)
  }
  return undefined
}

/**
 * 按名称解析宿主服务（迁自 bridge 的 serviceOf 私有方法）。
 * Cordis 需 ctx.get；mock/plain ctx 走自有属性兜底。与 hostService 的差别：
 * 只走 loose get + 自有属性两条路径，且不写诊断日志（/compact、/status 的热路径）。
 */
export function serviceOf<T>(ctx: Context, name: string): T | undefined {
  const c = ctx as { get?: (name: string, strict?: boolean) => unknown }
  if (typeof c.get === 'function') {
    try {
      const via = c.get(name, false)
      if (via) return via as T
    } catch {
      // 服务未装配或当前 ctx 不可解析
    }
  }
  try {
    if (Object.prototype.hasOwnProperty.call(ctx, name)) {
      return (ctx as unknown as Record<string, unknown>)[name] as T
    }
  } catch {
    // proxy ctx：无 inject 直接读属性会抛错，忽略
  }
  return undefined
}

/**
 * 严格解析宿主服务（DSH 0.3 模型适配）：只走 `ctx.get(name, true)`，未注册/抛错/
 * undefined/null 一律返回 undefined（不做 loose get / root / 自有属性兜底）。
 * 用于 `agentDefaultModel` / `configEditor` / `modelController` / `llm` /
 * `sessionController.resolveAgent` 等 0.3 服务的存在性判定——避免把「服务未注册」
 * 误判为可用。plain mock 的 `get` 忽略 strict 参数，仍可被测试注入。
 */
export function strictService<T>(ctx: Context, name: string): T | undefined {
  const reader = ctx as { get?: (service: string, strict?: boolean) => unknown }
  if (typeof reader.get !== 'function') return undefined
  try {
    const value = reader.get(name, true)
    if (value === undefined || value === null) return undefined
    return value as T
  } catch {
    return undefined
  }
}

// ── 线格式与辅助类型 ────────────────────────────────────────────────────────

/**
 * Deadline for one host `sessionController` / `sessionQuery` call that requires
 * an AbortSignal. The host starts such methods with `signal.throwIfAborted()`,
 * so a signal is mandatory; the bound only stops a wedged persistence read from
 * hanging the call forever. 阶段 2 起由 media / history-page 等拆分模块共用
 * （迁自 bridge.ts，Track R 阶段 2）。
 */
export const HOST_CALL_TIMEOUT_MS = 20_000

/** Wire prompt content part (mirrors host PromptContentPart): text or base64 image. */
export type WireContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mediaType: string; data: string; name?: string }

/** 历史页寻址：固定指向一个会话。 */
export interface HistoryAddress {
  kind: 'session'
  sessionId: string
}

/** 历史页一条原始记录（user/assistant/reasoning/tool 事件的载体）。 */
export interface HistoryRecord {
  event?: { type?: string; seq?: number; data?: Record<string, unknown> }
}

/** sessionController.projections 返回的投影块（标题来源）。 */
export interface ProjectionBlock {
  kind?: string
  values?: {
    title?: string | null
    titleInput?: { first?: { text?: string } | null } | null
  }
}

/** sessionController.list 返回的一条会话记录。 */
export interface SessionListItem {
  sessionId: string
  updatedAt?: number
  running?: boolean
  blank?: boolean
  origin?: string
  cwd?: string
  projections?: ProjectionBlock
}

/**
 * `modelController.catalog()` 返回的模型目录形状（DSH 0.3）。
 * 0.2 的 `sessionController.modelCatalog()` 旧形状已移除（运行时不再支持）；
 * 0.3 的目录无 `current`/`routable` 布尔，当前默认在 `default`、可路由在
 * `routableProviders`、不可路由失败在 `failures`。
 */
export interface ModelCatalogShape {
  /** 部署全局默认选择（读取时刻）。 */
  default?: { provider: string; model: string; reasoningEffort?: string }
  /** 可路由的 provider id 列表。 */
  routableProviders?: string[]
  /** 按 provider 分组的模型候选。 */
  groups?: Array<{
    id: string
    name: string
    models: Array<{
      id: string
      name: string
      description?: string
      reasoning?: {
        efforts?: Array<{ id: string; name: string; description?: string }>
        defaultEffort?: string
      }
      badge?: string
    }>
  }>
  /** 不可路由 provider 的失败原因（目录枚举部分失败时非空）。 */
  failures?: Array<{ id: string; name: string; message: string }>
}

/** `sessionController.resolveAgent` 的结果（公开远程方法；含 error 分支）。 */
export type ApiSessionAgentResult =
  | { readonly agent?: unknown }
  | { readonly error?: { code?: string; message?: string } }

/** `Agent.model`（AgentModel）的结构镜像：仅会话写原语，无全局副作用。 */
export interface AgentModelHandle {
  current?: () => Readonly<{ provider: string; model: string; reasoningEffort?: string }> | undefined
  select?: (selection: Readonly<{ provider: string; model: string; reasoningEffort?: string }>) => void
}

/** `modelController`：模型目录服务（DSH 0.3 起；inject llm/agentDefaultModel）。 */
export interface ModelControllerHost {
  catalog?: () => Promise<ModelCatalogShape>
}

/** `llm`：模型校验/能力服务（DSH 0.3 起含 isModelInCatalog/resolveCallConfig）。 */
export interface LlmHost {
  isModelInCatalog?: (provider: string, model: string) => Promise<boolean>
  resolveCallConfig?: (
    config: { provider: string; model: string; reasoningEffort?: string },
    signal?: AbortSignal,
  ) => Promise<{ provider: string; model: string; reasoningEffort?: string } & Record<string, unknown>>
  listProviders?: () => Array<{ id: string; name: string }>
  listModels?: (provider: string) => Promise<Array<{ id: string; name: string }>>
  resolveModelInfo?: (provider: string, model: string, signal?: AbortSignal) => Promise<Record<string, unknown>>
}

/** `configEditor`：部署配置编辑服务（全局默认持久化的唯一官方写入路径）。 */
export interface ConfigEditorHost {
  edit?: (
    request: { edits: Array<{ path: string; value: unknown; reason?: string }> },
    signal?: AbortSignal,
  ) => Promise<unknown>
}

/** `agentDefaultModel`：部署全局默认模型服务（currentSelection/saveSelection）。 */
export interface AgentDefaultModelHost {
  currentSelection?: () => Promise<Readonly<{ provider: string; model: string; reasoningEffort?: string }> | undefined>
  saveSelection?: (selection: { provider: string; model: string; reasoningEffort?: string }) => Promise<unknown>
}

// ── 宿主服务类型化接口（替换各处的内联 hostService<{...}>）──────────────────

/**
 * `sessionController`：DSH 0.2 的会话控制缝隙。同一服务在不同调用点只用到一部分
 * 方法（prompt/create/page/follow 在 bridge，list/projections 在 catalog，
 * modelCatalog/selectModel 在 models），此处统一为一个结构镜像接口，方法全部可选。
 */
export interface SessionControllerHost {
  /** 向会话投递一条 prompt（图片/文本线格式）。 */
  prompt?: (request: {
    requestId: string
    sessionId: string
    mode: 'queue' | 'steer'
    content: WireContentPart[]
  }, signal?: AbortSignal) => Promise<{ accepted?: boolean }>
  /** 新建会话（工作区或目录）。 */
  create?: (request: {
    workspaceId?: string
    cwd?: string
    sessionId?: string
    agentPreset?: string
  }) => Promise<{ sessionId?: string; agentPreset?: string }>
  /** 读一页历史（需 log cursor；非激活读）。 */
  page?: (
    request: { address: HistoryAddress; throughSeq: number; maxMessages?: number; beforeSeq?: number },
    signal?: AbortSignal,
  ) => Promise<{ records?: HistoryRecord[]; hasMore?: boolean }>
  /** 快照帧流（会激活冷会话，故为 page 的兜底路径）。 */
  follow?: (
    request: { address: HistoryAddress; maxMessages?: number },
    signal?: AbortSignal,
  ) => AsyncIterable<{ type?: string; cursor?: number; records?: HistoryRecord[]; hasMore?: boolean }>
  /** 列出全部存储会话（含投影）。 */
  list?: (signal?: AbortSignal) => Promise<SessionListItem[]>
  /** 单会话投影块（命名冷会话）。 */
  projections?: (request: { sessionId: string }, signal?: AbortSignal) => Promise<ProjectionBlock | null>
  /**
   * 公开会话解析（DSH 0.3）：热会话返回 live agent，冷会话 resume，子代理归属拒绝。
   * 返回 `{agent}` 或 `{error}`（不 throw 业务错）。`/model` 仅会话路径的解析入口。
   * 注意：**不调用** `sessionController.selectModel`（官方会后台保存全局默认）。
   */
  resolveAgent?: (
    sessionId: string,
  ) => Promise<ApiSessionAgentResult>
}

/**
 * `workspaceRegistry`：工作区/归档缝隙。create/archiveSession/unarchiveSession 在
 * bridge 使用，list/archivedSessionIds 在 catalog 使用，统一于此。
 */
export interface WorkspaceRegistryHost {
  /** 把一个目录添加为工作区。 */
  create?: (path: string, title?: string) => Promise<{ id?: string; path?: string; title?: string }>
  /** 归档一个会话（stopActivity 让运行中的会话先停下）。 */
  archiveSession?: (id: string, options?: { stopActivity?: boolean }) => Promise<void>
  /** 从归档恢复一个会话。 */
  unarchiveSession?: (id: string) => Promise<void>
  /** 列出工作区（顺序 + 归档集）。 */
  list?: () => Array<{ id: string; path: string; title: string; sessionIds: string[] }>
  /** 已归档会话 id 集合。 */
  archivedSessionIds?: string[]
}

/** `sessionQuery`：非激活读会话投影/游标（page() 需要 log cursor）。 */
export interface SessionQueryHost {
  observeSession?: (
    id: string,
    options?: { signal?: AbortSignal; projectionMode?: 'none' | 'all' },
  ) => Promise<Record<symbol, unknown> & { cursor?: number }>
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
  find?: (agent: unknown, name: string) => unknown
  execute?: (
    agent: unknown,
    line: string,
    images: readonly unknown[],
    signal: AbortSignal,
  ) => Promise<{ commandId: string; result: { kind: string; text?: string } } | undefined>
}

/** 会话投影注册表（只读使用 snapshot）：对齐 Web 底部统计条的数据源。 */
export interface ProjectionRegistryHost {
  snapshot?: (session: unknown) => { asOfSeq: number; values: Record<string, unknown> } | undefined
}

// ── QuestionSeam / ApprovalSeam 请求形状 ────────────────────────────────────

/** 镜像到 TG 的一条问题（宿主 user-questions 缝隙的 questions 条目）。 */
export interface QuestionItem {
  id?: string
  question?: string
  options?: Array<{ label: string; description?: string }>
  multiSelect?: boolean
}

/** Structural view of the user-questions seam (types live in the host's dsh-user-questions package). */
export interface UserQuestionRequest {
  agent?: Agent
  questions?: QuestionItem[]
  signal?: AbortSignal
}

/** Loose view of the approval request passed through the `approval/request` waterfall hook. */
export interface ApprovalRequest {
  agent?: Agent
  toolName?: string
  reason?: string
  signal?: AbortSignal
}
