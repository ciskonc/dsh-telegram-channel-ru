/**
 * update-router.ts —— Telegram 更新路由与命令处理（Track R 阶段 3，迁自 bridge.ts）。
 *
 * 职责：
 * - route(update)：processUpdate 的入口分发——callback_query 走 routeCallback，
 *   消息走 routeMessage；
 * - routeMessage：H5 私聊检查与 M10 鉴权保留在入口（群聊静默丢弃、未授权拒绝），
 *   随后文本/媒体/pendingProject/命令分发；命令分发用显式 switch（parseCommand）；
 * - routeCallback：H5 私聊检查与 M10 鉴权保留在入口，随后是显式前缀路由表
 *   （ASK/APPROVAL/nonce/legacy/picker/history/model/effort 等 20+ 前缀），
 *   消除原 handleCallback 的长 if-else 链；
 * - 命令处理函数（sendLastTurn/sendStatus/requestCompact/.../unarchiveSessionById）
 *   原样自 bridge 迁出，行为不变。
 *
 * 约束：本模块不得 import bridge（避免循环依赖）；与 session-ops 等模块之间用
 * 注入的实例/回调，不互相 import。状态（bindings/pendingProject/各 prefs Map）以
 * bridge 拥有的引用注入，方法（saveBindings/enqueueNotice/deliver/redact/...）经回调注入。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm/message'
import { isAuthorized } from './auth.js'
import { resolveApiProxy } from './apiproxy.js'
import type { SessionRow } from './catalog.js'
import type { Binding } from './bindings-store.js'
import {
  hostService,
  serviceOf,
  type CommandsRuntimeHost,
  type SessionControllerHost,
  type WorkspaceRegistryHost,
} from './host-api.js'
import { boundedSet, CACHE_LIMIT } from './bounded.js'
import {
  parseTokenCallback,
  parseIndexPayload,
  WS_CB,
  SID_CB,
  BACK_WS_CB,
  MODEL_CB,
  EFFORT_CB,
  BACK_MODEL_CB,
  ARC_CB,
  NEW_SID_CB,
  NEW_WS_CB,
  UNARC_CB,
  ARCLIST_CB,
  BACK_SESS_CB,
  type PickersBoard,
} from './pickers.js'
import { HIST_CB, HIST_TOOLS_CB, type HistoryPages } from './history-page.js'
import { type QuestionsBoard } from './questions.js'
import { type ApprovalsBoard } from './approvals.js'
import { isImageDocument, type MediaHandler } from './media.js'
import { type NoticeActions } from './notice-actions.js'
import { type SessionOps } from './session-ops.js'
import {
  MSG, LAST_CB, ASK_CB, APPROVAL_CB, RETRY_CB, CONTINUE_CB, NTF_HIST_CB, NOTICE_ACT_CB, BIND_CB_PREFIX, TOPICS_CB, parseCommand,
} from './commands.js'
import { formatLastTurn, loadLastTurn } from './history.js'
import { describeAgent, displayLabel } from './label.js'
import { loadSessionModels } from './models.js'
import { formatStatusText, type StatusInfo } from './status.js'
import { validateWorkspacePathSyntax, checkWorkspaceDir } from './workspace-path.js'
import type { InlineKeyboardMarkup, TelegramClientLike, TelegramMessage, TelegramUpdate } from './client.js'
import { convKey, normalizeThread, threadOf, type ChatRef } from './topic-key.js'
import type { TopicsWorkbench } from './topics.js'
import {
  BACK_GLOBAL_MODEL_CB,
  GLOBAL_CANCEL_CB,
  GLOBAL_CONFIRM_CB,
  GLOBAL_EFFORT_CB,
  GLOBAL_MODEL_CB,
  type GlobalModelBoard,
} from './global-model.js'

/** command-compact 的 CommandResult.kind 值。 */
type CompactCommandKind = 'success' | 'error'

/**
 * 把 command-compact 返回的英文结果翻译成 TG 中文回复。
 * 文案以宿主 @deepseek-ai/dsh-command-compact 的固定输出为准；无法识别时返回
 * undefined，由调用方回退为「压缩失败 + 原文详情」。
 */
function translateCompactResult(result: { kind: string; text?: string } | undefined): string | undefined {
  const kind = result?.kind as CompactCommandKind | undefined
  const text = result?.text ?? ''
  if (kind === 'success') {
    const m = /Compacted (\d+) history items \(~(\d+) tokens\)/.exec(text)
    if (m) return MSG.COMPACT_DONE(Number(m[1]), Number(m[2]))
    if (/No compactable history yet/.test(text)) return MSG.COMPACT_NOTHING
    return undefined
  }
  if (kind === 'error') {
    if (/active compaction|not idle/.test(text)) return MSG.COMPACT_BUSY
    if (/^Compaction cancelled/.test(text)) return MSG.COMPACT_CANCELLED
    if (/history selected for compaction changed/.test(text)) return MSG.COMPACT_CHANGED
    if (/could not produce a useful summary/.test(text)) return MSG.COMPACT_SUMMARY_FAILED
    if (/did not finish cleanly/.test(text)) return MSG.COMPACT_COMMIT_FAILED
    if (/could not be saved/.test(text)) return MSG.COMPACT_PERSIST_FAILED
    return undefined
  }
  return undefined
}

function lastContextKeyboard(): InlineKeyboardMarkup {
  return {
    inline_keyboard: [[{ text: '上次对话', callback_data: LAST_CB }]],
  }
}

export interface UpdateRouterDeps {
  // ── 配置 / 鉴权 / 宿主 ──
  client: TelegramClientLike
  ctx: Context
  allowAllUsers: boolean
  allowedUserIds: number[]
  /**
   * 私聊话题运行时是否激活（阶段 3 才置 true）。false 时入站 thread 一律归一
   * 为 undefined（:0 槽位），行为与旧版逐字一致（D1/D2）。
   */
  topicsActive: () => boolean
  // ── 状态引用（bridge 拥有，注入引用）──
  /** convKey → Binding（阶段 2 话题化：键为 `${chatId}:${threadId ?? 0}`）。 */
  bindings: Map<string, Binding>
  /** 等待路径输入的对话集合（convKey，阶段 2 话题化）。 */
  pendingProject: Set<string>
  busySessions: Set<string>
  lastPromptBySession: Map<string, string>
  compacting: Set<string>
  compactAborts: Map<string, AbortController>
  lastTodos: Map<string, Array<{ content?: string; status?: string }>>
  notifyPrefs: Map<string, 'all' | 'errors' | 'off'>
  notifyScope: Map<string, 'bound' | 'every'>
  renderPrefs: Map<string, 'rich' | 'html'>
  reasoningPrefs: Map<string, boolean>
  historyToolPrefs: Map<string, boolean>
  // ── 模块实例 ──
  pickers: PickersBoard
  questions: QuestionsBoard
  approvals: ApprovalsBoard
  history: HistoryPages
  media: MediaHandler
  notice: NoticeActions
  sessionOps: SessionOps
  /** 私聊话题工作台（阶段 3）：tb: 回调分发、D4/D11/D12 绑定规则、/board。 */
  topics: TopicsWorkbench
  /** 部署全局默认模型工作台（/model_global）：gmd:/geff:/gmb/gok:/gx: 回调与命令。 */
  globalModels: GlobalModelBoard
  // ── 方法回调 ──
  isStopped: () => boolean
  rememberChat: (chatId: number) => void
  rememberPerson: (from: { id?: number; first_name?: string; last_name?: string; username?: string } | undefined) => void
  saveBindings: () => void
  enqueueNotice: (ref: ChatRef, text: string, keyboard?: InlineKeyboardMarkup) => Promise<void>
  deliver: (ref: ChatRef, markdown: string) => Promise<void>
  redact: (value: unknown) => string
  notificationMode: (chatId: number) => 'all' | 'errors' | 'off'
  showReasoning: (chatId: number) => boolean
  showHistoryTools: (chatId: number) => boolean
  modeFor: (chatId: number) => 'rich' | 'html'
  getRenderingMode: () => 'rich' | 'html'
  setRenderingMode: (mode: 'rich' | 'html') => void
  ownsSession: (ref: ChatRef, sessionId: string) => boolean
}

