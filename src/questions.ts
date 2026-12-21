/**
 * questions.ts —— ask_user_question 镜像（Track R 阶段 3，迁自 bridge.ts）。
 *
 * 职责：
 * - 把宿主的 agent-scoped 提问瀑布（user-questions/request）镜像到 Telegram；
 * - 双路径竞速：TG 回答路径与 Web/UI 路径用 Promise.race 竞争，先回答者胜；
 *   NO_PROVIDER（无 Web answerer）时保留 TG 等待而不是失败；
 * - H4 广播收敛：提问只发给实际绑定该会话的聊天（boundChatsFor），广播观察者
 *   （/notify every）永不收到可回答按钮；targets 为空时直接交回 Web 路径；
 * - 每题一条消息 + 独立 inline 键盘（多选「完成」、每题「自定义回答」）、
 *   单选点选即终答、自定义回答等待下一条文本、一次性 5 分钟提醒；
 * - abort 监听器生命周期与 settle 收敛见各方法注释。
 *
 * 状态所有权：pendingAsks Map 随迁至本模块；isSubagentSessionId / boundChatsFor /
 * notificationMode / sessionLabel / enqueueNotice 经回调注入（bridge 拥有）。
 * 本模块不得 import bridge（避免循环依赖）。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { truncateButton } from './catalog.js'
import type { QuestionItem, UserQuestionRequest } from './host-api.js'
import { ASK_CB, MSG } from './commands.js'
import type { InlineKeyboardMarkup, TelegramClientLike } from './client.js'
import { convKey, type ChatRef } from './topic-key.js'

/** One-shot reminder if a mirrored question is still unanswered after 5 minutes. */
export const ASK_REMINDER_MS = 5 * 60 * 1000

/** 一个已 resolve/reject 的答案句柄（ask 与 approval 共用）。 */
export interface TgAnswerHandle {
  resolve: (answer: unknown) => void
  reject: (err: Error) => void
  answered: boolean
  /**
   * Track R 阶段 3：移除本 ask/approval 注册在宿主 AbortSignal 上的监听器。
   * settle（resolve/reject）与 TG 侧清理路径都会调用；幂等。修复原先监听器
   * 不随 settle 移除、宿主复用 signal 时累积的问题。
   */
  detach?: () => void
}

/** chatId → pending ask_user_question mirrored to Telegram. */
export interface TgPendingAsk {
  req: unknown
  sessionId: string
  questions: QuestionItem[]
  ask: TgAnswerHandle
  at: number
  /** Telegram message id per question (inline keyboards are edited in place). */
  messageIds: Array<number | undefined>
  /** Selected option labels per question (button answers). */
  selected: string[][]
  /** Typed free-form answer per question. */
  custom: Array<string | undefined>
  /** Question already answered (button, «Готово» or typed custom answer). */
  final: boolean[]
  /** Question index whose "✏️ Свой ответ" is waiting for the next text message. */
  awaitingCustom?: number
  /** One-shot "still waiting" reminder while the question is unanswered. */
  reminder?: ReturnType<typeof setTimeout>
  /**
   * 该提问投递到的对话（阶段 2 话题化）：entry 自带 chatId/threadId，所有
   * 后续发送/清理都用它，绝不从 convKey 反解（键里反解会丢话题维度）。
   */
  chatId: number
  threadId?: number
}

function isNoQuestionAnswererError(err: unknown): boolean {
  const message = err instanceof Error
    ? err.message
    : String((err as { message?: unknown } | null)?.message ?? err)
  return /NO_PROVIDER|no user-questions answerer/i.test(message)
}

export interface QuestionsDeps {
  /** Telegram client used to send question messages and edit keyboards. */
  client: TelegramClientLike
  /** Is this the log of a subagent's own run (bridge subagentSessions/catalog). */
  isSubagentSession: (sessionId: string, session?: unknown) => boolean
  /** Conversations actually bound to a session (H4 answer surface, broadcast excluded). */
  boundChatsFor: (sessionId: string) => ChatRef[]
  /** Per-chat notification mode (off chats never get answerable buttons). */
  notificationMode: (chatId: number) => 'all' | 'errors' | 'off'
  /** Human name of a session for the question header (bridge catalog/bindings). */
  sessionLabel: (sessionId: string) => string
  /** Serialized per-chat notice chain (bridge DeliveryLayer); thread-aware. */
  enqueueNotice: (ref: ChatRef, text: string) => Promise<void>
  /** Warn-level diagnostics (ask prompt / edit failures). */
  warn: (message: string) => void
  /** Error redaction before logging (token never reaches the log). */
  redact: (value: unknown) => string
}

