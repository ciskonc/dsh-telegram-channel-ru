// randomUUID 已随 issueNoticeNonce 迁至 notice-actions.ts（Track R 阶段 3）。
// statSync / posix / win32 已随路径校验纯函数迁至 workspace-path.ts（Track R 阶段 3）。
// Buffer / Agent / createUserMessage / SessionId / isAuthorized / resolveApiProxy /
// SessionRow 已随命令处理迁至 update-router.ts（Track R 阶段 3）。
import type { Context } from '@deepseek-ai/cordis'
import type { TelegramUserEntry } from './config.js'
import { DEFAULT_PUSH_MODE, type PushMode } from './config.js'
import { type ApprovalRequest, type UserQuestionRequest } from './host-api.js'
import { boundedSet, CACHE_LIMIT } from './bounded.js'
import {
  isPersonFresh,
  loadBindingsFile,
  prunePeople,
  resolveBindingsPath,
  saveBindingsFile,
  type Binding,
  type BindingsState,
  type KnownPerson,
  type StoreLog,
  type TopicsState,
} from './bindings-store.js'
import { DeliveryLayer, redactToken } from './render.js'
import { PollLoopRunner } from './polling.js'
import { ActivityCardBoard } from './activity-card.js'
import { MediaHandler } from './media.js'
import { PickersBoard } from './pickers.js'
import { GlobalModelBoard } from './global-model.js'
import { HistoryPages } from './history-page.js'
import { EventMirror } from './event-mirror.js'
import { NoticeActions } from './notice-actions.js'
import { QuestionsBoard } from './questions.js'
import { ApprovalsBoard } from './approvals.js'
import { SessionOps } from './session-ops.js'
import { TypingHeartbeats } from './heartbeat.js'
import { UpdateRouter } from './update-router.js'
import { TopicsWorkbench } from './topics.js'
import { isArchived } from './catalog.js'
// PEOPLE_TTL_MS / PEOPLE_MAX / KnownPerson 已迁至 bindings-store.ts（Track R 阶段 1）；
// 此处 re-export 保持 tests/bindings-store.test.ts 等既有导入路径（from '../src/bridge.ts'）不变。
export { PEOPLE_MAX, PEOPLE_TTL_MS } from './bindings-store.js'
export type { KnownPerson } from './bindings-store.js'
// CACHE_LIMIT / boundedSet 已迁至 bounded.ts（Track R 阶段 2）；此处 re-export
// 保持公共导出键集合不变（index.ts `export * from './bridge.js'`）。
export { CACHE_LIMIT } from './bounded.js'
// MAX_TEXT_FILE_BYTES / MAX_MEDIA_BYTES / MEDIA_GROUP_LIMIT 已迁至 media.ts
// （Track R 阶段 2）；此处 re-export 保持公共导出键集合不变。
export { MAX_TEXT_FILE_BYTES, MAX_MEDIA_BYTES, MEDIA_GROUP_LIMIT } from './media.js'
// validateWorkspacePathSyntax / checkWorkspaceDir / WorkspacePathCheck 已迁至
// workspace-path.ts（Track R 阶段 3）；createWorkspaceFromText 迁至 update-router 后
// bridge 不再 import 使用，仅 re-export 保持公共导出键集合不变。
export { validateWorkspacePathSyntax, checkWorkspaceDir } from './workspace-path.js'
export type { WorkspacePathCheck } from './workspace-path.js'
import {
  TelegramClient,
  type InlineKeyboardMarkup,
  type TelegramClientLike,
  type TelegramUpdate,
} from './client.js'
import { convKey, targetOf, type ChatRef } from './topic-key.js'
// MSG / 回调前缀常量 / parseCommand / formatLastTurn / loadLastTurn / describeAgent /
// displayLabel / loadSessionModels / formatStatusText / StatusInfo 已随命令处理迁至
// update-router.ts（Track R 阶段 3）；bridge 不再使用。
// splitRichMarkdown 已随 deliver 迁至 render.ts（Track R 阶段 3：DeliveryLayer.deliverRich）。

export interface TelegramBridgeOptions {
  token: string
  allowedUserIds: number[]
  allowAllUsers: boolean
  /** GUI-managed allowlist; `allowedUserIds` already carries the effective ids. */
  users?: TelegramUserEntry[]
  client?: TelegramClientLike
  sleep?: (ms: number) => Promise<void>
  maxMessageLength?: number
  pollingTimeoutSec?: number
  rendering?: 'rich' | 'html'
  /** Bot API base URL (Cloudflare proxy or the official endpoint). */
  baseUrl?: string
  /** How much of the agent's work the card shows. */
  pushMode?: PushMode
  /**
   * Private-chat topics mode (Bot API 10.5). Stage 1 only stores it; the
   * topic runtime (activation, boards, migration) lands in a later stage.
   */
  topicsMode?: boolean
  /**
   * 私聊话题运行时是否激活（D2）。阶段 2 默认 false——入站 thread 一律归一为
   * undefined，行为与旧版逐字一致；阶段 3 激活成功后置 true。测试可经此构造
   * 项直接置 true 模拟话题路由（生产路径不传，由激活逻辑决定）。
   */
  topicsActive?: boolean
  /**
   * How long a finished session must stay idle before the bot announces it.
   * Tests set this to 0; production uses the default.
   */
  completionNoticeDelayMs?: number
  /** `getUpdates` offset carried over from the previous bridge instance. */
  offset?: number
  /**
   * Upper bound (ms) on how long stop() waits for the polling loop before
   * giving up and continuing the shutdown. A test seam — not a Config field.
   */
  stopTimeoutMs?: number
}

// KnownPerson 已迁至 bindings-store.ts（文件顶部 re-export，公共导出路径不变）。

/** Bot identity reported by `getMe`, cached for the Web settings page. */
export interface BotIdentity {
  id: number
  username?: string
  name?: string
}

// Binding 已迁至 bindings-store.ts（bridge 改为 import 使用）。

// PickerState 接口已迁至 pickers.ts（Track R 阶段 2）；bridge 经 PickersBoard.get
// 读取快照（类型由 PickersBoard 推断，无需显式导入）。

// SessionLike 已迁至 event-mirror.ts（MirroredSession，Track R 阶段 2）。

/** ── Stability & interactivity additions: local types (host seam shapes mirrored structurally) ── */

// QuestionItem 已迁至 host-api.ts（QuestionItem）；TgAnswerHandle / TgPendingAsk
// 已迁至 questions.ts（Track R 阶段 3），TgAnswerHandle 经 import 使用（approval 共用）。

// TgPendingApproval 已迁至 approvals.ts（Track R 阶段 3）。

// UserQuestionRequest / ApprovalRequest / ProjectionRegistryHost / CommandsRuntimeHost
// 已迁至 host-api.ts（Track R 阶段 1：宿主缝隙类型集中），bridge 改为 import 使用。

// CompactCommandKind / translateCompactResult 已迁至 update-router.ts（Track R 阶段 3）。

// WireContentPart 已迁至 host-api.ts（Track R 阶段 1：宿主线格式集中）。

// 媒体常量（IMAGE_MEDIA_TYPES / TEXT_FILE_EXTENSIONS / TEXT_FILE_MIME_EXACT /
// MAX_TEXT_FILE_BYTES / MAX_MEDIA_BYTES / MEDIA_GROUP_WINDOW_MS / MEDIA_GROUP_LIMIT）
// 已迁至 media.ts（Track R 阶段 2）；MAX_TEXT_FILE_BYTES / MAX_MEDIA_BYTES /
// MEDIA_GROUP_LIMIT 经文件顶部 re-export 保持公共导出键集合不变。

// ASK_REMINDER_MS 已迁至 questions.ts（Track R 阶段 3）；此处 re-export 保持
// 公共导出键集合不变（index.ts `export * from './bridge.js'`）。
export { ASK_REMINDER_MS } from './questions.js'

// HOST_CALL_TIMEOUT_MS 已迁至 host-api.ts（Track R 阶段 2：宿主调用超时，media/history-page 共用）。

// picker 回调前缀与 M6 token 工具（WS_CB/SID_CB/BACK_WS_CB/MODEL_CB/EFFORT_CB/
// BACK_MODEL_CB/ARC_CB/NEW_SID_CB/NEW_WS_CB/UNARC_CB/ARCLIST_CB/BACK_SESS_CB/
// MAX_BUTTONS/newPickerToken/parseTokenCallback/parseIndexPayload/TokenCallback）
// 已迁至 pickers.ts（Track R 阶段 2）；bridge 的 handleCallback 经 import 使用。

// HIST_CB / HIST_TOOLS_CB 已迁至 history-page.ts（Track R 阶段 2），经 import 使用。

