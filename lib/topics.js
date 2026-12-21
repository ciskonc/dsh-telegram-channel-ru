/**
 * topics.ts —— 私聊话题工作台（方案 C 阶段 3，Bot API 10.5）。
 *
 * 职责（编排器；不 import bridge，全部经注入回调，避免循环依赖）：
 * - 状态：读写 `TopicsState`（overviewThreadId / boardMessageId / migratedAt /
 *   enabled / bySession），随 bindings 文件 `topics` 顶层键持久化；
 * - 激活 `activate()`：能力检测 → setMySettings(开) → getMe(username) → 建总览
 *   话题 + 状态板 → D8 迁移旧绑定；任一步失败回滚降级（D2）；
 * - 回退 `deactivate()`：best-effort setMySettings(关) + topicsActive=false；
 * - 话题创建/绑定：ensureTopicForSession（tb:pick / 总览里 /new）、onSessionBound
 *   （会话话题里 /sessions）、onSessionUnbound / onSessionArchived（D12 📁 改名）；
 * - 状态改名（D9）：onTurnStart/onTurnEnd → editForumTopic，每话题节流窗口内
 *   合并最终态（默认 10s）；
 * - 总览板（D10/D15）：scheduleBoardEdit 节流（默认 1.5s）→ editMessageText，
 *   最多 8 行 + 溢出提示 + 每会话「打开话题」url 深链按钮 + 「➕ 新话题」；
 * - tb:new / tb:pick 回调（H4：只接受总览话题内点击 + 8 位 hex token 快照）。
 *
 * 阶段 0 实测结论的落实：G2（主线程无 message_thread_id → 无 generalThreadId）、
 * G4（回调自带 thread）、G9（**不**调 pinChatMessage——置顶条会在主线程也显示）。
 */
import { randomUUID } from 'node:crypto';
import { convKey, truncateTopicName } from './topic-key.js';
import { MSG, TB_NEW_CB, TB_PICK_CB, } from './commands.js';
/** 话题状态 emoji（D9）。completed 用 🏁（U+1F3C1）：实测 Telegram 话题图标
 * 不识别 ✅（U+2705）——API 接受但 Web 把 ✅ 从标题剥离后无法渲染，降级为
 * 文字头像；🏁 被正确提取为图片 icon（语义=终点/完成，与 🟢 区分度高）。 */