/**
 * The ask board: mirrors host questions to Telegram and races the TG answer
 * path against the Web path. Ownership of pendingAsks moved here from bridge.
 */
export class QuestionsBoard {
  private readonly deps: QuestionsDeps
  /** convKey → pending ask mirrored to Telegram（阶段 2 话题化）. */
  private readonly pendingAsks = new Map<string, TgPendingAsk>()

  constructor(deps: QuestionsDeps) {
    this.deps = deps
  }

  /**
   * Mirror the host's agent-scoped waterfall request to Telegram. The next
   * handler remains the Web answer path; NO_PROVIDER means no Web answerer is
   * available, so keep waiting for Telegram instead of failing the request.
   */
  async handleRequest(
    request: UserQuestionRequest,
    next: () => Promise<unknown>,
  ): Promise<unknown> {
    const sessionId = request?.agent?.id !== undefined ? String(request.agent.id) : undefined
    // A subagent asking a question is not the owner's business on the phone: the
    // parent decides. Learn the origin from the live header here, before the
    // catalog (the only other source) has had a chance to list the child.
    if (sessionId !== undefined && this.deps.isSubagentSession(sessionId, request?.agent?.session)) return next()
    // H4: the question is offered only to chats actually bound to that session —
    // answerable buttons must not reach broadcast observers (/notify every).
    // Compute the target set once (off-chats excluded); when it is empty, hand
    // straight back to the Web path instead of registering a pending that could
    // never settle from Telegram.
    const targets = sessionId !== undefined
      ? this.deps.boundChatsFor(sessionId).filter((ref) => this.deps.notificationMode(ref.chatId) !== 'off')
      : []
    if (targets.length === 0 || !Array.isArray(request.questions) || request.questions.length === 0) {
      return next()
    }

    const tg = this.registerTgAsk(request, targets)
    let gui: Promise<unknown>
    try {
      gui = next()
    } catch (err) {
      this.discardTgAsk(request)
      tg.reject(err instanceof Error ? err : new Error(String(err)))
      throw err
    }

    const guiSafe = gui.catch((err: unknown) => {
      if (isNoQuestionAnswererError(err)) {
        return new Promise<never>(() => {})
      }
      this.discardTgAsk(request)
      tg.reject(err instanceof Error ? err : new Error(String(err)))
      throw err
    })
    void gui.then(
      () => this.settleGuiSide(request),
      (err: unknown) => {
        if (!isNoQuestionAnswererError(err)) this.discardTgAsk(request)
      },
    )
    return Promise.race([tg.promise, guiSafe])
  }

  /**
   * H4: register the Telegram answer path for one ask. `targets` is the set of
   * bound (and non-off) chats computed by the caller — broadcast observers are
   * already excluded, this never widens the audience.
   */
  private registerTgAsk(request: unknown, targets: ChatRef[]): { promise: Promise<unknown>; reject: (err: Error) => void } {
    let resolveFn: (v: unknown) => void = () => {}
    let rejectFn: (err: Error) => void = () => {}
    const promise = new Promise<unknown>((resolve, reject) => {
      resolveFn = resolve
      rejectFn = reject
    })
    const req = request as { agent?: Agent; questions?: QuestionItem[]; signal?: AbortSignal }
    const sessionId = req.agent?.id !== undefined ? String(req.agent.id) : undefined
    const questions = Array.isArray(req.questions) ? req.questions : []
    const onAbort = (): void => {
      for (const [key, p] of [...this.pendingAsks]) {
        if (p.ask !== ask) continue
        this.pendingAsks.delete(key)
        this.clearAskReminder(p)
        this.clearAskKeyboards(p.chatId, p)
      }
      rejectFn(new Error('ask aborted'))
    }
    // Track R 阶段 3：abort 监听器随 settle/清理移除（detach 幂等），避免宿主
    // 复用 signal 时监听器累积；正常行为不变（settle 后 abort 本就无副作用）。
    const detach = (): void => { req.signal?.removeEventListener('abort', onAbort) }
    const ask: TgAnswerHandle = {
      resolve: (v) => { detach(); resolveFn(v) },
      reject: (err) => { detach(); rejectFn(err) },
      answered: false,
      detach,
    }
    if (req.signal?.aborted) {
      rejectFn(new Error('ask aborted'))
      return { promise, reject: rejectFn }
    }
    req.signal?.addEventListener('abort', onAbort, { once: true })
    if (sessionId !== undefined && questions.length > 0) {
      const label = this.deps.sessionLabel(sessionId)
      let asked = false
      for (const ref of targets) {
        // Keep the historical off-skip; targets are already filtered upstream,
        // this is belt-and-braces.
        if (this.deps.notificationMode(ref.chatId) === 'off') continue
        const pending: TgPendingAsk = {
          req: request,
          sessionId,
          questions,
          ask,
          at: Date.now(),
          messageIds: questions.map(() => undefined),
          selected: questions.map(() => []),
          custom: questions.map(() => undefined),
          final: questions.map(() => false),
          chatId: ref.chatId,
          ...(ref.threadId === undefined ? {} : { threadId: ref.threadId }),
        }
        this.pendingAsks.set(convKey(ref.chatId, ref.threadId), pending)
        this.armAskReminder(ref, pending)
        void this.offerAskChat(ref, pending, label)
        asked = true
      }
      if (asked) return { promise, reject: rejectFn }
    }
    // No bound TG chat: never settle — the UI remains the only answer path.
    return { promise, reject: rejectFn }
  }

