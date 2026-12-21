/**
 * bindings-store.ts —— 绑定与联系人状态的持久化纯模块（Track R 阶段 1，迁自 bridge.ts）。
 *
 * 职责：bindingsPath 解析、状态序列化、M5 原子写（临时文件 + rename）、.bak 备份与
 * 损坏恢复、chmod 0600、people TTL/上限裁剪。输入显式 state 快照 + path + logger，
 * 不持有 bridge 状态、不反向依赖 bridge（避免循环依赖）。
 *
 * bridge 保留薄代理：saveBindings()/loadBindings() 仅在调用前做 stopped 守卫，
 * 其余行为全部委托本模块，公共行为不变。
 */
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { convKey } from './topic-key.js'

/** chatId → bound live session id (string form of SessionId) */
export interface Binding {
  chatId: number
  sessionId: string
  label: string
  /**
   * 私聊话题 id（Bot API 10.5）。`undefined` = 主线程/旧绑定（convKey
   * `chatId:0` 槽位）；正整数 = 话题内绑定。阶段 2 只持久化，阶段 3 才由
   * 话题运行时写入。
   */
  threadId?: number
}

/**
 * 私聊话题（Bot API 10.5）的持久化状态：总览话题、迁移幂等标记、会话→话题
 * 映射。随 bindings 文件的 `topics` 顶层键读写，缺省兼容（旧文件无此键 →
 * undefined）。阶段 2 只做读写持久化；激活/建话题/迁移的运行时语义在阶段 3。
 */
export interface TopicsState {
  version: 1
  chatId: number
  /** 「📌 DSH 总览」话题的 message_thread_id（阶段 3 创建后写入）。 */
  overviewThreadId?: number
  /** 状态板消息 id（阶段 3）：重启后继续编辑同一条板消息，而非重建。 */
  boardMessageId?: number
  /** D8 迁移完成时间（ISO），幂等标记；未迁移为 undefined。 */
  migratedAt?: string
  /**
   * 我们开过私聊话题模式（阶段 3）：供回退判断——topicsMode 改回 false 时
   * bridge 据此调一次 deactivate（setMySettings has_topics_enabled:false）。
   */
  enabled?: boolean
  /** sessionId → 该会话的话题（threadId 必填；name=标题、icon=状态 emoji 为展示缓存）。 */
  bySession: Record<string, { threadId: number; name?: string; icon?: string }>
}

/** One person the bot has seen in an update (kept for the Web settings page). */
export interface KnownPerson {
  id: number
  name?: string
  username?: string
  /** Unix ms of the last update from this person. */
  at: number
}

/**
 * M5：联系人（people）保留策略。超过 30 天没再出现的联系人视为过期，加载、
 * 写入、响应与序列化都不再保留；总量超过上限时按 at 最旧淘汰。导出供
 * tests/bindings-store.test.ts 直接引用，避免测试硬编码阈值。
 */
export const PEOPLE_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const PEOPLE_MAX = 200

/**
 * 持久化相关的状态容器。bridge 传入自己各字段的引用（活对象），本模块只读写
 * 这些容器；offset 通过 getOffset/setOffset 回调显式交接（所有权仍在 bridge）。
 */
export interface BindingsState {
  bindings: Map<string, Binding>
  renderPrefs: Map<string, 'rich' | 'html'>
  reasoningPrefs: Map<string, boolean>
  historyToolPrefs: Map<string, boolean>
  notifyPrefs: Map<string, 'all' | 'errors' | 'off'>
  notifyScope: Map<string, 'bound' | 'every'>
  knownChats: Set<number>
  people: Map<number, KnownPerson>
  getOffset(): number | undefined
  setOffset(offset: number): void
  /** 私聊话题状态（阶段 2 引入）：bridge 拥有，经回调交接（与 offset 同模式）。 */
  getTopics(): TopicsState | undefined
  setTopics(topics: TopicsState | undefined): void
}

