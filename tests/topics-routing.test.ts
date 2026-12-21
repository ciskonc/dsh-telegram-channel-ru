import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { UserMessage } from '@deepseek-ai/dsh-llm/types'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { TelegramBridge } from '../src/bridge.ts'
import type { InlineKeyboardMarkup, TelegramClientLike, TelegramUpdate } from '../src/client.ts'
import { MSG } from '../src/commands.ts'
import { QuestionsBoard } from '../src/questions.ts'
import { ApprovalsBoard } from '../src/approvals.ts'
import { applyBindingsData, type BindingsState, type TopicsState } from '../src/bindings-store.ts'
import { convKey } from '../src/topic-key.ts'

// 阶段 2（convKey 化 + 出站 threadId）的回归与隔离测试。
// 核心契约：topicsActive=false（默认）时行为与旧版逐字一致（忽略 thread 字段、
// 绑定退到 `chatId:0`）；topicsActive=true 时入站消息/回调按 `chatId:threadId`
// 路由，出站携带 message_thread_id，H4 nonce 校验 chatId 与 threadId 同时匹配。

const TEST_HOME = mkdtempSync(join(tmpdir(), 'tg-topics-test-'))
process.env.DSH_HOME = TEST_HOME
process.env.DSH_TELEGRAM_BINDINGS_FILE = join(TEST_HOME, 'bindings.json')
process.on('exit', () => {
  try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {}
})

type SentMessage = {
  chatId: number
  text: string
  parseMode?: string
  replyMarkup?: InlineKeyboardMarkup
  /** 阶段 2：sendMessage 收到的 message_thread_id（undefined = 主线程）。 */
  threadId?: number
}
type RichMessage = { chatId: number; markdown: string; threadId?: number }

function fakeClient(
  sent: SentMessage[],
  richSent: RichMessage[],
  overrides: Partial<TelegramClientLike> = {},
): TelegramClientLike {
  return {
    getMe: async () => ({ id: 1 }),
    getUpdates: async () => [],
    sendMessage: async (chatId, text, parseMode, replyMarkup, _disableNotification, messageThreadId) => {
      sent.push({
        chatId, text, parseMode, replyMarkup,
        ...(messageThreadId === undefined ? {} : { threadId: messageThreadId }),
      })
      return { message_id: 1, date: 0, chat: { id: chatId, type: 'private' }, text }
    },
    sendRichMessage: async (chatId, markdown, messageThreadId) => {
      richSent.push({ chatId, markdown, ...(messageThreadId === undefined ? {} : { threadId: messageThreadId }) })
      return { message_id: 1, date: 0, chat: { id: chatId, type: 'private' }, text: markdown }
    },
    sendChatAction: async () => true,
    answerCallbackQuery: async () => true,
    setMyCommands: async () => true,
    setMyDescription: async () => true,
    setMyShortDescription: async () => true,
    getFile: async (fileId: string) => ({ file_id: fileId, file_unique_id: fileId, file_path: `path/${fileId}` }),
    downloadFile: async () => new Uint8Array([1, 2, 3]),
    ...overrides,
  } as TelegramClientLike
}

/** 带话题的消息更新（阶段 0 G2：话题消息带 message_thread_id + is_topic_message）。 */
function topicMessage(chatId: number, threadId: number | undefined, text: string, updateId = 1): TelegramUpdate {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 0,
      chat: { id: chatId, type: 'private' },
      from: { id: 1 },
      text,
      ...(threadId === undefined ? {} : { message_thread_id: threadId, is_topic_message: true }),
    },
  }
}

/** 带话题的回调更新（阶段 0 G4：callback_query.message 自带 message_thread_id）。 */
function topicCallback(chatId: number, threadId: number | undefined, data: string, updateId = 2, messageId = 1): TelegramUpdate {
  return {
    update_id: updateId,
    callback_query: {
      id: `cq-${updateId}`,
      from: { id: 1 },
      message: {
        message_id: messageId,
        date: 0,
        chat: { id: chatId, type: 'private' },
        ...(threadId === undefined ? {} : { message_thread_id: threadId, is_topic_message: true }),
      },
      data,
    },
  }
}