  /** Send one message per question, each with its own inline keyboard. */
  private async offerAskChat(ref: ChatRef, pending: TgPendingAsk, label: string): Promise<void> {
    for (let i = 0; i < pending.questions.length; i++) {
      if (pending.ask.answered || !this.pendingAsks.has(convKey(ref.chatId, ref.threadId))) return
      try {
        const keyboard = this.askKeyboard(pending, i)
        const message = await this.deps.client.sendMessage(
          ref.chatId,
          this.formatAskQuestion(pending.questions, i, label),
          undefined,
          keyboard,
          undefined,
          ref.threadId,
        )
        pending.messageIds[i] = message?.message_id
      } catch (err) {
        this.deps.warn(`dsh-telegram-channel: ask prompt failed: ${this.deps.redact(err)}`)
      }
    }
  }

  /** `A. label ✓` buttons; multiSelect adds «Готово», every question adds «Свой ответ». */
  private askKeyboard(pending: TgPendingAsk, index: number): InlineKeyboardMarkup | undefined {
    const opts = Array.isArray(pending.questions[index]?.options) ? pending.questions[index]!.options! : []
    if (opts.length === 0) return undefined
    const chosen = pending.selected[index] ?? []
    const rows = opts.map((option, j) => ([{
      text: truncateButton(`${String.fromCharCode(65 + j)}. ${option.label}${chosen.includes(option.label) ? ' ✓' : ''}`),
      callback_data: `${ASK_CB}${index}:${j}`,
    }]))
    rows.push([{ text: MSG.ASK_CUSTOM_BUTTON, callback_data: `${ASK_CB}${index}:c` }])
    if (pending.questions[index]?.multiSelect) {
      rows.push([{ text: MSG.ASK_DONE_BUTTON, callback_data: `${ASK_CB}${index}:d` }])
    }
    return { inline_keyboard: rows }
  }

  private formatAskQuestion(questions: QuestionItem[], index: number, label: string): string {
    const q = questions[index]!
    const multi = questions.length > 1
    const lines: string[] = []
    if (index === 0) {
      lines.push(`${MSG.ASK_HEADER}${multi ? `（问题数：${questions.length}）` : ''}`)
      lines.push(`会话：${label}`)
      lines.push('')
    } else {
      lines.push(`❓ 问题 ${index + 1}/${questions.length} · ${label}`)
      lines.push('')
    }
    lines.push(`${multi ? `Q${index + 1}. ` : ''}${q.question ?? ''}`)
    const opts = Array.isArray(q.options) ? q.options : []
    if (opts.length === 0) {
      lines.push(`  ${MSG.ASK_OPEN}`)
    } else {
      opts.forEach((o, j) => lines.push(`  [${String.fromCharCode(65 + j)}] ${o.label}${o.description ? ` — ${o.description}` : ''}`))
      if (q.multiSelect) lines.push(`  ${MSG.ASK_MULTI_TIP}`)
    }
    if (index === 0) lines.push(MSG.ASK_HINT)
    return lines.join('\n')
  }

