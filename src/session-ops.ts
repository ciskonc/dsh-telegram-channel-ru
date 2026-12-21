/**
 * session-ops.ts —— 会话/代理/目录辅助（Track R 阶段 3，迁自 bridge.ts）。
 *
 * 职责（原样搬迁，不做行为改造、不新增开关/参数）：
 * - 目录：resolveCatalog / prefetchCatalog（apiProxy 优先、liveAgents 兜底、空目录
 *   最后兜底），lastCatalog 缓存与 invalidate；
 * - 会话名：sessionLabelFor（异步，投影取名并回写 catalog 行）/ sessionLabel（同步）/
 *   projectLabel（注册表匹配，否则 cwd basename）；
 * - 子代理识别：isSubagentSessionId（header.origin 权威 + catalog origin 兜底 +
 *   subagentSessions/probedOrigins 学习缓存）；
 * - 代理生命周期：liveAgents / findLiveAgent / ensureLiveAgent（冷会话 resume）；
 * - 工作区与统计：workspaceOf（目录优先、agent cwd 兜底）/ readRuntimeValues
 *   （sessionProjections 快照）；
 * - 绑定聊天查询：boundChatsFor（H4 回答面）。
 *
 * 状态所有权：lastCatalog / subagentSessions / probedOrigins 随迁至本模块；
 * bindings 以 bridge 拥有的引用注入，redact 经回调注入（依赖 bridge 的 token）。
 * 本模块不得 import bridge（避免循环依赖），也不与 update-router 互相 import。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  catalogFromLiveAgents,
  loadCatalog,
  resolveSessionTitle,
  type CatalogSnapshot,
} from './catalog.js'
import { describeAgent, isSubagentSession, workspaceName } from './label.js'
import { debugLog, serviceOf, type ProjectionRegistryHost } from './host-api.js'
import type { StatusRuntime, StatusWorkspace } from './status.js'
import type { Binding } from './bindings-store.js'
import { targetOf, type ChatRef } from './topic-key.js'

/** Cap for the learned subagent-session ids; a session list, not a log. */
const SUBAGENT_CACHE_LIMIT = 500

export interface SessionOpsDeps {
  /** Cordis context for agents / loadCatalog / resolveSessionTitle / describeAgent / serviceOf. */
  ctx: Context
  /** 绑定表（chatId 键）：会话名回退与 boundChatsFor 的数据源。 */
  bindings: Map<string, Binding>
  /** Error redaction before logging (token never reaches the log). */
  redact: (value: unknown) => string
}

/**
 * 会话操作板：目录、会话名、子代理识别、代理生命周期、工作区与统计。
 * 所有权与语义自 bridge 原样迁出，行为不变。
 */
export class SessionOps {
  private readonly deps: SessionOpsDeps
  /** Последний загруженный каталог — источник имён сессий для уведомлений. */
  private lastCatalog?: CatalogSnapshot
  /**
   * Session ids the bridge has learned are a subagent's own log. `session.header.origin`
   * answers this synchronously for a live session; the catalog's `origin` is the
   * fallback for an id seen only on disk. Remembered so one look suffices.
   */
  private readonly subagentSessions = new Set<string>()
  /** Session ids already inspected for a subagent marker (diagnostics only). */
  private readonly probedOrigins = new Set<string>()

  constructor(deps: SessionOpsDeps) {
    this.deps = deps
  }

  async resolveCatalog(): Promise<CatalogSnapshot> {
    try {
      const fromApi = await loadCatalog(this.deps.ctx)
      if (fromApi) {
        this.lastCatalog = fromApi
        return fromApi
      }
    } catch (err) {
      this.deps.ctx.logger.warn(`dsh-telegram-channel: catalog via apiProxy failed: ${this.deps.redact(err)}`)
    }
    try {
      const fallback = catalogFromLiveAgents(this.liveAgents(), this.deps.ctx)
      this.lastCatalog = fallback
      return fallback
    } catch (err) {
      // The fallback is the last resort; if it fails too, answer with an empty
      // catalog instead of letting the exception escape and freeze the bot.
      this.deps.ctx.logger.warn(`dsh-telegram-channel: catalog fallback failed: ${this.deps.redact(err)}`)
      const empty: CatalogSnapshot = {
        workspaces: [],
        sessionsById: new Map(),
        archivedIds: new Set(),
        complete: false,
      }
      this.lastCatalog = empty
      return empty
    }
  }

