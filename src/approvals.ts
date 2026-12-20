/**
 * approvals.ts —— 工具审批镜像（Track R 阶段 3，迁自 bridge.ts）。
 *
 * 职责：
 * - 把宿主的工具审批请求（approval/request 瀑布）镜像到 Telegram，允许/拒绝
 *   按钮经 APPROVAL_CB 回调；
 * - 双路径竞速：TG 回答路径与 Web/UI 路径用 Promise.race 竞争，先处理者胜；
 *   GUI 先处理时 reject TG 侧（superseded-by-gui）并提示；
 * - H4：审批按钮只发给实际绑定该会话的聊天（targets 由 bindings 计算）；
 *   无绑定 TG 聊天时 promise 永不 settle，UI 是唯一回答路径；
 * - 文本回答 'A'/'B'（允许/拒绝）与按钮回答共用 settle 逻辑。
 *
 * 状态所有权：pendingApprovalsTG Map 随迁至本模块；bindings 以 bridge 拥有的
 * 引用注入（targets 计算）。本模块不得 import bridge（避免循环依赖）。
 * TgAnswerHandle 与 questions.ts 共用（import type）。
 */
import type { ApprovalRequest } from './host-api.js'
import { APPROVAL_CB, MSG } from './commands.js'
import type { TelegramClientLike } from './client.js'
import type { TgAnswerHandle } from './questions.js'
import type { Binding } from './bindings-store.js'

/** chatId → pending approval request mirrored to Telegram. */
export interface TgPendingApproval {
  toolName: string
  ask: TgAnswerHandle
  messageId?: number
}

export interface ApprovalsDeps {
  /** Telegram client used to send approval prompts and edit keyboards. */
  client: TelegramClientLike
  /** 绑定表（chatId 键）：审批目标聊天由绑定计算（H4）。 */
  bindings: Map<string, Binding>
  /** Serialized per-chat notice chain (bridge DeliveryLayer). */
  enqueueNotice: (chatId: number, text: string) => Promise<void>
  /** Warn-level diagnostics (approval prompt failures). */
  warn: (message: string) => void
  /** Error redaction before logging (token never reaches the log). */
  redact: (value: unknown) => string
}

/**
 * The approvals board: mirrors host tool approvals to Telegram and races the TG
 * answer path against the Web path. Ownership of pendingApprovalsTG moved here.
 */
export class ApprovalsBoard {
  private readonly deps: ApprovalsDeps
  /** chatId → pending approval mirrored to Telegram. */
  private readonly pendingApprovalsTG = new Map<string, TgPendingApproval>()

  constructor(deps: ApprovalsDeps) {
    this.deps = deps
  }

  /**
   * Mirror the host's tool-approval waterfall to Telegram. The next handler
   * remains the Web answer path; whichever settles first wins.
   */
  async handleRequest(
    req: ApprovalRequest,
    next: () => Promise<string>,
  ): Promise<string> {
    const sessionId = req?.agent?.id !== undefined ? String(req.agent.id) : undefined
    const targets = sessionId !== undefined
      ? [...this.deps.bindings.values()].filter((b) => b.sessionId === sessionId).map((b) => String(b.chatId))
      : []
    let resolveFn: (v: unknown) => void = () => {}
    let rejectFn: (err: Error) => void = () => {}
    const promise = new Promise<unknown>((resolve, reject) => {
      resolveFn = resolve
      rejectFn = reject
    })
    const onAbort = (): void => {
      for (const [chatId, p] of this.pendingApprovalsTG) {
        if (p.ask !== ask) continue
        this.pendingApprovalsTG.delete(chatId)
        this.clearApprovalKeyboard(Number(chatId), p)
      }
      rejectFn(new Error('approval withdrawn'))
    }
    // Track R 阶段 3：abort 监听器随 settle/清理移除（detach 幂等），避免宿主
    // 复用 signal 时监听器累积；正常行为不变（settle 后 abort 本就无副作用）。
    const detach = (): void => { req?.signal?.removeEventListener('abort', onAbort) }
    const ask: TgAnswerHandle = {
      resolve: (v) => { detach(); resolveFn(v) },
      reject: (err) => { detach(); rejectFn(err) },
      answered: false,
      detach,
    }
    if (req?.signal?.aborted) {
      rejectFn(new Error('approval withdrawn'))
      return next()
    }
    req?.signal?.addEventListener('abort', onAbort, { once: true })
    if (targets.length > 0) {
      const toolName = String(req?.toolName ?? 'tool')
      const reason = req?.reason ? String(req.reason).slice(0, 200) : ''
      for (const chatId of targets) {
        let messageId: number | undefined
        try {
          const message = await this.deps.client.sendMessage(
            Number(chatId),
            `🔐 ${MSG.APPROVAL_HEADER}: ${toolName}${reason ? `\n(${reason})` : ''}\n${MSG.APPROVAL_TIP}`,
            undefined,
            {
              inline_keyboard: [[
                { text: MSG.APPROVAL_ALLOW_BUTTON, callback_data: `${APPROVAL_CB}1` },
                { text: MSG.APPROVAL_DENY_BUTTON, callback_data: `${APPROVAL_CB}0` },
              ]],
            },
          )
          messageId = message?.message_id
        } catch (err) {
          this.deps.warn(`dsh-telegram-channel: approval prompt failed: ${this.deps.redact(err)}`)
        }
        this.pendingApprovalsTG.set(chatId, { toolName, ask, messageId })
      }
    }
    // No bound TG chat: promise never settles — the UI remains the only answer path.
    const gui = next()
    void gui.then(() => {
      for (const [chatId, p] of [...this.pendingApprovalsTG]) {
        if (p.ask !== ask) continue
        this.pendingApprovalsTG.delete(chatId)
        this.clearApprovalKeyboard(Number(chatId), p)
        if (!p.ask.answered) {
          p.ask.reject(new Error('superseded-by-gui'))
          this.deps.enqueueNotice(Number(chatId), '该权限请求已在 Web 中处理')
        }
      }
    }, () => {
      for (const [chatId, p] of [...this.pendingApprovalsTG]) {
        if (p.ask !== ask) continue
        this.pendingApprovalsTG.delete(chatId)
        // P2-2（审查）：GUI 路径失败时 TG 侧 ask 尚未 settle，abort 监听器仍挂在
        // 宿主 signal 上——对齐 questions.ts 的 discardTgAsk/settleGuiSide 补 detach，
        // 避免宿主复用 signal 时监听器累积（detach 幂等）。
        p.ask.detach?.()
        this.clearApprovalKeyboard(Number(chatId), p)
      }
    })
    return Promise.race([promise, gui]) as Promise<string>
  }