  private settleGuiSide(request: unknown): void {
    for (const [key, p] of [...this.pendingAsks]) {
      if (p.req !== request) continue
      this.pendingAsks.delete(key)
      this.clearAskReminder(p)
      // Track R 阶段 3：GUI 先回答，TG 侧不再需要 abort 监听器。
      p.ask.detach?.()
      if (!p.ask.answered) {
        this.clearAskKeyboards(p.chatId, p)
        void this.deps.enqueueNotice(this.refOf(p), '该问题已在 Web 中回答 —— TG 的回答通道已关闭')
      }
    }
  }

  private discardTgAsk(request: unknown): void {
    for (const [key, pending] of [...this.pendingAsks]) {
      if (pending.req !== request) continue
      this.pendingAsks.delete(key)
      this.clearAskReminder(pending)
      // Track R 阶段 3：TG 侧放弃该 ask，移除 abort 监听器。
      pending.ask.detach?.()
      this.clearAskKeyboards(pending.chatId, pending)
    }
  }

  /** Answer arrives from a button or a typed answer: mark the message, check completion. */
  private async markAskAnswered(
    chatId: number,
    pending: TgPendingAsk,
    index: number,
    selected: string[],
    custom?: string,
  ): Promise<void> {
    const messageId = pending.messageIds[index]
    const edit = this.deps.client.editMessageText
    if (messageId === undefined || !edit) return
    const prefix = pending.questions.length > 1 ? `Q${index + 1}. ` : ''
    const answer = custom !== undefined ? custom : selected.join(', ')
    try {
      await edit.call(
        this.deps.client,
        chatId,
        messageId,
        `✅ ${prefix}${pending.questions[index]?.question ?? ''}\n回答：${answer}`,
        undefined,
        null,
      )
    } catch (err) {
      this.deps.warn(`dsh-telegram-channel: ask edit failed: ${this.deps.redact(err)}`)
    }
  }

  private async refreshAskKeyboard(chatId: number, pending: TgPendingAsk, index: number): Promise<void> {
    const messageId = pending.messageIds[index]
    const keyboard = this.askKeyboard(pending, index)
    const edit = this.deps.client.editMessageReplyMarkup
    if (messageId === undefined || !edit || !keyboard) return
    try {
      await edit.call(this.deps.client, chatId, messageId, keyboard)
    } catch (err) {
      this.deps.warn(`dsh-telegram-channel: ask keyboard edit failed: ${this.deps.redact(err)}`)
    }
  }

  /** Drop inline keyboards that can no longer be used (answered in Web, /cancel, abort). */
  private clearAskKeyboards(chatId: number, pending: TgPendingAsk): void {
    const edit = this.deps.client.editMessageReplyMarkup
    if (!edit) return
    for (const messageId of pending.messageIds) {
      if (messageId === undefined) continue
      void edit.call(this.deps.client, chatId, messageId, null).catch(() => {})
    }
  }

  /** One gentle reminder; never repeats, never keeps the process alive. */
  private armAskReminder(ref: ChatRef, pending: TgPendingAsk): void {
    const timer = setTimeout(() => {
      if (this.pendingAsks.get(convKey(ref.chatId, ref.threadId)) !== pending || pending.ask.answered) return
      void this.deps.enqueueNotice(ref, MSG.ASK_REMINDER(pending.questions.length))
    }, ASK_REMINDER_MS)
    timer.unref?.()
    pending.reminder = timer
  }

  private clearAskReminder(pending: TgPendingAsk): void {
    if (pending.reminder === undefined) return
    clearTimeout(pending.reminder)
    pending.reminder = undefined
  }

  /** entry → 投递目标（chatId/threadId 存在 entry 里，绝不从 convKey 反解）。 */
  private refOf(pending: TgPendingAsk): ChatRef {
    return pending.threadId === undefined
      ? { chatId: pending.chatId }
      : { chatId: pending.chatId, threadId: pending.threadId }
  }

  private async maybeResolveAsk(ref: ChatRef, pending: TgPendingAsk): Promise<void> {
    if (pending.ask.answered) return
    if (!pending.questions.every((_, i) => pending.final[i])) return
    this.clearAskReminder(pending)
    pending.ask.answered = true
    for (const [key, p] of [...this.pendingAsks]) {
      if (p.ask !== pending.ask) continue
      this.pendingAsks.delete(key)
      this.clearAskReminder(p)
      if (key !== convKey(ref.chatId, ref.threadId)) this.clearAskKeyboards(p.chatId, p)
    }
    const answers = pending.questions.map((q, i) => {
      const custom = pending.custom[i]
      if (custom !== undefined) return { id: q.id, selected: [], custom }
      return { id: q.id, selected: pending.selected[i] ?? [] }
    })
    pending.ask.resolve({ answers })
    await this.deps.enqueueNotice(ref, MSG.ASK_ANSWERED)
  }

