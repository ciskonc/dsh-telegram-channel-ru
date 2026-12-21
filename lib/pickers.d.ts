import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { type CatalogSnapshot, type SessionRow, type WorkspaceRow } from './catalog.js';
import { type ModelOption } from './models.js';
import type { Binding } from './bindings-store.js';
import type { TelegramClientLike } from './client.js';
import { type ChatRef } from './topic-key.js';
export declare const WS_CB = "ws:";
export declare const SID_CB = "sid:";
export declare const BACK_WS_CB = "wb";
export declare const MODEL_CB = "mdl:";
/** Use eff: (not me:) — short prefix, no collision with other callbacks. */
export declare const EFFORT_CB = "eff:";
export declare const BACK_MODEL_CB = "mb";
/** Архивировать сессию из пикера: arc:<индекс в списке>. */
export declare const ARC_CB = "arc:";
/** Создать сессию в области: ns:<индекс области>. */
export declare const NEW_SID_CB = "ns:";
/** «Новый проект»: плагин ждёт путь следующим сообщением. */
export declare const NEW_WS_CB = "nw";
/** Вернуть сессию из архива: unarc:<индекс в списке архива>. */
export declare const UNARC_CB = "unarc:";
/** Показать архивные сессии области: arcl:<индекс области>. */
export declare const ARCLIST_CB = "arcl:";
/** Вернуться к списку сессий области: bs */
export declare const BACK_SESS_CB = "bs";
/**
 * M6：picker/history 回调的 8 位 hex token。所有有状态按钮携带
 * `<prefix><token>:<payload>`；token 与 bridge 内存中的 picker/historyCursors
 * 快照比对——快照一旦推进（新 picker、新历史页），旧按钮全部按过期处理，
 * 杜绝「列表内容变了但索引没变」的误操作。token 随机不透明，不落日志。
 */
export declare function newPickerToken(): string;
/** M6：三段式回调（token + payload）的解析结果。 */
export interface TokenCallback {
    token: string;
    payload: string;
}
/**
 * M6：解析 `<prefix><token>:<payload>`。token 必须是 8 位小写 hex；旧版无
 * token 格式（eff:0 / sid:0 / me:0 / bind:x …）返回 undefined，调用方一律按
 * 「列表已过期」应答，不执行任何副作用。
 */
export declare function parseTokenCallback(data: string, prefix: string): TokenCallback | undefined;
/** M6：payload 必须是合法的非负整数字面量（列表索引 / 历史序号）。 */
export declare function parseIndexPayload(payload: string): number | undefined;
/** 一个聊天的 picker 快照（迁自 bridge.ts 本地接口）。 */
export interface PickerState {
    /** M6：快照 token（8 位 hex）。setPicker 每次写入新生成；回调 token 不符即过期。 */
    token: string;
    workspaces: WorkspaceRow[];
    /** индекс области, чьи сессии сейчас показаны (для кнопок создания/архива) */
    workspaceIndex?: number;
    sessions: SessionRow[];
    catalog?: CatalogSnapshot;
    models?: ModelOption[];
    pendingModel?: ModelOption;
}
export interface PickersDeps {
    /** Telegram client used to send the picker messages. */
    client: TelegramClientLike;
    /** Cordis context for loadSessionModels / selectSessionModel / resolveSessionTitle. */
    ctx: Context;
    /** Resolve (and cache) the catalog; supplied by bridge so lastCatalog stays owned there. */
    resolveCatalog: () => Promise<CatalogSnapshot>;
    /** Project (workspace) label of a session, for the archived picker body. */
    projectLabel: (sessionId: string, cwd?: string) => string | undefined;
    /** Binding of a conversation, if any; undefined when unbound（阶段 2 话题化）. */
    bindingFor: (ref: ChatRef) => Binding | undefined;
    /** Drop a conversation's binding when its session can no longer be resumed. */
    onBindingStale: (ref: ChatRef) => void;
    /** Resume / fetch the live agent of a session; undefined on failure. */
    ensureLiveAgent: (sessionId: string) => Promise<Agent | undefined>;
    /** Warn-level diagnostics (model picker / model selection failures). */
    warn: (message: string) => void;
    /** Error redaction before logging (token never reaches the log). */
    redact: (value: unknown) => string;
}
/** «1 сессия / 2 сессии / 5 сессий»（迁自 bridge.ts；仅选择器文案使用）。 */
export declare function ruCount(n: number, one: string, few: string, many: string): string;
/**
 * The picker board: owns the picker / pendingModels / titleCache maps and the
 * M6 token lifecycle, and builds+sends every picker message. Ownership and
 * semantics moved here from bridge unchanged.
 */