export const TOPIC_ICONS = {
    running: '🟢',
    completed: '🏁',
    idle: '⚪',
    error: '⚠️',
    archived: '📁',
};
/** 总览话题的固定名称（D3）。 */
export const OVERVIEW_TOPIC_NAME = '📌 DSH 总览';
/** 8 位 hex token（M6 风格，tb: 回调快照用）。 */
function newTopicToken() {
    return randomUUID().replace(/-/g, '').slice(0, 8);
}
export class TopicsWorkbench {
    static DEFAULT_RENAME_THROTTLE_MS = 10_000;
    static DEFAULT_BOARD_THROTTLE_MS = 1_500;
    /** D15：状态板最多列 8 个会话话题。 */
    static MAX_BOARD_ROWS = 8;
    /** D15：板子文本字节上限（4096 留余量）。 */
    static MAX_BOARD_BYTES = 4000;
    deps;
    renameThrottleMs;
    boardThrottleMs;
    /** 话题运行时是否激活（bridge.topicsActive 的镜像；activate 成功置 true）。 */
    active = false;
    /** 激活并发保护：进行中的 activate 复用同一 promise。 */
    activating;
    /** getMe 缓存的 bot username（deep link 用）。 */
    botUsername;
    /** 改名节流：threadId(字符串) → 待执行的最终话题名。 */
    pendingRenames = new Map();
    renameTimers = new Map();
    /** 板子编辑节流定时器。 */
    boardTimer;
    /** 总览板「➕ 新话题」的稳定 token（per chat，不随板子刷新变）。 */
    boardNewTokens = new Map();
    /** tb:new 点击后的会话选择器快照（per chat）：一次性 token + 候选会话（含标题）。 */
    pickSnapshots = new Map();
    constructor(deps) {
        this.deps = deps;
        this.renameThrottleMs = deps.renameThrottleMs ?? TopicsWorkbench.DEFAULT_RENAME_THROTTLE_MS;
        this.boardThrottleMs = deps.boardThrottleMs ?? TopicsWorkbench.DEFAULT_BOARD_THROTTLE_MS;
    }
    // ── 只读访问器 ────────────────────────────────────────────────────────────
    isActive() { return this.active; }
    getState() { return this.deps.getTopics(); }
    getOverviewThreadId() { return this.deps.getTopics()?.overviewThreadId; }
    getBoardMessageId() { return this.deps.getTopics()?.boardMessageId; }
    getBotUsername() { return this.botUsername; }
    /** 话题深链（D10）：`https://t.me/<bot>/<threadId>`；username 缺失则 undefined。 */
    deepLink(threadId) {
        return this.botUsername === undefined ? undefined : `https://t.me/${this.botUsername}/${String(threadId)}`;
    }
    /** 该 thread 是否为总览话题（D11：总览话题只读 + tb: 按钮只在总览生效）。 */
    isOverviewThread(threadId) {
        const overview = this.getOverviewThreadId();
        return overview !== undefined && threadId === overview;
    }
    /** 会话已映射的话题（D4 冲突检测用）。 */
    topicForSession(sessionId) {
        const entry = this.deps.getTopics()?.bySession[sessionId];
        return entry === undefined ? undefined : { threadId: entry.threadId };
    }
    // ── 激活 / 回退 ────────────────────────────────────────────────────────────
    /**
     * 激活话题模式（D2/D3）。幂等 + 并发安全：已激活直接 true；进行中的调用复用
     * 同一 promise。任一步失败回滚 setMySettings(关) 并返回 false（降级 legacy）。
     */
    activate(chatId) {
        this.activating ??= this.doActivate(chatId).finally(() => { this.activating = undefined; });
        return this.activating;
    }
    async doActivate(chatId) {
        if (this.active)
            return true;
        const target = chatId ?? this.deps.chatId();
        if (target === undefined) {
            this.deps.warn('dsh-telegram-channel: topics mode needs a chat id to activate; waiting for the first update');
            return false;
        }
        const client = this.deps.client;
        // a. 能力检测（Bot API 10.5 方法 + 反代可能不转发）。
        if (typeof client.setMySettings !== 'function'
            || typeof client.createForumTopic !== 'function'
            || typeof client.editForumTopic !== 'function') {
            this.deps.warn('dsh-telegram-channel: topics mode unavailable (Bot API topic methods missing); staying in legacy mode');
            return false;
        }
        let state = this.deps.getTopics();
        if (state === undefined || state.chatId !== target) {
            // 单 chat 模型：topics 状态绑定到一个私聊 chatId（切换用户时重建）。
            state = { version: 1, chatId: target, bySession: {} };
            this.deps.setTopics(state);
        }
        // b. 开启 bot 级话题（幂等：已 enabled 跳过，避免重复 setMySettings）。
        if (state.enabled !== true) {
            try {
                await client.setMySettings({
                    has_topics_enabled: true,
                    has_topic_sidebar: true,
                    allows_users_to_create_topics: false,
                });
                state.enabled = true;
            }
            catch (err) {
                this.deps.warn(`dsh-telegram-channel: topics activate failed at setMySettings (${this.deps.redact(err)}); staying in legacy mode`);
                return false;
            }
        }
        // c. getMe username（deep link 必需；缺失则回滚降级）。
        if (this.botUsername === undefined) {
            try {
                const me = await client.getMe();
                if (typeof me.username !== 'string' || me.username.length === 0) {
                    this.deps.warn('dsh-telegram-channel: getMe returned no username; topics mode needs it for deep links — rolling back');
                    await this.rollback();
                    return false;
                }
                this.botUsername = me.username;
            }
            catch (err) {
                this.deps.warn(`dsh-telegram-channel: topics activate failed at getMe (${this.deps.redact(err)}); rolling back`);
                await this.rollback();
                return false;
            }
        }
        // d. 总览话题 + 状态板（G9：不 pin）。
        if (state.overviewThreadId === undefined) {
            try {
                const topic = await client.createForumTopic(target, OVERVIEW_TOPIC_NAME);
                state.overviewThreadId = topic.message_thread_id;
            }
            catch (err) {
                this.deps.warn(`dsh-telegram-channel: topics activate failed at createForumTopic overview (${this.deps.redact(err)}); rolling back`);
                await this.rollback();
                return false;
            }
            await this.sendBoardMessage(target, state.overviewThreadId);
        }
        else if (state.boardMessageId === undefined) {
            // 总览在但板子消息缺失（旧状态/板子被删）→ 补发一条。
            await this.sendBoardMessage(target, state.overviewThreadId);
        }
        // e. D8 迁移旧绑定（幂等）。
        await this.migrateLegacy(target, state);
        // e2. 旧 ✅ icon 归一化为 🏁 + 对应话题名就地改名（Telegram 不识别 ✅）。
        await this.normalizeLegacyIcons(state);
        // f. 成功。
        this.deps.persist();
        this.deps.setActive(true);
        this.active = true;
        this.scheduleBoardEdit();
        return true;
    }
    /** D2 回滚：best-effort 关闭话题 + 清 enabled（不抛）。 */
    async rollback() {
        try {
            await this.deps.client.setMySettings?.({ has_topics_enabled: false });
        }
        catch {
            // best-effort：回滚失败不叠加（已降级 legacy）。
        }
        const state = this.deps.getTopics();
        if (state !== undefined && state.enabled === true) {
            state.enabled = false;
            this.deps.persist();
        }
    }
    /**
     * 回退（D2/回滚）：关闭 bot 级话题 + topicsActive=false。bridge 在
     * topicsMode=false 且 topics.enabled===true 时调一次（并清 enabled）。
     */
    async deactivate() {
        this.active = false;
        this.deps.setActive(false);
        const state = this.deps.getTopics();
        if (state !== undefined)
            state.enabled = false;
        try {
            await this.deps.client.setMySettings?.({ has_topics_enabled: false });
        }
        catch (err) {
            this.deps.warn(`dsh-telegram-channel: topics deactivate failed (${this.deps.redact(err)})`);
        }
        this.deps.persist();
    }
    /** stop() 清理：清所有节流定时器与快照（不关话题——重启不应关话题）。 */
    dispose() {
        for (const timer of this.renameTimers.values())
            clearTimeout(timer);
        this.renameTimers.clear();
        this.pendingRenames.clear();
        if (this.boardTimer !== undefined)
            clearTimeout(this.boardTimer);
        this.boardTimer = undefined;
        this.pickSnapshots.clear();
        this.boardNewTokens.clear();
    }
    // ── D8 迁移（幂等）─────────────────────────────────────────────────────────
    /**
     * 把 `chatId:0` 的旧绑定迁到话题：为每个旧绑定建话题、记 bySession、把 Binding
     * 改写到 `chatId:threadId`（删 `:0`）、写 migratedAt。创建失败保留旧绑定并
     * warn、不写 migratedAt（下次重试）；已迁移的会话（bySession 有）只补写绑定，
     * 不重复建话题。无旧绑定 → 直接标记 migratedAt（幂等）。
     */
    async migrateLegacy(chatId, state) {
        if (state.migratedAt !== undefined)
            return;
        const legacyKey = convKey(chatId, undefined);
        const legacy = [];
        for (const [key, b] of this.deps.bindings) {
            if (key === legacyKey && b.chatId === chatId)
                legacy.push(b);
        }
        if (legacy.length === 0) {
            state.migratedAt = new Date().toISOString();
            return;
        }
        let allOk = true;
        for (const b of legacy) {
            try {
                let entry = state.bySession[b.sessionId];
                if (entry === undefined) {
                    const title = this.deps.sessionTitle(b.sessionId);
                    const topic = await this.deps.client.createForumTopic(chatId, truncateTopicName(TOPIC_ICONS.idle, title));
                    entry = { threadId: topic.message_thread_id, name: title, icon: TOPIC_ICONS.idle };
                    state.bySession[b.sessionId] = entry;
                }
                // 绑定改写到话题 convKey（删旧 :0 槽位）。
                this.deps.bindings.delete(legacyKey);
                this.deps.bindings.set(convKey(chatId, entry.threadId), { ...b, threadId: entry.threadId });
            }
            catch (err) {
                this.deps.warn(`dsh-telegram-channel: topics migration failed for session ${b.sessionId} (${this.deps.redact(err)}); legacy binding kept`);
                allOk = false;
            }
        }
        if (allOk)
            state.migratedAt = new Date().toISOString();
    }
    /**
     * 旧 state 兼容：bySession 里持久化的 '✅'（旧 completed icon，Telegram 话题
     * 图标不识别）归一化为 TOPIC_ICONS.completed（🏁），并直接 editForumTopic 把
     * 对应话题名改成 `🏁 <title>`——失败只 warn，不阻止激活（icon 已归一化并
     * persist，重启后不再重试改名；板子由 activate 末尾的 scheduleBoardEdit 刷新）。
     * 幂等：归一化后再次 activate 不会重复改名。
     */
    async normalizeLegacyIcons(state) {
        let changed = false;
        for (const [sessionId, entry] of Object.entries(state.bySession)) {
            if (entry.icon !== '✅')
                continue;
            entry.icon = TOPIC_ICONS.completed;
            changed = true;
            const title = entry.name ?? this.deps.sessionTitle(sessionId);
            try {
                await this.deps.client.editForumTopic(state.chatId, entry.threadId, truncateTopicName(TOPIC_ICONS.completed, title));
            }
            catch (err) {
                this.deps.warn(`dsh-telegram-channel: legacy icon rename failed for session ${sessionId} (${this.deps.redact(err)})`);
            }
        }
        if (changed)
            this.deps.persist();
    }
    // ── 状态改名（D9，节流）────────────────────────────────────────────────────
    onTurnStart(sessionId) {
        this.scheduleRename(sessionId, TOPIC_ICONS.running);
    }
    onTurnEnd(sessionId, kind) {
        this.scheduleRename(sessionId, this.iconForTurnEnd(kind));
    }
    iconForTurnEnd(kind) {
        if (kind === 'completed')
            return TOPIC_ICONS.completed;
        if (kind === 'error' || kind === 'max-tokens' || kind === 'interrupted')
            return TOPIC_ICONS.error;
        // aborted / blocked / 未知 → 空闲（与 ⚠️ 出错区分，D12）。
        return TOPIC_ICONS.idle;
    }
    /**
     * 排一次改名：合并到该话题的待执行最终态，节流窗口内最多发一次 editForumTopic。
     * 首次也等一个窗口（debounce），确保 burst 合并；窗口过期执行最新 pending。
     */
    scheduleRename(sessionId, icon) {
        if (!this.active)
            return;
        const state = this.deps.getTopics();
        if (state === undefined)
            return;
        const entry = state.bySession[sessionId];
        if (entry === undefined)
            return;
        const key = String(entry.threadId);
        const title = entry.name ?? this.deps.sessionTitle(sessionId);
        entry.icon = icon;
        entry.name = title;
        this.pendingRenames.set(key, { threadId: entry.threadId, name: truncateTopicName(icon, title) });
        // 状态变了 → 板子也刷新（不受 notifyPrefs 影响，D14）。
        this.scheduleBoardEdit();
        if (this.renameTimers.has(key))
            return;
        const chatId = state.chatId;
        const timer = setTimeout(() => {
            this.renameTimers.delete(key);
            const pending = this.pendingRenames.get(key);
            this.pendingRenames.delete(key);
            if (pending === undefined)
                return;
            void this.deps.client
                .editForumTopic(chatId, pending.threadId, pending.name)
                .catch((err) => this.deps.warn(`dsh-telegram-channel: topic rename failed (${this.deps.redact(err)})`));
        }, this.renameThrottleMs);
        if (typeof timer.unref === 'function')
            timer.unref();
        this.renameTimers.set(key, timer);
    }
    // ── 总览板（D10/D15，节流）─────────────────────────────────────────────────
    /** 排一次板子刷新：节流窗口内合并多次请求为一次 editMessageText。 */
    scheduleBoardEdit() {
        if (!this.active)
            return;
        if (this.boardTimer !== undefined)
            return;
        this.boardTimer = setTimeout(() => {
            this.boardTimer = undefined;
            void this.flushBoard().catch((err) => this.deps.warn(`dsh-telegram-channel: board edit failed (${this.deps.redact(err)})`));
        }, this.boardThrottleMs);
        if (typeof this.boardTimer.unref === 'function') {
            this.boardTimer.unref();
        }
    }
    /**
     * 立即刷新状态板（用户在总览话题里显式 /board 用）：清掉待执行的节流定时器，
     * 马上 flushBoard——显式请求不应再等一个节流窗口。容错与降级同 flushBoard。
     */
    refreshBoardNow() {
        if (!this.active)
            return;
        if (this.boardTimer !== undefined) {
            clearTimeout(this.boardTimer);
            this.boardTimer = undefined;
        }
        void this.flushBoard().catch((err) => this.deps.warn(`dsh-telegram-channel: board edit failed (${this.deps.redact(err)})`));
    }
    /**
     * 把状态板写回 Telegram：优先 edit 已有的板消息（boardMessageId）。
     * - 板消息缺失（被删 / 旧状态无 id）→ 降级重发一条并更新 boardMessageId；
     * - edit 报「message is not modified」→ 内容已是最新，静默返回（非错误）；
     * - edit 其他失败（消息被删 / 不可编辑等）→ warn + 清 boardMessageId + 降级重发。
     */
    async flushBoard() {
        const state = this.deps.getTopics();
        if (state === undefined || state.overviewThreadId === undefined)
            return;
        if (state.boardMessageId === undefined) {
            await this.sendBoardMessage(state.chatId, state.overviewThreadId);
            return;
        }
        const { text, keyboard } = this.buildBoard(state);
        try {
            // R2：edit 用 chatId+messageId 定位（板消息本就在总览话题内），不带 thread。
            await this.deps.client.editMessageText?.(state.chatId, state.boardMessageId, text, 'HTML', keyboard);
        }
        catch (err) {
            if (/not modified/i.test(String(err)))
                return;
            this.deps.warn(`dsh-telegram-channel: board edit failed (${this.deps.redact(err)}); resending board`);
            state.boardMessageId = undefined;
            await this.sendBoardMessage(state.chatId, state.overviewThreadId);
        }
    }
    async sendBoardMessage(chatId, overviewThreadId) {
        const state = this.deps.getTopics();
        if (state === undefined)
            return;
        const { text, keyboard } = this.buildBoard(state);
        try {
            const sent = await this.deps.client.sendMessage(chatId, text, 'HTML', keyboard, undefined, overviewThreadId);
            if (typeof sent?.message_id === 'number') {
                state.boardMessageId = sent.message_id;
                this.deps.persist();
            }
        }
        catch (err) {
            this.deps.warn(`dsh-telegram-channel: board send failed (${this.deps.redact(err)})`);
        }
    }
    /**
     * 构建板子文本 + 键盘（D10/D15）：标题行 + 最多 8 个会话行（emoji+标题）+
     * 溢出提示；每会话一个「打开话题」url 深链按钮 + 末尾「➕ 新话题」（callback）。
     * 文本按 UTF-8 字节控制在 4000 内。
     */
    buildBoard(state) {
        const entries = Object.entries(state.bySession).sort((a, b) => a[1].threadId - b[1].threadId);
        const total = entries.length;
        const shown = entries.slice(0, TopicsWorkbench.MAX_BOARD_ROWS);
        const lines = [`${MSG.TOPICS_OVERVIEW_TITLE} · ${String(total)} 个话题`];
        const rows = [];
        for (const [sessionId, entry] of shown) {
            const icon = entry.icon ?? TOPIC_ICONS.idle;
            // 行标题截断到 80 码点，避免单行过长挤占 4000 字节预算。
            const title = Array.from(entry.name ?? this.deps.sessionTitle(sessionId)).slice(0, 80).join('');
            lines.push(`${icon} ${title}`);
            const link = this.deepLink(entry.threadId);
            if (link !== undefined)
                rows.push([{ text: MSG.TOPICS_OPEN_TOPIC_BUTTON, url: link }]);
        }
        if (total > shown.length) {
            lines.push(`… 另有 ${String(total - shown.length)} 个会话话题（侧栏可见）`);
        }
        // 「➕ 新话题」按钮：稳定 token（per chat），不随板子刷新失效。
        let newToken = this.boardNewTokens.get(state.chatId);
        if (newToken === undefined) {
            newToken = newTopicToken();
            this.boardNewTokens.set(state.chatId, newToken);
        }
        rows.push([{ text: MSG.TOPICS_NEW_TOPIC_BUTTON, callback_data: `${TB_NEW_CB}${newToken}` }]);
        let text = lines.join('\n');
        // 字节保护（D15：≤4000）：极端情况下按码点截断（留余量）。
        if (new TextEncoder().encode(text).length > TopicsWorkbench.MAX_BOARD_BYTES) {
            text = `${Array.from(text).slice(0, 1200).join('')}…`;
        }
        return { text, keyboard: { inline_keyboard: rows } };
    }
    // ── D4 绑定规则 ────────────────────────────────────────────────────────────
    /**
     * D4 冲突检测：会话已映射到话题且不是当前 thread → 返回那个 threadId（调用方
     * 回「该会话已有话题」+ 深链，不绑定）。同一话题返回 undefined（无冲突）。
     */
    findTopicConflict(threadId, sessionId) {
        const entry = this.deps.getTopics()?.bySession[sessionId];
        if (entry === undefined)
            return undefined;
        return entry.threadId !== (threadId ?? 0) ? { threadId: entry.threadId } : undefined;
    }
    /**
     * 会话话题里 /sessions 绑定（D4 ②）：把当前话题绑到 sessionId。只话题
     * （threadId 正整数）才记 bySession；旧会话若占着当前话题则移除其映射。
     */
    onSessionBound(chatId, threadId, sessionId) {
        const state = this.deps.getTopics();
        if (state === undefined)
            return;
        if (threadId === undefined || threadId <= 0)
            return;
        const ck = convKey(chatId, threadId);
        const old = this.deps.bindings.get(ck);
        if (old !== undefined && old.sessionId !== sessionId) {
            const oldEntry = state.bySession[old.sessionId];
            if (oldEntry !== undefined && oldEntry.threadId === threadId)
                delete state.bySession[old.sessionId];
        }
        const prev = state.bySession[sessionId];
        state.bySession[sessionId] = {
            threadId,
            name: prev?.name ?? this.deps.sessionTitle(sessionId),
            icon: prev?.icon ?? TOPIC_ICONS.idle,
        };
        this.deps.persist();
        this.scheduleBoardEdit();
    }
    /**
     * 为一个会话确保话题存在（tb:pick / 总览里 /new）：无 bySession 则建话题 +
     * 记 bySession + 绑定到 `chatId:threadId`；已有则直接返回（不重复建）。
     */
    async ensureTopicForSession(sessionId, title) {
        if (!this.active)
            return undefined;
        const state = this.deps.getTopics();
        if (state === undefined)
            return undefined;
        const chatId = state.chatId;
        const existing = state.bySession[sessionId];
        if (existing !== undefined)
            return { threadId: existing.threadId, created: false };
        try {
            // 标题优先用调用方传入（tb:pick 用选择器里的标题），否则回退 sessionTitle。
            const resolvedTitle = title ?? this.deps.sessionTitle(sessionId);
            const topic = await this.deps.client.createForumTopic(chatId, truncateTopicName(TOPIC_ICONS.idle, resolvedTitle));
            state.bySession[sessionId] = { threadId: topic.message_thread_id, name: resolvedTitle, icon: TOPIC_ICONS.idle };
            // 绑定到新话题（D4 ③：建新话题 + 绑定）。
            this.deps.bindings.set(convKey(chatId, topic.message_thread_id), {
                chatId,
                threadId: topic.message_thread_id,
                sessionId,
                label: resolvedTitle,
            });
            this.deps.persist();
            this.scheduleBoardEdit();
            return { threadId: topic.message_thread_id, created: true };
        }
        catch (err) {
            this.deps.warn(`dsh-telegram-channel: ensureTopicForSession failed (${this.deps.redact(err)})`);
            return undefined;
        }
    }
    /** D12：/unbind 后移除该会话的话题映射 + 刷新板子。 */
    onSessionUnbound(sessionId) {
        const state = this.deps.getTopics();
        if (state === undefined)
            return;
        if (state.bySession[sessionId] === undefined)
            return;
        delete state.bySession[sessionId];
        this.deps.persist();
        this.scheduleBoardEdit();
    }
    /** D12：/archive 后话题改名「📁 已归档 · title」+ 移除映射 + 刷新板子。 */
    async onSessionArchived(sessionId) {
        // 未激活（无话题运行时）无需改名；bySession 也必空。
        if (!this.active)
            return;
        const state = this.deps.getTopics();
        if (state === undefined)
            return;
        const entry = state.bySession[sessionId];
        if (entry === undefined)
            return;
        const title = entry.name ?? this.deps.sessionTitle(sessionId);
        try {
            await this.deps.client.editForumTopic(state.chatId, entry.threadId, truncateTopicName(TOPIC_ICONS.archived, `已归档 · ${title}`));
        }
        catch (err) {
            this.deps.warn(`dsh-telegram-channel: archive rename failed (${this.deps.redact(err)})`);
        }
        delete state.bySession[sessionId];
        this.deps.persist();
        this.scheduleBoardEdit();
    }
    // ── /board 与总览话题文本（D11）────────────────────────────────────────────
    /**
     * /board：在总览话题立即刷新/重绘板子（edit 原地更新，板消息丢失则降级重发）；
     * 在会话话题/主线程回一句提示（带总览深链按钮）并顺带刷新板子。
     */
    async handleBoardCommand(chatId, threadId) {
        const state = this.deps.getTopics();
        if (state === undefined || state.overviewThreadId === undefined)
            return;
        if (this.isOverviewThread(threadId)) {
            this.refreshBoardNow();
            return;
        }
        const link = this.deepLink(state.overviewThreadId);
        const keyboard = link === undefined
            ? undefined
            : { inline_keyboard: [[{ text: '📌 总览', url: link }]] };
        await this.deps.client.sendMessage(chatId, MSG.TOPICS_BOARD_HINT, undefined, keyboard, undefined, threadId);
        this.scheduleBoardEdit();
    }
    /** D11：总览话题里发纯文本 → 提示（不路由到任何会话）。 */
    async handleOverviewText(chatId) {
        const overview = this.getOverviewThreadId();
        if (overview === undefined)
            return;
        await this.deps.client.sendMessage(chatId, MSG.TOPICS_OVERVIEW_HINT, undefined, undefined, undefined, overview);
    }
    // ── tb: 回调（H4：总览话题内 + token 快照）─────────────────────────────────
    /**
     * 处理 `tb:new:<token>` / `tb:pick:<token>:<idx>`。只接受总览话题内的点击
     * （H4）；token 不符/过期按 stale 应答。返回是否处理了该回调。
     */
    async handleCallback(chatId, threadId, data, callbackId) {
        const state = this.deps.getTopics();
        if (state === undefined || state.overviewThreadId === undefined)
            return false;
        const overview = state.overviewThreadId;
        const answer = async (text) => {
            try {
                await this.deps.client.answerCallbackQuery(callbackId, text);
            }
            catch { /* ack 失败不致命 */ }
        };
        const stale = async () => {
            await answer();
            await this.deps.client.sendMessage(chatId, MSG.PICKER_STALE, undefined, undefined, undefined, threadId);
        };
        if (!this.isOverviewThread(threadId)) {
            // H4：tb: 按钮只在总览话题的板子里有效。
            await answer('请在总览话题操作');
            return true;
        }
        if (data.startsWith(TB_NEW_CB)) {
            const token = data.slice(TB_NEW_CB.length);
            if (token !== this.boardNewTokens.get(chatId)) {
                await stale();
                return true;
            }
            const options = await this.deps.sessionOptions(new Set(Object.keys(state.bySession)), TopicsWorkbench.MAX_BOARD_ROWS);
            if (options.length === 0) {
                await answer();
                await this.deps.client.sendMessage(chatId, MSG.TOPICS_NO_NEW_SESSIONS, undefined, undefined, undefined, overview);
                return true;
            }
            const pickToken = newTopicToken();
            this.pickSnapshots.set(chatId, { token: pickToken, options });
            const rows = options.map((o, i) => ([{
                    text: o.title,
                    callback_data: `${TB_PICK_CB}${pickToken}:${String(i)}`,
                }]));
            await this.deps.client.sendMessage(chatId, MSG.TOPICS_PICK_PROMPT, undefined, { inline_keyboard: rows }, undefined, overview);
            await answer();
            return true;
        }
        if (data.startsWith(TB_PICK_CB)) {
            const rest = data.slice(TB_PICK_CB.length);
            const sep = rest.indexOf(':');
            const token = sep >= 0 ? rest.slice(0, sep) : rest;
            const idx = Number(sep >= 0 ? rest.slice(sep + 1) : '');
            const snap = this.pickSnapshots.get(chatId);
            if (snap === undefined || snap.token !== token || !Number.isInteger(idx) || idx < 0 || idx >= snap.options.length) {
                await stale();
                return true;
            }
            const opt = snap.options[idx];
            const sessionId = opt.sessionId;
            if (state.bySession[sessionId] !== undefined) {
                // 防双绑（D15/S2）：已映射 → 给已有话题链接。
                const link = this.deepLink(state.bySession[sessionId].threadId);
                const keyboard = link === undefined
                    ? undefined
                    : { inline_keyboard: [[{ text: MSG.TOPICS_OPEN_TOPIC_BUTTON, url: link }]] };
                await answer();
                await this.deps.client.sendMessage(chatId, MSG.TOPICS_SESSION_HAS_TOPIC, undefined, keyboard, undefined, overview);
                return true;
            }
            const result = await this.ensureTopicForSession(sessionId, opt.title);
            if (result === undefined) {
                await answer('新建话题失败');
                return true;
            }
            // 确认消息标题用选择器里的 title（与建话题一致）；不读 bySession[sessionId]
            // （上方 !== undefined 检查会让 TS 把它收窄为 never，await 副作用 TS 不可见）。
            const title = opt.title;
            const link = this.deepLink(result.threadId);
            const keyboard = link === undefined
                ? undefined
                : { inline_keyboard: [[{ text: MSG.TOPICS_OPEN_TOPIC_BUTTON, url: link }]] };
            await this.deps.client.sendMessage(chatId, MSG.TOPICS_TOPIC_CREATED(title), undefined, keyboard, undefined, overview);
            this.pickSnapshots.delete(chatId);
            this.scheduleBoardEdit();
            await answer('已新建话题');
            return true;
        }
        return false;
    }
}