/** 日志 + 脱敏缝隙：bridge 注入 ctx.logger 与 token 脱敏函数。 */
export interface StoreLog {
  info(message: string): void
  warn(message: string): void
  redact(value: unknown): string
}

/** M5 原子写：同进程内临时文件序号，保证 `${path}.tmp-${pid}-${seq}` 唯一。 */
let bindingsSaveSeq = 0

/** 绑定文件路径：DSH_TELEGRAM_BINDINGS_FILE 覆盖（测试隔离），否则 DSH_HOME/.dsh 下。 */
export function resolveBindingsPath(): string {
  // DSH_TELEGRAM_BINDINGS_FILE overrides the location (tests must isolate
  // from the real profile data — parallel test files share this file).
  const override = process.env.DSH_TELEGRAM_BINDINGS_FILE
  if (override) return override
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'telegram-channel-bindings.json')
}

/** M5：联系人是否在 TTL 内（at 非有限按过期处理）。 */
export function isPersonFresh(person: KnownPerson): boolean {
  return Number.isFinite(person.at) && person.at >= Date.now() - PEOPLE_TTL_MS
}

/** 正整数 threadId，否则 undefined（宽容解析持久化数据用）。 */
function positiveThreadId(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

/**
 * 宽容解析绑定键：新格式 convKey（`chatId:threadId`）或旧版裸数字键
 * （pre-convKey 的 `String(chatId)`，等价主线程槽位）。非法返回 undefined，
 * 由调用方跳过该条——加载路径不抛错（与损坏 JSON 的宽容策略一致）。
 */
function parseBindingKey(key: string): { chatId: number; threadId?: number } | undefined {
  const conv = /^(\d+):(\d+)$/.exec(key)
  if (conv !== null) {
    const threadId = Number(conv[2])
    if (!Number.isSafeInteger(threadId) || threadId < 0) return undefined
    return threadId === 0 ? { chatId: Number(conv[1]) } : { chatId: Number(conv[1]), threadId }
  }
  if (/^\d+$/.test(key)) return { chatId: Number(key) }
  return undefined
}

/** 宽容校验并归一化文件里的 `topics` 顶层键；非法返回 undefined（整体忽略）。 */
function parseTopicsState(value: unknown): TopicsState | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const t = value as {
    version?: unknown
    chatId?: unknown
    overviewThreadId?: unknown
    boardMessageId?: unknown
    migratedAt?: unknown
    enabled?: unknown
    bySession?: unknown
  }
  if (t.version !== 1) return undefined
  const chatId = typeof t.chatId === 'number' && Number.isInteger(t.chatId) && t.chatId > 0 ? t.chatId : undefined
  if (chatId === undefined) return undefined
  if (t.bySession === undefined || typeof t.bySession !== 'object' || Array.isArray(t.bySession)) return undefined
  const bySession: TopicsState['bySession'] = {}
  for (const [sid, entry] of Object.entries(t.bySession as Record<string, unknown>)) {
    if (sid.length === 0) continue
    const e = (entry !== null && typeof entry === 'object' && !Array.isArray(entry) ? entry : {}) as {
      threadId?: unknown
      name?: unknown
      icon?: unknown
    }
    const threadId = positiveThreadId(e.threadId)
    if (threadId === undefined) continue
    bySession[sid] = {
      threadId,
      ...(typeof e.name === 'string' && e.name.length > 0 ? { name: e.name } : {}),
      ...(typeof e.icon === 'string' && e.icon.length > 0 ? { icon: e.icon } : {}),
    }
  }
  const overviewThreadId = positiveThreadId(t.overviewThreadId)
  const boardMessageId = positiveThreadId(t.boardMessageId)
  return {
    version: 1,
    chatId,
    ...(overviewThreadId === undefined ? {} : { overviewThreadId }),
    ...(boardMessageId === undefined ? {} : { boardMessageId }),
    ...(typeof t.migratedAt === 'string' && t.migratedAt.length > 0 ? { migratedAt: t.migratedAt } : {}),
    ...(t.enabled === true ? { enabled: true } : {}),
    bySession,
  }
}