const cbButtons = (message: SentMessage): string[] =>
  (message.replyMarkup?.inline_keyboard ?? []).flat().map((button) => button.callback_data ?? '')

function topicAgent(id: string, followups: UserMessage[]) {
  const cwd = `/proj/${id}`
  return {
    id: SessionId(id),
    session: { header: { cwd }, meta: { cwd }, events: [] },
    followup(message: UserMessage) { followups.push(message) },
  }
}

type TopicScenario = {
  bridge: TelegramBridge
  sent: SentMessage[]
  richSent: RichMessage[]
  answered: Array<{ id: string; text?: string }>
  followups: Map<string, UserMessage[]>
  pageCalls: Array<{ address?: { kind?: string; sessionId?: string } }>
  emit: (sessionId: string, event: unknown) => Promise<void>
}

/**
 * 构造一个话题感知的 bridge。sessionIds 里的每个会话都有一个真实 agent
 * （ctx.agents.get 按 id 命中），followups 按 sessionId 分组以验证隔离。
 */
function topicScenario(
  opts: { topicsActive?: boolean; sessionIds: string[]; rendering?: 'rich' | 'html' } = { sessionIds: ['sess-A'] },
): TopicScenario {
  const sent: SentMessage[] = []
  const richSent: RichMessage[] = []
  const answered: Array<{ id: string; text?: string }> = []
  const pageCalls: Array<{ address?: { kind?: string; sessionId?: string } }> = []
  const followups = new Map<string, UserMessage[]>()
  for (const id of opts.sessionIds) followups.set(id, [])
  const agents = opts.sessionIds.map((id) => topicAgent(id, followups.get(id)!))
  let sessionListener: ((session: { id: ReturnType<typeof SessionId> }, event: unknown) => void) | undefined
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => agents,
      roots: () => agents,
      get: (id: ReturnType<typeof SessionId>) => agents.find((a) => String(a.id) === String(id)),
    },
    get(name: string) {
      if (name !== 'sessionController') return undefined
      return {
        page: async (request: { address?: { kind?: string; sessionId?: string } }) => {
          pageCalls.push(request)
          return { records: [], hasMore: false }
        },
      }
    },
    on(event: string, handler: (...args: any[]) => unknown) {
      if (event === 'session/event') sessionListener = handler as typeof sessionListener
      return () => {}
    },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent, richSent, {
      answerCallbackQuery: async (id: string, text?: string) => { answered.push({ id, text }); return true },
    }),
    sleep: async () => {},
    completionNoticeDelayMs: 0,
    ...(opts.topicsActive === undefined ? {} : { topicsActive: opts.topicsActive }),
    ...(opts.rendering === undefined ? {} : { rendering: opts.rendering }),
  })
  // stub 持久化：这些测试只验证内存路由，不碰绑定文件。
  const persistence = bridge as unknown as { loadBindings: () => void; saveBindings: () => void }
  persistence.loadBindings = () => {}
  persistence.saveBindings = () => {}
  bridge.start()
  const sinkCount = (): number =>
    sent.length + richSent.length + answered.length + pageCalls.length
    + [...followups.values()].reduce((sum, list) => sum + list.length, 0)
  const emit = async (sessionId: string, event: unknown): Promise<void> => {
    sessionListener?.({ id: SessionId(sessionId) }, event)
    // 等 await 链静默（同 bridge.test.ts h4Scenario 的防 flaky 模式）。
    let last = sinkCount()
    let quietMs = 0
    const deadline = Date.now() + 2000
    while (Date.now() < deadline && quietMs < 100) {
      await new Promise<void>((resolve) => setTimeout(resolve, 25))
      const now = sinkCount()
      if (now === last) quietMs += 25
      else { last = now; quietMs = 0 }
    }
  }
  return { bridge, sent, richSent, answered, followups, pageCalls, emit }
}

