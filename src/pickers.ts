/**
 * pickers.ts —— 选择器与回调 token 校验（Track R 阶段 2，迁自 bridge.ts）。
 *
 * 职责：
 * - workspace / session / archived / find / model / effort 六类选择器的按钮
 *   构建与发送；
 * - pickers / pendingModels / titleCache 三张 Map 的所有权（原 bridge 字段）；
 * - M6 token 机制：newPickerToken 生成、parseTokenCallback / parseIndexPayload
 *   解析、setPicker 每次写入新 token（旧按钮按过期处理）、invalidatePicker
 *   保留内容刷新 token；
 * - 会话名缓存（ensureSessionNames + titleCache，按 updatedAt 缓存）与
 *   sessionButtonText / ruCount 文案辅助。
 *
 * 回调的「分发动作」（bindSession / archive / unarchive / createSession 等带
 * 宿主副作用的分支）仍留在 bridge，由 bridge 调本模块方法；本模块只负责
 * 「构建并发送选择器消息」与「picker 快照 / token 状态」。
 *
 * 约束：本模块不得 import bridge（避免循环依赖）；client / ctx / resolveCatalog /
 * bindingFor / ensureLiveAgent / projectLabel 等经构造显式注入。
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  isArchived,
  resolveSessionTitle,
  sessionLogInfo,
  shortWhen as shortWhenLocal,
  truncateButton,
  visibleSessionsForWorkspace,
  type CatalogSnapshot,
  type SessionRow,
  type WorkspaceRow,
} from './catalog.js'
import {
  formatModel,
  loadSessionModels,
  selectSessionModel,
  hasSessionOnlyHost,
  resolveModelSessionAgent,
  describeModelError,
  describeSessionResolveError,
  type ModelOption,
} from './models.js'
import { MSG } from './commands.js'
import { boundedSet, CACHE_LIMIT } from './bounded.js'
import type { Binding } from './bindings-store.js'
import type { InlineKeyboardMarkup, TelegramClientLike } from './client.js'
import { convKey, type ChatRef } from './topic-key.js'

// ── 回调前缀（迁自 bridge.ts；handleCallback 分发也经此导入）──────────────────

export const WS_CB = 'ws:'
export const SID_CB = 'sid:'
export const BACK_WS_CB = 'wb'
export const MODEL_CB = 'mdl:'
/** Use eff: (not me:) — short prefix, no collision with other callbacks. */
export const EFFORT_CB = 'eff:'
export const BACK_MODEL_CB = 'mb'
/** Архивировать сессию из пикера: arc:<индекс в списке>. */
export const ARC_CB = 'arc:'
/** Создать сессию в области: ns:<индекс области>. */
export const NEW_SID_CB = 'ns:'
/** «Новый проект»: плагин ждёт путь следующим сообщением. */
export const NEW_WS_CB = 'nw'
/** Вернуть сессию из архива: unarc:<индекс в списке архива>. */
export const UNARC_CB = 'unarc:'
/** Показать архивные сессии области: arcl:<индекс области>. */
export const ARCLIST_CB = 'arcl:'
/** Вернуться к списку сессий области: bs */
export const BACK_SESS_CB = 'bs'

const MAX_BUTTONS = 40

/**
 * M6：picker/history 回调的 8 位 hex token。所有有状态按钮携带
 * `<prefix><token>:<payload>`；token 与 bridge 内存中的 picker/historyCursors
 * 快照比对——快照一旦推进（新 picker、新历史页），旧按钮全部按过期处理，
 * 杜绝「列表内容变了但索引没变」的误操作。token 随机不透明，不落日志。
 */
export function newPickerToken(): string {
  return randomUUID().replace(/-/g, '').slice(0, 8)
}

/** M6：三段式回调（token + payload）的解析结果。 */
export interface TokenCallback {
  token: string
  payload: string
}

/**
 * M6：解析 `<prefix><token>:<payload>`。token 必须是 8 位小写 hex；旧版无
 * token 格式（eff:0 / sid:0 / me:0 / bind:x …）返回 undefined，调用方一律按
 * 「列表已过期」应答，不执行任何副作用。
 */
export function parseTokenCallback(data: string, prefix: string): TokenCallback | undefined {
  if (!data.startsWith(prefix)) return undefined
  const rest = data.slice(prefix.length)
  const sep = rest.indexOf(':')
  if (sep <= 0) return undefined
  const token = rest.slice(0, sep)
  if (!/^[0-9a-f]{8}$/.test(token)) return undefined
  return { token, payload: rest.slice(sep + 1) }
}