// SUBAGENT_TOOLS 已迁至 event-mirror.ts（Track R 阶段 2：子代理 bookkeeping 不上手机）。

// SUBAGENT_CACHE_LIMIT 已迁至 session-ops.ts（Track R 阶段 3）。

/**
 * How long a finished session must stay idle before the bot announces it.
 * Turns that follow within this window are merged into one announcement.
 */
const COMPLETION_NOTICE_DELAY_MS = 60_000

// NOTICE_ACTIONS_TTL_MS / NOTICE_ACTIONS_MAX 已迁至 notice-actions.ts（Track R 阶段 3）。

// CACHE_LIMIT / boundedSet 已迁至 bounded.ts（Track R 阶段 2）；CACHE_LIMIT 经
// 文件顶部 re-export 保持公共导出键集合不变。

// MEDIA_GROUP_LIMIT 已迁至 media.ts（Track R 阶段 2），经文件顶部 re-export。

// PEOPLE_TTL_MS / PEOPLE_MAX / bindingsSaveSeq 已迁至 bindings-store.ts（文件顶部 re-export）。

// lastContextKeyboard 已随 bindSession 迁至 update-router.ts（Track R 阶段 3）。

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

// contentToText / reasoningToText 已迁至 content.ts（Track R 阶段 2：宿主消息
// 内容解析纯函数，event-mirror / history-page 共用）。

// isRichUnsupportedError 已迁至 render.ts（Track R 阶段 3：随 deliver 迁入 DeliveryLayer.deliverRich）。

// isNoQuestionAnswererError 已迁至 questions.ts（Track R 阶段 3：仅提问镜像使用）。

// ActivityCard 接口 / ACTIVITY_EDIT_INTERVAL_MS / ACTIVITY_MAX_BLOCKS /
// formatElapsed 已迁至 activity-card.ts（Track R 阶段 2：活动卡编排）。

export class TelegramBridge {
  private readonly ctx: Context
  private readonly token: string
  private readonly allowedUserIds: number[]
  private readonly allowAllUsers: boolean
  /** Normalized GUI-managed allowlist (may be empty on legacy configs). */
  private readonly users: TelegramUserEntry[]
  private readonly client: TelegramClientLike
  private readonly sleep: (ms: number) => Promise<void>
  private readonly maxMessageLength: number
  /** Global rendering mode: follows config; flipped to 'html' permanently when the
   *  Rich Message API itself is unavailable (a server-wide fact, not per-chat). */
  private renderingMode: 'rich' | 'html'
  /** Per-chat rendering override (persisted): rich messages need a recent Telegram
   *  client — old ones (e.g. 10.x) cannot render them and show “unsupported”. */
  private readonly renderPrefs = new Map<string, 'rich' | 'html'>()
  /** chatId → присылать рассуждения спойлером (по умолчанию да; persisted). */
  private readonly reasoningPrefs = new Map<string, boolean>()
  /** chatId → показывать вызовы инструментов в /history (по умолчанию да; persisted). */
  private readonly historyToolPrefs = new Map<string, boolean>()

  private readonly bindings = new Map<string, Binding>()
  /** 选择器（Track R 阶段 2）：pickers/pendingModels/titleCache 所有权与选择器发送已迁至 PickersBoard。 */
  private readonly pickers: PickersBoard
  /** 部署全局默认模型工作台（/model_global，v3 §4.8）：gmd:/geff:/gmb/gok:/gx: 状态机。 */
  private readonly globalModels: GlobalModelBoard
  /**
   * convKey → ждём путь нового проекта следующим сообщением（阶段 2 话题化：
   * /newproject 等待路径按当前对话 convKey，主线程为 `chatId:0`）。
   */
  private readonly pendingProject = new Set<string>()
  /**
   * 私聊话题状态（阶段 2 引入，随 bindings 文件 `topics` 键持久化）。阶段 2
   * 只读写；阶段 3 的话题运行时（激活/总览板/迁移）才使用。
   */
  private topics?: TopicsState
  /**
   * 私聊话题运行时是否激活（D2）。默认 false；阶段 3 由 topics.activate() 成功
   * 置 true、回滚/降级置 false。false 时入站 thread 归一为 undefined、出站强制
   * 不带 thread（normalizeRef）。可变：经 TopicsWorkbench 的 setActive 回调写入。
   */
  private topicsActive: boolean
  /**
   * 私聊话题工作台（阶段 3）：激活/总览话题/状态板/D8 迁移/改名节流/tb: 回调。
   * 编排器不 import bridge（注入回调）；公开供 UpdateRouter 分发 tb: 与测试访问。
   */
  readonly topicsRuntime: TopicsWorkbench
  /** topics 懒激活重试标记：首个私聊更新触发一次（start 时 chatId 未知的情形）。 */
  private topicsActivateTried = false
  /** chatId → какие события присылать: всё, только ошибки или ничего. */
  private readonly notifyPrefs = new Map<string, 'all' | 'errors' | 'off'>()
  /** chatId → за какими сессиями следить: только за привязанной или за всеми. */
  private readonly notifyScope = new Map<string, 'bound' | 'every'>()
  // noticeActions（H4 nonce 表）已迁至 NoticeActions（Track R 阶段 3）。
  /** Чаты, которые вообще писали боту: им можно присылать уведомления. */
  private readonly knownChats = new Set<number>()
  /** People seen in updates: filled for the Web settings page (names, usernames). */
  private readonly people = new Map<number, KnownPerson>()
  /** Bot identity from `getMe`; refreshed on start and on demand. */
  private botInfo?: BotIdentity
  /** Why `getMe` failed (bad token, offline) — surfaced in the Web settings. */
  private botError?: string
  /** When `botInfo`/`botError` was last written (ms). */
  private botCheckedAt = 0
  /** id → ms of a failed `getChat`, so a settings page refresh cannot hammer the API. */
  private readonly chatLookupFailed = new Map<number, number>()
  // lastCatalog / subagentSessions / probedOrigins 已迁至 SessionOps（Track R 阶段 3）。
  /** 会话操作（Track R 阶段 3）：agent/目录辅助与 lastCatalog/subagentSessions/probedOrigins 状态已迁至 SessionOps。 */
  private readonly sessionOps: SessionOps
  // completionNotices（完成通知调度）已迁至 NoticeActions（Track R 阶段 3）。
  /** 通知动作（Track R 阶段 3）：nonce 表、完成通知调度、生命周期目标已迁至 NoticeActions。 */
  private readonly notice: NoticeActions
  /** 活动卡编排（Track R 阶段 2）：activityCards Map 所有权与三模式发送编排已迁至 ActivityCardBoard。 */
  private readonly activity: ActivityCardBoard
  // chunkShapes 已迁至 EventMirror（Track R 阶段 2：事件镜像内部状态）。
  /** How progress and the final answer reach the chat. */
  private readonly pushMode: PushMode
  /** Private-chat topics mode (Bot API 10.5). Stage 1: stored, not yet used —
   *  the topic runtime (setMySettings/boards/migration) lands in a later stage. */
  private readonly topicsMode: boolean
  /** Turn counters per session, used to tell "finished" from "kept working". */
  private readonly turnCounters = new Map<string, { ends: number; starts: number }>()
  /** Idle window before a finished session is announced. */
  private readonly completionNoticeDelayMs: number
  // reasoningBuffers 已迁至 EventMirror（Track R 阶段 2：推理缓冲内部状态）。
  /** 历史页（Track R 阶段 2）：historyCursors 所有权、M6 token 与历史页发送已迁至 HistoryPages。 */
  private readonly history: HistoryPages
  /** 事件镜像（Track R 阶段 2）：onSessionEvent 归一化与生命周期/工具/推理镜像已迁至 EventMirror；turnCounters/busySessions/lastTodos 显式注入。 */
  private readonly eventMirror: EventMirror
  // pendingModels 已迁至 PickersBoard（Track R 阶段 2）。
  private polling = false
  /** M1: flipped by stop(); entries guarded by this stop side effects and disk writes. */
  private stopped = false
  /** Memoized stop sequence — repeated or concurrent stop() calls share it. */
  private stopPromise: Promise<void> | undefined
  /** Bounded wait for the poll loop in stop(); a test seam, not a Config field. */
  private readonly stopTimeoutMs: number
  private offset: number | undefined
  private pollPromise: Promise<void> | undefined
  private pollAbort: AbortController | undefined
  /** 轮询循环运行器（Track R 阶段 1）：pollLoop/interruptibleDelay/Sleep 已迁至 polling.ts。 */
  private readonly pollRunner: PollLoopRunner
  private disposeSessionListener: (() => void) | undefined
  private disposeQuestionHook: (() => void) | undefined