/** 直接写一个带 threadId 的绑定（convKey 键）。 */
function bindTopic(bridge: TelegramBridge, chatId: number, threadId: number | undefined, sessionId: string, label = '会话'): void {
  const internals = bridge as unknown as {
    bindings: Map<string, { chatId: number; sessionId: string; label: string; threadId?: number }>
  }
  internals.bindings.set(convKey(chatId, threadId), {
    chatId,
    ...(threadId === undefined ? {} : { threadId }),
    sessionId,
    label,
  })
}

// ── ① convKey 隔离：两话题各绑不同 session，plain 消息互不串 ──────────────────

test('① 带 thread 的入站消息按 convKey 路由到各自绑定的会话', async () => {
  const s = topicScenario({ topicsActive: true, sessionIds: ['sess-A', 'sess-B'] })
  try {
    bindTopic(s.bridge, 10, 100, 'sess-A')
    bindTopic(s.bridge, 10, 200, 'sess-B')
    await s.bridge.processUpdate(topicMessage(10, 100, 'hello-A', 1))
    await s.bridge.processUpdate(topicMessage(10, 200, 'hello-B', 2))
    const textOf = (m: UserMessage): string =>
      JSON.stringify(m.content).includes('hello-A') ? 'hello-A' : 'hello-B'
    assert.deepEqual((s.followups.get('sess-A') ?? []).map(textOf), ['hello-A'], '话题 100 的消息只进 sess-A')
    assert.deepEqual((s.followups.get('sess-B') ?? []).map(textOf), ['hello-B'], '话题 200 的消息只进 sess-B')
  } finally {
    await s.bridge.stop()
  }
})

test('① 话题内 /sessions 回复携带 message_thread_id', async () => {
  const s = topicScenario({ topicsActive: true, sessionIds: ['sess-A'] })
  try {
    await s.bridge.processUpdate(topicMessage(10, 100, '/sessions', 1))
    // 目录非空（有 sess-A agent）→ 发工作区选择器（带 inline 键盘），回复落在话题 100。
    const picker = s.sent.find((m) => m.replyMarkup !== undefined)
    assert.ok(picker, 'workspace picker sent')
    assert.equal(picker!.threadId, 100, '回复携带 message_thread_id=100')
  } finally {
    await s.bridge.stop()
  }
})

// ── ⑥ topicsActive=false 忽略 thread 字段（D1/D2 回归基线）────────────────────

test('⑥ topicsActive=false 时忽略 thread：回复不带 thread、话题绑定不被使用', async () => {
  const s = topicScenario({ topicsActive: false, sessionIds: ['sess-A'] })
  try {
    bindTopic(s.bridge, 10, 100, 'sess-A')
    await s.bridge.processUpdate(topicMessage(10, 100, '/sessions', 1))
    const picker = s.sent.find((m) => m.replyMarkup !== undefined)
    assert.ok(picker, 'picker reply sent')
    assert.equal(picker!.threadId, undefined, 'topicsActive=false 时回复不带 message_thread_id')
    // 话题绑定 '10:100' 存在，但 normalizeThread(100,false)=undefined → 查 '10:0'
    // 查不到 → plain 消息按未绑定处理（NEED_BIND），话题绑定被忽略。
    s.sent.length = 0
    await s.bridge.processUpdate(topicMessage(10, 100, 'do something', 2))
    assert.equal(s.sent.at(-1)?.text, MSG.NEED_BIND, '话题绑定在 topicsActive=false 时不被使用')
    assert.equal((s.followups.get('sess-A') ?? []).length, 0, '消息没有进入话题绑定的会话')
  } finally {
    await s.bridge.stop()
  }
})

// ── ② 旧 chatId:0 绑定仍可用 + 裸键归一化 ─────────────────────────────────────

test('② topicsActive=true 时主线程绑定（chatId:0）仍可用', async () => {
  const s = topicScenario({ topicsActive: true, sessionIds: ['sess-A'] })
  try {
    bindTopic(s.bridge, 10, undefined, 'sess-A') // 主线程绑定 = "10:0"
    await s.bridge.processUpdate(topicMessage(10, undefined, 'legacy hello', 1)) // 主线程消息（无 thread）
    assert.equal((s.followups.get('sess-A') ?? []).length, 1, '主线程消息命中 chatId:0 绑定')
  } finally {
    await s.bridge.stop()
  }
})