/**
 * 更新路由器：processUpdate/handleCallback 的分发与命令处理。路由入口保留
 * H5 私聊检查与 M10 鉴权；命令处理函数原样自 bridge 迁出，行为不变。
 */
export class UpdateRouter {
  private readonly deps: UpdateRouterDeps
  /** F-2：已记录过群聊丢弃 warn 的 chatId（一次性去重；集合按 CACHE_LIMIT 封顶）。 */
  private readonly groupDropLogged = new Set<number>()

  constructor(deps: UpdateRouterDeps) {
    this.deps = deps
  }

  /**
   * F-2（审查 P2）：H5 把群聊更新静默丢弃（不暴露机器人存在感、不写持久化），
   * 但完全无声会让「机器人怎么不回群消息」难以排查。这里按 chatId 记一次性
   * warn（同一群的消息风暴只记一次），去重集合按 CACHE_LIMIT 封顶防无界增长。
   * 永不向群发送任何内容（H5 静默行为不变）；只记 chatId 与类型，不记群标题
   * （可能含敏感信息）。chatId 是数字、类型是字面量，无需脱敏。
   */
  private logGroupDrop(chatId: number, kind: 'message' | 'callback'): void {
    if (this.groupDropLogged.has(chatId)) return
    if (this.groupDropLogged.size >= CACHE_LIMIT) return
    this.groupDropLogged.add(chatId)
    this.deps.ctx.logger.warn(
      `dsh-telegram-channel: ${kind} from non-private chat ${chatId} ignored (H5)`,
    )
  }

  /**
   * 命令回复统一出口（阶段 2 话题化）：所有 client.sendMessage 走这里，自动带
   * 当前对话的 threadId（ref.threadId；undefined = 主线程，旧行为）。避免 ~60
   * 处直调漏传第 6 参。answerCallbackQuery 不经此（它不接受 thread）。
   */
  private async say(
    ref: ChatRef,
    text: string,
    parseMode?: string,
    replyMarkup?: InlineKeyboardMarkup,
    disableNotification?: boolean,
  ): Promise<void> {
    await this.deps.client.sendMessage(ref.chatId, text, parseMode, replyMarkup, disableNotification, ref.threadId)
  }

  /** processUpdate 的入口：callback_query 走 routeCallback，消息走 routeMessage。 */
  async route(update: TelegramUpdate): Promise<void> {
    if (this.deps.isStopped()) return
    if (update.callback_query) {
      await this.routeCallback(update)
      return
    }
    await this.routeMessage(update)
  }

  /** 消息分发：H5 私聊检查与 M10 鉴权保留在入口。 */
  private async routeMessage(update: TelegramUpdate): Promise<void> {
    const message = update.message
    if (!message) return

    // H5: the bot only serves private chats. A group / supergroup / channel
    // update is dropped silently — before auth and before rememberChat /
    // rememberPerson, so no group chat or person ever enters persisted state.
    // F-2：每 chatId 记一次性 warn 便于排查（永不向群回发任何内容）。
    if (message.chat.type !== 'private') {
      this.logGroupDrop(message.chat.id, 'message')
      return
    }

    const chatId = message.chat.id
    const userId = message.from?.id
    // 阶段 2 话题化：入站 thread 归一化。topicsActive=false（默认）时 normalizeThread
    // 恒返回 undefined → ref 无 threadId、ck 为 `chatId:0`，行为与旧版逐字一致；
    // 激活后话题消息带正数 threadId，路由到对应 convKey。
    const threadId = normalizeThread(threadOf(message), this.deps.topicsActive())
    const ref: ChatRef = threadId === undefined ? { chatId } : { chatId, threadId }
    const ck = convKey(chatId, threadId)

    // M10: isAuthorized validates the user id first, so an anonymous message
    // (no usable `from.id`) is still denied even when allowAllUsers is on.
    if (!isAuthorized({ allowAllUsers: this.deps.allowAllUsers, allowedUserIds: this.deps.allowedUserIds, userId })) {
      await this.say(ref, MSG.DENIED)
      return
    }
    this.deps.rememberChat(chatId)
    this.deps.rememberPerson(message.from)

    // D11：总览话题只读——纯文本/等待路径输入 → 总览提示；/sessions → 拒绝；
    // /board /help /start 放行到正常分发；/new 走 D4 总览建话题路径；其余命令 →
    // 总览提示。媒体消息（无 text）不在此拦截（走原 media 路径，总览无绑定 → NEED_BIND）。
    if (this.deps.topics.isOverviewThread(threadId) && message.text !== undefined) {
      const probe = parseCommand(message.text)
      if (probe.type === 'sessions') {
        await this.say(ref, MSG.TOPICS_OVERVIEW_REFUSED)
        return
      }
      if (probe.type === 'new') {
        // D4：总览里 /new → 新建会话 + 建新话题 + 回带「打开话题」链接的消息。
        await this.newSessionInOverview(chatId)
        return
      }
      if (probe.type !== 'board' && probe.type !== 'help' && probe.type !== 'start') {
        await this.deps.topics.handleOverviewText(chatId)
        return
      }
    }

    // Text documents (md/json/code…) are inlined into the prompt instead of
    // being rejected as "unsupported media"; photos keep the image path.
    if (message.document && !isImageDocument(message.document)) {
      await this.deps.media.handleTextDocument(ref, message)
      return
    }

    // Media messages: photos / image documents (optionally with a caption) are
    // admitted into the bound session; other media get an explicit notice.
    // A caption is treated as accompanying text — never parsed as a command.
    const mediaParts = await this.deps.media.collectMediaParts(ref, message)
    if (mediaParts !== undefined) {
      if (mediaParts.length > 0) {
        if (message.media_group_id) this.deps.media.accumulateMediaGroup(ref, message.media_group_id, mediaParts)
        else await this.deps.media.sendImageFollowup(ref, mediaParts)
      }
      return
    }

    // Non-text messages without recognized media: tell the (authorized) user
    // instead of dropping silently.
    if (!message.text) {
      await this.deps.enqueueNotice(ref, MSG.MEDIA_UNSUPPORTED)
      return
    }

    // «Новый проект» ждёт путь. Абсолютный путь начинается с «/», поэтому
    // здесь текст не разбирается как команда — исключение только /cancel.
    if (this.deps.pendingProject.has(ck)) {
      this.deps.pendingProject.delete(ck)
      const answer = message.text.trim()
      if (answer === '/cancel') {
        await this.say(ref, MSG.NEWPROJECT_CANCELLED)
        return
      }
      await this.createWorkspaceFromText(ref, message.text)
      return
    }

    const parsed = parseCommand(message.text)
    switch (parsed.type) {
      case 'start':
        await this.say(ref, MSG.WELCOME)
        return
      case 'help':
        await this.say(ref, MSG.HELP)
        return
      case 'sessions':
        await this.deps.pickers.sendWorkspacePicker(ref)
        return
      case 'last':
        await this.sendLastTurn(ref)
        return
      case 'model':
        await this.deps.pickers.sendModelPicker(ref)
        return
      case 'model_global':
        // 部署全局默认模型工作台（v3 §4.8）：allowAllUsers 门禁/TTL/状态机/审计在 board 内。
        await this.deps.globalModels.handleCommand(ref, message)
        return
      case 'status':
        await this.sendStatus(ref)
        return
      case 'compact':
        await this.requestCompact(ref)
        return
      case 'rich':
        await this.handleRichCommand(ref, parsed.arg)
        return
      case 'reasoning':
        await this.handleReasoningCommand(ref, parsed.arg)
        return
      case 'unbind': {
        // D12：解绑前取 sessionId，移除该会话的话题映射 + 刷新状态板。
        const binding = this.deps.bindings.get(ck)
        this.deps.bindings.delete(ck)
        this.deps.pickers.deletePicker(ref)
        this.deps.questions.dropForChat(ref)
        if (binding !== undefined) this.deps.topics.onSessionUnbound(binding.sessionId)
        this.deps.saveBindings()
        await this.say(ref, MSG.UNBOUND)
        return
      }
      case 'stop':
        await this.stopBound(ref)
        return
      case 'mission':
        await this.sendMission(ref)
        return
      case 'new':
        await this.newSessionHere(ref)
        return
      case 'archive':
        await this.archiveBound(ref)
        return
      case 'notify':
        await this.handleNotifyCommand(ref, parsed.arg)
        return
      case 'newproject':
        if (!parsed.arg || !parsed.arg.trim()) {
          await this.say(ref, MSG.NEWPROJECT_PROMPT)
          return
        }
        await this.createWorkspaceFromText(ref, parsed.arg)
        return
      case 'projects':
        await this.deps.pickers.sendWorkspacePicker(ref)
        return
      case 'archived':
        await this.deps.pickers.sendArchivedPicker(ref)
        return
      case 'history':
        await this.handleHistoryCommand(ref, parsed.arg)
        return
      case 'retry':
        await this.retryLastPrompt(ref)
        return
      case 'find':
        await this.deps.pickers.sendFindResults(ref, parsed.arg)
        return
      case 'board':
        // 阶段 3：状态板——总览话题内刷新板子；会话话题回提示（带总览深链）。
        await this.deps.topics.handleBoardCommand(chatId, threadId)
        return
      case 'cancel': {
        // /cancel closes the TG-side answer/approval channel; the UI side stays open.
        let cancelled = false
        // 审批/提问通道关闭分别委托 ApprovalsBoard / QuestionsBoard（Track R 阶段 3）。
        if (this.deps.approvals.cancelForChat(ref)) cancelled = true
        if (this.deps.questions.cancelForChat(ref)) cancelled = true
        if (cancelled)
          await this.deps.enqueueNotice(ref, 'Telegram 上的提问/确认已关闭（Web 端的问题仍可查看）')
        else
          await this.say(ref, '当前没有等待回答的提问或确认')
        return
      }
      case 'unknown':
        await this.say(ref, MSG.unknown(parsed.command))
        return
      case 'plain': {
        // A pending approval/ask on TG consumes the message as an answer.
        // 审批/提问消费文本分别委托 ApprovalsBoard / QuestionsBoard（Track R 阶段 3）。
        if (await this.deps.approvals.consumeText(ref, parsed.text)) return
        if (await this.deps.questions.consumeText(ref, parsed.text)) return
        await this.followupBound(ref, parsed.text)
        return
      }
    }
  }