/** M5：裁剪 people——过期项删除，超上限按 at 最旧淘汰，防止无界增长。 */
export function prunePeople(state: BindingsState): void {
  for (const [id, person] of state.people) {
    if (!isPersonFresh(person)) state.people.delete(id)
  }
  if (state.people.size > PEOPLE_MAX) {
    // at 升序（最旧在前）；V8 的 sort 稳定，at 相同时保持插入序。
    const ordered = [...state.people.entries()].sort((a, b) => a[1].at - b[1].at)
    const excess = state.people.size - PEOPLE_MAX
    for (let i = 0; i < excess; i += 1) state.people.delete(ordered[i][0])
  }
}

/** M5：把文件权限收紧到 0600。Windows 上 chmod 不保证生效，失败仅 warn。 */
function tightenPermissions(filePath: string, log: StoreLog): void {
  try {
    chmodSync(filePath, 0o600)
  } catch (err) {
    log.warn(`dsh-telegram-channel: bindings permission tightening failed: ${log.redact(err)}`)
  }
}

/**
 * M5：持久化绑定与联系人状态——原子写。先写临时文件再 rename 替换，写一半
 * 失败也不会截断旧文件；旧版先备份为 .bak（备份失败不致命，丢备份好过不保存）；
 * POSIX 上权限收紧到 0600（Windows 上 chmod 不保证生效，失败仅 warn）。
 * people 只序列化未过期项，与加载/响应裁剪共用 PEOPLE_TTL_MS。
 */
export function saveBindingsFile(path: string, state: BindingsState, log: StoreLog): void {
  const tmpPath = `${path}.tmp-${process.pid}-${(bindingsSaveSeq += 1)}`
  try {
    const obj = {
      bindings: Object.fromEntries(state.bindings),
      renderPrefs: Object.fromEntries(state.renderPrefs),
      reasoningPrefs: Object.fromEntries([...state.reasoningPrefs].map(([chatId, on]) => [chatId, on ? 'on' : 'off'])),
      historyTools: Object.fromEntries([...state.historyToolPrefs].map(([chatId, on]) => [chatId, on ? 'on' : 'off'])),
      notifyPrefs: Object.fromEntries(state.notifyPrefs),
      notifyScope: Object.fromEntries(state.notifyScope),
      knownChats: [...state.knownChats],
      // Names for the Web settings page (who wrote to the bot) and the last
      // confirmed update offset, so a restart does not answer old updates twice.
      // M5：过期联系人不序列化（与加载/响应裁剪同一 TTL）。
      people: Object.fromEntries(
        [...state.people]
          .filter(([, person]) => isPersonFresh(person))
          .map(([id, person]) => [String(id), person]),
      ),
      // 私聊话题状态（阶段 2 引入）：undefined 时不写该键（旧文件兼容）。
      ...(state.getTopics() === undefined ? {} : { topics: state.getTopics() }),
      ...(state.getOffset() === undefined ? {} : { offset: state.getOffset() }),
    }
    mkdirSync(dirname(path), { recursive: true })
    // 旧版备份：失败只 warn，不阻断保存（备份丢失好过不保存）。
    if (existsSync(path)) {
      try {
        copyFileSync(path, `${path}.bak`)
        tightenPermissions(`${path}.bak`, log)
      } catch (err) {
        log.warn(`dsh-telegram-channel: bindings backup failed: ${log.redact(err)}`)
      }
    }
    // 先写临时文件（0600）再原子 rename：中途失败旧文件保持完整。
    writeFileSync(tmpPath, JSON.stringify(obj, null, 2), { mode: 0o600 })
    renameSync(tmpPath, path)
    // M5：权限收紧。POSIX 生效；Windows 上 chmod 不保证权限位，失败仅 warn。
    tightenPermissions(path, log)
  } catch (err) {
    // 失败路径清理临时文件；rename 未发生，旧文件保持完整。
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath)
    } catch {
      // 清理失败只意味着残留一个 tmp 文件，不叠加 warn。
    }
    log.warn(`dsh-telegram-channel: saveBindings failed: ${log.redact(err)}`)
  }
}