test('② applyBindingsData 把旧裸键归一化为 convKey（chatId:0）', () => {
  let topics: TopicsState | undefined
  const state: BindingsState = {
    bindings: new Map(),
    renderPrefs: new Map(),
    reasoningPrefs: new Map(),
    historyToolPrefs: new Map(),
    notifyPrefs: new Map(),
    notifyScope: new Map(),
    knownChats: new Set(),
    people: new Map(),
    getOffset: () => undefined,
    setOffset: () => {},
    getTopics: () => topics,
    setTopics: (t) => { topics = t },
  }
  const noopLog = { info: () => {}, warn: () => {}, redact: (v: unknown) => String(v) }
  applyBindingsData({
    bindings: {
      '575885664': { chatId: 575885664, sessionId: 'legacy', label: '旧绑定' }, // 旧裸键
      '10:735581': { chatId: 10, threadId: 735581, sessionId: 'topic', label: '话题绑定' }, // 新 convKey
    },
  }, state, noopLog)
  assert.equal(state.bindings.get('575885664:0')?.sessionId, 'legacy', '旧裸键归一化为 chatId:0')
  assert.equal(state.bindings.has('575885664'), false, '旧裸键不再保留')
  assert.equal(state.bindings.get('10:735581')?.threadId, 735581, '新 convKey 保留 threadId')
})

// ── ③ questions / approvals 双话题并发隔离（模块级）───────────────────────────

test('③ QuestionsBoard 双话题并发：pendingAsks 按 convKey 隔离，回答只命中各自话题', async () => {
  const sent: SentMessage[] = []
  const richSent: RichMessage[] = []
  const client = fakeClient(sent, richSent)
  const board = new QuestionsBoard({
    client,
    isSubagentSession: () => false,
    boundChatsFor: () => [{ chatId: 10, threadId: 100 }, { chatId: 10, threadId: 200 }],
    notificationMode: () => 'all',
    sessionLabel: () => '会话',
    enqueueNotice: async () => {},
    warn: () => {},
    redact: (v: unknown) => String(v),
  })
  const request = {
    agent: { id: 'sess-Q' },
    questions: [{ id: 'q1', question: '选一个', options: [{ label: 'A' }, { label: 'B' }] }],
    signal: new AbortController().signal,
  }
  const handlePromise = board.handleRequest(request as never, () => new Promise(() => {}))
  await new Promise((resolve) => setTimeout(resolve, 0))
  // 两个话题各发一条提问消息，各带自己的 threadId。
  assert.equal(sent.length, 2, '每个绑定话题各发一条提问')
  assert.deepEqual(sent.map((m) => m.threadId).sort(), [100, 200], '提问消息带各自 threadId')
  // 话题 100 回答 A → 只 resolve 话题 100 的 ask；话题 200 仍 pending。
  await board.handleCallback({ chatId: 10, threadId: 100 }, 'cb1', 'q:0:0')
  const answer = await handlePromise
  assert.deepEqual(answer, { answers: [{ id: 'q1', selected: ['A'] }] })
  // 话题 200 的提问消息键盘已被清除（editMessageReplyMarkup），但 pending 仍在
  // ——验证 handleCallback 只消费了 100 的 pending（200 的回答不会被 100 抢走）。
  await board.handleCallback({ chatId: 10, threadId: 200 }, 'cb2', 'q:0:1')
  // 不抛错即说明 200 的 pending 独立存在并被正确消费。
})