  /** 回调分发：H5 私聊检查与 M10 鉴权保留在入口，随后是显式前缀路由表。 */
  private async routeCallback(update: TelegramUpdate): Promise<void> {
    const cq = update.callback_query!
    const userId = cq.from.id
    const chatId = cq.message?.chat.id
    if (chatId === undefined) {
      await this.deps.client.answerCallbackQuery(cq.id)
      return
    }
    // H5: callback buttons are only honoured in a private chat. In a group the
    // query is dismissed (answerCallbackQuery) and nothing else runs — no auth
    // side effects, no remembered chat / person, no picker action.
    // F-2：每 chatId 记一次性 warn；answerCallbackQuery 保留——那是 Telegram
    // 要求的 ack（否则按钮空转），不是向群发送内容。
    if (cq.message?.chat.type !== 'private') {
      this.logGroupDrop(chatId, 'callback')
      await this.deps.client.answerCallbackQuery(cq.id)
      return
    }
    // M10: isAuthorized validates the user id first, so an anonymous callback
    // is still denied even when allowAllUsers is on.
    if (!isAuthorized({ allowAllUsers: this.deps.allowAllUsers, allowedUserIds: this.deps.allowedUserIds, userId })) {
      await this.deps.client.answerCallbackQuery(cq.id, MSG.DENIED)
      const denyRef: ChatRef = { chatId }
      await this.say(denyRef, MSG.DENIED)
      return
    }
    this.deps.rememberChat(chatId)
    this.deps.rememberPerson(cq.from)
    // 阶段 2 话题化：回调 thread 直读 cq.message.message_thread_id（阶段 0 G4
    // 实测回调自带该字段）；缺失时用 client.threadOfMessage 兜底（D5）；再缺
    // → 主线程。topicsActive=false 时 normalizeThread 恒 undefined（旧行为）。
    const threadId = normalizeThread(
      threadOf(cq.message)
        ?? (cq.message?.message_id !== undefined
          ? this.deps.client.threadOfMessage?.(chatId, cq.message.message_id)
          : undefined),
      this.deps.topicsActive(),
    )
    const ref: ChatRef = threadId === undefined ? { chatId } : { chatId, threadId }
    const ck = convKey(chatId, threadId)
    const data = cq.data ?? ''
    const picker = this.deps.pickers.get(ref)

    // 阶段 3：私聊话题工作台按钮（tb:new / tb:pick）。H4：工作台内部校验总览
    // 话题归属 + token 快照；未处理的 tb: 变体落到末尾的 answerCallbackQuery。
    if (data.startsWith(TOPICS_CB)) {
      const handled = await this.deps.topics.handleCallback(chatId, threadId, data, cq.id)
      if (handled) return
    }
    if (data.startsWith(ASK_CB)) {
      // 提问回调处理委托 QuestionsBoard（Track R 阶段 3）。
      await this.deps.questions.handleCallback(ref, cq.id, data)
      return
    }
    if (data.startsWith(APPROVAL_CB)) {
      // 审批回调处理委托 ApprovalsBoard（Track R 阶段 3）。
      await this.deps.approvals.handleCallback(ref, cq.id, data)
      return
    }
    // H4: opaque nonce action buttons. Resolve the nonce through the table;
    // unknown / expired / cross-chat entries are answered with the stale
    // notice and never act. The table is cleared on restart/hot reload, so an
    // old button from a previous bridge instance lands here and goes stale.
    if (data.startsWith(NOTICE_ACT_CB)) {
      const nonce = data.slice(NOTICE_ACT_CB.length)
      // H4：查表（先清过期）委托 NoticeActions（Track R 阶段 3）。
      const entry = this.deps.notice.resolveNonce(nonce)
      // H4（阶段 2 话题化）：chatId 与 threadId 必须同时匹配——A 话题发的 nonce
      // 在 B 话题点击按过期处理（stale）。旧消息（无 thread）entry.threadId 为
      // undefined，仅允许无 thread 回调点击（旧行为，向后兼容）。
      if (entry === undefined || entry.chatId !== chatId || entry.threadId !== threadId) {
        await this.deps.client.answerCallbackQuery(cq.id)
        await this.say(ref, MSG.PICKER_STALE)
        return
      }
      // The kind is bound to the nonce at issue time (a button only ever
      // carries its own nonce), so dispatching on entry.kind is safe.
      if (entry.kind === 'retry') {
        await this.deps.client.answerCallbackQuery(cq.id, '正在重试…')
        await this.retryLastPrompt(ref, entry.sessionId)
      } else if (entry.kind === 'continue') {
        await this.deps.client.answerCallbackQuery(cq.id, '继续中…')
        await this.followupSession(ref, entry.sessionId, MSG.CONTINUE_TEXT)
      } else {
        await this.deps.client.answerCallbackQuery(cq.id)
        await this.deps.history.sendPage(ref, entry.sessionId)
      }
      return
    }
    // Legacy `nt:retry:`/`nt:continue:`/`nt:hist:` buttons carry a raw
    // sessionId (older messages). H4: only the chat actually bound to that
    // session may act on them; everyone else gets the stale notice.
    if (data.startsWith(RETRY_CB)) {
      const sessionId = data.slice(RETRY_CB.length)
      if (!this.deps.ownsSession(ref, sessionId)) {
        await this.deps.client.answerCallbackQuery(cq.id)
        await this.say(ref, MSG.PICKER_STALE)
        return
      }
      await this.deps.client.answerCallbackQuery(cq.id, '正在重试…')
      await this.retryLastPrompt(ref, sessionId)
      return
    }
    if (data.startsWith(CONTINUE_CB)) {
      const sessionId = data.slice(CONTINUE_CB.length)
      if (!this.deps.ownsSession(ref, sessionId)) {
        await this.deps.client.answerCallbackQuery(cq.id)
        await this.say(ref, MSG.PICKER_STALE)
        return
      }
      await this.deps.client.answerCallbackQuery(cq.id, '继续中…')
      await this.followupSession(ref, sessionId, MSG.CONTINUE_TEXT)
      return
    }
    if (data.startsWith(NTF_HIST_CB)) {
      const sessionId = data.slice(NTF_HIST_CB.length)
      if (!this.deps.ownsSession(ref, sessionId)) {
        await this.deps.client.answerCallbackQuery(cq.id)
        await this.say(ref, MSG.PICKER_STALE)
        return
      }
      await this.deps.client.answerCallbackQuery(cq.id)
      await this.deps.history.sendPage(ref, sessionId)
      return
    }
    if (data === LAST_CB) {
      await this.deps.client.answerCallbackQuery(cq.id)
      await this.sendLastTurn(ref)
      return
    }
    if (data === BACK_WS_CB) {
      await this.deps.client.answerCallbackQuery(cq.id)
      await this.deps.pickers.sendWorkspacePicker(ref, picker?.catalog)
      return
    }
    // /model_global 工作台按钮（gmd:/geff:/gmb/gok:/gx:）。H4/授权入口已检查；
    // TTL/token/stage/固定载荷校验在 board 内；g* 与下方 mdl:/eff:/mb 前缀不重叠。
    if (
      data === BACK_GLOBAL_MODEL_CB
      || data.startsWith(GLOBAL_MODEL_CB)
      || data.startsWith(GLOBAL_EFFORT_CB)
      || data.startsWith(GLOBAL_CONFIRM_CB)
      || data.startsWith(GLOBAL_CANCEL_CB)
    ) {
      await this.deps.globalModels.handleCallback(ref, cq, data)
      return
    }
    if (data === BACK_MODEL_CB) {
      await this.deps.client.answerCallbackQuery(cq.id)
      await this.deps.pickers.sendModelPicker(ref)
      return
    }
    if (data.startsWith(WS_CB)) {
      const parsed = parseTokenCallback(data, WS_CB)
      const index = parsed ? parseIndexPayload(parsed.payload) : undefined
      if (!parsed || index === undefined || picker?.token !== parsed.token) {
        await this.answerStale(ref, cq.id)
        return
      }
      await this.deps.client.answerCallbackQuery(cq.id)
      await this.deps.pickers.sendSessionPicker(ref, index)
      return
    }
    if (data.startsWith(SID_CB)) {
      const parsed = parseTokenCallback(data, SID_CB)
      const index = parsed ? parseIndexPayload(parsed.payload) : undefined
      const row = parsed !== undefined && index !== undefined ? picker?.sessions[index] : undefined
      if (!parsed || index === undefined || picker?.token !== parsed.token || !row) {
        await this.answerStale(ref, cq.id)
        return
      }
      await this.bindSession(ref, cq.id, row)
      return
    }
    if (data.startsWith(HIST_TOOLS_CB)) {
      // M6：ht:<token>:<on|off>——token 必须命中 historyCursors 的当前页；
      // 会话归属（H4）同时校验，不通过一律按过期处理。
      const parsed = parseTokenCallback(data, HIST_TOOLS_CB)
      const on = parsed?.payload === 'on' || parsed?.payload === 'off' ? parsed.payload === 'on' : undefined
      const cursor = this.deps.history.getCursor(ref)
      if (!parsed || on === undefined || cursor?.token !== parsed.token) {
        await this.answerStale(ref, cq.id)
        return
      }
      if (!this.deps.ownsSession(ref, cursor.sessionId)) {
        await this.answerStale(ref, cq.id)
        return
      }
      this.deps.historyToolPrefs.set(String(ref.chatId), on)
      this.deps.saveBindings()
      await this.deps.client.answerCallbackQuery(cq.id, on ? '已显示工具调用' : '已隐藏工具调用')
      // Re-render the same page with the new setting.
      await this.deps.history.sendPage(ref, cursor.sessionId, cursor.prevBeforeSeq)
      return
    }
    if (data.startsWith(HIST_CB)) {
      // M6：hist:<token>:<beforeSeq>——token 必须命中 historyCursors 的当前页。
      const parsed = parseTokenCallback(data, HIST_CB)
      const beforeSeq = parsed ? parseIndexPayload(parsed.payload) : undefined
      const cursor = this.deps.history.getCursor(ref)
      if (!parsed || beforeSeq === undefined || cursor?.token !== parsed.token) {
        await this.answerStale(ref, cq.id)
        return
      }
      await this.deps.client.answerCallbackQuery(cq.id)
      await this.deps.history.sendPage(ref, cursor.sessionId, beforeSeq)
      return
    }
    if (data.startsWith(UNARC_CB)) {
      const parsed = parseTokenCallback(data, UNARC_CB)
      const index = parsed ? parseIndexPayload(parsed.payload) : undefined
      const row = parsed !== undefined && index !== undefined ? picker?.sessions[index] : undefined
      if (!parsed || index === undefined || picker?.token !== parsed.token || !row) {
        await this.answerStale(ref, cq.id)
        return
      }
      await this.deps.client.answerCallbackQuery(cq.id, '正在恢复…')
      const restored = await this.unarchiveSessionById(ref, row.sessionId, row.title)
      if (restored) await this.deps.pickers.sendArchivedPicker(ref)
      return
    }
    if (data.startsWith(ARCLIST_CB)) {
      const parsed = parseTokenCallback(data, ARCLIST_CB)
      const index = parsed ? parseIndexPayload(parsed.payload) : undefined
      if (!parsed || index === undefined || picker?.token !== parsed.token) {
        await this.answerStale(ref, cq.id)
        return
      }
      await this.deps.client.answerCallbackQuery(cq.id)
      await this.deps.pickers.sendArchivedInWorkspace(ref, index)
      return
    }
    if (data === BACK_SESS_CB) {
      const index = picker?.workspaceIndex ?? 0
      await this.deps.client.answerCallbackQuery(cq.id)
      await this.deps.pickers.sendSessionPicker(ref, index)
      return
    }
    if (data === NEW_WS_CB) {
      await this.deps.client.answerCallbackQuery(cq.id, '等待文件夹路径')
      this.deps.pendingProject.add(ck)
      await this.say(ref, MSG.NEWPROJECT_PROMPT)
      return
    }
    if (data.startsWith(NEW_SID_CB)) {
      // M6：只认当前 picker 快照（resolveCatalog 回退已移除——目录刷新后旧索引不再可用）。
      const parsed = parseTokenCallback(data, NEW_SID_CB)
      const index = parsed ? parseIndexPayload(parsed.payload) : undefined
      const ws = parsed !== undefined && index !== undefined ? picker?.workspaces?.[index] : undefined
      if (!parsed || index === undefined || picker?.token !== parsed.token || !ws) {
        await this.answerStale(ref, cq.id)
        return
      }
      await this.deps.client.answerCallbackQuery(cq.id, '正在创建会话')
      await this.createSessionInTarget(ref, { workspaceId: ws.id })
      return
    }
    if (data.startsWith(ARC_CB)) {
      const parsed = parseTokenCallback(data, ARC_CB)
      const index = parsed ? parseIndexPayload(parsed.payload) : undefined
      const row = parsed !== undefined && index !== undefined ? picker?.sessions[index] : undefined
      if (!parsed || index === undefined || picker?.token !== parsed.token || !row) {
        await this.answerStale(ref, cq.id)
        return
      }
      await this.deps.client.answerCallbackQuery(cq.id, '移入归档')
      const archived = await this.archiveSessionById(ref, row.sessionId, row.title)
      if (archived) {
        const wsIndex = picker?.workspaceIndex
        await this.deps.pickers.sendSessionPicker(ref, wsIndex ?? 0)
      }
      return
    }
    if (data.startsWith(MODEL_CB)) {
      const parsed = parseTokenCallback(data, MODEL_CB)
      const index = parsed ? parseIndexPayload(parsed.payload) : undefined
      const option = parsed !== undefined && index !== undefined ? picker?.models?.[index] : undefined
      if (!parsed || index === undefined || picker?.token !== parsed.token || !option) {
        await this.answerStale(ref, cq.id)
        return
      }
      const efforts = (option.efforts ?? []).filter((e) => e.id)
      if (efforts.length === 1) {
        // Single effort (often only "off") — apply immediately, no second tap.
        await this.deps.pickers.applyModel(ref, cq.id, { ...option, efforts }, efforts[0]!.id)
        return
      }
      if (efforts.length > 1) {
        const pending = { ...option, efforts }
        // M6：pendingModel 写入 PickersBoard（pendingModels Map + 当前 picker 快照）。
        this.deps.pickers.setPendingModel(ref, pending)
        await this.deps.client.answerCallbackQuery(cq.id)
        await this.deps.pickers.sendEffortPicker(ref, pending)
        return
      }
      await this.deps.pickers.applyModel(ref, cq.id, option)
      return
    }
    if (data.startsWith(EFFORT_CB)) {
      // M6：eff:<token>:<i>——仅接受带 token 的新格式；token 必须命中当前 picker。
      const parsed = parseTokenCallback(data, EFFORT_CB)
      const index = parsed ? parseIndexPayload(parsed.payload) : undefined
      const pending = picker?.pendingModel
      const effort = parsed !== undefined && index !== undefined ? pending?.efforts?.[index] : undefined
      if (!parsed || index === undefined || picker?.token !== parsed.token || !pending || !effort?.id) {
        await this.answerStale(ref, cq.id)
        return
      }
      await this.deps.pickers.applyModel(ref, cq.id, pending, effort.id)
      return
    }

    // M6：legacy me:/bind: 回调一律按过期处理——不再绑定会话、不再切换 effort。
    if (data.startsWith('me:') || data.startsWith(BIND_CB_PREFIX)) {
      await this.answerStale(ref, cq.id)
      return
    }

    await this.deps.client.answerCallbackQuery(cq.id)
  }