  // ── Stability & interactivity additions ──
  /** sessionIds mid-turn (busy feedback, /stop state) */
  private readonly busySessions = new Set<string>()
  /** typing 心跳（Track R 阶段 3）：heartbeats Map 所有权与 start/stop/stopAll 已迁至 TypingHeartbeats。 */
  private readonly heartbeats: TypingHeartbeats
  /** 发送层收敛（Track R 阶段 1）：noticeQueue 等发送状态已迁入 DeliveryLayer。 */
  private readonly delivery: DeliveryLayer
  /** 提问镜像（Track R 阶段 3）：pendingAsks 所有权、双路径竞速与 H4 广播收敛已迁至 QuestionsBoard。 */
  private readonly questions: QuestionsBoard
  /** 审批镜像（Track R 阶段 3）：pendingApprovalsTG 所有权与双路径竞速已迁至 ApprovalsBoard。 */
  private readonly approvals: ApprovalsBoard
  /** 更新路由（Track R 阶段 3）：processUpdate/handleCallback 分发与命令处理已迁至 UpdateRouter。 */
  private readonly router: UpdateRouter
  private disposeApprovalHook: (() => void) | undefined
  // thinkingSessions / callNames 已迁至 EventMirror（Track R 阶段 2：事件镜像内部状态）。
  /** sessionId → latest todo snapshot (/mission) */
  private readonly lastTodos = new Map<string, Array<{ content?: string; status?: string }>>()
  /** sessionId → in-flight manual compaction (dedup /compact) */
  private readonly compacting = new Set<string>()
  /** sessionId → compaction abort controller (cancelled on bridge stop) */
  private readonly compactAborts = new Map<string, AbortController>()
  /** 媒体处理（Track R 阶段 2）：mediaGroups 状态与下载/投递逻辑已迁至 MediaHandler。 */
  private readonly media: MediaHandler
  /** sessionId → last text prompt sent from Telegram (for /retry and the 🔁 button). */
  private readonly lastPromptBySession = new Map<string, string>()