  // ── 入口方法（bridge 调用）──────────────────────────────────────────────────

  /** handleCallback 的 ASK_CB 分支（原 handleAskCallback）。 */
  async handleCallback(ref: ChatRef, callbackId: string, data: string): Promise<void> {
    const pending = this.pendingAsks.get(convKey(ref.chatId, ref.threadId))
    if (!pending || pending.ask.answered) {
      await this.deps.client.answerCallbackQuery(callbackId, MSG.ASK_CLOSED)
      return
    }
    const rest = data.slice(ASK_CB.length)
    const sep = rest.indexOf(':')
    const index = Number(sep >= 0 ? rest.slice(0, sep) : rest)
    const action = sep >= 0 ? rest.slice(sep + 1) : ''
    const question = Number.isInteger(index) ? pending.questions[index] : undefined
    if (!question) {
      await this.deps.client.answerCallbackQuery(callbackId, MSG.ASK_CLOSED)
      return
    }
    if (pending.final[index]) {
      await this.deps.client.answerCallbackQuery(callbackId, MSG.ASK_ALREADY)
      return
    }
    if (action === 'c') {
      pending.awaitingCustom = index
      await this.deps.client.answerCallbackQuery(callbackId, '等待文本')
      await this.deps.enqueueNotice(ref, MSG.ASK_CUSTOM_PROMPT(index + 1))
      return
    }
    if (action === 'd') {
      const chosen = pending.selected[index] ?? []
      if (chosen.length === 0) {
        await this.deps.client.answerCallbackQuery(callbackId, MSG.ASK_NONE_SELECTED)
        return
      }
      pending.final[index] = true
      await this.deps.client.answerCallbackQuery(callbackId, MSG.ASK_DONE_BUTTON)
      await this.markAskAnswered(ref.chatId, pending, index, chosen)
      await this.maybeResolveAsk(ref, pending)
      return
    }
    const options = Array.isArray(question.options) ? question.options : []
    const option = options[Number(action)]
    if (!option) {
      await this.deps.client.answerCallbackQuery(callbackId, '选项已过期')
      return
    }
    if (question.multiSelect) {
      const chosen = pending.selected[index] ?? []
      pending.selected[index] = chosen.includes(option.label)
        ? chosen.filter((label) => label !== option.label)
        : [...chosen, option.label]
      await this.refreshAskKeyboard(ref.chatId, pending, index)
      const now = pending.selected[index]!.length
      await this.deps.client.answerCallbackQuery(callbackId, now > 0 ? `已选择 ${now} 项 —「✅ 完成」` : '已取消全部选择')
      return
    }
    pending.selected[index] = [option.label]
    pending.final[index] = true
    pending.awaitingCustom = undefined
    await this.deps.client.answerCallbackQuery(callbackId, `✅ ${option.label}`)
    await this.markAskAnswered(ref.chatId, pending, index, [option.label])
    await this.maybeResolveAsk(ref, pending)
  }

  /**
   * processUpdate 的 'plain' 分支：若该聊天有待答提问，按 awaitingCustom 分流
   * 自定义文本回答或逐行/字母编号文本回答。返回是否消费了该文本（消费后 bridge
   * 不再把它当作 followup）。
   */
  async consumeText(ref: ChatRef, text: string): Promise<boolean> {
    const pending = this.pendingAsks.get(convKey(ref.chatId, ref.threadId))
    if (!pending) return false
    if (pending.awaitingCustom !== undefined) {
      await this.handleAskCustomText(ref, pending, text)
    } else {
      await this.handleTgAnswer(ref, pending, text)
    }
    return true
  }

  /**
   * processUpdate 的 'cancel' 分支：关闭该聊天的 TG 提问通道（清 pending +
   * 提醒 + 键盘）。返回是否确实有提问被关闭。
   */
  cancelForChat(ref: ChatRef): boolean {
    const key = convKey(ref.chatId, ref.threadId)
    const pendingAsk = this.pendingAsks.get(key)
    if (!pendingAsk) return false
    this.pendingAsks.delete(key)
    this.clearAskReminder(pendingAsk)
    // Track R 阶段 3：/cancel 关闭提问通道，移除 abort 监听器。
    pendingAsk.ask.detach?.()
    this.clearAskKeyboards(ref.chatId, pendingAsk)
    return true
  }