export declare class PickersBoard {
    private readonly deps;
    /** convKey → picker 快照（阶段 2 话题化：同 chatId 不同话题各一份，token 不串）。 */
    private readonly pickers;
    /** Session names fetched from host projections, keyed by id and updatedAt. */
    private readonly titleCache;
    /** convKey → model awaiting reasoning-effort pick (kept outside picker so list refreshes won't drop it). */
    private readonly pendingModels;
    constructor(deps: PickersDeps);
    /** The current picker snapshot of a conversation, if any (handleCallback reads it). */
    get(ref: ChatRef): PickerState | undefined;
    /**
     * M6：所有 picker 快照写入的唯一入口——每次写入生成新 token，旧按钮全部
     * 按过期处理。返回写入的快照（生成按钮时用它的 token）。
     */
    setPicker(ref: ChatRef, state: Omit<PickerState, 'token'>): PickerState;
    /** M6：保留内容、刷新 token——模型切换成功后旧 mdl:/eff: 按钮全部失效。 */
    invalidatePicker(ref: ChatRef): void;
    /** Drop a conversation's picker snapshot (unbind / new project / stop). */
    deletePicker(ref: ChatRef): void;
    /**
     * M6：记下等待推理深度选择的模型（mdl: 点击多 effort 时）。同时写回当前
     * picker 的 pendingModel，供 eff: 回调读取。
     */
    setPendingModel(ref: ChatRef, option: ModelOption): void;
    /** stop() / unbind cleanup: drop picker and pending-model state. */
    clear(): void;
    /**
     * Button caption for one session: `N. <name> <state>`. The name is the Web
     * session title (the catalog falls back to `workspace · date`), so the phone
     * list reads like the desktop sidebar instead of bare numbers.
     * ▶ = the session is live in memory, ▷ = parked (resumed on attach).
     */
    private sessionButtonText;
    /**
     * Fill in real session names for the rows the picker is about to show.
     * `sessions.list` leaves cold sessions without a projection block, so ask the
     * host per session (cached by updatedAt) — that is what makes a button read
     * like the Web sidebar instead of "workspace · date".
     */
    private ensureSessionNames;
    sendWorkspacePicker(ref: ChatRef, existing?: CatalogSnapshot): Promise<void>;
    sendSessionPicker(ref: ChatRef, workspaceIndex: number): Promise<void>;
    /** Archived sessions of one workspace, each with a restore button. */
    sendArchivedInWorkspace(ref: ChatRef, workspaceIndex: number): Promise<void>;
    /** List archived sessions with one-tap restore. */
    sendArchivedPicker(ref: ChatRef): Promise<void>;
    sendModelPicker(ref: ChatRef): Promise<void>;
    sendEffortPicker(ref: ChatRef, option: ModelOption): Promise<void>;
    applyModel(ref: ChatRef, callbackId: string, option: ModelOption, reasoningEffort?: string): Promise<void>;
    /** answerCallbackQuery 包装：失败只 warn，不外溢（v3 §4.5 safeAck）。 */
    private safeAck;
    /** sendMessage 包装：带 threadId；失败只 warn（不改变已发生的状态）。 */
    private trySend;
    /** /find <text>: search session titles and folders, then bind with a button. */
    sendFindResults(ref: ChatRef, query?: string): Promise<void>;
}