/** 把解析后的持久化数据应用到内存状态（loadBindings 的主文件与 .bak 共用）。 */
export function applyBindingsData(parsed: unknown, state: BindingsState, log: StoreLog): void {
  const data = parsed as {
    bindings?: Record<string, { chatId?: number; sessionId?: string; label?: string; threadId?: number }>
    renderPrefs?: Record<string, string>
    reasoningPrefs?: Record<string, string>
    historyTools?: Record<string, string>
    notifyPrefs?: Record<string, string>
    notifyScope?: Record<string, string>
    knownChats?: number[]
    people?: Record<string, { id?: number; name?: string; username?: string; at?: number }>
    topics?: unknown
    offset?: number
  }
  // Legacy files (pre-renderPrefs) stored the bindings flat at the top level.
  const flat = parsed as Record<string, { chatId?: number; sessionId?: string; label?: string; threadId?: number }>
  const bindingEntries = data.bindings ?? flat
  let n = 0
  for (const [key, b] of Object.entries(bindingEntries ?? {})) {
    if (!b || !b.sessionId) continue
    // 键归一化：旧裸数字键（"575885664"）与新 convKey（"575885664:735581"）
    // 都解析出 chatId；统一写 convKey（裸键 → `chatId:0` 主线程槽位）。
    const parsedKey = parseBindingKey(key)
    // H5: a non-positive chat id can never be a real private chat; skip it
    // instead of restoring a binding that could never receive a reply.
    const resolvedChatId = b.chatId ?? parsedKey?.chatId
    if (typeof resolvedChatId !== 'number' || !Number.isFinite(resolvedChatId) || resolvedChatId <= 0) continue
    // 值里的 threadId（新格式）优先，其次键里的 threadId；都无 → 主线程。
    const threadId = positiveThreadId(b.threadId) ?? parsedKey?.threadId
    state.bindings.set(convKey(resolvedChatId, threadId), {
      chatId: resolvedChatId,
      ...(threadId === undefined ? {} : { threadId }),
      sessionId: String(b.sessionId),
      label: b.label ?? String(b.sessionId),
    })
    n += 1
  }
  for (const [chatId, mode] of Object.entries(data.renderPrefs ?? {})) {
    if (mode === 'rich' || mode === 'html') {
      state.renderPrefs.set(String(chatId), mode)
    }
  }
  for (const [chatId, mode] of Object.entries(data.reasoningPrefs ?? {})) {
    if (mode === 'on') state.reasoningPrefs.set(String(chatId), true)
    else if (mode === 'off') state.reasoningPrefs.set(String(chatId), false)
  }
  for (const [chatId, mode] of Object.entries(data.historyTools ?? {})) {
    if (mode === 'on') state.historyToolPrefs.set(String(chatId), true)
    else if (mode === 'off') state.historyToolPrefs.set(String(chatId), false)
  }
  for (const [chatId, mode] of Object.entries(data.notifyPrefs ?? {})) {
    if (mode === 'all' || mode === 'errors' || mode === 'off') {
      state.notifyPrefs.set(String(chatId), mode)
    }
  }
  for (const [chatId, scope] of Object.entries(data.notifyScope ?? {})) {
    if (scope === 'every' || scope === 'bound') {
      state.notifyScope.set(String(chatId), scope)
    }
  }
  for (const chatId of data.knownChats ?? []) {
    // H5: skip non-positive chat ids (groups are not served).
    if (Number.isFinite(chatId) && chatId > 0) state.knownChats.add(Number(chatId))
  }
  // M5：people 加载裁剪——at 非有限按过期处理；过期丢弃；超上限按 at 最旧淘汰。
  const cutoff = Date.now() - PEOPLE_TTL_MS
  const candidates: KnownPerson[] = []
  for (const [key, person] of Object.entries(data.people ?? {})) {
    const id = Number(person?.id ?? key)
    if (!Number.isFinite(id) || id <= 0) continue
    const at = typeof person?.at === 'number' && Number.isFinite(person.at) ? person.at : Number.NaN
    if (!Number.isFinite(at) || at < cutoff) continue
    candidates.push({
      id,
      at,
      ...(typeof person?.name === 'string' && person.name.length > 0 ? { name: person.name } : {}),
      ...(typeof person?.username === 'string' && person.username.length > 0 ? { username: person.username } : {}),
    })
  }
  candidates.sort((a, b) => b.at - a.at)
  for (const person of candidates.slice(0, PEOPLE_MAX)) {
    state.people.set(person.id, person)
  }
  if (typeof data.offset === 'number' && Number.isFinite(data.offset) && data.offset > 0) {
    // Constructor-provided offset wins: a live config reload passes the
    // offset of the bridge it replaces, which is newer than the file.
    if (state.getOffset() === undefined) state.setOffset(data.offset)
  }
  // topics 顶层键（阶段 2 引入）：宽容校验，非法整体忽略（不影响其他状态）。
  const topics = parseTopicsState(data.topics)
  if (topics !== undefined) state.setTopics(topics)
  if (n > 0)
    log.info(`dsh-telegram-channel: restored ${n} binding(s) from disk`)
}

