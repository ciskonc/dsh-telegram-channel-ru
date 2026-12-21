import { convKey } from './topic-key.js';
import { newPickerToken, parseIndexPayload } from './pickers.js';
import { truncateButton } from './catalog.js';
import { MSG } from './commands.js';
import { ModelSelectionError, normalizeSelection, sameSelection, } from './models.js';
import { auditGlobalResult, auditResultForCode, enqueueGlobalSave, formatGlobalSelection, GLOBAL_SAVE_TIMEOUT_MS, readGlobalDefaultAndCatalog, saveGlobalDefault, } from './global-default.js';
/** choosing/confirming 通用 TTL（秒）。 */
export const GLOBAL_PICKER_TTL_SEC = 600;
// 回调前缀（固定载荷语义见文件头注释）。
export const GLOBAL_MODEL_CB = 'gmd:';
export const GLOBAL_EFFORT_CB = 'geff:';
export const BACK_GLOBAL_MODEL_CB = 'gmb';
export const GLOBAL_CONFIRM_CB = 'gok:';
export const GLOBAL_CANCEL_CB = 'gx:';
/** 按钮上限（与 /model 一致）。 */
const MAX_BUTTONS = 40;
function formatReadAt(ms) {
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function errorMessage(err) {
    return err instanceof Error ? err.message : String(err);
}
export class GlobalModelBoard {
    deps;
    /** convKey → 全局模型选择器快照（独立于 /model 的 pickers）。 */
    globalPickers = new Map();
    /** convKey → 正在保存（防同一确认重复入队）。 */
    inflight = new Set();
    constructor(deps) {
        this.deps = deps;
    }
    now() {
        return this.deps.now?.() ?? Date.now();
    }
    nowSec() {
        return this.deps.nowSec?.() ?? Math.floor(Date.now() / 1000);
    }
    logger() {
        return { info: this.deps.info, warn: this.deps.warn };
    }
    /** runStop()/clear()：清快照与 inflight（模块级部署保存队列不清，在途保存继续）。 */
    clear() {
        this.globalPickers.clear();
        this.inflight.clear();
    }
    async safeAck(id, text) {
        try {
            await this.deps.client.answerCallbackQuery(id, text);
        }
        catch (err) {
            this.deps.warn(`dsh-telegram-channel: global ack failed: ${this.deps.redact(err)}`);
        }
    }
    async trySend(ref, text, keyboard) {
        try {
            await this.deps.client.sendMessage(ref.chatId, text, undefined, keyboard, undefined, ref.threadId);
        }
        catch (err) {
            this.deps.warn(`dsh-telegram-channel: global send failed: ${this.deps.redact(err)}`);
        }
    }
    audit(result, tgUserId, target, before, after, errorCode) {
        auditGlobalResult(this.logger(), {
            audit: 'model_global',
            at: new Date(this.now()).toISOString(),
            tgUserId,
            result,
            ...(errorCode === undefined ? {} : { errorCode }),
            before,
            after,
            target,
        });
    }
    // ── 命令入口 ───────────────────────────────────────────────────────────────
    async handleCommand(ref, message) {
        const tgUserId = message.from?.id ?? 0;
        // 开放模式门禁：零宿主写、不创建快照、不探测宿主服务。
        if (this.deps.allowAllUsers) {
            this.audit('refused-disabled', tgUserId, null, null, null);
            await this.trySend(ref, MSG.GLOBAL_DISABLED_OPEN_MODE);
            return;
        }
        const arg = (message.text ?? '').split(/\s+/).slice(1).join(' ').trim();
        if (arg.length > 0) {
            await this.trySend(ref, MSG.GLOBAL_USAGE);
            return;
        }
        await this.openOrRefreshPicker(ref, tgUserId);
    }
    /** 读实时默认/目录 → 新 choosing 快照 → 发列表（gmb 与 /model_global 共用）。 */
    async openOrRefreshPicker(ref, tgUserId) {
        const ck = convKey(ref.chatId, ref.threadId);
        let snap;
        try {
            snap = await readGlobalDefaultAndCatalog(this.deps.ctx);
        }
        catch (err) {
            await this.trySend(ref, describeGlobalEntryError(err));
            return;
        }
        if (!snap.routable) {
            await this.trySend(ref, MSG.MODEL_UNROUTABLE(formatGlobalSelection(snap.current)));
            return;
        }
        if (snap.options.length === 0) {
            await this.trySend(ref, MSG.MODEL_EMPTY(formatGlobalSelection(snap.current)));
            return;
        }
        const state = {
            token: newPickerToken(),
            stage: 'choosing',
            current: snap.current,
            models: snap.options.slice(0, MAX_BUTTONS),
            readAt: snap.readAt,
        };
        this.globalPickers.set(ck, state);
        await this.sendPicker(ref, state, snap.failures.length);
    }
    async sendPicker(ref, state, failureCount) {
        const currentText = formatGlobalSelection(state.current);
        const lines = [
            `当前全局默认模型：${currentText}（读取时刻 ${formatReadAt(state.readAt)}；可能被其他操作改变，确认时会再次核对）`,
        ];
        const currentAvailable = state.models.some((o) => o.provider === state.current.provider && o.model === state.current.model);
        if (!currentAvailable)
            lines.push(MSG.MODEL_CURRENT_UNAVAILABLE_HINT);
        if (failureCount > 0)
            lines.push(MSG.MODEL_PARTIAL_FAILURES(failureCount));
        lines.push('', '请选择新的全局默认模型（仅修改部署默认值，不改动已有会话当前的模型选择）：', '', MSG.GLOBAL_SCOPE, '');
        lines.push('列表与确认页 10 分钟内有效；重新发送 /model_global 或点「← 返回模型列表」刷新会生成新列表并使旧按钮失效。');
        const keyboard = {
            inline_keyboard: [
                ...state.models.map((o, i) => ([{
                        text: truncateButton(`${o.provider === state.current.provider && o.model === state.current.model ? '✓ ' : ''}${o.label}`),
                        callback_data: `${GLOBAL_MODEL_CB}${state.token}:${String(i)}`,
                    }])),
                [{ text: '← 返回模型列表', callback_data: BACK_GLOBAL_MODEL_CB }],
            ],
        };
        await this.trySend(ref, lines.join('\n'), keyboard);
    }
    // ── 回调状态机 ─────────────────────────────────────────────────────────────
    async handleCallback(ref, cq, data) {
        const tgUserId = cq.from?.id ?? 0;
        const ck = convKey(ref.chatId, ref.threadId);
        // 开放模式门禁（回调同样拒绝；零宿主写）。
        if (this.deps.allowAllUsers) {
            await this.safeAck(cq.id, '已停用');
            this.audit('refused-disabled', tgUserId, null, null, null);
            await this.trySend(ref, MSG.GLOBAL_DISABLED_OPEN_MODE);
            return;
        }
        // gmb（精确）：刷新列表/当前默认（新快照；不保存）。
        if (data === BACK_GLOBAL_MODEL_CB) {
            await this.safeAck(cq.id);
            await this.openOrRefreshPicker(ref, tgUserId);
            return;
        }
        // 其余 gmd/geff/gok/gx 均受 TTL 约束。
        const state = this.globalPickers.get(ck);
        if (state === undefined) {
            await this.answerStale(ref, cq);
            return;
        }
        // TTL：cq.message.date（秒）必须有限正数且 age ≤ 600。
        const date = cq.message?.date;
        const age = typeof date === 'number' && Number.isFinite(date) && date > 0 ? this.nowSec() - date : NaN;
        if (!Number.isFinite(age) || age > GLOBAL_PICKER_TTL_SEC || age < 0) {
            this.globalPickers.delete(ck);
            await this.answerStale(ref, cq);
            return;
        }
        if (data.startsWith(GLOBAL_MODEL_CB)) {
            await this.handleChooseModel(ref, cq, ck, state, data.slice(GLOBAL_MODEL_CB.length), tgUserId);
            return;
        }
        if (data.startsWith(GLOBAL_EFFORT_CB)) {
            await this.handleChooseEffort(ref, cq, ck, state, data.slice(GLOBAL_EFFORT_CB.length), tgUserId);
            return;
        }
        if (data.startsWith(GLOBAL_CONFIRM_CB)) {
            await this.handleConfirm(ref, cq, ck, state, data.slice(GLOBAL_CONFIRM_CB.length), tgUserId);
            return;
        }
        if (data.startsWith(GLOBAL_CANCEL_CB)) {
            await this.handleCancel(ref, cq, ck, state, data.slice(GLOBAL_CANCEL_CB.length));
            return;
        }
        // 未知 g* 前缀：不应到达（update-router 已分发），按 stale 兜底。
        await this.answerStale(ref, cq);
    }
    async answerStale(ref, cq) {
        await this.safeAck(cq.id, '列表已过期');
        await this.trySend(ref, MSG.GLOBAL_PICKER_STALE);
    }
    /**
     * 解析 `<token>:<index>` 并校验 token/stage；失败返回 undefined。
     * 索引用 parseIndexPayload（`^\d+$` 严格非负整数字面量）：拒绝空索引、`1e2`、
     * `0x10` 等 Number() 会误收的宽松形式（P2-1）。
     */
    parsePick(ck, state, raw, expectStage) {
        const sep = raw.indexOf(':');
        if (sep <= 0)
            return undefined;
        const token = raw.slice(0, sep);
        const index = parseIndexPayload(raw.slice(sep + 1));
        if (state.token !== token || state.stage !== expectStage)
            return undefined;
        if (index === undefined)
            return undefined;
        void ck;
        return { token, index };
    }
    async handleChooseModel(ref, cq, ck, state, raw, tgUserId) {
        const pick = this.parsePick(ck, state, raw, 'choosing');
        if (pick === undefined) {
            await this.answerStale(ref, cq);
            return;
        }
        const option = state.models[pick.index];
        if (option === undefined) {
            await this.answerStale(ref, cq);
            return;
        }
        const efforts = option.efforts ?? [];
        if (efforts.length > 1) {
            // 多档：暂存 pendingModel → 发 effort 页（零宿主写）。
            state.pendingModel = option;
            await this.safeAck(cq.id);
            await this.sendEffortPicker(ref, state, option);
            return;
        }
        // 单档/零档：直接进确认页。
        const target = efforts.length === 1
            ? { provider: option.provider, model: option.model, reasoningEffort: efforts[0].id }
            : { provider: option.provider, model: option.model };
        await this.enterConfirm(ref, cq, ck, state, target, tgUserId);
    }
    async sendEffortPicker(ref, state, option) {
        const efforts = option.efforts ?? [];
        const keyboard = {
            inline_keyboard: [
                ...efforts.map((e, j) => ([{
                        text: truncateButton(e.name || e.id),
                        callback_data: `${GLOBAL_EFFORT_CB}${state.token}:${String(j)}`,
                    }])),
                [{ text: '← 返回模型列表', callback_data: BACK_GLOBAL_MODEL_CB }],
            ],
        };
        await this.trySend(ref, `已选择：${option.label}\n现在请选择全局默认的推理深度：`, keyboard);
    }
    async handleChooseEffort(ref, cq, ck, state, raw, tgUserId) {
        const pick = this.parsePick(ck, state, raw, 'choosing');
        if (pick === undefined || state.pendingModel === undefined) {
            await this.answerStale(ref, cq);
            return;
        }
        const efforts = state.pendingModel.efforts ?? [];
        const effort = efforts[pick.index];
        if (effort === undefined) {
            await this.answerStale(ref, cq);
            return;
        }
        const option = state.pendingModel;
        const target = { provider: option.provider, model: option.model, reasoningEffort: effort.id };
        await this.enterConfirm(ref, cq, ck, state, target, tgUserId);
    }
    async enterConfirm(ref, cq, ck, state, target, tgUserId) {
        const normalized = normalizeSelection(target);
        // 已是当前默认：短路，不保存；删快照避免旧基线继续用。
        if (sameSelection(normalized, state.current)) {
            this.globalPickers.delete(ck);
            await this.safeAck(cq.id, '无需更改');
            await this.trySend(ref, MSG.GLOBAL_ALREADY(formatGlobalSelection(state.current)));
            this.audit('already', tgUserId, normalized, state.current, state.current);
            return;
        }
        // 新建 confirming 快照（同 state 换 token，旧 gmd/geff 失效；清 pendingModel）。
        state.stage = 'confirming';
        state.token = newPickerToken();
        state.pendingSelection = normalized;
        delete state.pendingModel;
        await this.safeAck(cq.id);
        await this.sendConfirmPage(ref, state);
    }
    effortLine(before, target) {
        // 同 provider/model 且 effort 不同（含一侧 undefined）才单列。
        if (before.provider !== target.provider || before.model !== target.model)
            return undefined;
        if ((before.reasoningEffort ?? '') === (target.reasoningEffort ?? ''))
            return undefined;
        return `${before.reasoningEffort ?? '适配器默认'} → ${target.reasoningEffort ?? '适配器默认'}`;
    }
    async sendConfirmPage(ref, state) {
        const target = state.pendingSelection;
        if (target === undefined)
            return;
        const currentText = formatGlobalSelection(state.current);
        const targetText = formatGlobalSelection(target);
        const line = this.effortLine(state.current, target);
        const keyboard = {
            inline_keyboard: [[
                    { text: '✅ 设为全局默认', callback_data: `${GLOBAL_CONFIRM_CB}${state.token}:1` },
                    { text: '✖ 取消', callback_data: `${GLOBAL_CANCEL_CB}${state.token}:0` },
                ]],
        };
        await this.trySend(ref, MSG.GLOBAL_CONFIRM(currentText, targetText, line, formatReadAt(state.readAt)), keyboard);
    }
    async handleCancel(ref, cq, ck, state, raw) {
        // 固定载荷：gx:<token>:0 仅取消。
        const sep = raw.indexOf(':');
        const token = sep >= 0 ? raw.slice(0, sep) : raw;
        const payload = sep >= 0 ? raw.slice(sep + 1) : '';
        if (token !== state.token || state.stage !== 'confirming' || payload !== '0') {
            await this.answerStale(ref, cq);
            return;
        }
        this.globalPickers.delete(ck);
        await this.safeAck(cq.id, '已取消');
        await this.trySend(ref, MSG.GLOBAL_CANCELLED);
    }
    async handleConfirm(ref, cq, ck, state, raw, tgUserId) {
        // 固定载荷：gok:<token>:1 仅确认保存。
        const sep = raw.indexOf(':');
        const token = sep >= 0 ? raw.slice(0, sep) : raw;
        const payload = sep >= 0 ? raw.slice(sep + 1) : '';
        if (token !== state.token || state.stage !== 'confirming' || payload !== '1' || state.pendingSelection === undefined) {
            await this.answerStale(ref, cq);
            return;
        }
        // 防同一确认重复入队。
        if (this.inflight.has(ck)) {
            await this.safeAck(cq.id, '正在保存…');
            return;
        }
        this.inflight.add(ck);
        const target = state.pendingSelection;
        const baseline = state.current;
        await this.safeAck(cq.id, '正在保存…');
        try {
            const result = await enqueueGlobalSave(() => saveGlobalDefault(this.deps.ctx, target, baseline), this.deps.timeoutMs ?? GLOBAL_SAVE_TIMEOUT_MS, {
                // N3：超时后迟到的 op settle → 审计 timeout-late（不再向 Telegram 发结果消息）。
                onLateSettle: () => {
                    this.audit('timeout-late', tgUserId, normalizeSelection(target), null, null, 'model/global-timeout');
                },
            });
            // 成功：删快照 + 审计 + 成功文案（通知失败只 warn，不反转已保存默认）。
            this.globalPickers.delete(ck);
            this.audit('success', tgUserId, result.target, result.before, result.after);
            try {
                await this.trySend(ref, MSG.GLOBAL_SET(formatGlobalSelection(result.after), formatGlobalSelection(result.before)));
            }
            catch (err) {
                this.deps.warn(`dsh-telegram-channel: global default saved but notify failed: new=${formatGlobalSelection(result.after)}；可用 /model_global 只读核对当前全局默认 (${this.deps.redact(err)})`);
            }
        }
        catch (err) {
            await this.handleSaveError(ref, ck, err, target, baseline, tgUserId);
        }
        finally {
            this.inflight.delete(ck);
        }
    }
    /** 保存失败按 code 映射（v3 §4.8.4 Board 处理）：删/留快照 + 文案 + 审计。 */
    async handleSaveError(ref, ck, err, target, baseline, tgUserId) {
        const code = err instanceof ModelSelectionError ? err.code : 'model/unknown';
        const observed = err instanceof ModelSelectionError
            ? err.observed
            : undefined;
        const before = observed?.before ?? baseline;
        const after = observed?.after ?? null;
        const detail = errorMessage(err);
        const result = auditResultForCode(code);
        switch (code) {
            case 'model/global-drift': {
                const actual = before;
                this.globalPickers.delete(ck);
                this.audit('drift', tgUserId, normalizeSelection(target), actual, actual);
                await this.trySend(ref, MSG.GLOBAL_DRIFT(formatGlobalSelection(actual)));
                return;
            }
            case 'model/global-already': {
                this.globalPickers.delete(ck);
                this.audit('already', tgUserId, normalizeSelection(target), before, before);
                await this.trySend(ref, MSG.GLOBAL_ALREADY(formatGlobalSelection(before)));
                return;
            }
            case 'model/global-timeout': {
                // 严格文案：不称失败/未更改；删快照；迟到只 warn/审计 timeout-late。
                this.globalPickers.delete(ck);
                this.audit('timeout', tgUserId, normalizeSelection(target), before, null, code);
                await this.trySend(ref, MSG.GLOBAL_TIMEOUT);
                return;
            }
            case 'model/save-frozen': {
                // N3：迟到 op 未 settle 前冻结；明确提示，不称成功/失败。
                this.audit('failed', tgUserId, normalizeSelection(target), before, after, code);
                await this.trySend(ref, detail);
                return;
            }
            case 'model/global-unsupported':
            case 'model/global-no-persist': {
                // 能力不可恢复：删快照。
                this.globalPickers.delete(ck);
                this.audit(result, tgUserId, normalizeSelection(target), before, after, code);
                await this.trySend(ref, code === 'model/global-no-persist' ? MSG.GLOBAL_NO_PERSIST : MSG.GLOBAL_MODEL_NOT_SUPPORTED());
                return;
            }
            case 'model/global-not-confirmed': {
                // 保留 confirming：可重试/取消。
                this.audit('not-confirmed', tgUserId, normalizeSelection(target), before, after, code);
                await this.trySend(ref, MSG.GLOBAL_FAILED_NOT_CONFIRMED);
                return;
            }
            case 'model/global-save-failed': {
                this.audit('failed', tgUserId, normalizeSelection(target), before, after, code);
                await this.trySend(ref, MSG.GLOBAL_FAILED_SAVE(detail));
                return;
            }
            case 'session/model-unavailable': {
                // 校验失败：保留 confirming。
                this.audit('validation-failed', tgUserId, normalizeSelection(target), before, after, code);
                await this.trySend(ref, MSG.GLOBAL_FAILED_VALIDATION(detail));
                return;
            }
            default: {
                this.audit('failed', tgUserId, normalizeSelection(target), before, after, code);
                await this.trySend(ref, MSG.GLOBAL_FAILED_SAVE(detail));
                return;
            }
        }
    }
}
/** 命令入口的能力/目录错误 → 文案（readGlobalDefaultAndCatalog 抛出）。 */
function describeGlobalEntryError(err) {
    const code = err instanceof ModelSelectionError ? err.code : 'model/unavailable';
    if (code === 'model/global-unsupported')
        return MSG.GLOBAL_MODEL_NOT_SUPPORTED();
    if (code === 'model/global-no-persist')
        return MSG.GLOBAL_NO_PERSIST;
    return MSG.MODEL_UNAVAILABLE(err instanceof Error ? err.message : String(err));
}
