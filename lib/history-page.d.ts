/**
 * history-page.ts —— 会话历史页（Track R 阶段 2，迁自 bridge.ts）。
 *
 * 职责：
 * - fetchHistoryPage：会话历史页读取（page() 优先、observeSession 日志游标、
 *   follow() snapshot 帧兜底——DSS 0.2 的 page({throughSeq:-1}) 返回空页的坑）；
 * - sessionLogCursor：不激活 Agent 的日志游标读取（sessionQuery.observeSession）；
 * - renderHistoryPage：原始记录 → Telegram 块（推理/工具调用按偏好折叠）；
 * - sendHistoryPage：发送一页历史 + 翻页/工具开关键盘；
 * - historyCursors Map 所有权与 M6 token（每页一个新 token，B5a hist/ht 回调
 *   校验）；H4 入口归属校验经 ownsSession 回调注入（不通过一律按过期处理）。
 *
 * 约束：本模块不得 import bridge（避免循环依赖）；client / ctx / ownsSession /
 * showHistoryTools / showReasoning / sendHtml / redact 经构造显式注入。
 * M7 范围说明：sendHistoryPage 不纳入 M7（历史页分块发送沿用 3500 字符缓冲，
 * 与 M7 的 deliverHtml 先渲染后切分路径无关）。
 */
import type { Context } from '@deepseek-ai/cordis';
import type { TelegramClientLike } from './client.js';
import { type ChatRef } from './topic-key.js';
/** Пролистать историю назад: hist:<token>:<beforeSeq>. */
export declare const HIST_CB = "hist:";
/** Переключить вызовы инструментов в истории: ht:<token>:on | ht:<token>:off. */
export declare const HIST_TOOLS_CB = "ht:";
/** chatId → 历史页游标快照（M6 token + 翻页/日志游标）。 */
export interface HistoryCursor {
    sessionId: string;
    /** M6：本页历史回调的 token（8 位 hex），sendPage 每次生成。 */
    token: string;
    /** Курсор для кнопки «Раньше» (earliestSeq показанной страницы). */
    beforeSeq?: number;
    /** beforeSeq, с которым была показана текущая страница: нужен для перерисовки. */
    prevBeforeSeq?: number;
    /** Лог-курсор сессии из snapshot-кадра: `page()` без него отдаёт пустую страницу. */
    cursor?: number;
}
export interface HistoryPageDeps {
    /** Telegram client used to send the page and its keyboard. */
    client: TelegramClientLike;
    /** Cordis context for sessionController / sessionQuery host resolution. */
    ctx: Context;
    /**
     * H4：history is readable only by the conversation bound to the session. Injected so
     * the ownership predicate stays owned by bridge (bindings map).
     */
    ownsSession: (ref: ChatRef, sessionId: string) => boolean;
    /** Whether this chat wants tool calls in /history (bridge reasoningPrefs/historyToolPrefs). */
    showHistoryTools: (chatId: number) => boolean;
    /** Whether this chat mirrors the model's reasoning (bridge reasoningPrefs). */
    showReasoning: (chatId: number) => boolean;
    /** Send pre-rendered HTML (bridge DeliveryLayer.sendHtml); thread-aware. */
    sendHtml: (ref: ChatRef, html: string) => Promise<void>;
    /** Error redaction before logging (token never reaches the log). */
    redact: (value: unknown) => string;
    /** Warn-level diagnostics (history page / snapshot failures). */
    warn: (message: string) => void;
}
/**
 * The history-page controller: owns the per-chat cursor snapshots (and their
 * M6 tokens) and sends one page of real session history at a time.
 */
export declare class HistoryPages {
    private readonly deps;
    /** convKey → курсор для листания истории (beforeSeq) и признак «есть ещё»（阶段 2 话题化）. */
    private readonly cursors;
    constructor(deps: HistoryPageDeps);
    /** The current cursor snapshot of a conversation, if any (handleCallback reads it). */
    getCursor(ref: ChatRef): HistoryCursor | undefined;
    /** Send a history page to the conversation: paging plus a tool-calls on/off toggle. */
    sendPage(ref: ChatRef, sessionId: string, beforeSeq?: number): Promise<void>;
    /**
     * One page of real session history: user/assistant messages, the model's
     * reasoning (spoiler) and — when the chat wants them — tool calls as spoilers.
     *
     * The whole trick is the cursor. `page({throughSeq: -1})` is NOT "latest" on
     * DSH 0.2: the host computes `end = min(throughSeq + 1, …) = 0` and returns an
     * empty page. That is the "Нет истории" bug — 0.12.x asked for `-1` and every
     * session answered "Сообщений в сессии пока нет". A page needs the Session's
     * log cursor, which comes from `sessionQuery.observeSession()` — the same
     * non-activating read `page()` itself does. Only when that service is out of
     * reach do we fall back to the `follow()` snapshot frame, because `follow()`
     * promotes a cold session into a live Agent.
     */
    private fetchHistoryPage;
    /**
     * Session log cursor without activating the Agent (`page()` needs it).
     * `observeSession(id, {projectionMode: 'none'})` is the same read the host's
     * own `page()` performs, so it has no side effects on the session.
     */
    private sessionLogCursor;
    /** Turn raw page records into Telegram blocks (reasoning and tool calls per prefs). */
    private renderHistoryPage;
    /** Controls under a history page: "earlier" (when known) + tool-calls toggle. */
    private historyKeyboard;
}