  // ── 命令处理（原样自 bridge 迁出，行为不变；依赖经 this.deps 注入）──────────

  /**
   * M6：所有旧格式 / token 不符 / 快照缺失回调的统一应答——不执行任何副作用
   * （不绑定、不归档、不翻页、不写状态），只告诉用户列表已过期。
   */
  private async answerStale(ref: ChatRef, callbackId: string): Promise<void> {
    await this.deps.client.answerCallbackQuery(callbackId, '列表已过期')
    await this.say(ref, MSG.PICKER_STALE)
  }

  private async bindSession(ref: ChatRef, callbackId: string, row: SessionRow): Promise<void> {
    const agent = await this.deps.sessionOps.ensureLiveAgent(row.sessionId)
    if (!agent) {
      await this.deps.client.answerCallbackQuery(callbackId, '绑定失败')
      await this.say(ref, MSG.RESUME_FAILED)
      return
    }
    const parts = describeAgent(agent, 0, this.deps.ctx)
    const label = row.title && row.title !== row.sessionId
      ? displayLabel({ ...parts, title: row.title })
      : displayLabel(parts)
    // D4：所选会话已映射到别的话题（非当前 thread）→ 拒绝绑定，回「该会话已有
    // 话题」+ 深链按钮（不绑定，防同会话双绑）。未激活/无映射时无冲突。
    const conflict = this.deps.topics.findTopicConflict(ref.threadId, String(agent.id))
    if (conflict !== undefined) {
      const link = this.deps.topics.deepLink(conflict.threadId)
      const conflictKeyboard: InlineKeyboardMarkup | undefined = link === undefined
        ? undefined
        : { inline_keyboard: [[{ text: '打开话题', url: link }]] }
      await this.deps.client.answerCallbackQuery(callbackId, '该会话已有话题')
      await this.say(ref, MSG.TOPICS_SESSION_HAS_TOPIC, undefined, conflictKeyboard)
      return
    }
    // 阶段 2 话题化：绑定写入当前对话 convKey，Binding 携带 threadId（主线程
    // 不写该字段，与旧文件兼容）。
    const ck = convKey(ref.chatId, ref.threadId)
    this.deps.bindings.set(ck, {
      chatId: ref.chatId,
      ...(ref.threadId === undefined ? {} : { threadId: ref.threadId }),
      sessionId: String(agent.id),
      label,
    })
    // D4：当前话题绑定到所选会话——更新 bySession（旧会话若占着当前话题则移除
    // 其映射）+ 刷新状态板。主线程绑定（threadId undefined）不动 bySession。
    this.deps.topics.onSessionBound(ref.chatId, ref.threadId, String(agent.id))
    // Drop stale pending asks when rebinding to another session; persist bindings.
    this.deps.questions.dropIfStaleForChat(ref, String(agent.id))
    this.deps.saveBindings()
    await this.deps.client.answerCallbackQuery(callbackId, '已绑定')
    await this.say(ref, MSG.BOUND(label), undefined, lastContextKeyboard())
    // Show where we left off: the last page of the conversation.
    await this.deps.history.sendPage(ref, String(agent.id))
  }