/** M6：payload 必须是合法的非负整数字面量（列表索引 / 历史序号）。 */
export function parseIndexPayload(payload: string): number | undefined {
  if (!/^\d+$/.test(payload)) return undefined
  const n = Number(payload)
  return Number.isSafeInteger(n) ? n : undefined
}

/** 一个聊天的 picker 快照（迁自 bridge.ts 本地接口）。 */
export interface PickerState {
  /** M6：快照 token（8 位 hex）。setPicker 每次写入新生成；回调 token 不符即过期。 */
  token: string
  workspaces: WorkspaceRow[]
  /** индекс области, чьи сессии сейчас показаны (для кнопок создания/архива) */
  workspaceIndex?: number
  sessions: SessionRow[]
  catalog?: CatalogSnapshot
  models?: ModelOption[]
  pendingModel?: ModelOption
}

export interface PickersDeps {
  /** Telegram client used to send the picker messages. */
  client: TelegramClientLike
  /** Cordis context for loadSessionModels / selectSessionModel / resolveSessionTitle. */
  ctx: Context
  /** Resolve (and cache) the catalog; supplied by bridge so lastCatalog stays owned there. */
  resolveCatalog: () => Promise<CatalogSnapshot>
  /** Project (workspace) label of a session, for the archived picker body. */
  projectLabel: (sessionId: string, cwd?: string) => string | undefined
  /** Binding of a conversation, if any; undefined when unbound（阶段 2 话题化）. */
  bindingFor: (ref: ChatRef) => Binding | undefined
  /** Drop a conversation's binding when its session can no longer be resumed. */
  onBindingStale: (ref: ChatRef) => void
  /** Resume / fetch the live agent of a session; undefined on failure. */
  ensureLiveAgent: (sessionId: string) => Promise<Agent | undefined>
  /** Warn-level diagnostics (model picker / model selection failures). */
  warn: (message: string) => void
  /** Error redaction before logging (token never reaches the log). */
  redact: (value: unknown) => string
}

/** «1 сессия / 2 сессии / 5 сессий»（迁自 bridge.ts；仅选择器文案使用）。 */
export function ruCount(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10
  const mod100 = n % 100
  const word = mod10 === 1 && mod100 !== 11
    ? one
    : mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)
      ? few
      : many
  return `${n} ${word}`
}

/**
 * The picker board: owns the picker / pendingModels / titleCache maps and the
 * M6 token lifecycle, and builds+sends every picker message. Ownership and
 * semantics moved here from bridge unchanged.
 */
export class PickersBoard {
  private readonly deps: PickersDeps
  /** convKey → picker 快照（阶段 2 话题化：同 chatId 不同话题各一份，token 不串）。 */
  private readonly pickers = new Map<string, PickerState>()
  /** Session names fetched from host projections, keyed by id and updatedAt. */
  private readonly titleCache = new Map<string, { at: number; title: string }>()
  /** convKey → model awaiting reasoning-effort pick (kept outside picker so list refreshes won't drop it). */
  private readonly pendingModels = new Map<string, ModelOption>()

  constructor(deps: PickersDeps) {
    this.deps = deps
  }

  // ── picker 快照 / token 状态（M6 语义保持）──────────────────────────────────

  /** The current picker snapshot of a conversation, if any (handleCallback reads it). */
  get(ref: ChatRef): PickerState | undefined {
    return this.pickers.get(convKey(ref.chatId, ref.threadId))
  }

  /**
   * M6：所有 picker 快照写入的唯一入口——每次写入生成新 token，旧按钮全部
   * 按过期处理。返回写入的快照（生成按钮时用它的 token）。
   */
  setPicker(ref: ChatRef, state: Omit<PickerState, 'token'>): PickerState {
    const next: PickerState = { ...state, token: newPickerToken() }
    this.pickers.set(convKey(ref.chatId, ref.threadId), next)
    return next
  }

  /** M6：保留内容、刷新 token——模型切换成功后旧 mdl:/eff: 按钮全部失效。 */
  invalidatePicker(ref: ChatRef): void {
    const current = this.pickers.get(convKey(ref.chatId, ref.threadId))
    if (current) this.setPicker(ref, current)
  }