  /** Human name of a session for lifecycle notifications. */
  /**
   * Async label for notifications: when the catalog row has no real title yet
   * (`named === false`), ask the host for the session projections — that yields
   * the session title or its first message instead of an id tail. The result is
   * cached back into the catalog row so later events are cheap.
   */
  async sessionLabelFor(sessionId: string): Promise<string> {
    const row = this.lastCatalog?.sessionsById.get(sessionId)
    let name = row?.title
    if (!name || row?.named === false) {
      const fresh = await resolveSessionTitle(this.deps.ctx, sessionId, row?.cwd).catch(() => undefined)
      if (fresh) {
        name = fresh
        if (row) {
          row.title = fresh
          row.named = true
        }
      }
    }
    if (!name) {
      const bound = [...this.deps.bindings.values()].find((b) => b.sessionId === sessionId)
      name = bound?.label ?? `…${sessionId.slice(-8)}`
    }
    const project = this.projectLabel(sessionId, row?.cwd)
    return project ? `${name} · 项目 ${project}` : name
  }

  sessionLabel(sessionId: string): string {
    const row = this.lastCatalog?.sessionsById.get(sessionId)
    const bound = [...this.deps.bindings.values()].find((b) => b.sessionId === sessionId)
    const name = row?.title || bound?.label || `…${sessionId.slice(-8)}`
    const project = this.projectLabel(sessionId, row?.cwd)
    return project ? `${name} · 项目 ${project}` : name
  }

  /** Project (workspace) a session belongs to: registry match, else cwd basename. */
  projectLabel(sessionId: string, cwd?: string): string | undefined {
    const catalog = this.lastCatalog
    const workspace = catalog?.workspaces.find(
      (w) => (w.sessionIds ?? []).includes(sessionId) || (cwd !== undefined && w.path === cwd),
    )
    if (workspace?.title) return workspace.title
    return workspaceName(cwd ?? undefined)
  }

  /** Warm the catalog so notifications can name sessions and projects. */
  prefetchCatalog(): void {
    void this.resolveCatalog().catch((err) => {
      this.deps.ctx.logger.warn(`dsh-telegram-channel: catalog prefetch failed: ${this.deps.redact(err)}`)
    })
  }

  /**
   * Is this the log of a subagent's own run? Such a session is real and durable
   * but it is *not* a conversation: nothing is ever bound to it, nobody asks it
   * questions from Telegram, and its lifecycle ("started / running / finished")
   * is exactly the noise the owner does not want on the phone — the parent's
   * turn already reports the outcome. The header is authoritative for a live
   * session; the catalog row (filled from `sessionController.list()`, where the
   * picker already hides these) covers an id seen only on disk.
   */
  isSubagentSessionId(sessionId: string, session?: unknown): boolean {
    if (this.subagentSessions.has(sessionId)) return true
    const origin = isSubagentSession(session)
      || this.lastCatalog?.sessionsById.get(sessionId)?.origin === 'subagent'
    if (!origin) {
      // Which marker does this DSH build actually use for subagent sessions?
      // The upstream check only knows `header.origin === 'subagent'`, and a
      // newer host may spell it differently — a missed check floods the chat
      // with "session completed" for every subagent turn. Log it once per id so
      // the right marker can be identified from real data instead of a guess.
      if (session !== undefined && !this.probedOrigins.has(sessionId)) {
        this.probedOrigins.add(sessionId)
        const header = (session as { header?: Record<string, unknown> } | undefined)?.header
        if (header !== undefined && header.origin === undefined) {
          debugLog(`subagent probe: session ${sessionId} header keys = ${Object.keys(header).join(',')}`)
        }
        if (this.probedOrigins.size > 200) {
          const first = this.probedOrigins.keys().next().value
          if (first !== undefined) this.probedOrigins.delete(first)
        }
      }
      return false
    }
    if (this.subagentSessions.size >= SUBAGENT_CACHE_LIMIT) {
      const first = this.subagentSessions.keys().next().value
      if (first !== undefined) this.subagentSessions.delete(first)
    }
    this.subagentSessions.add(sessionId)
    return true
  }

  /**
   * H4: conversations actually bound to this session — the answer surface for
   * ask_user_question and approvals. Broadcast observers (/notify every) are
   * deliberately excluded: answerable buttons must never reach a chat that
   * does not own the session.
   *
   * 阶段 2 话题化：返回 ChatRef[]（带 Binding.threadId）；是否真正带 thread
   * 出站由 bridge 注入层的 normalizeRef 决定（topicsActive=false 时强制不带）。
   */
  boundChatsFor(sessionId: string): ChatRef[] {
    const refs: ChatRef[] = []
    for (const b of this.deps.bindings.values()) {
      if (b.sessionId === sessionId && b.chatId > 0) refs.push(targetOf(b))
    }
    return refs
  }