  constructor(ctx: Context, options: TelegramBridgeOptions) {
    this.ctx = ctx
    this.token = options.token
    this.allowedUserIds = options.allowedUserIds
    this.allowAllUsers = options.allowAllUsers
    this.users = options.users ?? []
    this.client = options.client ?? new TelegramClient(options.token, {
      pollingTimeoutSec: options.pollingTimeoutSec ?? 30,
      baseUrl: options.baseUrl,
    })
    this.sleep = options.sleep ?? defaultSleep
    this.maxMessageLength = options.maxMessageLength ?? 4096
    // A live config reload rebuilds the bridge; reusing the last confirmed
    // offset keeps Telegram from redelivering the updates it already answered.
    this.offset = options.offset
    // Compat-first default: only an explicit `rendering: 'rich'` opts into rich
    // messages, because old Telegram clients (10.x) cannot render them at all.
    this.renderingMode = options.rendering === 'rich' ? 'rich' : 'html'
    this.completionNoticeDelayMs = options.completionNoticeDelayMs ?? COMPLETION_NOTICE_DELAY_MS
    this.pushMode = options.pushMode ?? DEFAULT_PUSH_MODE
    // Only an explicit `true` opts in (D1); the topic runtime lands in a later stage.
    this.topicsMode = options.topicsMode === true
    // 阶段 2：topicsActive 仅由构造项决定（测试缝隙）；阶段 3 由激活逻辑置位。
    this.topicsActive = options.topicsActive === true
    // 私聊话题工作台（阶段 3）：注入式编排（不 import bridge）。turn 钩子在
    // start() 的 session/event 监听里接入；激活/回退由 start() 按 topicsMode 触发。
    this.topicsRuntime = new TopicsWorkbench({
      client: this.client,
      chatId: () => this.resolveTopicsChatId(),
      getTopics: () => this.topics,
      setTopics: (topics) => { this.topics = topics },
      bindings: this.bindings,
      persist: () => this.saveBindings(),
      setActive: (active) => { this.topicsActive = active },
      sessionTitle: (sessionId) => this.sessionOps.sessionLabel(sessionId),
      sessionOptions: (mapped, max) => this.topicSessionOptions(mapped, max),
      warn: (message) => { this.ctx.logger.warn(message) },
      redact: (value) => this.redact(value),
    })
    // Bounded stop wait (M1/M2); a test seam, not a Config field.
    this.stopTimeoutMs = options.stopTimeoutMs ?? 5000
    // 会话操作收敛（Track R 阶段 3）：agent/目录辅助与 lastCatalog/subagentSessions/
    // probedOrigins 状态迁入 SessionOps；bindings 以 bridge 拥有的引用注入，redact
    // 经回调注入。pickers/media/questions/approvals/event-mirror/notice 的注入回调
    // 与命令处理经此访问。行为不变。
    this.sessionOps = new SessionOps({
      ctx: this.ctx,
      bindings: this.bindings,
      redact: (value) => this.redact(value),
    })
    // 发送层收敛（Track R 阶段 1）：client / sleep / 长度上限 / 脱敏 / logger 注入 DeliveryLayer。
    // Track R 阶段 3：bridge.deliver 迁入 DeliveryLayer.deliverRich，渲染模式缝隙
    // （modeFor/renderPrefs/saveBindings/setRenderingMode）随迁注入。
    this.delivery = new DeliveryLayer({
      client: this.client,
      sleep: this.sleep,
      maxMessageLength: this.maxMessageLength,
      redact: (value) => this.redact(value),
      logger: this.ctx.logger,
      modeFor: (chatId) => this.modeFor(chatId),
      renderPrefs: this.renderPrefs,
      saveBindings: () => this.saveBindings(),
      setRenderingMode: (mode) => { this.renderingMode = mode },
    })
    // typing 心跳收敛（Track R 阶段 3）：heartbeats Map 所有权与 start/stop/stopAll
    // 迁入 TypingHeartbeats；client 只取 sendChatAction 注入。行为不变。
    this.heartbeats = new TypingHeartbeats({ client: this.client })
    // 活动卡收敛（Track R 阶段 2）：activityCards Map 与 pushMode 三模式发送编排
    // （去抖/消息顺序/去重）迁入 ActivityCardBoard；client / pushMode / logger /
    // redact 显式注入，行为不变。
    this.activity = new ActivityCardBoard({
      client: this.client,
      pushMode: this.pushMode,
      warn: (message) => { this.ctx.logger.warn(message) },
      redact: (value) => this.redact(value),
    })
    // 媒体层收敛（Track R 阶段 2）：mediaGroups 状态、文本/图片文档识别、下载
    // 预检（M2）、相册去抖（B6 上限+timer 清理）与宿主 prompt RPC 投递迁入
    // MediaHandler；绑定读取 / ensureLiveAgent / busy 判定 / enqueueNotice /
    // followupBound 显式注入，行为不变。
    this.media = new MediaHandler({
      client: this.client,
      ctx: this.ctx,
      // 阶段 2 话题化：绑定读写按当前对话 convKey。
      bindingFor: (ref) => this.bindings.get(convKey(ref.chatId, ref.threadId)),
      onBindingStale: (ref) => { this.bindings.delete(convKey(ref.chatId, ref.threadId)) },
      ensureLiveAgent: (sessionId) => this.sessionOps.ensureLiveAgent(sessionId),
      isBusy: (sessionId, agent) => this.busySessions.has(sessionId)
        || Boolean((agent as { phase?: { kind?: string } })?.phase?.kind
          && (agent as { phase?: { kind?: string } })?.phase?.kind !== 'idle'),
      // 延迟回调：handleTextDocument 调用时 router 已装配（pollRunner 的
      // processUpdate 回调同此模式）。Track R 阶段 3：followupBound 迁至 UpdateRouter。
      deliverBoundText: (ref, text) => this.router.followupBound(ref, text),
      enqueueNotice: (ref, text) => this.enqueueNotice(ref.chatId, text, undefined, ref.threadId),
      redact: (value) => this.redact(value),
      logError: (message) => { this.ctx.logger.error(message) },
    })
    // 选择器收敛（Track R 阶段 2）：pickers/pendingModels/titleCache 所有权、M6
    // token 生命周期与六类选择器的按钮构建/发送迁入 PickersBoard；client / ctx /
    // resolveCatalog / bindingFor / ensureLiveAgent / projectLabel 显式注入，
    // 回调的分发与带宿主副作用的动作（绑定/归档/恢复/建会话）仍留在 bridge。
    this.pickers = new PickersBoard({
      client: this.client,
      ctx: this.ctx,
      resolveCatalog: () => this.sessionOps.resolveCatalog(),
      projectLabel: (sessionId, cwd) => this.sessionOps.projectLabel(sessionId, cwd),
      // 阶段 2 话题化：绑定读写按当前对话 convKey。
      bindingFor: (ref) => this.bindings.get(convKey(ref.chatId, ref.threadId)),
      onBindingStale: (ref) => { this.bindings.delete(convKey(ref.chatId, ref.threadId)) },
      ensureLiveAgent: (sessionId) => this.sessionOps.ensureLiveAgent(sessionId),
      warn: (message) => { this.ctx.logger.warn(message) },
      redact: (value) => this.redact(value),
    })
    // 部署全局默认模型工作台（/model_global，v3 §4.8）：allowAllUsers 门禁/TTL/状态机/
    // 部署级串行队列/审计在 board 与 global-default 内；bridge 只注入 client/ctx/门禁/日志。
    this.globalModels = new GlobalModelBoard({
      client: this.client,
      ctx: this.ctx,
      allowAllUsers: this.allowAllUsers,
      warn: (message) => { this.ctx.logger.warn(message) },
      info: (message) => { this.ctx.logger.info(message) },
      redact: (value) => this.redact(value),
    })
    // 历史页收敛（Track R 阶段 2）：historyCursors 所有权、M6 token（B5a hist/ht）
    // 与历史页发送/读取迁入 HistoryPages；H4 入口归属校验经 ownsSession 回调注入，
    // showHistoryTools/showReasoning/sendHtml 显式注入，行为不变。
    this.history = new HistoryPages({
      client: this.client,
      ctx: this.ctx,
      ownsSession: (ref, sessionId) => this.ownsSession(ref, sessionId),
      showHistoryTools: (chatId) => this.showHistoryTools(chatId),
      showReasoning: (chatId) => this.showReasoning(chatId),
      sendHtml: (ref, html) => this.sendHtml(ref.chatId, html, undefined, ref.threadId),
      redact: (value) => this.redact(value),
      warn: (message) => { this.ctx.logger.warn(message) },
    })
    // 通知动作收敛（Track R 阶段 3）：H4 nonce 表、完成通知调度、生命周期目标
    // 计算迁入 NoticeActions；noticeActions/completionNotices 两张表所有权随迁，
    // bindings/knownChats/notifyPrefs/notifyScope/turnCounters/lastPromptBySession
    // 以 bridge 拥有的引用显式注入。行为不变。
    this.notice = new NoticeActions({
      bindings: this.bindings,
      knownChats: this.knownChats,
      notifyPrefs: this.notifyPrefs,
      notifyScope: this.notifyScope,
      turnCounters: this.turnCounters,
      lastPromptBySession: this.lastPromptBySession,
      completionNoticeDelayMs: this.completionNoticeDelayMs,
      isSubagentSession: (sessionId) => this.sessionOps.isSubagentSessionId(sessionId),
      // 阶段 3 / D14：/notify every 观察者的生命周期通知目标 = 总览话题。
      getOverviewThreadId: () => this.topicsRuntime.getOverviewThreadId(),
      enqueueNotice: (ref, text, keyboard) => this.enqueueNotice(ref.chatId, text, keyboard, ref.threadId),
    })
    // 事件镜像收敛（Track R 阶段 2）：onSessionEvent 归一化与生命周期/工具/推理
    // 镜像迁入 EventMirror；reasoningBuffers/thinkingSessions/callNames/chunkShapes
    // 状态随迁；turnCounters/busySessions/lastTodos 以 bridge 拥有的引用显式注入；
    // 通知触发经 NoticeActions 注入（Track R 阶段 3）。行为不变。
    this.eventMirror = new EventMirror({
      pushMode: this.pushMode,
      activity: this.activity,
      turnCounters: this.turnCounters,
      busySessions: this.busySessions,
      lastTodos: this.lastTodos,
      isStopped: () => this.stopped,
      isSubagentSession: (sessionId, session) => this.sessionOps.isSubagentSessionId(sessionId, session),
      // 阶段 2 话题化：出站目标带 Binding.threadId，并经 normalizeRef 归一化
      // （topicsActive=false 时强制不带 thread，D2）。
      targetsFor: (sessionId) => [...this.bindings.values()]
        .filter((b) => b.sessionId === sessionId)
        .map((b) => this.normalizeRef(targetOf(b))),
      lifecycleTargetsFor: (sessionId) => this.notice.lifecycleTargets(sessionId).map((ref) => this.normalizeRef(ref)),
      startTypingHeartbeat: (ref) => this.heartbeats.start(ref),
      stopTypingHeartbeat: (ref) => this.heartbeats.stop(ref),
      showReasoning: (chatId) => this.showReasoning(chatId),
      notificationMode: (chatId) => this.notificationMode(chatId),
      scheduleCompletionNotice: (sessionId, ref, label, startsAtSchedule) => this.notice.scheduleCompletionNotice(sessionId, ref, label, startsAtSchedule),
      turnNoticeKeyboard: (sessionId, kind, ref) => this.notice.turnNoticeKeyboard(sessionId, kind, ref),
      sessionLabelFor: (sessionId) => this.sessionOps.sessionLabelFor(sessionId),
      catalogHasSession: (sessionId) => this.sessionOps.catalogHasSession(sessionId),
      prefetchCatalog: () => this.sessionOps.prefetchCatalog(),
      enqueueNotice: (ref, text, keyboard) => this.enqueueNotice(ref.chatId, text, keyboard, ref.threadId),
      deliver: (ref, markdown) => this.delivery.deliverRich(ref.chatId, markdown, ref.threadId),
      sendHtml: (ref, html) => this.sendHtml(ref.chatId, html, undefined, ref.threadId),
    })
    // 提问镜像收敛（Track R 阶段 3）：ask_user_question 镜像、双路径竞速、
    // pendingAsks 所有权与 H4 广播收敛迁入 QuestionsBoard；isSubagentSessionId /
    // boundChatsFor / notificationMode / sessionLabel / enqueueNotice 经回调注入。
    // 行为不变（abort 监听器生命周期的修复在后续单独 commit）。
    this.questions = new QuestionsBoard({
      client: this.client,
      isSubagentSession: (sessionId, session) => this.sessionOps.isSubagentSessionId(sessionId, session),
      // 阶段 2 话题化：回答面目标带 threadId，经 normalizeRef 归一化（D2）。
      boundChatsFor: (sessionId) => this.sessionOps.boundChatsFor(sessionId).map((ref) => this.normalizeRef(ref)),
      notificationMode: (chatId) => this.notificationMode(chatId),
      sessionLabel: (sessionId) => this.sessionOps.sessionLabel(sessionId),
      enqueueNotice: (ref, text) => this.enqueueNotice(ref.chatId, text, undefined, ref.threadId),
      warn: (message) => { this.ctx.logger.warn(message) },
      redact: (value) => this.redact(value),
    })
    // 审批镜像收敛（Track R 阶段 3）：工具审批镜像、双路径竞速与 pendingApprovalsTG
    // 所有权迁入 ApprovalsBoard；bindings 以 bridge 拥有的引用注入（targets 计算）。
    // 行为不变（abort 监听器生命周期的修复在后续单独 commit）。
    this.approvals = new ApprovalsBoard({
      client: this.client,
      // 阶段 2 话题化：审批目标由绑定派生（带 threadId），经 normalizeRef 归一化
      // （D2）；approvals 不再直接持有 bindings Map。
      targetsFor: (sessionId) => [...this.bindings.values()]
        .filter((b) => b.sessionId === sessionId)
        .map((b) => this.normalizeRef(targetOf(b))),
      enqueueNotice: (ref, text) => this.enqueueNotice(ref.chatId, text, undefined, ref.threadId),
      warn: (message) => { this.ctx.logger.warn(message) },
      redact: (value) => this.redact(value),
    })
    // 更新路由收敛（Track R 阶段 3）：processUpdate/handleCallback 分发与命令处理
    // 迁入 UpdateRouter；H5 私聊检查与 M10 鉴权保留在路由入口；状态以 bridge 拥有的
    // 引用注入，方法经回调注入。行为不变。
    this.router = new UpdateRouter({
      client: this.client,
      ctx: this.ctx,
      allowAllUsers: this.allowAllUsers,
      allowedUserIds: this.allowedUserIds,
      bindings: this.bindings,
      pendingProject: this.pendingProject,
      busySessions: this.busySessions,
      lastPromptBySession: this.lastPromptBySession,
      compacting: this.compacting,
      compactAborts: this.compactAborts,
      lastTodos: this.lastTodos,
      notifyPrefs: this.notifyPrefs,
      notifyScope: this.notifyScope,
      renderPrefs: this.renderPrefs,
      reasoningPrefs: this.reasoningPrefs,
      historyToolPrefs: this.historyToolPrefs,
      pickers: this.pickers,
      questions: this.questions,
      approvals: this.approvals,
      history: this.history,
      media: this.media,
      notice: this.notice,
      sessionOps: this.sessionOps,
      isStopped: () => this.stopped,
      topicsActive: () => this.topicsActive,
      topics: this.topicsRuntime,
      globalModels: this.globalModels,
      rememberChat: (chatId) => this.rememberChat(chatId),
      rememberPerson: (from) => this.rememberPerson(from),
      saveBindings: () => this.saveBindings(),
      enqueueNotice: (ref, text, keyboard) => this.enqueueNotice(ref.chatId, text, keyboard, ref.threadId),
      deliver: (ref, markdown) => this.delivery.deliverRich(ref.chatId, markdown, ref.threadId),
      redact: (value) => this.redact(value),
      notificationMode: (chatId) => this.notificationMode(chatId),
      showReasoning: (chatId) => this.showReasoning(chatId),
      showHistoryTools: (chatId) => this.showHistoryTools(chatId),
      modeFor: (chatId) => this.modeFor(chatId),
      getRenderingMode: () => this.renderingMode,
      setRenderingMode: (mode) => { this.renderingMode = mode },
      ownsSession: (ref, sessionId) => this.ownsSession(ref, sessionId),
    })
    // 轮询循环收敛（Track R 阶段 1）：offset/polling/processUpdate/日志/sleep 注入 PollLoopRunner。
    // offset 所有权显式化——runner 经 getOffset/setOffset 回调读写 this.offset，
    // currentOffset 交接语义、H2 毒丸与 B2 stopped/超时行为由这些回调原样保留。
    this.pollRunner = new PollLoopRunner({
      client: this.client,
      getOffset: () => this.offset,
      setOffset: (offset) => { this.offset = offset },
      shouldRun: () => this.polling,
      processUpdate: (update) => this.processUpdate(update),
      onPoison: (err, update) => {
        this.ctx.logger.error(
          `dsh-telegram-channel: update ${update.update_id} failed: ${this.redact(err)}`,
        )
      },
      onError: (err) => {
        this.ctx.logger.error(this.redact(err))
      },
      sleep: this.sleep,
    })
  }

