import { EnvHttpProxyAgent, fetch as undiciFetch } from 'undici';
/**
 * An error the Bot API itself reported (`ok: false`). Retrying it would be
 * pointless — the same request would fail the same way.
 */
class TelegramApiError extends Error {
}
/** Cap on the messageThreads fallback map (design D5): oldest entries evict first. */
const MESSAGE_THREADS_LIMIT = 2_000;
/** A usable topic id: a positive integer. Anything else means "no thread". */
function isTopicThreadId(value) {
    return typeof value === 'number' && Number.isInteger(value) && value > 0;
}
function resolveProxyUrl() {
    return (process.env.HTTPS_PROXY
        || process.env.HTTP_PROXY
        || process.env.https_proxy
        || process.env.http_proxy
        || undefined);
}
/**
 * Node's global `fetch` ignores HTTP(S)_PROXY unless `NODE_USE_ENV_PROXY=1`.
 * Undici's EnvHttpProxyAgent honors the env vars (and NO_PROXY).
 */
function createDefaultFetch() {
    if (!resolveProxyUrl())
        return globalThis.fetch;
    const agent = new EnvHttpProxyAgent();
    const proxied = ((input, init) => undiciFetch(input, {
        ...init,
        dispatcher: agent,
    }));
    return proxied;
}
export class TelegramClient {
    token;
    fetchImpl;
    baseUrl;
    pollingTimeoutSec;
    requestTimeoutMs;
    fileTimeoutMs;
    maxDownloadBytes;
    maxDownloadConcurrency;
    /** downloadFile semaphore: currently running downloads + FIFO waiter queue. */
    downloadActive = 0;
    downloadWaiters = [];
    /**
     * `${chatId}:${messageId}` → topic id, for messages this client sent into a
     * topic. Only a fallback for callbacks whose `message` lacks the thread id
     * (phase-0 G4: they carry it, so this stays defensive); lost on restart.
     * Bounded: past the cap the oldest registration (Map insertion order) goes.
     */
    messageThreads = new Map();
    constructor(token, options = {}) {
        if (!token) {
            throw new Error('bot token is required');
        }
        this.token = token;
        this.fetchImpl = options.fetch ?? createDefaultFetch();
        this.baseUrl = options.baseUrl ?? 'https://api.telegram.org';
        this.pollingTimeoutSec = options.pollingTimeoutSec ?? 30;
        this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
        this.fileTimeoutMs = options.fileTimeoutMs ?? 120_000;
        this.maxDownloadBytes = options.maxDownloadBytes ?? 20 * 1024 * 1024;
        this.maxDownloadConcurrency = Math.max(1, options.maxDownloadConcurrency ?? 2);
    }
    redact(message) {
        return message.split(this.token).join('***');
    }
    /** Register a message sent into a topic so a thread-less callback can find it (D5). */
    rememberThread(chatId, messageId, threadId) {
        const key = `${chatId}:${messageId}`;
        // Re-setting an existing key keeps its position, so delete first: the
        // eviction below then drops the least recently registered entry first.
        this.messageThreads.delete(key);
        this.messageThreads.set(key, threadId);
        while (this.messageThreads.size > MESSAGE_THREADS_LIMIT) {
            const oldest = this.messageThreads.keys().next();
            if (oldest.done === true)
                break;
            this.messageThreads.delete(oldest.value);
        }
    }
    /** Topic id of a message this client sent into a topic, when remembered. */
    threadOfMessage(chatId, messageId) {
        return this.messageThreads.get(`${chatId}:${messageId}`);
    }
    async call(method, body, signal) {
        const url = `${this.baseUrl}/bot${this.token}/${method}`;
        // A long poll holds the request open for `pollingTimeoutSec`; give it a grace
        // margin so a healthy poll is never cut short, while a wedged connection
        // still times out instead of pinning the bridge forever. Every other method
        // gets the plain per-request deadline.
        const deadlineMs = method === 'getUpdates'
            ? (this.pollingTimeoutSec + 15) * 1000
            : this.requestTimeoutMs;
        let lastError;
        for (let attempt = 1; attempt <= 2; attempt += 1) {
            // Each attempt gets a FRESH deadline: a retry must not inherit the
            // previous attempt's (already spent) timeout.
            const attemptController = new AbortController();
            const timer = setTimeout(() => attemptController.abort(), deadlineMs);
            try {
                const init = {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                };
                if (body !== undefined) {
                    init.body = JSON.stringify(body);
                }
                // Merge the per-attempt deadline with the caller's signal: a shutdown or
                // config reload aborts the request immediately; only the deadline fires
                // on its own when Telegram goes quiet.
                init.signal = signal === undefined
                    ? attemptController.signal
                    : AbortSignal.any([attemptController.signal, signal]);
                const response = await this.fetchImpl(url, init);
                const json = (await response.json());
                if (!json.ok) {
                    throw new TelegramApiError(json.description ?? 'Telegram API error');
                }
                return json.result;
            }
            catch (err) {
                lastError = err;
                // A Bot API error (bad token, unknown method) will not fix itself.
                if (err instanceof TelegramApiError)
                    break;
                // Shutting down or reloading the bridge must not be retried.
                if (signal?.aborted)
                    break;
                // An internal deadline expiry or a transport failure is worth one more
                // try: a reverse proxy that closes an idle keep-alive connection makes
                // the next request on that socket fail with ECONNRESET, and undici dials
                // a fresh one on retry.
                if (attempt < 2)
                    continue;
            }
            finally {
                clearTimeout(timer);
            }
        }
        const message = lastError instanceof Error ? lastError.message : String(lastError);
        throw new Error(this.redact(message));
    }
    async getMe() {
        return this.call('getMe');
    }
    async getChat(chatId) {
        return this.call('getChat', { chat_id: chatId });
    }
    async getUpdates(offset, signal) {
        const body = {
            timeout: this.pollingTimeoutSec,
            allowed_updates: ['message', 'callback_query'],
        };
        if (offset !== undefined) {
            body.offset = offset;
        }
        return this.call('getUpdates', body, signal);
    }
    async sendMessage(chatId, text, parseMode, replyMarkup, disableNotification, messageThreadId) {
        const body = { chat_id: chatId, text };
        if (parseMode !== undefined) {
            body.parse_mode = parseMode;
        }
        if (replyMarkup !== undefined) {
            body.reply_markup = replyMarkup;
        }
        if (disableNotification !== undefined) {
            body.disable_notification = disableNotification;
        }
        const threadId = isTopicThreadId(messageThreadId) ? messageThreadId : undefined;
        if (threadId !== undefined) {
            body.message_thread_id = threadId;
        }
        const message = await this.call('sendMessage', body);
        if (threadId !== undefined && typeof message.message_id === 'number') {
            this.rememberThread(chatId, message.message_id, threadId);
        }
        return message;
    }
    async editMessageText(chatId, messageId, text, parseMode, replyMarkup) {
        const body = { chat_id: chatId, message_id: messageId, text };
        if (parseMode !== undefined)
            body.parse_mode = parseMode;
        if (replyMarkup !== undefined)
            body.reply_markup = replyMarkup ?? { inline_keyboard: [] };
        return this.call('editMessageText', body);
    }
    async editMessageReplyMarkup(chatId, messageId, replyMarkup) {
        return this.call('editMessageReplyMarkup', {
            chat_id: chatId,
            message_id: messageId,
            reply_markup: replyMarkup ?? { inline_keyboard: [] },
        });
    }
    async deleteMessage(chatId, messageId) {
        return this.call('deleteMessage', { chat_id: chatId, message_id: messageId });
    }
    async sendRichMessage(chatId, markdown, messageThreadId) {
        const body = {
            chat_id: chatId,
            rich_message: {
                markdown,
                skip_entity_detection: true,
            },
        };
        const threadId = isTopicThreadId(messageThreadId) ? messageThreadId : undefined;
        if (threadId !== undefined) {
            body.message_thread_id = threadId;
        }
        const message = await this.call('sendRichMessage', body);
        if (threadId !== undefined && typeof message.message_id === 'number') {
            this.rememberThread(chatId, message.message_id, threadId);
        }
        return message;
    }
    async sendChatAction(chatId, action, messageThreadId) {
        const body = { chat_id: chatId, action };
        if (isTopicThreadId(messageThreadId)) {
            body.message_thread_id = messageThreadId;
        }
        return this.call('sendChatAction', body);
    }
    async answerCallbackQuery(callbackQueryId, text) {
        const body = { callback_query_id: callbackQueryId };
        if (text !== undefined)
            body.text = text;
        return this.call('answerCallbackQuery', body);
    }
    async setMyCommands(commands) {
        return this.call('setMyCommands', { commands });
    }
    async setMyDescription(description) {
        return this.call('setMyDescription', { description });
    }
    async setMyShortDescription(shortDescription) {
        return this.call('setMyShortDescription', { short_description: shortDescription });
    }
    async setMySettings(settings) {
        return this.call('setMySettings', { ...settings });
    }
    async createForumTopic(chatId, name, opts) {
        return this.call('createForumTopic', {
            chat_id: chatId,
            name,
            ...(opts === undefined ? {} : opts),
        });
    }
    async editForumTopic(chatId, messageThreadId, name) {
        return this.call('editForumTopic', {
            chat_id: chatId,
            message_thread_id: messageThreadId,
            name,
        });
    }
    async pinChatMessage(chatId, messageId) {
        return this.call('pinChatMessage', { chat_id: chatId, message_id: messageId });
    }
    async unpinChatMessage(chatId, messageId) {
        return this.call('unpinChatMessage', { chat_id: chatId, message_id: messageId });
    }
    async getFile(fileId) {
        return this.call('getFile', { file_id: fileId });
    }
    /**
     * Reject anything that is not a plain relative TG file path: traversal (`..`),
     * absolute paths, drive letters, scheme-bearing URLs (http:/https:/file:) and
     * control characters all leave the `file/bot<token>/` prefix we control and
     * could redirect the request or escape the intended directory.
     */
    validateDownloadPath(filePath) {
        const invalid = 'Telegram file path must be a plain relative path';
        if (typeof filePath !== 'string' || filePath.length === 0)
            throw new Error(invalid);
        if (/[\u0000-\u001f\u007f?#]/.test(filePath))
            throw new Error(invalid);
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(filePath))
            throw new Error(invalid);
        if (filePath.startsWith('/') || filePath.startsWith('\\'))
            throw new Error(invalid);
        for (const segment of filePath.split(/[/\\]/)) {
            if (segment === '..' || segment === '.')
                throw new Error(invalid);
        }
    }
    async acquireDownloadSlot() {
        if (this.downloadActive < this.maxDownloadConcurrency) {
            this.downloadActive += 1;
            return;
        }
        await new Promise((resolve) => {
            this.downloadWaiters.push(resolve);
        });
        // The slot is handed over directly by the releaser; no counter bump here.
    }
    releaseDownloadSlot() {
        const next = this.downloadWaiters.shift();
        if (next !== undefined) {
            // Hand the slot straight to the next waiter; the counter stays put.
            next();
        }
        else {
            this.downloadActive -= 1;
        }
    }
    /** Read a response body without ever buffering more than maxDownloadBytes. */
    async readBoundedBody(response) {
        const tooBig = `Telegram file exceeds the ${String(this.maxDownloadBytes)}-byte download limit`;
        const body = response.body;
        if (body === null || typeof body.getReader !== 'function') {
            const buf = new Uint8Array(await response.arrayBuffer());
            if (buf.byteLength > this.maxDownloadBytes)
                throw new Error(tooBig);
            return buf;
        }
        const reader = body.getReader();
        const chunks = [];
        let total = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            if (value === undefined)
                continue;
            total += value.byteLength;
            if (total > this.maxDownloadBytes) {
                // Cancel instead of waiting for arrayBuffer(): a hostile or misconfigured
                // server must not be able to drive unbounded memory growth.
                await reader.cancel().catch(() => { });
                throw new Error(tooBig);
            }
            chunks.push(value);
        }
        const out = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
            out.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return out;
    }
    async downloadFile(filePath) {
        let slotAcquired = false;
        try {
            this.validateDownloadPath(filePath);
            await this.acquireDownloadSlot();
            slotAcquired = true;
            const url = `${this.baseUrl}/file/bot${this.token}/${filePath}`;
            const attemptController = new AbortController();
            const timer = setTimeout(() => attemptController.abort(), this.fileTimeoutMs);
            try {
                const response = await this.fetchImpl(url, { signal: attemptController.signal });
                if (!response.ok) {
                    throw new Error(`Telegram file download failed: HTTP ${String(response.status)}`);
                }
                const declared = Number(response.headers.get('content-length'));
                if (Number.isFinite(declared) && declared > this.maxDownloadBytes) {
                    throw new Error(`Telegram file exceeds the ${String(this.maxDownloadBytes)}-byte download limit`);
                }
                return await this.readBoundedBody(response);
            }
            finally {
                clearTimeout(timer);
            }
        }
        catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            throw new Error(this.redact(message));
        }
        finally {
            if (slotAcquired)
                this.releaseDownloadSlot();
        }
    }
}
