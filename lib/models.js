import { strictService, } from './host-api.js';
import { MSG } from './commands.js';
/** 带错误码的模型选择错误（code 供 describeModelError 映射文案）。 */
export class ModelSelectionError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
        this.name = 'ModelSelectionError';
    }
}
// ── 纯函数（global-default.ts 复用；不依赖宿主）──────────────────────────────
/** 只保留非空 string 的 provider/model；reasoningEffort 仅非空 string 时带上。 */
export function normalizeSelection(sel) {
    const provider = typeof sel.provider === 'string' ? sel.provider.trim() : '';
    const model = typeof sel.model === 'string' ? sel.model.trim() : '';
    const effort = typeof sel.reasoningEffort === 'string' ? sel.reasoningEffort.trim() : '';
    return effort.length > 0 ? { provider, model, reasoningEffort: effort } : { provider, model };
}
/** provider/model/effort 比较（undefined 与缺失等价）。 */
export function sameSelection(a, b) {
    return a.provider === b.provider
        && a.model === b.model
        && (a.reasoningEffort ?? '') === (b.reasoningEffort ?? '');
}
export function formatModel(sel) {
    const base = `${sel.provider}/${sel.model}`;
    return sel.reasoningEffort ? `${base} (${sel.reasoningEffort})` : base;
}
function errorMessage(err) {
    return err instanceof Error ? err.message : String(err);
}
/** 读 agent.session.seq（changed 判定用；不可得返回 undefined）。 */
function readSeq(agent) {
    const seq = agent?.session?.seq;
    return typeof seq === 'number' && Number.isFinite(seq) ? seq : undefined;
}
/** 读 agent.model.current()（归一化；不可得返回 undefined）。 */
function readAgentCurrent(agent) {
    const model = agent?.model;
    const current = model?.current?.();
    if (!current || typeof current.provider !== 'string' || typeof current.model !== 'string')
        return undefined;
    return normalizeSelection(current);
}
// ── S 态门禁与解析 ───────────────────────────────────────────────────────────
/**
 * S 态入口门禁：仅检查公开 `sessionController.resolveAgent` 是否为函数。
 * 不读 binding、不探测其它服务；C/L 态（旧宿主/仅 catalog 的中间版本）返回 false。
 */
export function hasSessionOnlyHost(ctx) {
    const sc = strictService(ctx, 'sessionController');
    return typeof sc?.resolveAgent === 'function';
}
/**
 * 经公开 `resolveAgent` 解析会话 agent（热会话返回 live、冷会话 resume、子代理拒绝）。
 * 失败抛 `ModelSelectionError`（保留宿主错误码）；成功返回 agent 对象。
 */
export async function resolveModelSessionAgent(ctx, sessionId) {
    const sc = strictService(ctx, 'sessionController');
    if (typeof sc?.resolveAgent !== 'function') {
        throw new ModelSelectionError('model/session-only-unsupported', '当前 DSH 版本不支持仅会话模型切换，请升级到 0.3。');
    }
    const result = (await sc.resolveAgent.call(sc, sessionId));
    if (result && typeof result === 'object' && 'error' in result && result.error) {
        const err = result.error;
        throw new ModelSelectionError(typeof err.code === 'string' && err.code.length > 0 ? err.code : 'model/resolve-unavailable', typeof err.message === 'string' && err.message.length > 0 ? err.message : '宿主未能解析该会话。');
    }
    const agent = result && typeof result === 'object' && 'agent' in result ? result.agent : undefined;
    if (!agent || typeof agent !== 'object') {
        throw new ModelSelectionError('model/resolve-unavailable', '宿主未返回可用的会话 Agent。');
    }
    return agent;
}
// ── 目录读取（modelController.catalog）───────────────────────────────────────
/** 从 catalog.groups 归一化候选（带 defaultEffort）；global-default 复用。 */
export function optionsFromCatalog(catalog) {
    const options = [];
    for (const group of (catalog.groups ?? [])) {
        for (const m of group.models ?? []) {
            if (typeof m.id !== 'string' || m.id.length === 0)
                continue;
            options.push({
                provider: String(group.id ?? ''),
                model: m.id,
                label: `${String(group.name ?? group.id ?? '')}/${String(m.name ?? m.id)}`,
                efforts: m.reasoning?.efforts
                    ?.filter((e) => typeof e.id === 'string' && e.id.length > 0)
                    .map((e) => ({ id: String(e.id), name: String(e.name ?? e.id) })),
                ...(typeof m.reasoning?.defaultEffort === 'string' && m.reasoning.defaultEffort.length > 0
                    ? { defaultEffort: m.reasoning.defaultEffort }
                    : {}),
            });
        }
    }
    return options;
}
/**
 * 读取会话模型目录（DSH 0.3：`modelController.catalog()`）。
 * `agent` 可选：传入时用 `agent.model.current()` 作为 current（更实时），否则用
 * catalog.default。目录服务缺失/调用失败抛 `ModelSelectionError('model/unavailable')`。
 */