  private async sendLastTurn(ref: ChatRef): Promise<void> {
    const binding = this.deps.bindings.get(convKey(ref.chatId, ref.threadId))
    if (!binding) {
      await this.say(ref, MSG.NEED_BIND)
      return
    }
    const agent = await this.deps.sessionOps.ensureLiveAgent(binding.sessionId)
    try {
      const turn = await loadLastTurn(this.deps.ctx, binding.sessionId, agent)
      const text = formatLastTurn(turn)
      await this.deps.deliver(ref, text)
    } catch (err) {
      this.deps.ctx.logger.warn(`dsh-telegram-channel: /last failed: ${this.deps.redact(err)}`)
      await this.say(ref, MSG.LAST_FAILED)
    }
  }

  private async sendStatus(ref: ChatRef): Promise<void> {
    const binding = this.deps.bindings.get(convKey(ref.chatId, ref.threadId))
    if (!binding) {
      await this.say(ref, MSG.STATUS_NONE)
      return
    }
    const info: StatusInfo = {
      label: binding.label,
      sessionId: binding.sessionId,
    }
    // 冷会话：不强制 resume（只读查询），给出可用的绑定/工作区信息即可。
    const agent = this.deps.sessionOps.findLiveAgent(binding.sessionId)
    if (!agent) {
      info.live = false
      info.workspace = await this.deps.sessionOps.workspaceOf(binding.sessionId, undefined)
      await this.say(ref, formatStatusText(info))
      return
    }
    info.live = true
    info.workspace = await this.deps.sessionOps.workspaceOf(binding.sessionId, agent)
    try {
      // 传 agent：current 取 agent.model.current()（会话当前模型），而非 catalog.default（全局默认）。
      const snap = await loadSessionModels(this.deps.ctx, binding.sessionId, agent)
      if (snap.current) {
        info.model = {
          provider: snap.current.provider,
          model: snap.current.model,
          reasoningEffort: snap.current.reasoningEffort,
        }
      }
    } catch (err) {
      this.deps.ctx.logger.warn(`dsh-telegram-channel: /status model read failed: ${this.deps.redact(err)}`)
    }
    info.runtime = this.deps.sessionOps.readRuntimeValues(agent)
    await this.say(ref, formatStatusText(info))
  }

  // ── /compact：手动压缩当前绑定会话（需会话空闲）──
  //
  // 压缩引擎（compaction-basic）挂载在隔离作用域，插件 ctx 拿不到；但宿主的
  // command-compact 已把 /compact 注册进命令运行时的按 agent 作用层（Web 端
  // 同款通道），因此这里复用它：语义、busy/错误映射、命令生命周期日志与 Web
  // 端 /compact 完全一致，且无需接触引擎内部。