  /** unbind / archive：丢弃该聊天的待答提问。 */
  dropForChat(ref: ChatRef): void {
    this.pendingAsks.delete(convKey(ref.chatId, ref.threadId))
  }

  /** bindSession / createSessionInTarget：重绑到另一会话时丢弃过期提问。 */
  dropIfStaleForChat(ref: ChatRef, sessionId: string): void {
    const key = convKey(ref.chatId, ref.threadId)
    const stale = this.pendingAsks.get(key)
    if (stale && stale.sessionId !== sessionId) this.pendingAsks.delete(key)
  }

  /** stop() cleanup: drop all pending asks (reminders are timers, unref'd). */
  clear(): void {
    this.pendingAsks.clear()
  }

  /** Text typed after «✏️ Свой ответ» answers exactly that question. */
  private async handleAskCustomText(ref: ChatRef, pending: TgPendingAsk, text: string): Promise<void> {
    const index = pending.awaitingCustom
    if (index === undefined) return
    const cleaned = text.trim()
    if (!cleaned) {
      await this.deps.enqueueNotice(ref, MSG.ASK_CUSTOM_PROMPT(index + 1))
      return
    }
    pending.awaitingCustom = undefined
    if (pending.final[index]) {
      await this.deps.enqueueNotice(ref, MSG.ASK_ALREADY)
      return
    }
    pending.custom[index] = cleaned
    pending.selected[index] = []
    pending.final[index] = true
    await this.markAskAnswered(ref.chatId, pending, index, [], cleaned)
    await this.maybeResolveAsk(ref, pending)
  }

  private async handleTgAnswer(ref: ChatRef, pending: TgPendingAsk, text: string): Promise<void> {
    const { questions, ask } = pending
    let parts: Array<[number | null, string]>
    if (questions.length === 1) {
      parts = [[0, text.trim()]]
    } else {
      parts = []
      const lines = text.split(/\n|；|;/).map((s) => s.trim()).filter(Boolean)
      for (const line of lines) {
        const m = line.match(/^([0-9]+)\s*[:：.、)]\s*(.+)$/)
        if (m) parts.push([Number(m[1]) - 1, m[2]!.trim()])
        else parts.push([null, line])
      }
      if (parts.some(([idx]) => idx === null)) {
        await this.deps.enqueueNotice(ref, `问题数：${questions.length} —— 请逐行回答并加前缀 1:/2:`)
        return
      }
    }
    const answers: Array<{ id?: string; selected: string[]; custom?: string }> = []
    for (const [idx, raw] of parts) {
      if (idx === null || idx < 0 || idx >= questions.length) {
        await this.deps.enqueueNotice(ref, `没有第 ${(idx ?? 0) + 1} 个问题（共 ${questions.length} 个）`)
        return
      }
      const q = questions[idx]!
      const cleaned = raw.replace(/^\[+/, '').replace(/\]+$/, '').trim()
      const letters = cleaned.split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean)
      const opts = Array.isArray(q.options) ? q.options : []
      const isLetterChoice = letters.length > 0
        && letters.every((s) => /^[a-zA-Z]$/.test(s))
        && opts.length > 0
      if (isLetterChoice) {
        const selected: string[] = []
        for (const s of letters) {
          const i = s.toUpperCase().charCodeAt(0) - 65
          if (i < 0 || i >= opts.length) {
            await this.deps.enqueueNotice(ref, `没有选项 ${s.toUpperCase()}（可用 A-${String.fromCharCode(64 + opts.length)}）。请重新回答或 /cancel`)
            return
          }
          selected.push(opts[i]!.label)
        }
        answers.push({ id: q.id, selected })
      } else {
        answers.push({ id: q.id, selected: [], custom: cleaned })
      }
    }
    ask.answered = true
    this.clearAskReminder(pending)
    for (const [key, p] of [...this.pendingAsks]) {
      if (p.ask !== ask) continue
      this.pendingAsks.delete(key)
      this.clearAskReminder(p)
      if (key !== convKey(ref.chatId, ref.threadId)) this.clearAskKeyboards(p.chatId, p)
    }
    this.clearAskKeyboards(ref.chatId, pending)
    ask.resolve({ answers })
    await this.deps.enqueueNotice(ref, MSG.ASK_ANSWERED)
  }
}
