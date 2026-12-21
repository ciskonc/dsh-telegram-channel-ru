/**
 * session-ops.ts —— 会话/代理/目录辅助（Track R 阶段 3，迁自 bridge.ts）。
 *
 * 职责（原样搬迁，不做行为改造、不新增开关/参数）：
 * - 目录：resolveCatalog / prefetchCatalog（apiProxy 优先、liveAgents 兜底、空目录
 *   最后兜底），lastCatalog 缓存与 invalidate；
 * - 会话名：sessionLabelFor（异步，投影取名并回写 catalog 行）/ sessionLabel（同步）/
 *   projectLabel（注册表匹配，否则 cwd basename）；
 * - 子代理识别：isSubagentSessionId（header.origin 权威 + catalog origin 兜底 +
 *   subagentSessions/probedOrigins 学习缓存）；
 * - 代理生命周期：liveAgents / findLiveAgent / ensureLiveAgent（冷会话 resume）；
 * - 工作区与统计：workspaceOf（目录优先、agent cwd 兜底）/ readRuntimeValues
 *   （sessionProjections 快照）；
 * - 绑定聊天查询：boundChatsFor（H4 回答面）。
 *
 * 状态所有权：lastCatalog / subagentSessions / probedOrigins 随迁至本模块；
 * bindings 以 bridge 拥有的引用注入，redact 经回调注入（依赖 bridge 的 token）。
 * 本模块不得 import bridge（避免循环依赖），也不与 update-router 互相 import。
 */
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { type CatalogSnapshot } from './catalog.js';
import type { StatusRuntime, StatusWorkspace } from './status.js';
import type { Binding } from './bindings-store.js';
import { type ChatRef } from './topic-key.js';
export interface SessionOpsDeps {
    /** Cordis context for agents / loadCatalog / resolveSessionTitle / describeAgent / serviceOf. */
    ctx: Context;
    /** 绑定表（chatId 键）：会话名回退与 boundChatsFor 的数据源。 */
    bindings: Map<string, Binding>;
    /** Error redaction before logging (token never reaches the log). */
    redact: (value: unknown) => string;
}
/**
 * 会话操作板：目录、会话名、子代理识别、代理生命周期、工作区与统计。
 * 所有权与语义自 bridge 原样迁出，行为不变。
 */
export declare class SessionOps {
    private readonly deps;
    /** Последний загруженный каталог — источник имён сессий для уведомлений. */
    private lastCatalog?;
    /**
     * Session ids the bridge has learned are a subagent's own log. `session.header.origin`
     * answers this synchronously for a live session; the catalog's `origin` is the
     * fallback for an id seen only on disk. Remembered so one look suffices.
     */
    private readonly subagentSessions;
    /** Session ids already inspected for a subagent marker (diagnostics only). */
    private readonly probedOrigins;
    constructor(deps: SessionOpsDeps);
    resolveCatalog(): Promise<CatalogSnapshot>;
    /** Human name of a session for lifecycle notifications. */
    /**
     * Async label for notifications: when the catalog row has no real title yet
     * (`named === false`), ask the host for the session projections — that yields
     * the session title or its first message instead of an id tail. The result is
     * cached back into the catalog row so later events are cheap.
     */
    sessionLabelFor(sessionId: string): Promise<string>;
    sessionLabel(sessionId: string): string;
    /** Project (workspace) a session belongs to: registry match, else cwd basename. */
    projectLabel(sessionId: string, cwd?: string): string | undefined;
    /** Warm the catalog so notifications can name sessions and projects. */
    prefetchCatalog(): void;
    /**
     * Is this the log of a subagent's own run? Such a session is real and durable
     * but it is *not* a conversation: nothing is ever bound to it, nobody asks it
     * questions from Telegram, and its lifecycle ("started / running / finished")
     * is exactly the noise the owner does not want on the phone — the parent's
     * turn already reports the outcome. The header is authoritative for a live
     * session; the catalog row (filled from `sessionController.list()`, where the
     * picker already hides these) covers an id seen only on disk.
     */
    isSubagentSessionId(sessionId: string, session?: unknown): boolean;
    /**
     * H4: conversations actually bound to this session — the answer surface for
     * ask_user_question and approvals. Broadcast observers (/notify every) are
     * deliberately excluded: answerable buttons must never reach a chat that
     * does not own the session.
     *
     * 阶段 2 话题化：返回 ChatRef[]（带 Binding.threadId）；是否真正带 thread
     * 出站由 bridge 注入层的 normalizeRef 决定（topicsActive=false 时强制不带）。
     */
    boundChatsFor(sessionId: string): ChatRef[];
    /** 目录是否已收录该会话（EventMirror 的 catalogHasSession 注入用）。 */
    catalogHasSession(sessionId: string): boolean;
    /** 丢弃目录缓存（unarchive 后会话列表变化，下次解析重取）。 */
    invalidateCatalog(): void;
    private liveAgents;
    findLiveAgent(sessionId: string): Agent | undefined;
    /** Resume cold sessions when needed; never dispose the returned handle. */
    ensureLiveAgent(sessionId: string): Promise<Agent | undefined>;
    /** 按 sessionId 解析工作区：apiProxy 目录优先，冷/热会话均可用；退化为 agent cwd。 */
    workspaceOf(sessionId: string, agent: Agent | undefined): Promise<StatusWorkspace | undefined>;
    /** 从 sessionProjections 快照读 Web 底部同款统计（sessionStats/tokenUsage/contextPressure）。 */
    readRuntimeValues(agent: Agent): StatusRuntime | undefined;
}
