import { debugLog, hostService, HOST_CALL_TIMEOUT_MS, } from './host-api.js';
import { contentToText, reasoningToText } from './content.js';
import { escapeHtml, markdownToHtml } from './format.js';
import { spoilerBlock } from './render.js';
import { MSG } from './commands.js';
import { boundedSet, CACHE_LIMIT } from './bounded.js';
import { newPickerToken } from './pickers.js';
import { convKey } from './topic-key.js';
/** Пролистать историю назад: hist:<token>:<beforeSeq>. */
export const HIST_CB = 'hist:';
/** Переключить вызовы инструментов в истории: ht:<token>:on | ht:<token>:off. */
export const HIST_TOOLS_CB = 'ht:';
/**
 * The history-page controller: owns the per-chat cursor snapshots (and their
 * M6 tokens) and sends one page of real session history at a time.
 */
export class HistoryPages {
    deps;
    /** convKey → курсор для листания истории (beforeSeq) и признак «есть ещё»（阶段 2 话题化）. */
    cursors = new Map();
    constructor(deps) {
        this.deps = deps;
    }
    /** The current cursor snapshot of a conversation, if any (handleCallback reads it). */
    getCursor(ref) {
        return this.cursors.get(convKey(ref.chatId, ref.threadId));
    }
    /** Send a history page to the conversation: paging plus a tool-calls on/off toggle. */
    async sendPage(ref, sessionId, beforeSeq) {
        // H4 defense-in-depth: history is readable only by the conversation bound to the
        // session — a nonce or legacy button from anywhere else goes stale here.
        if (!this.deps.ownsSession(ref, sessionId)) {
            await this.deps.client.sendMessage(ref.chatId, MSG.PICKER_STALE, undefined, undefined, undefined, ref.threadId);
            return;
        }
        const tools = this.deps.showHistoryTools(ref.chatId);
        // M6：每页一个新 token，开头就建条目——空页/无更多页也带可校验的 token。
        const token = newPickerToken();
        const key = convKey(ref.chatId, ref.threadId);
        const known = this.cursors.get(key);
        boundedSet(this.cursors, key, {
            sessionId,
            token,
            ...(known?.sessionId === sessionId
                ? { beforeSeq: known.beforeSeq, prevBeforeSeq: known.prevBeforeSeq, cursor: known.cursor }
                : {}),
        }, CACHE_LIMIT);
        // The host's page() reader needs the session log cursor. Reuse the stored
        // one ONLY when paging backwards (an "earlier" page, beforeSeq set) so it
        // keeps the snapshot it was taken from; a fresh latest-page request
        // (beforeSeq undefined) must re-derive the cursor via sessionLogCursor(),
        // otherwise events since the last /history stay invisible and the chat is
        // stuck on the very first (stale) page forever.
        const cursor = beforeSeq !== undefined && known?.sessionId === sessionId
            ? known.cursor
            : undefined;
        const page = await this.fetchHistoryPage(sessionId, beforeSeq, 10, {
            tools,
            reasoning: this.deps.showReasoning(ref.chatId),
        }, cursor);
        if (!page) {
            await this.deps.client.sendMessage(ref.chatId, '历史不可用：宿主未返回会话页面。', undefined, undefined, undefined, ref.threadId);
            return;
        }
        if (page.blocks.length === 0) {
            const empty = beforeSeq === undefined ? '该会话还没有消息。' : '没有更早的消息。';
            // Nothing rendered, but the toggle still has to be reachable (the last page
            // may hold nothing except hidden tool calls).
            await this.deps.client.sendMessage(ref.chatId, empty, undefined, this.historyKeyboard(false, tools, undefined, token), undefined, ref.threadId);
            return;
        }
        // Group events into messages below the Telegram limit.
        let buffer = '';
        const flush = async () => {
            if (!buffer.trim())
                return;
            await this.deps.sendHtml(ref, buffer);
            buffer = '';
        };
        for (const block of page.blocks) {
            if (buffer.length + block.length > 3500)
                await flush();
            buffer = buffer ? `${buffer}\n\n${block}` : block;
        }
        await flush();
        boundedSet(this.cursors, key, {
            sessionId,
            token,
            beforeSeq: page.earliestSeq,
            prevBeforeSeq: beforeSeq,
            ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
        }, CACHE_LIMIT);
        await this.deps.client.sendMessage(ref.chatId, page.hasMore ? '已显示最新消息。更早的：' : '已显示全部会话历史。', undefined, this.historyKeyboard(page.hasMore, tools, page.earliestSeq, token), undefined, ref.threadId);
    }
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
    async fetchHistoryPage(sessionId, beforeSeq, maxMessages = 10, opts = { tools: true, reasoning: true }, cursor) {
        // Records / Address 局部别名已迁至 host-api.ts（HistoryRecord / HistoryAddress）。
        const controller = hostService(this.deps.ctx, 'sessionController');
        if (!controller) {
            debugLog('fetchHistoryPage: no sessionController on this host');
            return undefined;
        }
        const { page, follow } = controller;
        if (typeof page !== 'function' && typeof follow !== 'function') {
            debugLog('fetchHistoryPage: sessionController has neither page() nor follow()');
            return undefined;
        }
        const address = { kind: 'session', sessionId };
        const logCursor = typeof cursor === 'number' ? cursor : await this.sessionLogCursor(sessionId);
        // The cheap, non-activating read — newest page or an older one via beforeSeq.
        if (typeof page === 'function' && logCursor !== undefined) {
            try {
                const res = await page.call(controller, {
                    address,
                    throughSeq: logCursor,
                    maxMessages,
                    ...(beforeSeq === undefined ? {} : { beforeSeq }),
                }, AbortSignal.timeout(HOST_CALL_TIMEOUT_MS));
                return this.renderHistoryPage(res?.records, Boolean(res?.hasMore), logCursor, opts);
            }
            catch (err) {
                // Compacted/rotated log or a stale cursor: re-derive it and retry once.
                debugLog(`history page(throughSeq=${logCursor}, beforeSeq=${beforeSeq}) failed: ${String(err)}`);
            }
        }
        // Last resort: the host's snapshot frame carries the cursor, but follow()
        // activates a cold session, so this path is deliberately second.
        if (typeof follow === 'function') {
            try {
                const stream = follow.call(controller, { address, maxMessages }, AbortSignal.timeout(HOST_CALL_TIMEOUT_MS));
                for await (const frame of stream) {
                    if (frame?.type !== 'snapshot')
                        continue;
                    return this.renderHistoryPage(frame.records, Boolean(frame.hasMore), frame.cursor, opts);
                }
                debugLog('history follow: stream ended without a snapshot frame');
                return undefined;
            }
            catch (err) {
                this.deps.warn(`dsh-telegram-channel: history snapshot failed: ${this.deps.redact(err)}`);
                debugLog(`history follow failed: ${String(err)}`);
                return undefined;
            }
        }
        // Host with page() but neither a cursor source nor follow(): the old call.
        // On DSH 0.2 this yields an empty page (see the comment above), but a host
        // that accepts -1 still answers instead of failing the command.
        if (typeof page === 'function') {
            try {
                const res = await page.call(controller, {
                    address,
                    throughSeq: -1,
                    maxMessages,
                    ...(beforeSeq === undefined ? {} : { beforeSeq }),
                }, AbortSignal.timeout(HOST_CALL_TIMEOUT_MS));
                return this.renderHistoryPage(res?.records, Boolean(res?.hasMore), cursor, opts);
            }
            catch (err) {
                this.deps.warn(`dsh-telegram-channel: history page failed: ${this.deps.redact(err)}`);
                debugLog(`fetchHistoryPage failed: ${String(err)}`);
                return undefined;
            }
        }
        return undefined;
    }
    /**
     * Session log cursor without activating the Agent (`page()` needs it).
     * `observeSession(id, {projectionMode: 'none'})` is the same read the host's
     * own `page()` performs, so it has no side effects on the session.
     */
    async sessionLogCursor(sessionId) {
        const query = hostService(this.deps.ctx, 'sessionQuery');
        const observe = query?.observeSession;
        if (typeof observe !== 'function')
            return undefined;
        let observation;
        try {
            observation = await observe.call(query, sessionId, {
                signal: AbortSignal.timeout(HOST_CALL_TIMEOUT_MS),
                projectionMode: 'none',
            });
            return typeof observation?.cursor === 'number' ? observation.cursor : undefined;
        }
        catch (err) {
            debugLog(`sessionQuery.observeSession failed: ${String(err)}`);
            return undefined;
        }
        finally {
            const dispose = observation?.[Symbol.dispose];
            if (typeof dispose === 'function') {
                try {
                    dispose.call(observation);
                }
                catch { }
            }
        }
    }
    /** Turn raw page records into Telegram blocks (reasoning and tool calls per prefs). */
    renderHistoryPage(records, hasMore, cursor, opts) {
        const blocks = [];
        let earliest;
        for (const record of records ?? []) {
            const event = record?.event;
            if (!event?.type)
                continue;
            if (typeof event.seq === 'number' && (earliest === undefined || event.seq < earliest))
                earliest = event.seq;
            const data = (event.data ?? {});
            if (event.type === 'user/message') {
                if (data.source?.kind !== undefined && data.source.kind !== 'user')
                    continue;
                const text = contentToText(data.message?.content);
                if (text.trim())
                    blocks.push(`👤 <b>你</b>\n${escapeHtml(text)}`);
            }
            else if (event.type === 'assistant/message') {
                const content = data.message?.content;
                const text = contentToText(content);
                // Reasoning first, like the live mirror: thought → answer.
                const reasoning = opts.reasoning ? reasoningToText(content).trim() : '';
                if (reasoning.length > 0)
                    blocks.push(spoilerBlock(MSG.REASONING_TITLE, reasoning));
                if (text.trim())
                    blocks.push(`🤖 <b>助手</b>\n${markdownToHtml(text)}`);
            }
            else if (event.type === 'tool/call') {
                if (!opts.tools)
                    continue;
                const args = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? {});
                blocks.push(spoilerBlock(`🛠 ${String(data.name ?? 'tool')}`, args));
            }
        }
        return { blocks, earliestSeq: earliest, hasMore, ...(cursor === undefined ? {} : { cursor }) };
    }
    /** Controls under a history page: "earlier" (when known) + tool-calls toggle. */
    historyKeyboard(hasMore, tools, earliestSeq, token) {
        const rows = [];
        if (hasMore && earliestSeq !== undefined) {
            rows.push([{ text: MSG.HISTORY_EARLIER, callback_data: `${HIST_CB}${token}:${earliestSeq}` }]);
        }
        rows.push([{
                text: tools ? MSG.HISTORY_TOOLS_ON : MSG.HISTORY_TOOLS_OFF,
                callback_data: `${HIST_TOOLS_CB}${token}:${tools ? 'off' : 'on'}`,
            }]);
        return { inline_keyboard: rows };
    }
}
