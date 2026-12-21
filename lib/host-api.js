/**
 * host-api.ts —— 统一宿主服务解析与类型化接口（Track R 阶段 1，迁自 bridge/catalog/models）。
 *
 * 职责：
 * - 宿主服务解析：`hostService`（cordis 多路径读取）、`serviceOf`（get + 自有属性兜底）、
 *   `debugLog`（解析诊断日志）。原先并存于三处的解析机制在此收敛。
 * - 类型化接口：`SessionControllerHost` / `WorkspaceRegistryHost` / `SessionQueryHost` /
 *   `CommandsRuntimeHost` / `ProjectionRegistryHost`，以及 QuestionSeam / ApprovalSeam 的
 *   请求形状。替换 bridge×7、catalog、models 中的内联 `hostService<{...}>` 与内联接口定义。
 *
 * 约束：本模块不得 import bridge / catalog / models（避免循环依赖）；只依赖宿主类型与 Node 内建。
 * 所有类型均为结构镜像（structural mirror），避免引入额外的宿主包依赖。
 */
import { appendFileSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
// ── 诊断日志（迁自 catalog.ts）──────────────────────────────────────────────
// cordis logger 到不了 journal，诊断落文件；hostService 的每次解析尝试都记录，
// 使回退事后可解释而非静默。
/**
 * Diagnostics land in a file: the cordis logger does not reach the journal, so
 * a silent fallback would otherwise be invisible.
 */
export function debugLog(line) {
    try {
        const home = process.env.DSH_HOME ?? join(homedir(), '.dsh');
        const file = join(home, 'telegram-channel-debug.log');
        try {
            if (statSync(file).size > 256_000)
                return;
        }
        catch {
            mkdirSync(join(file, '..'), { recursive: true });
        }
        appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
    }
    catch {
        // diagnostics must never break the bot
    }
}
/**
 * Read a host service through every route cordis offers: strict `get`, loose
 * `get(name, false)` (returns services whose providing fiber is not ACTIVE),
 * the plain property, and the root context. Each attempt is logged, so a
 * fallback is explainable after the fact instead of silent.
 */
export function hostService(ctx, name) {
    const reader = ctx;
    const attempts = [
        ['get', () => (typeof reader.get === 'function' ? reader.get.call(ctx, name) : undefined)],
        ['get-loose', () => (typeof reader.get === 'function' ? reader.get.call(ctx, name, false) : undefined)],
        ['property', () => reader[name]],
        ['root-get-loose', () => {
                const root = reader.root;
                return typeof root?.get === 'function' ? root.get.call(root, name, false) : undefined;
            }],
    ];
    for (const [label, read] of attempts) {
        let value;
        try {
            value = read();
        }
        catch (err) {
            debugLog(`hostService ${name} [${label}]: threw ${String(err)}`);
            continue;
        }
        if (value !== undefined && value !== null) {
            debugLog(`hostService ${name} [${label}]: ok`);
            return value;
        }
        debugLog(`hostService ${name} [${label}]: undefined`);
    }
    return undefined;
}
/**
 * 按名称解析宿主服务（迁自 bridge 的 serviceOf 私有方法）。
 * Cordis 需 ctx.get；mock/plain ctx 走自有属性兜底。与 hostService 的差别：
 * 只走 loose get + 自有属性两条路径，且不写诊断日志（/compact、/status 的热路径）。
 */
export function serviceOf(ctx, name) {
    const c = ctx;
    if (typeof c.get === 'function') {
        try {
            const via = c.get(name, false);
            if (via)
                return via;
        }
        catch {
            // 服务未装配或当前 ctx 不可解析
        }
    }
    try {
        if (Object.prototype.hasOwnProperty.call(ctx, name)) {
            return ctx[name];
        }
    }
    catch {
        // proxy ctx：无 inject 直接读属性会抛错，忽略
    }
    return undefined;
}
/**
 * 严格解析宿主服务（DSH 0.3 模型适配）：只走 `ctx.get(name, true)`，未注册/抛错/
 * undefined/null 一律返回 undefined（不做 loose get / root / 自有属性兜底）。
 * 用于 `agentDefaultModel` / `configEditor` / `modelController` / `llm` /
 * `sessionController.resolveAgent` 等 0.3 服务的存在性判定——避免把「服务未注册」
 * 误判为可用。plain mock 的 `get` 忽略 strict 参数，仍可被测试注入。
 */
export function strictService(ctx, name) {
    const reader = ctx;
    if (typeof reader.get !== 'function')
        return undefined;
    try {
        const value = reader.get(name, true);
        if (value === undefined || value === null)
            return undefined;
        return value;
    }
    catch {
        return undefined;
    }
}
// ── 线格式与辅助类型 ────────────────────────────────────────────────────────
/**
 * Deadline for one host `sessionController` / `sessionQuery` call that requires
 * an AbortSignal. The host starts such methods with `signal.throwIfAborted()`,
 * so a signal is mandatory; the bound only stops a wedged persistence read from
 * hanging the call forever. 阶段 2 起由 media / history-page 等拆分模块共用
 * （迁自 bridge.ts，Track R 阶段 2）。
 */
export const HOST_CALL_TIMEOUT_MS = 20_000;