/** M5：主文件不可用时尝试 .bak。备份可解析则加载并隔离损坏文件；否则空状态启动。 */
function loadBindingsFromBackup(path: string, cause: unknown, state: BindingsState, log: StoreLog): void {
  const bakPath = `${path}.bak`
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(bakPath, 'utf8')) as unknown
  } catch {
    // 备份不存在或同样损坏：warn 后以空状态启动，不动损坏文件（保留证据）。
    log.warn(`dsh-telegram-channel: no usable bindings backup (${log.redact(cause)}); starting with empty state`)
    return
  }
  try {
    applyBindingsData(parsed, state, log)
  } catch (err) {
    log.warn(`dsh-telegram-channel: bindings backup is also malformed (${log.redact(err)}); starting with empty state`)
    return
  }
  log.warn(`dsh-telegram-channel: restored bindings from backup ${bakPath}`)
  // 损坏文件改名保留证据（不覆盖）；改名失败仅 warn。
  try {
    renameSync(path, `${path}.corrupt-${Date.now()}`)
  } catch (err) {
    log.warn(`dsh-telegram-channel: failed to quarantine corrupt bindings file: ${log.redact(err)}`)
  }
}

/**
 * M5：加载持久化状态。首次运行（ENOENT）静默；其他读取/解析错误 warn 后尝试
 * .bak 恢复——备份可解析则加载、warn 已从备份恢复，并把损坏文件改名
 * .corrupt-<ts> 保留证据；备份也无效则 warn 后以空状态启动（不立刻写盘覆盖
 * 损坏文件，留待人工处理）。
 */
export function loadBindingsFile(path: string, state: BindingsState, log: StoreLog): void {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return // 首次运行：还没有文件。
    log.warn(`dsh-telegram-channel: bindings file unreadable (${log.redact(err)}), trying backup`)
    loadBindingsFromBackup(path, err, state, log)
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch (err) {
    log.warn(`dsh-telegram-channel: bindings file is not valid JSON (${log.redact(err)}), trying backup`)
    loadBindingsFromBackup(path, err, state, log)
    return
  }
  try {
    applyBindingsData(parsed, state, log)
  } catch (err) {
    // 结构异常（如顶层不是对象）同样视为损坏，走备份回退。
    log.warn(`dsh-telegram-channel: bindings file is malformed (${log.redact(err)}), trying backup`)
    loadBindingsFromBackup(path, err, state, log)
  }
}