  private async handleTgApproval(chatId: number, approval: TgPendingApproval, text: string): Promise<void> {
    const cleaned = text.trim().replace(/^\[+/, '').replace(/\]+$/, '').toUpperCase()
    if (cleaned === 'A' || cleaned === 'B') {
      approval.ask.answered = true
      for (const [cid, p] of this.pendingApprovalsTG) {
        if (p.ask === approval.ask) this.pendingApprovalsTG.delete(cid)
      }
      this.clearApprovalKeyboard(chatId, approval)
      if (cleaned === 'A') {
        approval.ask.resolve('allowed-once')
        await this.deps.enqueueNotice(chatId, MSG.APPROVAL_ALLOWED(approval.toolName))
      } else {
        approval.ask.resolve('rejected')
        await this.deps.enqueueNotice(chatId, MSG.APPROVAL_REJECTED)
      }
      return
    }
    await this.deps.enqueueNotice(chatId, MSG.APPROVAL_TIP)
  }

  private clearApprovalKeyboard(chatId: number, pending: TgPendingApproval): void {
    const edit = this.deps.client.editMessageReplyMarkup
    if (pending.messageId === undefined || !edit) return
    void edit.call(this.deps.client, chatId, pending.messageId, null).catch(() => {})
  }

  // ── 入口方法（bridge 调用）──────────────────────────────────────────────────

  /** handleCallback 的 APPROVAL_CB 分支（原 handleApprovalCallback）。 */
  async handleCallback(chatId: number, callbackId: string, data: string): Promise<void> {
    const pending = this.pendingApprovalsTG.get(String(chatId))
    if (!pending || pending.ask.answered) {
      await this.deps.client.answerCallbackQuery(callbackId, MSG.APPROVAL_CLOSED)
      return
    }
    const allow = data.slice(APPROVAL_CB.length) === '1'
    pending.ask.answered = true
    for (const [cid, p] of [...this.pendingApprovalsTG]) {
      if (p.ask !== pending.ask) continue
      this.pendingApprovalsTG.delete(cid)
      if (cid !== String(chatId)) this.clearApprovalKeyboard(Number(cid), p)
    }
    this.clearApprovalKeyboard(chatId, pending)
    if (allow) {
      pending.ask.resolve('allowed-once')
      await this.deps.client.answerCallbackQuery(callbackId, '✅ 已允许')
      await this.deps.enqueueNotice(chatId, MSG.APPROVAL_ALLOWED(pending.toolName))
    } else {
      pending.ask.resolve('rejected')
      await this.deps.client.answerCallbackQuery(callbackId, '⛔ 已拒绝')
      await this.deps.enqueueNotice(chatId, MSG.APPROVAL_REJECTED)
    }
  }

  /**
   * processUpdate 的 'plain' 分支：若该聊天有待审批请求，'A'/'B' 文本回答允许/
   * 拒绝，其余提示用法。返回是否消费了该文本。
   */
  async consumeText(chatId: number, text: string): Promise<boolean> {
    const approval = this.pendingApprovalsTG.get(String(chatId))
    if (!approval) return false
    await this.handleTgApproval(chatId, approval, text)
    return true
  }

  /**
   * processUpdate 的 'cancel' 分支：关闭该聊天的 TG 审批通道（清 pending + 键盘）。
   * 返回是否确实有审批被关闭。
   */
  cancelForChat(chatId: number): boolean {
    const approval = this.pendingApprovalsTG.get(String(chatId))
    if (!approval) return false
    this.pendingApprovalsTG.delete(String(chatId))
    // Track R 阶段 3：/cancel 关闭审批通道，移除 abort 监听器。
    approval.ask.detach?.()
    this.clearApprovalKeyboard(chatId, approval)
    return true
  }

  /** stop() cleanup: drop all pending approvals. */
  clear(): void {
    this.pendingApprovalsTG.clear()
  }
}