  private async requestCompact(ref: ChatRef): Promise<void> {
    const binding = this.deps.bindings.get(convKey(ref.chatId, ref.threadId))
    if (!binding) {
      await this.say(ref, MSG.NEED_BIND)
      return
    }
    if (this.deps.compacting.has(binding.sessionId)) {
      await this.say(ref, MSG.COMPACT_INFLIGHT)
      return
    }
    const agent = await this.deps.sessionOps.ensureLiveAgent(binding.sessionId)
    if (!agent) {
      this.deps.bindings.delete(convKey(ref.chatId, ref.threadId))
      await this.say(ref, MSG.GONE)
      return
    }
    const commands = serviceOf<CommandsRuntimeHost>(this.deps.ctx, 'commands')
    if (!commands?.execute || typeof commands.find !== 'function' || !commands.find(agent, 'compact')) {
      await this.say(ref, MSG.COMPACT_UNAVAILABLE)
      return
    }
    // 会话正在跑任务时压缩会被拒（runMaintenance 忙）；提前提示避免「已开始→失败」两步。
    const busy = this.deps.busySessions.has(binding.sessionId)
      || Boolean((agent as { phase?: { kind?: string } }).phase?.kind
        && (agent as { phase?: { kind?: string } }).phase?.kind !== 'idle')
    if (busy) {
      await this.say(ref, MSG.COMPACT_BUSY)
      return
    }
    const controller = new AbortController()
    this.deps.compacting.add(binding.sessionId)
    this.deps.compactAborts.set(binding.sessionId, controller)
    await this.say(ref, MSG.COMPACT_STARTED)
    const operation = commands.execute(agent as never, '/compact', [], controller.signal)
    void this.runCompaction(ref, binding.sessionId, operation, controller).catch((err) => {
      this.deps.ctx.logger.error(`dsh-telegram-channel: /compact runner crashed: ${this.deps.redact(err)}`)
    })
  }

  /** 等待压缩落定并汇报结果（不阻塞轮询循环）。 */
  private async runCompaction(
    ref: ChatRef,
    sessionId: string,
    operation: Promise<{ commandId: string; result: { kind: string; text?: string } } | undefined>,
    controller: AbortController,
  ): Promise<void> {
    try {
      const execution = await operation
      if (execution === undefined) {
        // find() 通过但 execute 未命中：按未注册处理。
        await this.deps.enqueueNotice(ref, MSG.COMPACT_UNAVAILABLE)
        return
      }
      const translated = translateCompactResult(execution.result)
      if (translated !== undefined) {
        await this.deps.enqueueNotice(ref, translated)
        return
      }
      // 无法识别的结果：回退为通用失败 + 宿主原文。
      const raw = execution.result?.text
      await this.deps.enqueueNotice(ref, MSG.COMPACT_FAILED(raw))
    } catch (err) {
      if (controller.signal.aborted) {
        // 桥停止/热重载导致的取消：静默，不打扰（本实例正在退出）。
        this.deps.ctx.logger.info('dsh-telegram-channel: compaction aborted by bridge stop')
        return
      }
      this.deps.ctx.logger.warn(`dsh-telegram-channel: /compact failed: ${this.deps.redact(err)}`)
      await this.deps.enqueueNotice(ref, MSG.COMPACT_FAILED(this.deps.redact(err)))
    } finally {
      this.deps.compacting.delete(sessionId)
      this.deps.compactAborts.delete(sessionId)
    }
  }

  /**
   * 投递文本到绑定会话。public：MediaHandler.handleTextDocument 经 bridge 注入的
   * 延迟回调使用（Track R 阶段 3）；processUpdate 的 'plain' 分支亦调用。
   */
  async followupBound(ref: ChatRef, text: string): Promise<void> {
    const binding = this.deps.bindings.get(convKey(ref.chatId, ref.threadId))
    if (!binding) {
      await this.say(ref, MSG.NEED_BIND)
      return
    }
    const agent = await this.deps.sessionOps.ensureLiveAgent(binding.sessionId)
    if (!agent) {
      this.deps.bindings.delete(convKey(ref.chatId, ref.threadId))
      await this.say(ref, MSG.GONE)
      return
    }
    this.deliverPrompt(ref, binding.sessionId, agent, text)
  }

  /** Send text to an explicit session (H4: only a session this chat owns). */
  private async followupSession(ref: ChatRef, sessionId: string, text: string): Promise<void> {
    // H4 defense-in-depth: an explicit session must belong to this chat, no
    // matter which path got us here (callback, nonce table, /retry).
    if (!this.deps.ownsSession(ref, sessionId)) {
      await this.say(ref, MSG.PICKER_STALE)
      return
    }
    const agent = await this.deps.sessionOps.ensureLiveAgent(sessionId)
    if (!agent) {
      await this.say(ref, MSG.GONE)
      return
    }
    this.deliverPrompt(ref, sessionId, agent, text)
  }