  /** Effective rendering mode for a chat: per-chat override, else the global mode. */
  private modeFor(chatId: number): 'rich' | 'html' {
    return this.renderPrefs.get(String(chatId)) ?? this.renderingMode
  }

  start(): void {
    // A (re)start is a fresh lifecycle: clear the stopped flag and the memoized stop.
    this.stopped = false
    this.stopPromise = undefined
    this.disposeSessionListener?.()
    this.disposeSessionListener = this.ctx.on('session/event', (session, event) => {
      void this.eventMirror.handle(session, event).catch((err) => {
        this.ctx.logger.error(this.redact(err))
      })
      // 阶段 3 话题钩子（D9）：turn 状态 → 话题改名（节流）+ 状态板刷新。
      // 与 eventMirror 并行、互不依赖；topics 未激活时钩子内部直接返回。
      const turnSessionId = String(session.id)
      if (event.type === 'turn/start') {
        this.topicsRuntime.onTurnStart(turnSessionId)
      } else if (event.type === 'turn/end') {
        const reason = (event as { data?: { reason?: { kind?: string } } }).data?.reason
        this.topicsRuntime.onTurnEnd(turnSessionId, String(reason?.kind ?? ''))
      }
    })
    // Restore persisted bindings (survive hot reload / restart) and install
    // the TG answering hooks (ask_user dual-path + approval dual-path).
    this.loadBindings()
    // 阶段 3 话题模式激活/回退（D2）：topicsMode=true → activate（异步，失败不
    // 抛、只 warn，降级 legacy）；topicsMode=false 且曾开启过（topics.enabled）→
    // deactivate 一次并清 enabled。stop 时**不** deactivate（重启不应关话题）。
    if (this.topicsMode) {
      void this.topicsRuntime.activate().catch((err) => {
        this.ctx.logger.warn(`dsh-telegram-channel: topics activate failed: ${this.redact(err)}`)
      })
    } else if (this.topics?.enabled === true) {
      void this.topicsRuntime.deactivate().catch((err) => {
        this.ctx.logger.warn(`dsh-telegram-channel: topics deactivate failed: ${this.redact(err)}`)
      })
    }
    // Bot identity (`getMe`) feeds the Web settings page's status line; it is
    // cached and refreshed on demand, so a slow Telegram call never delays the
    // first poll.
    void this.refreshBotInfo()
    this.disposeQuestionHook?.()
    this.disposeQuestionHook = (this.ctx as unknown as {
      on: (
        event: string,
        handler: (request: UserQuestionRequest, next: () => Promise<unknown>) => Promise<unknown>,
      ) => () => void
    }).on('user-questions/request', (request, next) => this.questions.handleRequest(request, next))
    this.disposeApprovalHook?.()
    this.disposeApprovalHook = (this.ctx as unknown as {
      on: (event: string, handler: (req: ApprovalRequest, next: () => Promise<string>) => Promise<string>) => () => void
    }).on('approval/request', (req, next) => this.approvals.handleRequest(req, next))
    void this.client.setMyCommands([
      { command: 'start', description: '欢迎与使用说明' },
      { command: 'sessions', description: '按工作区列出会话并绑定' },
      { command: 'last', description: '上一轮问答（上下文）' },
      { command: 'model', description: '仅切换当前会话的模型（不改全局默认）' },
      { command: 'model_global', description: '设置部署全局默认模型（不改已有会话）' },
      { command: 'status', description: '状态：模型、上下文、统计' },
      { command: 'compact', description: '压缩会话历史（缩短上下文）' },
      { command: 'rich', description: '渲染：on rich / off HTML（仅本聊天）' },
      { command: 'reasoning', description: '推理过程折叠块：on / off（仅本聊天）' },
      { command: 'unbind', description: '解绑手机（会话继续运行）' },
      { command: 'stop', description: '中断当前任务' },
      { command: 'mission', description: '任务清单与进度' },
      { command: 'new', description: '在本工作区新建对话并绑定' },
      { command: 'newproject', description: '把文件夹添加为项目' },
      { command: 'archive', description: '把会话移入归档' },
      { command: 'archived', description: '归档列表 —— 恢复会话' },
      { command: 'history', description: '会话的历史消息' },
      { command: 'notify', description: '通知：on/errors/off，every/bound' },
      { command: 'cancel', description: '关闭 TG 上的提问/确认' },
      { command: 'board', description: '会话状态板（话题模式：总览话题里的📌会话板）' },
      { command: 'help', description: '帮助' },
    ]).then(() => {
      this.ctx.logger.info('dsh-telegram-channel: bot commands registered')
    }).catch((err) => {
      this.ctx.logger.warn(`dsh-telegram-channel: setMyCommands failed: ${this.redact(err)}`)
    })
    // Bot profile card (what a stranger sees before /start) — empty by default.
    // Optional on purpose: a partial client/mock without these methods must not
    // break start-up (the card is cosmetic).
    const card = this.client as Partial<TelegramClientLike>
    if (typeof card.setMyShortDescription === 'function') {
      void card.setMyShortDescription(
        'DeepSeek Harness 的 Telegram 遥控器：与电脑上是同一个会话',
      ).catch((err) => {
        this.ctx.logger.warn(`dsh-telegram-channel: setMyShortDescription failed: ${this.redact(err)}`)
      })
    }
    if (typeof card.setMyDescription !== 'function') return
    void card.setMyDescription([
      'DeepSeek Harness 的遥控器：手机连接到电脑上正在运行的会话。',
      '一个对话，两端同步 —— Web 与 Telegram 看到的是同一份对话记录。',
      '',
      '点击 /sessions，选择工作区和会话 —— 然后直接发消息即可。',
      '仅白名单用户可访问。',
    ].join('\n')).catch((err) => {
      this.ctx.logger.warn(`dsh-telegram-channel: setMyDescription failed: ${this.redact(err)}`)
    })
    // Names for lifecycle notifications come from the catalog: warm it at boot.
    // At this instant the host services are not registered yet (the plugin
    // mounts first), so warm again shortly after — that pass sees the services
    // and every stored session with its projection.
    this.sessionOps.prefetchCatalog()
    const reWarm = setTimeout(() => this.sessionOps.prefetchCatalog(), 4000)
    if (typeof (reWarm as { unref?: () => void }).unref === 'function') (reWarm as { unref: () => void }).unref()
    if (!this.polling) {
      this.polling = true
      this.pollAbort = new AbortController()
      this.ctx.logger.info('dsh-telegram-channel: long-polling started')
      this.pollPromise = this.pollLoop()
    }
  }