  /** Drop a conversation's picker snapshot (unbind / new project / stop). */
  deletePicker(ref: ChatRef): void {
    this.pickers.delete(convKey(ref.chatId, ref.threadId))
  }

  /**
   * M6：记下等待推理深度选择的模型（mdl: 点击多 effort 时）。同时写回当前
   * picker 的 pendingModel，供 eff: 回调读取。
   */
  setPendingModel(ref: ChatRef, option: ModelOption): void {
    boundedSet(this.pendingModels, convKey(ref.chatId, ref.threadId), option, CACHE_LIMIT)
    const picker = this.pickers.get(convKey(ref.chatId, ref.threadId))
    if (picker) picker.pendingModel = option
  }

  /** stop() / unbind cleanup: drop picker and pending-model state. */
  clear(): void {
    this.pickers.clear()
    this.pendingModels.clear()
  }

  // ── 会话名缓存与文案辅助 ────────────────────────────────────────────────────

  /**
   * Button caption for one session: `N. <name> <state>`. The name is the Web
   * session title (the catalog falls back to `workspace · date`), so the phone
   * list reads like the desktop sidebar instead of bare numbers.
   * ▶ = the session is live in memory, ▷ = parked (resumed on attach).
   */
  private sessionButtonText(row: SessionRow, index: number): string {
    const raw = (row.title ?? '').trim() || `会话 …${row.sessionId.slice(-12)}`
    const name = raw.replace(/…+$/, '').trim() || raw
    return `${index + 1}. ${name} ${row.running ? '▶' : '▷'}`
  }

  /**
   * Fill in real session names for the rows the picker is about to show.
   * `sessions.list` leaves cold sessions without a projection block, so ask the
   * host per session (cached by updatedAt) — that is what makes a button read
   * like the Web sidebar instead of "workspace · date".
   */
  private async ensureSessionNames(rows: SessionRow[]): Promise<void> {
    const pending = rows.filter((row) => !row.named)
    if (pending.length === 0) return
    await Promise.all(pending.map(async (row) => {
      const cached = this.titleCache.get(row.sessionId)
      if (cached && cached.at === row.updatedAt) {
        row.title = cached.title
        row.named = true
        return
      }
      const title = await resolveSessionTitle(this.deps.ctx, row.sessionId, row.cwd)
      if (!title) {
        // No name anywhere: a *cold* session whose log carries no user message
        // is empty — hide it instead of showing an id tail. A running session is
        // never blank: its log may simply not be on disk yet.
        if (!row.named && !row.running && !sessionLogInfo(row.sessionId, row.cwd).hasUserMessage) row.blank = true
        return
      }
      boundedSet(this.titleCache, row.sessionId, { at: row.updatedAt, title }, CACHE_LIMIT)
      row.title = title
      row.named = true
    }))
  }

  // ── 选择器发送 ──────────────────────────────────────────────────────────────

  async sendWorkspacePicker(ref: ChatRef, existing?: CatalogSnapshot): Promise<void> {
    const catalog = existing ?? await this.deps.resolveCatalog()
    // Все области реестра, включая пустые: в пустой можно сразу создать сессию.
    const workspaces = catalog.workspaces
    if (workspaces.length === 0) {
      this.pickers.delete(convKey(ref.chatId, ref.threadId))
      await this.deps.client.sendMessage(ref.chatId, MSG.NO_PROJECTS, undefined, undefined, undefined, ref.threadId)
      return
    }
    const shown = workspaces.slice(0, MAX_BUTTONS)
    const state = this.setPicker(ref, { workspaces: shown, sessions: [], catalog })
    const keyboard: InlineKeyboardMarkup = {
      inline_keyboard: [
        ...shown.map((ws, i) => ([{
          text: truncateButton(`${i + 1}. ${ws.title}`),
          callback_data: `${WS_CB}${state.token}:${i}`,
        }])),
        [{ text: '➕ 新建项目', callback_data: NEW_WS_CB }],
      ],
    }
    const body = [
      catalog.complete
        ? `请选择工作区（${workspaces.length} 个，与 Web 一致；归档会话已隐藏）：`
        : `请选择工作区（${workspaces.length} 个）⚠️ 宿主未返回目录：只能看到已启动的会话`,
      '',
      ...shown.map((ws, i) => {
        const n = visibleSessionsForWorkspace(catalog, ws).length
        return `${i + 1}. ${ws.title}${n === 0 ? ' — 无会话' : ''}\n   ${ws.path}\n   会话数：${n}`
      }),
      workspaces.length > MAX_BUTTONS ? `\n仅显示前 ${MAX_BUTTONS} 个工作区。` : '',
      '',
      '点击工作区按钮可打开其会话；空工作区可直接新建会话。「➕ 新建项目」可将文件夹加入注册表。',
    ].filter(Boolean).join('\n')
    await this.deps.client.sendMessage(ref.chatId, body, undefined, keyboard, undefined, ref.threadId)
  }

