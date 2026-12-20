import { randomUUID } from 'node:crypto';
import { resolveApiProxy } from './apiproxy.js';
import { hostService } from './host-api.js';
function unwrap(res) {
    const r = res;
    if (r?.result?.ok === true)
        return r.result.value;
    return undefined;
}
function unwrapError(res) {
    const r = res;
    if (r?.result && r.result.ok === false) {
        const err = r.result.error;
        if (!err)
            return 'rpc failed';
        return err.code ? `${err.code}: ${err.message ?? ''}`.trim() : (err.message ?? 'rpc failed');
    }
    return undefined;
}
async function call(fn, payload) {
    if (typeof fn !== 'function')
        throw new Error('apiProxy sessions API unavailable');
    return fn({ rpcId: randomUUID(), payload });
}
// HostModelCatalog / HostSessionController 已迁至 host-api.ts（Track R 阶段 1：
// ModelCatalogShape / SessionControllerHost），消除内联平行定义。
function hostController(ctx) {
    return hostService(ctx, 'sessionController');
}
function optionsFromGroups(groups) {
    const options = [];
    for (const group of groups ?? []) {
        for (const m of group.models ?? []) {
            options.push({
                provider: group.id,
                model: m.id,
                label: `${group.name}/${m.name}`,
                efforts: m.reasoning?.efforts?.map((e) => ({ id: e.id, name: e.name })),
            });
        }
    }
    return options;
}
export async function loadSessionModels(ctx, sessionId) {
    const api = resolveApiProxy(ctx);
    if (!api?.sessions?.models)
        return loadSessionModelsFromHost(ctx);
    const raw = await call(api.sessions.models, { sessionId });
    const value = unwrap(raw);
    if (!value) {
        throw new Error(unwrapError(raw) ?? 'failed to load session models');
    }
    const options = [];
    for (const group of value.groups ?? []) {
        for (const m of group.models ?? []) {
            options.push({
                provider: group.id,
                model: m.id,
                label: `${group.name}/${m.name}`,
                efforts: m.reasoning?.efforts?.map((e) => ({ id: e.id, name: e.name })),
            });
        }
    }
    return {
        current: value.current,
        routable: value.routable,
        options,
    };
}
export async function selectSessionModel(ctx, sessionId, selection) {
    const api = resolveApiProxy(ctx);
    if (!api?.sessions?.selectModel)
        return selectSessionModelOnHost(ctx, sessionId, selection);
    // Omit undefined reasoningEffort — some validators treat explicit undefined as invalid.
    const payload = {
        sessionId,
        provider: selection.provider,
        model: selection.model,
    };
    if (selection.reasoningEffort !== undefined && selection.reasoningEffort !== '') {
        payload.reasoningEffort = selection.reasoningEffort;
    }
    const raw = await call(api.sessions.selectModel, payload);
    const value = unwrap(raw);
    if (!value?.selected) {
        throw new Error(unwrapError(raw) ?? 'failed to select model');
    }
    return value.selected;
}
/** Model catalog straight from the host service (no apiProxy on DSH 0.2). */
async function loadSessionModelsFromHost(ctx) {
    const controller = hostController(ctx);
    const callHost = controller?.modelCatalog;
    if (typeof callHost !== 'function') {
        throw new Error('宿主未返回模型列表：apiProxy 与 sessionController.modelCatalog 均不可用');
    }
    const catalog = await callHost.call(controller);
    const current = catalog?.default;
    if (!current?.provider || !current?.model) {
        throw new Error('宿主返回了空的模型目录');
    }
    return {
        current,
        routable: (catalog?.routableProviders?.length ?? 0) > 0 || (catalog?.groups?.length ?? 0) > 0,
        options: optionsFromGroups(catalog?.groups),
    };
}
/** Install a model selection through the host service (no apiProxy on DSH 0.2). */
async function selectSessionModelOnHost(ctx, sessionId, selection) {
    const controller = hostController(ctx);
    const callHost = controller?.selectModel;
    if (typeof callHost !== 'function') {
        throw new Error('宿主不支持切换模型：apiProxy 与 sessionController.selectModel 均不可用');
    }
    const request = { sessionId, provider: selection.provider, model: selection.model };
    if (selection.reasoningEffort !== undefined && selection.reasoningEffort !== '') {
        request.reasoningEffort = selection.reasoningEffort;
    }
    const res = await callHost.call(controller, request);
    if (!res?.selected)
        throw new Error('宿主未确认模型切换');
    return res.selected;
}
export function formatModel(sel) {
    const base = `${sel.provider}/${sel.model}`;
    return sel.reasoningEffort ? `${base} (${sel.reasoningEffort})` : base;
}