  /**
   * Idempotent and concurrency-safe: repeated or parallel calls share one stop
   * sequence. See runStop() for the M1/M2 ordering.
   */
  async stop(): Promise<void> {
    this.stopPromise ??= this.runStop()
    return this.stopPromise
  }

  /**
   * M1 ordering — first flip the stopped flag and abort the poll, then wait for
   * the poll loop with a bound, and only then clear in-memory state. That way an
   * in-flight processUpdate resuming after stop() is blocked at its saveBindings()
   * entry guard instead of writing a half-cleared state over the persisted file.
   * M2 — the wait is bounded, so a wedged getUpdates can never pin shutdown.
   */
  private async runStop(): Promise<void> {
    // ① Stop polling and mark stopped: later saveBindings() calls and event
    //    callbacks are blocked at their entry guards.
    this.polling = false
    this.stopped = true
    this.pollAbort?.abort()
    this.pollAbort = undefined
    // ② Bounded wait for the poll loop; warn and continue if it stays wedged.
    if (this.pollPromise !== undefined) {
      const pending = this.pollPromise
      this.pollPromise = undefined
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined
      const outcome = await Promise.race([
        pending.catch(() => {}),
        new Promise<'timeout'>((resolve) => {
          timeoutHandle = setTimeout(() => resolve('timeout'), this.stopTimeoutMs)
        }),
      ])
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle)
      if (outcome === 'timeout') {
        this.ctx.logger.warn(
          'dsh-telegram-channel: stop() timed out waiting for the polling loop; continuing shutdown',
        )
      }
    }
    // ③ Now clear in-memory state. The offset field is intentionally kept so
    //    currentOffset stays readable for the successor bridge.
    this.disposeSessionListener?.()
    this.disposeSessionListener = undefined
    // 完成通知 timer 与 H4 nonce 表清理委托 NoticeActions（Track R 阶段 3）。
    this.notice.clearNotices()
    this.disposeQuestionHook?.()
    this.disposeQuestionHook = undefined
    // Never dispose host agents — only clear remote bindings.
    this.bindings.clear()
    this.renderPrefs.clear()
    this.reasoningPrefs.clear()
    this.historyToolPrefs.clear()
    this.pickers.clear()
    // 清全局模型工作台快照与 inflight（模块级部署保存队列不清，在途保存继续到完成）。
    this.globalModels.clear()
    this.heartbeats.stopAll()
    this.busySessions.clear()
    this.delivery.clearNotices()
    this.questions.clear()
    this.approvals.clear()
    // H4 nonce 表清理已并入 this.notice.clearNotices()（Track R 阶段 3）。
    // thinkingSessions / callNames 清理委托 EventMirror（Track R 阶段 2）。
    this.eventMirror.clearEventMirrors()
    this.lastTodos.clear()
    for (const controller of this.compactAborts.values()) controller.abort()
    this.compactAborts.clear()
    this.compacting.clear()
    this.media.clear()
    // 阶段 3：清话题工作台的节流定时器与快照（不关话题——重启不应关话题，D2）。
    this.topicsRuntime.dispose()
    this.disposeApprovalHook?.()
    this.disposeApprovalHook = undefined
  }

  /** Last confirmed `getUpdates` offset — carried into the next bridge instance. */
  get currentOffset(): number | undefined {
    return this.offset
  }

  /** Whether the long-poll loop is running (the Web settings page shows this). */
  get running(): boolean {
    return this.polling
  }

  /**
   * Ask Telegram who this token belongs to and cache the answer.
   * A rejected token is a normal outcome here — it is reported, not thrown, so
   * the settings page can say “Telegram did not accept this token”.
   * @param force - bypass the cache (the settings page's Refresh button).
   */
  async refreshBotInfo(force = false): Promise<void> {
    if (!force && this.botCheckedAt > 0 && Date.now() - this.botCheckedAt < 60_000) return
    this.botCheckedAt = Date.now()
    try {
      const me = await this.client.getMe()
      this.botInfo = {
        id: me.id,
        ...(me.username === undefined ? {} : { username: me.username }),
        ...(me.first_name === undefined ? {} : { name: me.first_name }),
      }
      this.botError = undefined
    } catch (err) {
      this.botInfo = undefined
      this.botError = this.redact(err)
    }
  }

  /** The cached bot identity / error, refreshing once when nothing is cached yet. */
  async selectedBot(): Promise<{ bot?: BotIdentity; error?: string; checkedAt: number }> {
    if (this.botCheckedAt === 0) await this.refreshBotInfo()
    return {
      ...(this.botInfo === undefined ? {} : { bot: this.botInfo }),
      ...(this.botError === undefined ? {} : { error: this.botError }),
      checkedAt: this.botCheckedAt,
    }
  }

  /**
   * Everything the Web settings page shows about the running bot: identity,
   * the allowlist as configured, and the people the bot has actually seen.
   * The token itself never crosses this boundary.
   */
  async describeSettings(): Promise<{
    running: boolean
    tokenSet: boolean
    bot?: BotIdentity
    error?: string
    allowAllUsers: boolean
    users: Array<TelegramUserEntry & { name?: string; username?: string; bound: boolean }>
    people: KnownPerson[]
    bindings: Array<{ chatId: number; sessionId: string; label: string }>
  }> {
    const identity = await this.selectedBot()
    // Name the configured people who never wrote to the bot: `getChat` works
    // for a user the bot has interacted with, and fails harmlessly otherwise.
    const lookup = this.client.getChat?.bind(this.client)
    const unnamed = lookup === undefined
      ? []
      : this.effectiveEntries().filter((user) => {
        const person = this.people.get(user.id)
        if (person?.name !== undefined || person?.username !== undefined) return false
        const failedAt = this.chatLookupFailed.get(user.id)
        return failedAt === undefined || Date.now() - failedAt > 300_000
      })
    for (const user of unnamed.slice(0, 10)) {
      try {
        const chat = await lookup!(user.id)
        this.rememberPerson({
          id: user.id,
          first_name: chat.first_name,
          last_name: chat.last_name,
          username: chat.username,
        })
      } catch {
        // Unknown to Telegram until they start the bot: keep just the number,
        // and do not ask again for a while.
        const failedAt = Date.now()
        // B6：懒清理过期条目（读侧以 300s 窗口判定可否重试；清理后 get 返回
        // undefined 同样可重试，语义一致），再按上限裁剪。
        for (const [id, at] of this.chatLookupFailed) {
          if (failedAt - at > 300_000) this.chatLookupFailed.delete(id)
        }
        boundedSet(this.chatLookupFailed, user.id, failedAt, CACHE_LIMIT)
      }
    }
    return {
      running: this.polling,
      tokenSet: this.token.length > 0,
      ...(identity.bot === undefined ? {} : { bot: identity.bot }),
      ...(identity.error === undefined ? {} : { error: identity.error }),
      allowAllUsers: this.allowAllUsers,
      users: this.effectiveEntries().map((user) => {
        const person = this.people.get(user.id)
        // 阶段 2 话题化：绑定键是 convKey，任意话题绑定都算该用户已绑定。
        const bound = [...this.bindings.values()].some((b) => b.chatId === user.id)
        return {
          ...user,
          ...(person?.name === undefined ? {} : { name: user.name ?? person.name }),
          ...(person?.username === undefined ? {} : { username: person.username }),
          bound,
        }
      }),
      people: [...this.people.values()]
        .filter((person) => this.isPersonFresh(person))
        .sort((a, b) => b.at - a.at)
        .slice(0, 20),
      bindings: [...this.bindings.values()].map((binding) => ({
        chatId: binding.chatId,
        sessionId: binding.sessionId,
        label: binding.label,
      })),
    }
  }

  /**
   * Resolve one person the owner typed: a numeric id or an `@username`.
   * `getChat` is the only Bot API call that finds a user by handle, and it only
   * answers for users the bot has interacted with.
   * @param query - `@name`, `name`, or a numeric Telegram user id.
   */
  async resolvePerson(query: string): Promise<{ id: number; name?: string; username?: string }> {
    const text = query.trim()
    if (text.length === 0) throw new Error('查询为空')
    const lookup = this.client.getChat?.bind(this.client)
    if (lookup === undefined) throw new Error('这个 Telegram 客户端不支持查找用户')
    const chat = await lookup(/^\d+$/.test(text) ? Number(text) : text)
    const id = Number(chat.id)
    if (!Number.isFinite(id) || id <= 0) throw new Error('Telegram 返回了无效的 id')
    const name = [chat.first_name, chat.last_name].filter(Boolean).join(' ').trim()
    this.rememberPerson({
      id,
      first_name: chat.first_name,
      last_name: chat.last_name,
      username: chat.username,
    })
    return {
      id,
      ...(name.length > 0 ? { name } : {}),
      ...(chat.username === undefined ? {} : { username: chat.username }),
    }
  }

  /** Configured people, with the legacy flat list presented as entries of its own. */
  private effectiveEntries(): TelegramUserEntry[] {
    if (this.users.length > 0) return this.users
    return this.allowedUserIds.map((id) => ({ id, enabled: true }))
  }

  /** Record the person behind an update (name and @username for the settings page). */
  private rememberPerson(from: { id?: number; first_name?: string; last_name?: string; username?: string } | undefined): void {
    if (from === undefined || typeof from.id !== 'number') return
    const name = [from.first_name, from.last_name].filter((part) => typeof part === 'string' && part.trim().length > 0).join(' ').trim()
    const previous = this.people.get(from.id)
    const next: KnownPerson = {
      id: from.id,
      at: Date.now(),
      ...(name.length > 0 ? { name } : previous?.name === undefined ? {} : { name: previous.name }),
      ...(typeof from.username === 'string' && from.username.length > 0
        ? { username: from.username }
        : previous?.username === undefined ? {} : { username: previous.username }),
    }
    this.people.set(from.id, next)
    // M5：写入后裁剪（过期 + 超上限），people 不会无界增长。
    this.prunePeople()
    this.saveBindings()
  }

  async processUpdate(update: TelegramUpdate): Promise<void> {
    // 阶段 3 话题懒激活：首次启动可能还没有绑定/knownChats（chatId 未知），
    // start() 的 activate() 会返回 false；这里在首个私聊更新到达时用该 chatId
    // 重试一次（fire-and-forget，不阻塞本更新——本更新走 legacy 路径，后续走
    // 话题路径）。activate 自带并发保护，与 start() 的进行中调用复用同一 promise。
    const chat = update.message?.chat ?? update.callback_query?.message?.chat
    if (
      chat !== undefined
      && chat.type === 'private'
      && this.topicsMode
      && !this.topicsRuntime.isActive()
      && !this.topicsActivateTried
    ) {
      this.topicsActivateTried = true
      void this.topicsRuntime.activate(chat.id).catch((err) => {
        this.ctx.logger.warn(`dsh-telegram-channel: topics activate failed: ${this.redact(err)}`)
      })
    }
    // 分发与命令处理已迁至 UpdateRouter（Track R 阶段 3）；H5 私聊检查与 M10
    // 鉴权保留在路由入口。
    await this.router.route(update)
  }



  // setPicker / invalidatePicker（M6 token 语义）已迁至 PickersBoard
  // （Track R 阶段 2）；bridge 不再直接写 picker 快照。

  // resolveCatalog 已迁至 SessionOps（Track R 阶段 3）。

  /** Chat remembering: any authorized contact may receive notifications. */
  private rememberChat(chatId: number): void {
    // H5: only a positive chat id can be a real private chat; refuse anything
    // else (groups are already dropped upstream — this is belt-and-braces).
    if (!Number.isFinite(chatId) || chatId <= 0) return
    if (this.knownChats.has(chatId)) return
    this.knownChats.add(chatId)
    this.saveBindings()
  }

  // notifyScopeFor 已迁至 NoticeActions（Track R 阶段 3）。

  /**
   * H4: does this conversation actually own (is bound to) this session? The
   * single ownership predicate every notification action is checked against —
   * callback buttons, entry-point guards and the nonce table alike.
   *
   * 阶段 2 话题化：按当前对话 convKey 精确查。D16 回滚折叠：topicsActive=false
   * 且主线程槽位（:0）无绑定时，退回同 chatId 下 threadId 最小的话题绑定（仅
   * 运行时解析，不写回磁盘）——阶段 2 默认无话题绑定，该分支实际不触发；阶段 3
   * 话题绑定存在时为 legacy 按钮/命令提供兼容。
   */
  private ownsSession(ref: ChatRef, sessionId: string): boolean {
    const binding = this.bindings.get(convKey(ref.chatId, ref.threadId))
    if (binding !== undefined) return binding.sessionId === sessionId
    if (!this.topicsActive && ref.threadId === undefined) {
      let fallback: Binding | undefined
      for (const b of this.bindings.values()) {
        if (b.chatId !== ref.chatId || b.threadId === undefined) continue
        if (fallback === undefined || b.threadId < (fallback.threadId ?? Number.MAX_SAFE_INTEGER)) fallback = b
      }
      return fallback?.sessionId === sessionId
    }
    return false
  }

  /**
   * 出站目标归一化（D2）：topicsActive=false 时强制 threadId=undefined——即使
   * Binding 残留 threadId 也不带 message_thread_id（话题未开/已关时避免报错，
   * 退回主线程槽位）。激活后原样返回。所有「从 Binding 派生出站目标」的注入
   * （targetsFor/boundChatsFor/lifecycleTargets）都经此归一化，保证关闭话题时
   * 行为与旧版逐字一致。
   */
  private normalizeRef(ref: ChatRef): ChatRef {
    return this.topicsActive ? ref : { chatId: ref.chatId }
  }

  // cancelCompletionNotice / scheduleCompletionNotice（完成通知调度）已迁至
  // NoticeActions（Track R 阶段 3）。

  // sessionLabelFor/sessionLabel/projectLabel/prefetchCatalog/isSubagentSessionId/
  // boundChatsFor 已迁至 SessionOps（Track R 阶段 3）。

  // 选择器发送（sendWorkspacePicker/sessionButtonText/ensureSessionNames/
  // sendSessionPicker/sendArchivedInWorkspace）已迁至 PickersBoard
  // （Track R 阶段 2）；bridge 经 this.pickers 调用，回调动作（bindSession 等）保留。



  // 模型/推理深度选择器（sendModelPicker/sendEffortPicker/applyModel）已迁至
  // PickersBoard（Track R 阶段 2）；bridge 的 handleCallback 经 this.pickers 调用。

  // liveAgents/findLiveAgent/ensureLiveAgent 已迁至 SessionOps（Track R 阶段 3）。


  // workspaceOf/readRuntimeValues 已迁至 SessionOps（Track R 阶段 3）。

  // serviceOf 已迁至 host-api.ts（Track R 阶段 1：统一宿主服务解析）；调用点改为导入的模块函数。

  // ── /compact：手动压缩当前绑定会话（需会话空闲）──
  //
  // 压缩引擎（compaction-basic）挂载在隔离作用域，插件 ctx 拿不到；但宿主的
  // command-compact 已把 /compact 注册进命令运行时的按 agent 作用层（Web 端
  // 同款通道），因此这里复用它：语义、busy/错误映射、命令生命周期日志与 Web
  // 端 /compact 完全一致，且无需接触引擎内部。







  // 媒体识别与文档/图片处理（isImageDocument/isTextDocument/handleTextDocument/
  // collectMediaParts/downloadImagePart/accumulateMediaGroup/sendImageFollowup）
  // 已迁至 media.ts（Track R 阶段 2）；bridge 经 this.media（MediaHandler）调用。

  private pollLoop(): Promise<void> {
    // 实现已迁至 polling.ts（PollLoopRunner.run）；offset 经 getOffset/setOffset 回调显式交接，
    // H2 毒丸与 B2 stopped/超时行为由 bridge 注入的回调原样保留。
    return this.pollRunner.run(this.pollAbort?.signal)
  }

  // onSessionEvent（事件归一化与生命周期/工具/推理镜像）已迁至 event-mirror.ts
  // 的 EventMirror.handle（Track R 阶段 2）；bridge 经 this.eventMirror 调用，
  // turnCounters/busySessions/lastTodos 显式注入，通知触发经回调注入。

  // ── /rich: per-chat rendering mode (persisted) ──
  //
  // Rich messages (Bot API sendRichMessage) only render on recent Telegram
  // clients; old ones (10.x) show the message as “not supported”. The bot cannot
  // detect the recipient's client version, so the choice is per-chat and manual,
  // remembered forever. HTML mode is the compat default and works everywhere.

  // deliver（rich 优先 + 整体降级）已迁至 render.ts 的 DeliveryLayer.deliverRich
  // （Track R 阶段 3）；bridge 的注入回调与 update-router/event-mirror 均经
  // this.delivery.deliverRich 走同一条降级路径，行为不变。

  // ── Stability & interactivity helpers ──

  // deliverHtml / withRetry 薄代理已删除（Track R 阶段 3）：实现一直在 render.ts
  // DeliveryLayer，bridge.deliver 迁出后 bridge 内再无调用点。

  /**
   * Send a notice; a leading `> ` keeps the quote look via a plain-text `> `
   * prefix. NB: NOT `<blockquote>` HTML — older Telegram clients cannot render
   * the blockquote entity at all and show the whole message as “not supported”.
   * Falls back to plain text when the send fails — a notice is never lost.
   * （实现已迁至 render.ts。）
   */
  private async deliverNotice(chatId: number, text: string, keyboard?: InlineKeyboardMarkup, messageThreadId?: number): Promise<void> {
    await this.delivery.deliverNotice(chatId, text, keyboard, messageThreadId)
  }

  /** Serialized per-chat notice chain — bursts can't race into Telegram 429s.（实现已迁至 render.ts。） */
  private enqueueNotice(chatId: number, text: string, keyboard?: InlineKeyboardMarkup, messageThreadId?: number): Promise<void> {
    return this.delivery.enqueueNotice(chatId, text, keyboard, messageThreadId)
  }

  // startTypingHeartbeat/stopTypingHeartbeat/stopAllHeartbeats 已迁至 heartbeat.ts
  // 的 TypingHeartbeats（Track R 阶段 3）；bridge 经 this.heartbeats 调用，
  // EventMirror 注入与 runStop 清理同此，行为不变。

  // ask_user_question 镜像（onUserQuestionRequest/registerTgAsk/offerAskChat/askKeyboard/
  // formatAskQuestion/settleGuiSide/discardTgAsk/markAskAnswered/refreshAskKeyboard/
  // clearAskKeyboards/armAskReminder/clearAskReminder/maybeResolveAsk/handleAskCallback/
  // handleAskCustomText/handleTgAnswer 与 pendingAsks Map）已迁至 questions.ts 的
  // QuestionsBoard（Track R 阶段 3）；bridge 经 this.questions 调用，行为不变。

  // approval 镜像（onApprovalRequest/handleTgApproval/clearApprovalKeyboard/
  // handleApprovalCallback 与 pendingApprovalsTG Map）已迁至 approvals.ts 的
  // ApprovalsBoard（Track R 阶段 3）；bridge 经 this.approvals 调用，行为不变。

  // ── /stop /mission /new commands ──





  // /find 选择器（handleFindCommand）已迁至 PickersBoard.sendFindResults
  // （Track R 阶段 2）；processUpdate 的 'find' 分支经 this.pickers 调用。







  private notificationMode(chatId: number): 'all' | 'errors' | 'off' {
    const explicit = this.notifyPrefs.get(String(chatId))
    if (explicit !== undefined) return explicit
    // D14：话题模式激活时，未显式设置 /notify 的聊天默认仅错误（完成不另推——
    // 状态由话题名 🟢→🏁 与总览板体现）；未激活时保持旧的默认全推。
    return this.topicsActive ? 'errors' : 'all'
  }

  /** 话题模式激活用的 chatId：topics 状态 → 首个绑定 → 首个 knownChat（阶段 3）。 */
  private resolveTopicsChatId(): number | undefined {
    if (this.topics !== undefined && this.topics.chatId > 0) return this.topics.chatId
    for (const b of this.bindings.values()) {
      if (b.chatId > 0) return b.chatId
    }
    for (const chatId of this.knownChats) {
      if (chatId > 0) return chatId
    }
    return undefined
  }

  /** tb:new 候选会话（D4 ③）：未映射话题、非归档、非空；按目录序最多 max 个。 */
  private async topicSessionOptions(
    mapped: Set<string>,
    max: number,
  ): Promise<Array<{ sessionId: string; title: string }>> {
    try {
      const catalog = await this.sessionOps.resolveCatalog()
      const out: Array<{ sessionId: string; title: string }> = []
      for (const row of catalog.sessionsById.values()) {
        if (out.length >= max) break
        if (isArchived(catalog.archivedIds, row.sessionId)) continue
        if (mapped.has(row.sessionId)) continue
        if (row.blank === true) continue
        out.push({ sessionId: row.sessionId, title: row.title ?? `会话 …${row.sessionId.slice(-8)}` })
      }
      return out
    } catch (err) {
      this.ctx.logger.warn(`dsh-telegram-channel: topic session options failed: ${this.redact(err)}`)
      return []
    }
  }

  // describeTurnError 已迁至 event-mirror.ts（Track R 阶段 2：仅 onSessionEvent 使用）。

  // ruCount（俄语复数文案辅助）已迁至 pickers.ts（Track R 阶段 2）。

  // ── вывод: HTML, спойлеры, архив, история ──

  /** Send pre-built HTML; if Telegram rejects the markup, fall back to plain. */
  // 活动卡编排（activityFor/startActivity/renderActivityBody/scheduleActivity/
  // flushActivity/setActivityStatus/addActivityBlock/updateActivityTool/
  // clearActivity/disposeCard 与 activityCards Map）已迁至 activity-card.ts
  // （Track R 阶段 2）；bridge 经 this.activity（ActivityCardBoard）调用，行为不变。

  private async sendHtml(chatId: number, html: string, keyboard?: InlineKeyboardMarkup, messageThreadId?: number): Promise<void> {
    // 实现已迁至 render.ts（DeliveryLayer.sendHtml）。
    await this.delivery.sendHtml(chatId, html, keyboard, messageThreadId)
  }

  // spoilerBlock 方法已删除：实现一直在 render.ts，onSessionEvent/flushReasoning/
  // renderHistoryPage 迁出后 bridge 不再有调用点，各拆分模块直接 import render.ts。

  /** Whether this chat wants the model's reasoning as a spoiler (default: yes). */
  private showReasoning(chatId: number): boolean {
    return this.reasoningPrefs.get(String(chatId)) !== false
  }

  // flushReasoning（推理缓冲兜底刷新）已迁至 EventMirror（Track R 阶段 2）。


  // 归档选择器（sendArchivedPicker）已迁至 PickersBoard（Track R 阶段 2）；
  // processUpdate 的 'archived' 分支与 UNARC_CB 恢复后的重绘经 this.pickers 调用。


  // 历史页读取（fetchHistoryPage/sessionLogCursor/renderHistoryPage/sendHistoryPage/
  // historyKeyboard）已迁至 history-page.ts 的 HistoryPages（Track R 阶段 2）；
  // bridge 经 this.history 调用，H4 归属校验经 ownsSession 回调注入。

  /** Whether this chat wants tool calls in /history (default: yes). */
  private showHistoryTools(chatId: number): boolean {
    return this.historyToolPrefs.get(String(chatId)) !== false
  }

  /** 持久化状态视图：把 bridge 各字段聚合为 bindings-store 的容器（offset 用回调显式交接）。 */
  private persistView(): BindingsState {
    return {
      bindings: this.bindings,
      renderPrefs: this.renderPrefs,
      reasoningPrefs: this.reasoningPrefs,
      historyToolPrefs: this.historyToolPrefs,
      notifyPrefs: this.notifyPrefs,
      notifyScope: this.notifyScope,
      knownChats: this.knownChats,
      people: this.people,
      getOffset: () => this.offset,
      setOffset: (offset) => { this.offset = offset },
      // 私聊话题状态（阶段 2 引入）：bridge 拥有，经回调交接（与 offset 同模式）。
      getTopics: () => this.topics,
      setTopics: (topics) => { this.topics = topics },
    }
  }

  /** 日志 + 脱敏缝隙：bindings-store 通过它输出已脱敏的诊断。 */
  private storeLog(): StoreLog {
    return {
      info: (message) => { this.ctx.logger.info(message) },
      warn: (message) => { this.ctx.logger.warn(message) },
      redact: (value) => this.redact(value),
    }
  }

  private bindingsPath(): string {
    return resolveBindingsPath()
  }

  /**
   * M5：持久化绑定与联系人状态——原子写、.bak 备份、0600、people 裁剪全部在
   * bindings-store。bridge 仅保留 stopped 守卫：stop() 之后的 saveBindings() 不落盘。
   */
  private saveBindings(): void {
    if (this.stopped) return
    saveBindingsFile(this.bindingsPath(), this.persistView(), this.storeLog())
  }

  /** M5：联系人是否在 TTL 内（委托 bindings-store）。 */
  private isPersonFresh(person: KnownPerson): boolean {
    return isPersonFresh(person)
  }

  /** M5：写入后裁剪 people（委托 bindings-store）。 */
  private prunePeople(): void {
    prunePeople(this.persistView())
  }

  /**
   * M5：加载持久化状态——ENOENT 静默、.bak 恢复、损坏文件隔离全部在 bindings-store。
   */
  private loadBindings(): void {
    loadBindingsFile(this.bindingsPath(), this.persistView(), this.storeLog())
  }



  // pruneNoticeActions / issueNoticeNonce / turnNoticeKeyboard（H4 nonce 表与
  // 通知键盘）已迁至 NoticeActions（Track R 阶段 3）。

  private redact(value: unknown): string {
    // 脱敏实现已迁至 render.ts（redactToken）；bridge 注入 token。
    return redactToken(value, this.token)
  }
}