  async sendSessionPicker(ref: ChatRef, workspaceIndex: number): Promise<void> {
    const picker = this.pickers.get(convKey(ref.chatId, ref.threadId))
    const catalog = picker?.catalog ?? await this.deps.resolveCatalog()
    const workspaces = picker?.workspaces?.length
      ? picker.workspaces
      : catalog.workspaces
    const workspace = workspaces[workspaceIndex]
    if (!workspace) {
      await this.deps.client.sendMessage(ref.chatId, MSG.PICKER_STALE, undefined, undefined, undefined, ref.threadId)
      return
    }
    const sessions = visibleSessionsForWorkspace(catalog, workspace)
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt)
    const shownRaw = sessions.slice(0, MAX_BUTTONS)
    await this.ensureSessionNames(shownRaw)
    const shown = shownRaw.filter((row) => !row.blank)
    const hiddenEmpty = shownRaw.length - shown.length
    sessions.length = 0
    sessions.push(...shown)
    const state = this.setPicker(ref, { workspaces, workspaceIndex, sessions: shown, catalog })
    const archivedCount = workspace.sessionIds
      .filter((sid) => isArchived(catalog.archivedIds, sid))
      .length
    const keyboard: InlineKeyboardMarkup = {
      inline_keyboard: [
        ...shown.map((row, i) => ([
          { text: truncateButton(this.sessionButtonText(row, i)), callback_data: `${SID_CB}${state.token}:${i}` },
          { text: '🗄', callback_data: `${ARC_CB}${state.token}:${i}` },
        ])),
        ...(archivedCount > 0
          ? [[{ text: `🗂 归档（${archivedCount}）`, callback_data: `${ARCLIST_CB}${state.token}:${workspaceIndex}` }]]
          : []),
        [{ text: '➕ 在此新建会话', callback_data: `${NEW_SID_CB}${state.token}:${workspaceIndex}` }],
        [{ text: '← 返回工作区', callback_data: BACK_WS_CB }],
      ],
    }
    if (sessions.length === 0) {
      const body = [
        `工作区：${workspace.title}`,
        workspace.path,
        '',
        MSG.NO_SESSIONS_IN_WS_EMPTY(workspace.title),
        ...(archivedCount > 0 ? ['', `该工作区的归档中：${ruCount(archivedCount, '会话', '会话', '会话')}。`] : []),
      ].join('\n')
      await this.deps.client.sendMessage(ref.chatId, body, undefined, keyboard, undefined, ref.threadId)
      return
    }
    const body = [
      `工作区：${workspace.title}`,
      workspace.path,
      '',
      `请选择会话：${ruCount(sessions.length, '会话', '会话', '会话')}${archivedCount > 0 ? `（归档中 ${archivedCount} 个）` : ''}`,
      ...shown.map((row, i) => {
        const when = shortWhenLocal(row.updatedAt)
        const mark = row.running ? '▶ 会话在内存中' : '▷ 绑定时将拉起'
        return `${i + 1}. ${row.title}${when ? ` — ${when}` : ''}\n   ${mark} · …${row.sessionId.slice(-8)}`
      }),
      sessions.length > MAX_BUTTONS ? `仅显示前 ${MAX_BUTTONS} 条。` : '',
      hiddenEmpty > 0 ? `已隐藏空会话：${hiddenEmpty} 个。` : '',
      '',
      '点击按钮可绑定会话；🗄 将其移入归档。',
    ].filter(Boolean).join('\n')
    await this.deps.client.sendMessage(ref.chatId, body, undefined, keyboard, undefined, ref.threadId)
  }

  /** Archived sessions of one workspace, each with a restore button. */
  async sendArchivedInWorkspace(ref: ChatRef, workspaceIndex: number): Promise<void> {
    const picker = this.pickers.get(convKey(ref.chatId, ref.threadId))
    const catalog = picker?.catalog ?? await this.deps.resolveCatalog()
    const workspaces = picker?.workspaces?.length ? picker.workspaces : catalog.workspaces
    const workspace = workspaces[workspaceIndex]
    if (!workspace) {
      await this.deps.client.sendMessage(ref.chatId, MSG.PICKER_STALE, undefined, undefined, undefined, ref.threadId)
      return
    }
    const rows: SessionRow[] = []
    for (const sid of workspace.sessionIds) {
      if (!isArchived(catalog.archivedIds, sid)) continue
      const row = catalog.sessionsById.get(sid)
      if (row) rows.push(row)
      else rows.push({ sessionId: sid, title: `会话 …${sid.slice(-8)}`, named: false, blank: false, running: false, updatedAt: 0 })
    }
    rows.sort((a, b) => b.updatedAt - a.updatedAt)
    const shownRaw = rows.slice(0, MAX_BUTTONS)
    await this.ensureSessionNames(shownRaw)
    const shown = shownRaw.filter((row) => !row.blank)
    const state = this.setPicker(ref, { workspaces, workspaceIndex, sessions: shown, catalog })
    const keyboard: InlineKeyboardMarkup = {
      inline_keyboard: [
        ...shown.map((row, i) => ([
          { text: truncateButton(`↩ ${i + 1}. ${row.title}`), callback_data: `${UNARC_CB}${state.token}:${i}` },
        ])),
        [{ text: '← 返回会话', callback_data: BACK_SESS_CB }],
      ],
    }
    const body = rows.length === 0
      ? [`工作区：${workspace.title}`, '', '该工作区的归档为空。'].join('\n')
      : [
        `工作区归档：${workspace.title}`,
        workspace.path,
        '',
        `${ruCount(rows.length, '会话', '会话', '会话')} 在归档中${rows.length > MAX_BUTTONS ? `（显示前 ${MAX_BUTTONS} 条）` : ''}：`,
        ...shown.map((row, i) => {
          const when = shortWhenLocal(row.updatedAt)
          return `${i + 1}. ${row.title}${when ? ` — ${when}` : ''}`
        }),
        '',
        '点击按钮可从归档中恢复会话。',
      ].join('\n')
    await this.deps.client.sendMessage(ref.chatId, body, undefined, keyboard, undefined, ref.threadId)
  }

  /** List archived sessions with one-tap restore. */
  async sendArchivedPicker(ref: ChatRef): Promise<void> {
    const catalog = await this.deps.resolveCatalog()
    const rows: SessionRow[] = []
    for (const rawId of catalog.archivedIds) {
      const row = catalog.sessionsById.get(rawId)
      if (row) rows.push(row)
      else rows.push({
        sessionId: rawId,
        title: `会话 …${String(rawId).slice(-8)}`,
        named: false,
        blank: false,
        running: false,
        updatedAt: 0,
      })
    }
    rows.sort((a, b) => b.updatedAt - a.updatedAt)
    if (rows.length === 0) {
      await this.deps.client.sendMessage(ref.chatId, '归档为空。', undefined, undefined, undefined, ref.threadId)
      return
    }
    const shown = rows.slice(0, MAX_BUTTONS)
    const state = this.setPicker(ref, { workspaces: [], sessions: shown, catalog })
    const keyboard: InlineKeyboardMarkup = {
      inline_keyboard: shown.map((row, i) => ([{
        text: truncateButton(`↩ ${i + 1}. ${row.title}`),
        callback_data: `${UNARC_CB}${state.token}:${i}`,
      }])),
    }
    const body = [
      `归档：${ruCount(rows.length, '会话', '会话', '会话')}${rows.length > MAX_BUTTONS ? `（显示前 ${MAX_BUTTONS} 条）` : ''}。`,
      '',
      ...shown.map((row, i) => {
        const project = this.deps.projectLabel(row.sessionId, row.cwd)
        return `${i + 1}. ${row.title}${project ? ` · 项目 ${project}` : ''}`
      }),
      '',
      '点击按钮可从归档中恢复会话。',
    ].join('\n')
    await this.deps.client.sendMessage(ref.chatId, body, undefined, keyboard, undefined, ref.threadId)
  }

  async sendModelPicker(ref: ChatRef): Promise<void> {
    // S 态门禁（v3 §4.7）：非 S（旧宿主/仅 catalog 的中间版本）一律回「不支持」——
    // 不读 binding/目录、不调 resolveAgent/ensureLiveAgent/llm、不解绑、零写。
    if (!hasSessionOnlyHost(this.deps.ctx)) {
      await this.trySend(ref, MSG.MODEL_SESSION_ONLY_UNSUPPORTED)
      return
    }
    const binding = this.deps.bindingFor(ref)
    if (!binding) {
      await this.trySend(ref, MSG.NEED_BIND)
      return
    }
    // 公开 resolveAgent 解析（冷会话自动 resume）；失败映射文案，**不删/不改绑定**。
    let agent: unknown
    try {
      agent = await resolveModelSessionAgent(this.deps.ctx, binding.sessionId)
    } catch (err) {
      this.deps.warn(`dsh-telegram-channel: /model resolve failed: ${this.deps.redact(err)}`)
      await this.trySend(ref, describeSessionResolveError(err))
      return
    }
    try {
      const snap = await loadSessionModels(this.deps.ctx, binding.sessionId, agent)
      if (!snap.routable) {
        await this.trySend(ref, MSG.MODEL_UNROUTABLE(formatModel(snap.current)))
        return
      }
      if (snap.options.length === 0) {
        await this.trySend(ref, MSG.MODEL_EMPTY(formatModel(snap.current)))
        return
      }
      const shown = snap.options.slice(0, MAX_BUTTONS)
      const prev = this.pickers.get(convKey(ref.chatId, ref.threadId))
      const state = this.setPicker(ref, {
        workspaces: prev?.workspaces ?? [],
        sessions: prev?.sessions ?? [],
        catalog: prev?.catalog,
        models: shown,
      })
      const keyboard: InlineKeyboardMarkup = {
        inline_keyboard: shown.map((opt, i) => ([{
          text: truncateButton(
            `${opt.label}${opt.provider === snap.current.provider && opt.model === snap.current.model ? ' ✓' : ''}`,
          ),
          callback_data: `${MODEL_CB}${state.token}:${i}`,
        }])),
      }
      const lines = [
        `当前模型：${formatModel(snap.current)}`,
        `会话：${binding.label}`,
        '',
        '请选择模型（从下一轮开始生效）：',
      ]
      if (!snap.currentAvailable) lines.push(MSG.MODEL_CURRENT_UNAVAILABLE_HINT)
      if (snap.failures.length > 0) lines.push(MSG.MODEL_PARTIAL_FAILURES(snap.failures.length))
      lines.push('', '仅修改当前会话，不会更改全局默认模型。')
      await this.trySend(ref, lines.join('\n'), keyboard)
    } catch (err) {
      this.deps.warn(`dsh-telegram-channel: /model failed: ${this.deps.redact(err)}`)
      const detail = err instanceof Error ? err.message : String(err)
      await this.trySend(ref, MSG.MODEL_UNAVAILABLE(detail))
    }
  }

  async sendEffortPicker(ref: ChatRef, option: ModelOption): Promise<void> {
    const efforts = option.efforts ?? []
    // M6：effort 按钮沿用当前 picker 的 token——mdl: 点击后 picker 仍是同一快照。
    const token = this.pickers.get(convKey(ref.chatId, ref.threadId))?.token ?? newPickerToken()
    const keyboard: InlineKeyboardMarkup = {
      inline_keyboard: [
        ...efforts.map((e, i) => ([{
          text: truncateButton(e.name || e.id),
          callback_data: `${EFFORT_CB}${token}:${i}`,
        }])),
        [{ text: '← 返回模型列表', callback_data: BACK_MODEL_CB }],
      ],
    }
    await this.deps.client.sendMessage(
      ref.chatId,
      `已选择：${option.label}\n现在请选择推理深度：`,
      undefined,
      keyboard,
      undefined,
      ref.threadId,
    )
  }

  async applyModel(
    ref: ChatRef,
    callbackId: string,
    option: ModelOption,
    reasoningEffort?: string,
  ): Promise<void> {
    const binding = this.deps.bindingFor(ref)
    if (!binding) {
      await this.safeAck(callbackId, '未绑定')
      await this.trySend(ref, MSG.NEED_BIND)
      return
    }
    if (!hasSessionOnlyHost(this.deps.ctx)) {
      await this.safeAck(callbackId, '切换失败')
      await this.trySend(ref, MSG.MODEL_SESSION_ONLY_UNSUPPORTED)
      return
    }
    // 仅会话写原语：resolveAgent → llm 校验 → agent.model.select（裸 normalized 返回）。
    let selected: { provider: string; model: string; reasoningEffort?: string } = {
      provider: option.provider,
      model: option.model,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    }
    let outcome: { changed: boolean } = { changed: true }
    try {
      selected = await selectSessionModel(
        this.deps.ctx,
        binding.sessionId,
        {
          provider: option.provider,
          model: option.model,
          reasoningEffort,
        },
        { onOutcome: (o) => { outcome = { changed: o.changed } } },
      )
    } catch (err) {
      this.deps.warn(`dsh-telegram-channel: model selection failed: ${this.deps.redact(err)}`)
      // 失败：保留 picker/pending/token/绑定（可重试）；ack 自身抛错不得外溢。
      await this.safeAck(callbackId, '切换失败')
      await this.trySend(ref, describeModelError(err))
      return
    }
    // 成功终态（宿主已写入或同值 no-op）：清 pending + invalidate；通知失败只 warn。
    try {
      this.pendingModels.delete(convKey(ref.chatId, ref.threadId))
      const picker = this.pickers.get(convKey(ref.chatId, ref.threadId))
      if (picker) picker.pendingModel = undefined
      // M6：切换成功后 picker 快照作废——旧 mdl:/eff: token 全部失效。
      this.invalidatePicker(ref)
      if (outcome.changed) {
        await this.safeAck(callbackId, '已切换')
        await this.trySend(ref, MSG.MODEL_SET(formatModel(selected)))
      } else {
        await this.safeAck(callbackId, '已是当前模型')
        await this.trySend(ref, MSG.MODEL_UNCHANGED(formatModel(selected)))
      }
    } catch (err) {
      this.deps.warn(`dsh-telegram-channel: model switched but notify failed: ${this.deps.redact(err)} (${formatModel(selected)}；可用 /model 只读核对)`)
    }
  }

  /** answerCallbackQuery 包装：失败只 warn，不外溢（v3 §4.5 safeAck）。 */
  private async safeAck(id: string, text?: string): Promise<void> {
    try {
      await this.deps.client.answerCallbackQuery(id, text)
    } catch (err) {
      this.deps.warn(`dsh-telegram-channel: ack failed: ${this.deps.redact(err)}`)
    }
  }

  /** sendMessage 包装：带 threadId；失败只 warn（不改变已发生的状态）。 */
  private async trySend(ref: ChatRef, text: string, keyboard?: InlineKeyboardMarkup): Promise<void> {
    try {
      await this.deps.client.sendMessage(ref.chatId, text, undefined, keyboard, undefined, ref.threadId)
    } catch (err) {
      this.deps.warn(`dsh-telegram-channel: send failed: ${this.deps.redact(err)}`)
    }
  }

  /** /find <text>: search session titles and folders, then bind with a button. */
  async sendFindResults(ref: ChatRef, query?: string): Promise<void> {
    const q = (query ?? '').trim()
    if (q.length === 0) {
      await this.deps.client.sendMessage(ref.chatId, MSG.FIND_USAGE, undefined, undefined, undefined, ref.threadId)
      return
    }
    const catalog = await this.deps.resolveCatalog()
    const needle = q.toLowerCase()
    const rows = [...catalog.sessionsById.values()]
      .filter((row) => !isArchived(catalog.archivedIds, row.sessionId) && !row.blank)
      .filter((row) => (row.title ?? '').toLowerCase().includes(needle)
        || (row.cwd ?? '').toLowerCase().includes(needle))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .slice(0, MAX_BUTTONS)
    if (rows.length === 0) {
      await this.deps.client.sendMessage(ref.chatId, MSG.FIND_NONE(q), undefined, undefined, undefined, ref.threadId)
      return
    }
    const state = this.setPicker(ref, { workspaces: [], sessions: rows, catalog })
    const keyboard: InlineKeyboardMarkup = {
      inline_keyboard: rows.map((row, i) => ([{
        text: truncateButton(this.sessionButtonText(row, i)),
        callback_data: `${SID_CB}${state.token}:${i}`,
      }])),
    }
    const body = [
      MSG.FIND_HEADER(q, rows.length),
      '',
      ...rows.map((row, i) => `${i + 1}. ${row.title ?? row.sessionId}\n   ${row.cwd ?? ''}`),
    ].join('\n')
    await this.deps.client.sendMessage(ref.chatId, body, undefined, keyboard, undefined, ref.threadId)
  }
}