export async function loadSessionModels(ctx, sessionId, agent) {
    void sessionId;
    const mc = strictService(ctx, 'modelController');
    if (typeof mc?.catalog !== 'function') {
        throw new ModelSelectionError('model/unavailable', '宿主未返回模型列表：modelController.catalog 不可用');
    }
    const catalog = (await mc.catalog.call(mc)) ?? {};
    const options = optionsFromCatalog(catalog);
    const routable = (catalog.routableProviders?.length ?? 0) > 0 || (catalog.groups?.length ?? 0) > 0;
    const current = readAgentCurrent(agent) ?? normalizeSelection(catalog.default ?? { provider: '', model: '' });
    const currentAvailable = options.some((o) => o.provider === current.provider && o.model === current.model);
    const failures = (catalog.failures ?? [])
        .map((f) => ({
        id: typeof f.id === 'string' ? f.id : '',
        name: typeof f.name === 'string' ? f.name : '',
        message: typeof f.message === 'string' ? f.message : '',
    }))
        .filter((f) => f.id.length > 0);
    return {
        current,
        routable,
        options,
        source: 'modelController.catalog',
        currentAvailable,
        failures,
    };
}
// ── 仅会话写原语 ─────────────────────────────────────────────────────────────
/**
 * 仅会话切换模型（DSH 0.3）：resolveAgent → llm 校验 → `agent.model.select`。
 * 返回**裸 normalized** selection。任何失败抛 `ModelSelectionError`（零全局写）。
 */
export async function selectSessionModel(ctx, sessionId, selection, options) {
    const sc = strictService(ctx, 'sessionController');
    const llm = strictService(ctx, 'llm');
    if (typeof sc?.resolveAgent !== 'function'
        || typeof llm?.isModelInCatalog !== 'function'
        || typeof llm?.resolveCallConfig !== 'function') {
        throw new ModelSelectionError('model/session-only-unsupported', '当前 DSH 版本不支持仅会话模型切换，请升级到 0.3。');
    }
    // 先归一化 + 非空校验：空选择直接拒绝，零 resume——resolveAgent 之前完成，避免
    // 冷会话因空选择被 resume 而产生 marker 等会话副作用（P2-3）。
    const normalized = normalizeSelection(selection);
    if (normalized.provider.length === 0 || normalized.model.length === 0) {
        throw new ModelSelectionError('session/model-unavailable', '缺少 provider 或 model。');
    }
    const agent = await resolveModelSessionAgent(ctx, sessionId);
    const model = agent.model;
    if (!model || typeof model.select !== 'function' || typeof model.current !== 'function') {
        throw new ModelSelectionError('model/session-only-unsupported', '当前宿主缺少仅会话切换所需能力（agent.model）。');
    }
    // 校验：不在目录 / 校验抛错 → session/model-unavailable（不写）。
    let inCatalog;
    try {
        inCatalog = await llm.isModelInCatalog.call(llm, normalized.provider, normalized.model);
    }
    catch (err) {
        throw new ModelSelectionError('session/model-unavailable', errorMessage(err));
    }
    if (!inCatalog) {
        throw new ModelSelectionError('session/model-unavailable', 'Select an available model before sending a message.');
    }
    try {
        await llm.resolveCallConfig.call(llm, { ...normalized });
    }
    catch (err) {
        throw new ModelSelectionError('session/model-unavailable', errorMessage(err));
    }
    // 仅会话写：agent.model.select（同值 no-op；用 session.seq 判定 changed）。
    const seqBefore = readSeq(agent);
    try {
        model.select.call(model, normalized);
    }
    catch (err) {
        throw new ModelSelectionError('model/append-failed', errorMessage(err));
    }
    const seqAfter = readSeq(agent);
    const changed = seqBefore === undefined || seqAfter === undefined ? true : seqBefore !== seqAfter;
    if (options?.onOutcome !== undefined) {
        try {
            options.onOutcome({ changed });
        }
        catch {
            // onOutcome 是纯通知：异常不影响切换结果（席A P2-2）。
        }
    }
    return normalized;
}
// ── 错误 → 用户文案映射 ──────────────────────────────────────────────────────
/** 选择阶段（applyModel catch）错误映射（v3 §4.9 B）。 */
export function describeModelError(err) {
    const code = err instanceof ModelSelectionError ? err.code : undefined;
    const detail = err instanceof Error ? err.message : String(err);
    switch (code) {
        case 'model/session-only-unsupported':
            return MSG.MODEL_SESSION_ONLY_UNSUPPORTED;
        case 'session/model-unavailable':
            return MSG.MODEL_SELECT_UNAVAILABLE(detail);
        case 'session/writer-held':
            return MSG.MODEL_FAILED_IN_USE;
        case 'session/not-found':
            return MSG.MODEL_FAILED_NOT_FOUND;
        case 'session/agent-busy':
            return MSG.MODEL_FAILED_SUBAGENT;
        case 'model/resolve-unavailable':
            return MSG.MODEL_FAILED_UNAVAILABLE(detail);
        case 'model/append-failed':
            return MSG.MODEL_FAILED_APPEND(detail);
        default:
            return MSG.MODEL_FAILED(detail);
    }
}
/** 目录/解析阶段（sendModelPicker）错误映射（v3 §4.9 A）。 */
export function describeSessionResolveError(err) {
    const code = err instanceof ModelSelectionError ? err.code : undefined;
    const detail = err instanceof Error ? err.message : String(err);
    switch (code) {
        case 'session/not-found':
            return '会话不存在或已被删除，无法列出模型。请重新发送 /sessions 选择可用会话。';
        case 'session/writer-held':
            return MSG.MODEL_FAILED_IN_USE;
        case 'session/agent-busy':
            return '该会话当前由子代理托管，无法切换模型。';
        case 'model/resolve-unavailable':
            return MSG.MODEL_FAILED_UNAVAILABLE(detail);
        case 'model/session-only-unsupported':
            return MSG.MODEL_SESSION_ONLY_UNSUPPORTED;
        default:
            return MSG.MODEL_FAILED_UNAVAILABLE(detail);
    }
}