  private deliverPrompt(ref: ChatRef, sessionId: string, agent: Agent, text: string): void {
    const message = createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    })
    // Busy feedback: mid-turn followups queue silently by design — tell the user.
    const busy = this.deps.busySessions.has(sessionId)
      || Boolean((agent as { phase?: { kind?: string } }).phase?.kind
        && (agent as { phase?: { kind?: string } }).phase?.kind !== 'idle')
    agent.followup(message)
    if (text.trim().length > 0) boundedSet(this.deps.lastPromptBySession, sessionId, text, CACHE_LIMIT)
    if (busy) {
      void this.deps.enqueueNotice(ref, '排队中：消息将在当前任务结束后处理')
    }
  }

  /** /retry: re-send the last text prompt of this chat's session. */
  private async retryLastPrompt(ref: ChatRef, sessionId?: string): Promise<void> {
    const binding = this.deps.bindings.get(convKey(ref.chatId, ref.threadId))
    const target = sessionId ?? binding?.sessionId
    if (!target) {
      await this.say(ref, MSG.NEED_BIND)
      return
    }
    // H4 defense-in-depth: an explicit sessionId must belong to this chat.
    if (!this.deps.ownsSession(ref, target)) {
      await this.say(ref, MSG.PICKER_STALE)
      return
    }
    const text = this.deps.lastPromptBySession.get(target)
    if (!text) {
      await this.deps.enqueueNotice(ref, MSG.RETRY_NONE)
      return
    }
    await this.followupSession(ref, target, text)
    await this.deps.enqueueNotice(ref, MSG.RETRY_SENT)
  }

  // ── /rich: per-chat rendering mode (persisted) ──
  //
  // Rich messages (Bot API sendRichMessage) only render on recent Telegram
  // clients; old ones (10.x) show the message as "not supported". The bot cannot
  // detect the recipient's client version, so the choice is per-chat and manual,
  // remembered forever. HTML mode is the compat default and works everywhere.

  private async handleRichCommand(ref: ChatRef, arg?: string): Promise<void> {
    // renderPrefs 是 chat 级偏好（D7）：键保持 String(chatId)。
    const key = String(ref.chatId)
    const setAndReply = async (mode: 'rich' | 'html'): Promise<void> => {
      this.deps.renderPrefs.set(key, mode)
      this.deps.saveBindings()
      await this.say(ref, MSG.RICH_SET(mode))
    }
    switch (arg) {
      case 'on':
      case 'rich':
        await setAndReply('rich')
        return
      case 'off':
      case 'html':
      case 'compat':
        await setAndReply('html')
        return
      case 'auto':
      case 'default':
      case 'reset':
        this.deps.renderPrefs.delete(key)
        this.deps.saveBindings()
        await this.say(ref, MSG.RICH_STATE(this.deps.getRenderingMode()))
        return
      case undefined:
        await this.say(ref, MSG.RICH_STATE(this.deps.modeFor(ref.chatId)))
        return
      default:
        await this.say(ref, MSG.RICH_USAGE)
    }
  }

  // ── /stop /mission /new commands ──

  private async stopBound(ref: ChatRef): Promise<void> {
    const binding = this.deps.bindings.get(convKey(ref.chatId, ref.threadId))
    if (!binding) {
      await this.say(ref, MSG.NEED_BIND)
      return
    }
    const agent = this.deps.sessionOps.findLiveAgent(binding.sessionId)
    if (!agent) {
      await this.say(ref, '会话中没有正在执行的任务')
      return
    }
    try {
      agent.cancel({ kind: 'user' })
    } catch (err) {
      this.deps.ctx.logger.warn(`dsh-telegram-channel: stop failed: ${this.deps.redact(err)}`)
    }
    await this.deps.enqueueNotice(ref, '已请求停止当前轮次…')
  }

  private async sendMission(ref: ChatRef): Promise<void> {
    const binding = this.deps.bindings.get(convKey(ref.chatId, ref.threadId))
    if (!binding) {
      await this.say(ref, MSG.NEED_BIND)
      return
    }
    const todos = this.deps.lastTodos.get(binding.sessionId) ?? []
    const lines = ['任务列表']
    if (todos.length === 0) {
      lines.push('（暂无记录 —— 当 agent 使用 todo 后会出现在这里）')
    } else {
      const mark: Record<string, string> = { completed: '✓', in_progress: '⟳', pending: '·' }
      todos.forEach((t, i) => lines.push(`${mark[t?.status ?? ''] ?? '·'} ${i + 1}. ${String(t?.content ?? '')}`))
      const done = todos.filter((t) => t?.status === 'completed').length
      lines.push(`— 已完成 ${done}/${todos.length}`)
    }
    lines.push(this.deps.busySessions.has(binding.sessionId) ? '（有任务在跑：/stop 可中断）' : '（空闲）')
    await this.say(ref, lines.join('\n'))
  }

  /** /history [beforeSeq] | /history tools on|off: история сессии и её настройки. */
  private async handleHistoryCommand(ref: ChatRef, arg?: string): Promise<void> {
    const words = (arg ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (words[0] === 'tools' || words[0] === 'tool' || words[0] === 'calls') {
      await this.handleHistoryToolsCommand(ref, words[1])
      return
    }
    const binding = this.deps.bindings.get(convKey(ref.chatId, ref.threadId))
    if (!binding) {
      await this.say(ref, MSG.NEED_BIND)
      return
    }
    const raw = Number(words[0] ?? '')
    await this.deps.history.sendPage(ref, binding.sessionId, Number.isFinite(raw) && raw > 0 ? raw : undefined)
  }

  /** `/history tools [on|off]` — помнить, показывать ли вызовы инструментов. */
  private async handleHistoryToolsCommand(ref: ChatRef, mode?: string): Promise<void> {
    // historyToolPrefs 是 chat 级偏好（D7）：键保持 String(chatId)。
    const key = String(ref.chatId)
    switch (mode) {
      case 'on':
      case 'show':
      case 'yes':
        this.deps.historyToolPrefs.set(key, true)
        this.deps.saveBindings()
        await this.say(ref, MSG.HISTORY_TOOLS_SET(true))
        return
      case 'off':
      case 'hide':
      case 'no':
        this.deps.historyToolPrefs.set(key, false)
        this.deps.saveBindings()
        await this.say(ref, MSG.HISTORY_TOOLS_SET(false))
        return
      case 'auto':
      case 'default':
      case 'reset':
        this.deps.historyToolPrefs.delete(key)
        this.deps.saveBindings()
        await this.say(ref, MSG.HISTORY_TOOLS_STATE(true))
        return
      case undefined:
        await this.say(ref, MSG.HISTORY_TOOLS_STATE(this.deps.showHistoryTools(ref.chatId)))
        return
      default:
        await this.say(ref, MSG.HISTORY_USAGE)
    }
  }

  /** /new: create a session in the bound session's workspace and attach to it. */
  private async newSessionHere(ref: ChatRef): Promise<void> {
    const binding = this.deps.bindings.get(convKey(ref.chatId, ref.threadId))
    if (!binding) {
      await this.say(ref, MSG.NEED_BIND)
      return
    }
    let workspaceId: string | undefined
    let fallbackCwd: string | undefined
    try {
      const catalog = await this.deps.sessionOps.resolveCatalog()
      for (const ws of catalog?.workspaces ?? []) {
        if ((ws.sessionIds ?? []).includes(binding.sessionId)) {
          workspaceId = ws.id
          break
        }
      }
      if (workspaceId === undefined)
        fallbackCwd = catalog?.sessionsById?.get(binding.sessionId)?.cwd
    } catch {
      // Catalog unavailable → fall back to the host default workspace.
    }
    await this.createSessionInTarget(ref, { workspaceId, cwd: fallbackCwd })
  }

  /**
   * Create a session in a workspace (or a directory) and bind the chat to it.
   * Works on both host generations: `sessionController.create` on DSH 0.2 and
   * `apiProxy.sessions.create` on 0.1.x.
   */
  private async createSessionInTarget(
    ref: ChatRef,
    target: { workspaceId?: string; cwd?: string },
  ): Promise<void> {
    const { id, error } = await this.createSessionRaw(target)
    if (id === undefined) {
      await this.say(ref, String(error))
      return
    }
    const newId = id
    this.deps.questions.dropIfStaleForChat(ref, String(newId))
    const label = target.workspaceId !== undefined
      ? (this.deps.pickers.get(ref)?.workspaces.find((w) => w.id === target.workspaceId)?.title ?? '新会话')
      : (target.cwd ?? '新会话')
    // 阶段 2 话题化：绑定写入当前对话 convKey，Binding 携带 threadId。
    this.deps.bindings.set(convKey(ref.chatId, ref.threadId), {
      chatId: ref.chatId,
      ...(ref.threadId === undefined ? {} : { threadId: ref.threadId }),
      sessionId: String(newId),
      label,
    })
    // 阶段 3 / D4：会话话题里 /new —— 新会话绑定到当前话题，更新 bySession
    // （旧会话若占着当前话题则移除其映射）+ 刷新状态板。
    this.deps.topics.onSessionBound(ref.chatId, ref.threadId, String(newId))
    this.deps.saveBindings()
    const where = target.workspaceId !== undefined
      ? `工作区 ${label}`
      : (target.cwd ? `项目目录 ${target.cwd}` : '默认工作区')
    await this.say(ref, `新对话已创建并绑定（${where}）：\n${String(newId)}\n直接发送消息即可`)
  }

  /** 经宿主建会话（apiProxy 或 sessionController）；返回 id 或错误文案（阶段 3 提取，/new 与总览 /new 共用）。 */
  private async createSessionRaw(
    target: { workspaceId?: string; cwd?: string },
  ): Promise<{ id?: string; error?: string }> {
    const proxy = resolveApiProxy(this.deps.ctx)
    const payload = target.workspaceId !== undefined
      ? { workspaceId: target.workspaceId }
      : (target.cwd ? { cwd: target.cwd } : {})
    if (!proxy?.sessions?.create) {
      // dsh 0.2: no apiProxy — `sessionController.create` is the host's own route.
      const controller = hostService<SessionControllerHost>(this.deps.ctx, 'sessionController')
      if (typeof controller?.create !== 'function') return { error: '宿主不支持创建会话' }
      try {
        const created = await controller.create.call(controller, payload)
        const createdId = created?.sessionId
        if (!createdId) return { error: '创建失败：宿主未返回会话标识' }
        return { id: createdId }
      } catch (err) {
        return { error: `创建失败：${this.deps.redact(err)}` }
      }
    }
    let res: { result?: { ok?: boolean; value?: { sessionId?: string }; error?: { message?: string } } } | undefined
    try {
      res = await proxy.sessions.create({
        rpcId: `tg-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        payload,
      }) as typeof res
    } catch (err) {
      return { error: `创建失败：${this.deps.redact(err)}` }
    }
    const createdId = res?.result?.ok ? res.result.value?.sessionId : undefined
    if (!createdId) {
      const detail = res?.result?.error?.message ?? JSON.stringify(res?.result ?? res)
      return { error: `创建失败：${String(detail).slice(0, 200)}` }
    }
    return { id: createdId }
  }

  /** D4：总览话题里 /new —— 新建会话 + 建新话题（ensureTopicForSession）+ 回带「打开话题」链接的消息。 */
  private async newSessionInOverview(chatId: number): Promise<void> {
    const overview = this.deps.topics.getOverviewThreadId()
    const { id, error } = await this.createSessionRaw({})
    if (id === undefined) {
      await this.deps.client.sendMessage(chatId, String(error), undefined, undefined, undefined, overview)
      return
    }
    const result = await this.deps.topics.ensureTopicForSession(id)
    if (result === undefined) {
      await this.deps.client.sendMessage(chatId, '新建话题失败，请稍后重试。', undefined, undefined, undefined, overview)
      return
    }
    const link = this.deps.topics.deepLink(result.threadId)
    const keyboard: InlineKeyboardMarkup | undefined = link === undefined
      ? undefined
      : { inline_keyboard: [[{ text: '打开话题', url: link }]] }
    await this.deps.client.sendMessage(
      chatId,
      `新对话已创建：\n${String(id)}\n点下方按钮进入它的话题。`,
      undefined,
      keyboard,
      undefined,
      overview,
    )
  }

  /** /newproject: add a directory to the workspace registry (DSH 0.2). */
  private async createWorkspaceFromText(ref: ChatRef, raw: string): Promise<void> {
    const text = raw.trim()
    if (!text) {
      await this.say(ref, MSG.NEWPROJECT_USAGE)
      return
    }
    const sep = text.indexOf(' | ')
    const pathPart = (sep >= 0 ? text.slice(0, sep) : text).trim()
    const titlePart = sep >= 0 ? text.slice(sep + 3).trim() : ''
    if (!pathPart) {
      await this.say(ref, MSG.NEWPROJECT_USAGE)
      return
    }
    // M3：先做路径语法与目录存在性预检（/newproject 参数与 pendingProject 文本输入
    // 都经此函数，故两处共用同一校验）；宿主 workspaceRegistry 仍是最终把关。
    const syntax = validateWorkspacePathSyntax(pathPart)
    if (!syntax.ok) {
      await this.say(ref, MSG.NEWPROJECT_INVALID(syntax.detail))
      return
    }
    const dir = checkWorkspaceDir(pathPart)
    if (!dir.ok) {
      await this.say(ref, MSG.NEWPROJECT_INVALID(dir.detail))
      return
    }
    const registry = hostService<WorkspaceRegistryHost>(this.deps.ctx, 'workspaceRegistry')
    if (typeof registry?.create !== 'function') {
      await this.say(
        ref,
        MSG.NEWPROJECT_FAILED('宿主无法创建工作区（没有 workspaceRegistry）'),
      )
      return
    }
    try {
      const created = await registry.create.call(registry, pathPart, titlePart || undefined)
      this.deps.pickers.deletePicker(ref)
      await this.say(
        ref,
        MSG.NEWPROJECT_CREATED(created?.title ?? titlePart ?? pathPart, created?.path ?? pathPart),
      )
    } catch (err) {
      await this.say(ref, MSG.NEWPROJECT_FAILED(this.deps.redact(err)))
    }
  }

  /** /archive: move the bound session to the archive and unbind the chat. */
  private async archiveBound(ref: ChatRef): Promise<void> {
    const binding = this.deps.bindings.get(convKey(ref.chatId, ref.threadId))
    if (!binding) {
      await this.say(ref, MSG.ARCHIVE_NONE)
      return
    }
    await this.archiveSessionById(ref, binding.sessionId, binding.label)
  }

  /**
   * Archive one session through the host registry. `stopActivity` is requested
   * so a running session is stopped instead of being refused: an archived
   * session must not keep burning tokens.
   */
  private async archiveSessionById(
    ref: ChatRef,
    sessionId: string,
    label?: string,
  ): Promise<boolean> {
    const registry = hostService<WorkspaceRegistryHost>(this.deps.ctx, 'workspaceRegistry')
    const call = registry?.archiveSession
    if (typeof call !== 'function') {
      await this.say(
        ref,
        MSG.ARCHIVE_FAILED('宿主无法归档（没有 workspaceRegistry）'),
      )
      return false
    }
    try {
      await call.call(registry, sessionId, { stopActivity: true })
    } catch (err) {
      await this.say(ref, MSG.ARCHIVE_FAILED(this.deps.redact(err)))
      return false
    }
    const binding = this.deps.bindings.get(convKey(ref.chatId, ref.threadId))
    if (binding?.sessionId === sessionId) {
      this.deps.bindings.delete(convKey(ref.chatId, ref.threadId))
      this.deps.questions.dropForChat(ref)
      this.deps.saveBindings()
      // D12：该会话若有话题——话题改名「📁 已归档 · title」+ 移除 bySession 映射
      // + 刷新状态板（best-effort，异步；不阻塞归档回执）。
      void this.deps.topics.onSessionArchived(sessionId)
    }
    await this.say(ref, MSG.ARCHIVE_DONE(label ?? sessionId))
    return true
  }

  /** /notify: what this chat receives, and about which sessions. */
  private async handleNotifyCommand(ref: ChatRef, arg?: string): Promise<void> {
    // notifyPrefs/notifyScope 是 chat 级偏好（D7）：键保持 String(chatId)。
    const current = this.deps.notificationMode(ref.chatId)
    const wanted = (arg ?? '').trim().toLowerCase()
    if (wanted === 'every' || wanted === 'all-sessions' || wanted === 'watch') {
      this.deps.notifyScope.set(String(ref.chatId), 'every')
      if (this.deps.notificationMode(ref.chatId) === 'off') this.deps.notifyPrefs.set(String(ref.chatId), 'all')
      this.deps.saveBindings()
      await this.say(ref, '通知：我会跟踪所有会话（包括从电脑端启动的）。')
      return
    }
    if (wanted === 'bound' || wanted === 'session') {
      this.deps.notifyScope.set(String(ref.chatId), 'bound')
      this.deps.saveBindings()
      await this.say(ref, '通知：只跟踪已绑定的会话。')
      return
    }
    if (wanted === 'on' || wanted === 'all') {
      this.deps.notifyPrefs.set(String(ref.chatId), 'all')
      this.deps.saveBindings()
      await this.say(ref, MSG.NOTIFY_SET('all'))
      return
    }
    if (wanted === 'errors' || wanted === 'error') {
      this.deps.notifyPrefs.set(String(ref.chatId), 'errors')
      this.deps.saveBindings()
      await this.say(ref, MSG.NOTIFY_SET('errors'))
      return
    }
    if (wanted === 'off' || wanted === 'none') {
      this.deps.notifyPrefs.set(String(ref.chatId), 'off')
      this.deps.saveBindings()
      await this.say(ref, MSG.NOTIFY_SET('off'))
      return
    }
    const scope = this.deps.notice.notifyScopeFor(ref.chatId) === 'every' ? '所有会话' : '仅已绑定会话'
    await this.say(ref, `${MSG.NOTIFY_STATE(current)}\n范围：${scope}。\n切换：/notify every | bound`)
  }

  /** `/reasoning [on|off]` — remember whether reasoning is mirrored into this chat. */
  private async handleReasoningCommand(ref: ChatRef, arg: string | undefined): Promise<void> {
    // reasoningPrefs 是 chat 级偏好（D7）：键保持 String(chatId)。
    const key = String(ref.chatId)
    switch (arg) {
      case 'on':
      case 'yes':
      case 'show':
        this.deps.reasoningPrefs.set(key, true)
        this.deps.saveBindings()
        await this.say(ref, MSG.REASONING_SET(true))
        return
      case 'off':
      case 'no':
      case 'hide':
        this.deps.reasoningPrefs.set(key, false)
        this.deps.saveBindings()
        await this.say(ref, MSG.REASONING_SET(false))
        return
      case 'auto':
      case 'default':
      case 'reset':
        this.deps.reasoningPrefs.delete(key)
        this.deps.saveBindings()
        await this.say(ref, MSG.REASONING_STATE(true))
        return
      case undefined:
        await this.say(ref, MSG.REASONING_STATE(this.deps.showReasoning(ref.chatId)))
        return
      default:
        await this.say(ref, MSG.REASONING_USAGE)
    }
  }

  /** Restore one session from the archive (host registry, DSH 0.2). */
  private async unarchiveSessionById(ref: ChatRef, sessionId: string, label?: string): Promise<boolean> {
    const registry = hostService<WorkspaceRegistryHost>(this.deps.ctx, 'workspaceRegistry')
    const call = registry?.unarchiveSession
    if (typeof call !== 'function') {
      await this.say(ref, '宿主无法从归档中恢复会话（没有 workspaceRegistry）。')
      return false
    }
    try {
      await call.call(registry, sessionId)
    } catch (err) {
      await this.say(ref, `从归档恢复失败：${this.deps.redact(err)}`)
      return false
    }
    this.deps.sessionOps.invalidateCatalog()
    await this.say(ref, `↩ 会话已从归档恢复：${label ?? `…${sessionId.slice(-8)}`}`)
    return true
  }
}