  /** 目录是否已收录该会话（EventMirror 的 catalogHasSession 注入用）。 */
  catalogHasSession(sessionId: string): boolean {
    return Boolean(this.lastCatalog?.sessionsById.has(sessionId))
  }

  /** 丢弃目录缓存（unarchive 后会话列表变化，下次解析重取）。 */
  invalidateCatalog(): void {
    this.lastCatalog = undefined
  }

  private liveAgents(): Agent[] {
    const agents = this.deps.ctx.agents
    if (typeof agents.roots === 'function') {
      const roots = agents.roots()
      if (roots.length > 0) return roots
    }
    if (typeof agents.list === 'function') return agents.list()
    return []
  }

  findLiveAgent(sessionId: string): Agent | undefined {
    const agents = this.deps.ctx.agents
    if (typeof agents.get === 'function') {
      try {
        const found = agents.get(SessionId(sessionId))
        if (found) return found
      } catch {
        // fall through to list scan
      }
    }
    return this.liveAgents().find((a) => String(a.id) === sessionId)
  }

  /** Resume cold sessions when needed; never dispose the returned handle. */
  async ensureLiveAgent(sessionId: string): Promise<Agent | undefined> {
    const live = this.findLiveAgent(sessionId)
    if (live) return live
    const agents = this.deps.ctx.agents as { resume?: (opts: { resumeSessionId: ReturnType<typeof SessionId> }) => Promise<{ agent: Agent }> }
    if (typeof agents.resume !== 'function') return undefined
    try {
      const handle = await agents.resume({ resumeSessionId: SessionId(sessionId) })
      return handle.agent
    } catch (err) {
      this.deps.ctx.logger.warn(`dsh-telegram-channel: resume failed for ${sessionId}: ${this.deps.redact(err)}`)
      return undefined
    }
  }

  /** 按 sessionId 解析工作区：apiProxy 目录优先，冷/热会话均可用；退化为 agent cwd。 */
  async workspaceOf(sessionId: string, agent: Agent | undefined): Promise<StatusWorkspace | undefined> {
    try {
      const catalog = await this.resolveCatalog()
      const ws = (catalog?.workspaces ?? []).find((w) => (w.sessionIds ?? []).includes(sessionId))
      if (ws) {
        return { title: ws.title || undefined, path: ws.path || undefined }
      }
      const row = catalog?.sessionsById?.get(sessionId)
      if (row?.cwd) {
        return { title: workspaceName(row.cwd) || undefined, path: row.cwd }
      }
    } catch {
      // 目录不可用 → 继续走 agent 侧兜底
    }
    if (agent) {
      const parts = describeAgent(agent, 0, this.deps.ctx)
      if (parts.cwd) {
        return { title: parts.workspace || undefined, path: parts.cwd }
      }
    }
    return undefined
  }

  /** 从 sessionProjections 快照读 Web 底部同款统计（sessionStats/tokenUsage/contextPressure）。 */
  readRuntimeValues(agent: Agent): StatusRuntime | undefined {
    const registry = serviceOf<ProjectionRegistryHost>(this.deps.ctx, 'sessionProjections')
    let values: Record<string, unknown> | undefined
    if (registry?.snapshot) {
      try {
        values = registry.snapshot(agent.session)?.values
      } catch (err) {
        this.deps.ctx.logger.warn(`dsh-telegram-channel: projection snapshot failed: ${this.deps.redact(err)}`)
      }
    }
    if (!values) return undefined

    const num = (v: unknown): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) ? v : undefined
    const stats = (values['sessionStats'] ?? {}) as Record<string, unknown>
    const usage = (values['tokenUsage'] ?? {}) as Record<string, unknown>
    const pressure = (values['contextPressure'] ?? {}) as Record<string, unknown>

    const runtime: StatusRuntime = {
      turns: num(stats.turns),
      steps: num(stats.steps),
      llmMs: num(stats.llmMs),
      toolMs: num(stats.toolMs),
      ttftMs: num(stats.ttftMs),
      ttftSteps: num(stats.ttftSteps),
      decodeMs: num(stats.decodeMs),
      decodeTokens: num(stats.decodeTokens),
      uncachedInputTokens: num(usage.uncachedInputTokens),
      cacheReadTokens: num(usage.cacheReadTokens),
      cacheWriteTokens: num(usage.cacheWriteTokens),
      outputTokens: num(usage.outputTokens),
      contextUsed: num(pressure.projectedTokens) ?? num(pressure.pressureTokens),
      contextWindow: num(pressure.contextWindow),
    }
    // 完全无数据时视为无统计块。
    const hasAny = Object.values(runtime).some((v) => v !== undefined)
    return hasAny ? runtime : undefined
  }
}
