import { APPROVAL_CB, MSG } from './commands.js';
import { convKey } from './topic-key.js';
/**
 * The approvals board: mirrors host tool approvals to Telegram and races the TG
 * answer path against the Web path. Ownership of pendingApprovalsTG moved here.
 */
export class ApprovalsBoard {
    deps;
    /** convKey → pending approval mirrored to Telegram（阶段 2 话题化）. */
    pendingApprovalsTG = new Map();
    constructor(deps) {
        this.deps = deps;
    }
    /**
     * Mirror the host's tool-approval waterfall to Telegram. The next handler
     * remains the Web answer path; whichever settles first wins.
     */
    async handleRequest(req, next) {
        const sessionId = req?.agent?.id !== undefined ? String(req.agent.id) : undefined;
        const targets = sessionId !== undefined
            ? this.deps.targetsFor(sessionId)
            : [];
        let resolveFn = () => { };
        let rejectFn = () => { };
        const promise = new Promise((resolve, reject) => {
            resolveFn = resolve;
            rejectFn = reject;
        });
        const onAbort = () => {
            for (const [key, p] of this.pendingApprovalsTG) {
                if (p.ask !== ask)
                    continue;
                this.pendingApprovalsTG.delete(key);
                this.clearApprovalKeyboard(p.chatId, p);
            }
            rejectFn(new Error('approval withdrawn'));
        };
        // Track R 阶段 3：abort 监听器随 settle/清理移除（detach 幂等），避免宿主
        // 复用 signal 时监听器累积；正常行为不变（settle 后 abort 本就无副作用）。
        const detach = () => { req?.signal?.removeEventListener('abort', onAbort); };
        const ask = {
            resolve: (v) => { detach(); resolveFn(v); },
            reject: (err) => { detach(); rejectFn(err); },
            answered: false,
            detach,
        };
        if (req?.signal?.aborted) {
            rejectFn(new Error('approval withdrawn'));
            return next();
        }
        req?.signal?.addEventListener('abort', onAbort, { once: true });
        if (targets.length > 0) {
            const toolName = String(req?.toolName ?? 'tool');
            const reason = req?.reason ? String(req.reason).slice(0, 200) : '';
            for (const ref of targets) {
                let messageId;
                try {
                    const message = await this.deps.client.sendMessage(ref.chatId, `🔐 ${MSG.APPROVAL_HEADER}: ${toolName}${reason ? `\n(${reason})` : ''}\n${MSG.APPROVAL_TIP}`, undefined, {
                        inline_keyboard: [[
                                { text: MSG.APPROVAL_ALLOW_BUTTON, callback_data: `${APPROVAL_CB}1` },
                                { text: MSG.APPROVAL_DENY_BUTTON, callback_data: `${APPROVAL_CB}0` },
                            ]],
                    }, undefined, ref.threadId);
                    messageId = message?.message_id;
                }
                catch (err) {
                    this.deps.warn(`dsh-telegram-channel: approval prompt failed: ${this.deps.redact(err)}`);
                }
                this.pendingApprovalsTG.set(convKey(ref.chatId, ref.threadId), {
                    toolName,
                    ask,
                    messageId,
                    chatId: ref.chatId,
                    ...(ref.threadId === undefined ? {} : { threadId: ref.threadId }),
                });
            }
        }
        // No bound TG chat: promise never settles — the UI remains the only answer path.
        const gui = next();
        void gui.then(() => {
            for (const [key, p] of [...this.pendingApprovalsTG]) {
                if (p.ask !== ask)
                    continue;
                this.pendingApprovalsTG.delete(key);
                this.clearApprovalKeyboard(p.chatId, p);
                if (!p.ask.answered) {
                    p.ask.reject(new Error('superseded-by-gui'));
                    void this.deps.enqueueNotice(this.refOf(p), '该权限请求已在 Web 中处理');
                }
            }
        }, () => {
            for (const [key, p] of [...this.pendingApprovalsTG]) {
                if (p.ask !== ask)
                    continue;
                this.pendingApprovalsTG.delete(key);
                // P2-2（审查）：GUI 路径失败时 TG 侧 ask 尚未 settle，abort 监听器仍挂在
                // 宿主 signal 上——对齐 questions.ts 的 discardTgAsk/settleGuiSide 补 detach，
                // 避免宿主复用 signal 时监听器累积（detach 幂等）。
                p.ask.detach?.();
                this.clearApprovalKeyboard(p.chatId, p);
            }
        });
        return Promise.race([promise, gui]);
    }
    /** entry → 投递目标（chatId/threadId 存在 entry 里，绝不从 convKey 反解）。 */
    refOf(pending) {
        return pending.threadId === undefined
            ? { chatId: pending.chatId }
            : { chatId: pending.chatId, threadId: pending.threadId };
    }
    async handleTgApproval(ref, approval, text) {
        const cleaned = text.trim().replace(/^\[+/, '').replace(/\]+$/, '').toUpperCase();
        if (cleaned === 'A' || cleaned === 'B') {
            approval.ask.answered = true;
            for (const [key, p] of this.pendingApprovalsTG) {
                if (p.ask === approval.ask)
                    this.pendingApprovalsTG.delete(key);
            }
            this.clearApprovalKeyboard(ref.chatId, approval);
            if (cleaned === 'A') {
                approval.ask.resolve('allowed-once');
                await this.deps.enqueueNotice(ref, MSG.APPROVAL_ALLOWED(approval.toolName));
            }
            else {
                approval.ask.resolve('rejected');
                await this.deps.enqueueNotice(ref, MSG.APPROVAL_REJECTED);
            }
            return;
        }
        await this.deps.enqueueNotice(ref, MSG.APPROVAL_TIP);
    }
    clearApprovalKeyboard(chatId, pending) {
        const edit = this.deps.client.editMessageReplyMarkup;
        if (pending.messageId === undefined || !edit)
            return;
        void edit.call(this.deps.client, chatId, pending.messageId, null).catch(() => { });
    }
    // ── 入口方法（bridge 调用）──────────────────────────────────────────────────
    /** handleCallback 的 APPROVAL_CB 分支（原 handleApprovalCallback）。 */
    async handleCallback(ref, callbackId, data) {
        const pending = this.pendingApprovalsTG.get(convKey(ref.chatId, ref.threadId));
        if (!pending || pending.ask.answered) {
            await this.deps.client.answerCallbackQuery(callbackId, MSG.APPROVAL_CLOSED);
            return;
        }
        const allow = data.slice(APPROVAL_CB.length) === '1';
        pending.ask.answered = true;
        for (const [key, p] of [...this.pendingApprovalsTG]) {
            if (p.ask !== pending.ask)
                continue;
            this.pendingApprovalsTG.delete(key);
            if (key !== convKey(ref.chatId, ref.threadId))
                this.clearApprovalKeyboard(p.chatId, p);
        }
        this.clearApprovalKeyboard(ref.chatId, pending);
        if (allow) {
            pending.ask.resolve('allowed-once');
            await this.deps.client.answerCallbackQuery(callbackId, '✅ 已允许');
            await this.deps.enqueueNotice(ref, MSG.APPROVAL_ALLOWED(pending.toolName));
        }
        else {
            pending.ask.resolve('rejected');
            await this.deps.client.answerCallbackQuery(callbackId, '⛔ 已拒绝');
            await this.deps.enqueueNotice(ref, MSG.APPROVAL_REJECTED);
        }
    }
    /**
     * processUpdate 的 'plain' 分支：若该聊天有待审批请求，'A'/'B' 文本回答允许/
     * 拒绝，其余提示用法。返回是否消费了该文本。
     */
    async consumeText(ref, text) {
        const approval = this.pendingApprovalsTG.get(convKey(ref.chatId, ref.threadId));
        if (!approval)
            return false;
        await this.handleTgApproval(ref, approval, text);
        return true;
    }
    /**
     * processUpdate 的 'cancel' 分支：关闭该聊天的 TG 审批通道（清 pending + 键盘）。
     * 返回是否确实有审批被关闭。
     */
    cancelForChat(ref) {
        const key = convKey(ref.chatId, ref.threadId);
        const approval = this.pendingApprovalsTG.get(key);
        if (!approval)
            return false;
        this.pendingApprovalsTG.delete(key);
        // Track R 阶段 3：/cancel 关闭审批通道，移除 abort 监听器。
        approval.ask.detach?.();
        this.clearApprovalKeyboard(ref.chatId, approval);
        return true;
    }
    /** stop() cleanup: drop all pending approvals. */
    clear() {
        this.pendingApprovalsTG.clear();
    }
}