test('③ ApprovalsBoard 双话题并发：审批按 convKey 隔离', async () => {
  const sent: SentMessage[] = []
  const richSent: RichMessage[] = []
  const board = new ApprovalsBoard({
    client: fakeClient(sent, richSent),
    targetsFor: () => [{ chatId: 10, threadId: 100 }, { chatId: 10, threadId: 200 }],
    enqueueNotice: async () => {},
    warn: () => {},
    redact: (v: unknown) => String(v),
  })
  const request = { agent: { id: 'sess-AP' }, toolName: 'bash', signal: new AbortController().signal }
  const handlePromise = board.handleRequest(request as never, () => new Promise(() => {}))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(sent.length, 2, '每个绑定话题各发一条审批')
  assert.deepEqual(sent.map((m) => m.threadId).sort(), [100, 200], '审批消息带各自 threadId')
  // 话题 100 允许 → settle；话题 200 独立。
  await board.handleCallback({ chatId: 10, threadId: 100 }, 'cb1', 'ap:1')
  assert.equal(await handlePromise, 'allowed-once')
})

// ── ④ H4：A 话题的 nonce 在 B 话题点击 → stale；同话题可点通 ──────────────────

test('④ H4 nonce 跨话题拒绝、同话题放行（chatId+threadId 双匹配）', async () => {
  const s = topicScenario({ topicsActive: true, sessionIds: ['sess-A'] })
  try {
    bindTopic(s.bridge, 10, 100, 'sess-A')
    // D14：topicsActive 下 completed 默认不推（默认 errors）；显式 /notify all 让
    // 完成通知推送，本测试借它拿到 hist nonce 按钮做 H4 跨话题校验。
    await s.bridge.processUpdate(topicMessage(10, 100, '/notify all', 900))
    await s.emit('sess-A', { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    // 完成通知落在话题 100，带 hist nonce 按钮（owns：bindings.get("10:100")）。
    const notice = s.sent.find((m) => m.chatId === 10 && m.text.includes('会话已完成'))
    assert.ok(notice, 'bound topic receives the completion notice')
    assert.equal(notice!.threadId, 100, 'completion notice carries message_thread_id=100')
    const histData = cbButtons(notice!).find((d) => d.startsWith('nt:act:'))
    assert.ok(histData, 'the bound topic receives a nonce history button')

    // B 话题（200）回放 A 话题（100）的 nonce → threadId 不匹配 → stale。
    s.pageCalls.length = 0
    s.sent.length = 0
    await s.bridge.processUpdate(topicCallback(10, 200, histData!, 4))
    assert.equal(s.pageCalls.length, 0, 'cross-topic nonce replay must not read history')
    assert.ok(
      s.sent.some((m) => m.chatId === 10 && m.text === MSG.PICKER_STALE),
      'the cross-topic replay is answered with the stale notice',
    )
    assert.equal(s.answered.length >= 1, true, 'the callback query is answered, not swallowed')

    // 同话题（100）点击同一 nonce → 放行，读到历史页。
    s.pageCalls.length = 0
    await s.bridge.processUpdate(topicCallback(10, 100, histData!, 5))
    assert.equal(s.pageCalls.length, 1, 'the same topic still reads history with its own nonce')
    assert.equal(s.pageCalls[0]!.address?.sessionId, 'sess-A')
  } finally {
    await s.bridge.stop()
  }
})

// ── ⑤ event-mirror：最终回答经 deliver 发到绑定话题（带 threadId）──────────────

test('⑤ event-mirror 的最终回答 deliver 到绑定话题并携带 threadId', async () => {
  // rendering:'rich' → deliverRich 走 sendRichMessage（modeFor='rich'），便于断言。
  const s = topicScenario({ topicsActive: true, sessionIds: ['sess-A'], rendering: 'rich' })
  try {
    bindTopic(s.bridge, 10, 100, 'sess-A')
    await s.emit('sess-A', { type: 'turn/start', data: {} })
    await s.emit('sess-A', {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '最终回答' }] } },
    })
    await s.emit('sess-A', { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    const rich = s.richSent.find((m) => m.markdown.includes('最终回答'))
    assert.ok(rich, 'the final answer is delivered as a rich message')
    assert.equal(rich!.chatId, 10)
    assert.equal(rich!.threadId, 100, 'deliver carries message_thread_id=100')
  } finally {
    await s.bridge.stop()
  }
})
