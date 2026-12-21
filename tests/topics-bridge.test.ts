import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { TelegramBridge } from '../src/bridge.ts'
import { OVERVIEW_TOPIC_NAME } from '../src/topics.ts'
import { MSG, TB_NEW_CB } from '../src/commands.ts'
import type { InlineKeyboardMarkup, TelegramClientLike, TelegramUpdate } from '../src/client.ts'

// 阶段 3：bridge 接线集成测试。验证 topics 工作台被正确串进 bridge：
// start() 触发激活、D11 总览话题路由规则、/board、tb: 回调分发、D14 默认、回退。
// topics.ts 内部逻辑（激活/迁移/改名/板子/tb:）的直接单测在 topics-workbench.test.ts。

const TEST_HOME = mkdtempSync(join(tmpdir(), 'tg-topics-bridge-'))
process.env.DSH_HOME = TEST_HOME
process.env.DSH_TELEGRAM_BINDINGS_FILE = join(TEST_HOME, 'bindings.json')
process.on('exit', () => { try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {} })

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

type Calls = {
  setMySettings: Array<Record<string, unknown>>
  createForumTopic: Array<{ chatId: number; name: string }>
  editForumTopic: Array<{ chatId: number; threadId: number; name: string }>
  pinChatMessage: Array<{ chatId: number; messageId: number }>
  answered: Array<{ id: string; text?: string }>
}
type Sent = { chatId: number; text: string; threadId?: number; replyMarkup?: InlineKeyboardMarkup }
type Edited = { chatId: number; messageId: number; text: string; replyMarkup?: InlineKeyboardMarkup }

function scenario(opts: { topicsMode?: boolean } = {}) {
  const calls: Calls = { setMySettings: [], createForumTopic: [], editForumTopic: [], pinChatMessage: [], answered: [] }
  const sent: Sent[] = []
  const edited: Edited[] = []
  let threadSeq = 100
  let msgSeq = 0
  const client: TelegramClientLike = {
    getMe: async () => ({ id: 1, username: 'testbot' }),
    getUpdates: async () => [],
    setMySettings: async (settings: Record<string, unknown>) => { calls.setMySettings.push({ ...settings }); return true },
    createForumTopic: async (chatId: number, name: string) => {
      calls.createForumTopic.push({ chatId, name })
      threadSeq += 1
      return { message_thread_id: threadSeq, name }
    },
    editForumTopic: async (chatId: number, threadId: number, name: string) => { calls.editForumTopic.push({ chatId, threadId, name }); return true },
    pinChatMessage: async (chatId: number, messageId: number) => { calls.pinChatMessage.push({ chatId, messageId }); return true },
    unpinChatMessage: async () => true,
    sendMessage: async (chatId: number, text: string, _p?: string, replyMarkup?: InlineKeyboardMarkup, _d?: boolean, threadId?: number) => {
      sent.push({ chatId, text, replyMarkup, ...(threadId === undefined ? {} : { threadId }) })
      msgSeq += 1
      return { message_id: msgSeq, date: 0, chat: { id: chatId, type: 'private' }, text }
    },
    editMessageText: async (chatId: number, messageId: number, text: string, _p?: string, replyMarkup?: InlineKeyboardMarkup) => {
      edited.push({ chatId, messageId, text, replyMarkup }); return true
    },
    editMessageReplyMarkup: async () => true,
    deleteMessage: async () => true,
    sendRichMessage: async () => ({ message_id: 0, date: 0, chat: { id: 1, type: 'private' } }),
    sendChatAction: async () => true,
    answerCallbackQuery: async (id: string, text?: string) => { calls.answered.push({ id, text }); return true },
    setMyCommands: async () => true,
    setMyDescription: async () => true,
    setMyShortDescription: async () => true,
    getFile: async (fileId: string) => ({ file_id: fileId, file_unique_id: fileId }),
    downloadFile: async () => new Uint8Array(),
  } as TelegramClientLike
  let sessionListener: ((session: { id: ReturnType<typeof SessionId> }, event: unknown) => void) | undefined
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    get(name: string) {
      if (name !== 'sessionController') return undefined
      return { page: async () => ({ records: [], hasMore: false }) }
    },
    on(event: string, handler: (...args: unknown[]) => unknown) {
      if (event === 'session/event') sessionListener = handler as typeof sessionListener
      return () => {}
    },
  }
  const bridge = new TelegramBridge(ctx as never, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client,
    sleep: async () => {},
    completionNoticeDelayMs: 0,
    ...(opts.topicsMode === undefined ? {} : { topicsMode: opts.topicsMode }),
  })
  // stub 持久化：本测试只验证内存路由与话题方法调用，不碰绑定文件。
  const internals = bridge as unknown as {
    loadBindings: () => void
    saveBindings: () => void
    bindings: Map<string, { chatId: number; sessionId: string; label: string; threadId?: number }>
    topics: unknown
  }
  internals.loadBindings = () => {}
  internals.saveBindings = () => {}
  return {
    bridge,
    calls,
    sent,
    edited,
    internals,
    start: (): void => { bridge.start() },
    emit: (sessionId: string, event: unknown): void => { sessionListener?.({ id: SessionId(sessionId) }, event) },
  }
}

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

// ── start() 触发激活（topicsMode=true）────────────────────────────────────────

test('start() topicsMode=true + 已知 chatId → 触发 activate（setMySettings 开 + 建总览话题）', async () => {
  const s = scenario({ topicsMode: true })
  // 预置主线程绑定：resolveTopicsChatId 由此解析出 chatId=10。
  s.internals.bindings.set('10:0', { chatId: 10, sessionId: 'sess', label: 'X' })
  s.start()
  await sleep(200)
  assert.equal(s.bridge.topicsRuntime.isActive(), true, 'topics activated on start')
  assert.ok(s.calls.setMySettings.some((x) => x.has_topics_enabled === true), 'setMySettings(true) called')
  assert.ok(s.calls.createForumTopic.some((x) => x.name === OVERVIEW_TOPIC_NAME), 'overview topic created')
  // G9：不 pin。
  assert.equal(s.calls.pinChatMessage.length, 0)
  await s.bridge.stop()
})

test('start() 不重复激活：已激活时再次 start 不重复建总览话题', async () => {
  const s = scenario({ topicsMode: true })
  s.internals.bindings.set('10:0', { chatId: 10, sessionId: 'sess', label: 'X' })
  s.start()
  await sleep(200)
  const overviewCount = s.calls.createForumTopic.filter((x) => x.name === OVERVIEW_TOPIC_NAME).length
  await s.bridge.stop()
  // 重新 start（同一 bridge 实例模拟热重载前的重启）：activate 幂等，不重复建总览。
  s.start()
  await sleep(200)
  const overviewCountAfter = s.calls.createForumTopic.filter((x) => x.name === OVERVIEW_TOPIC_NAME).length
  assert.equal(overviewCountAfter, overviewCount, 'no duplicate overview topic')
  await s.bridge.stop()
})

// ── D11 总览话题路由规则 ──────────────────────────────────────────────────────

test('D11：总览话题纯文本 → 提示；/sessions → 拒绝；/help 放行', async () => {
  const s = scenario({ topicsMode: true })
  await s.bridge.topicsRuntime.activate(10)
  const overview = s.bridge.topicsRuntime.getOverviewThreadId()!
  assert.ok(overview > 0)

  s.sent.length = 0
  await s.bridge.processUpdate(topicMessage(10, overview, '随便说点什么', 1))
  assert.ok(s.sent.some((m) => m.text === MSG.TOPICS_OVERVIEW_HINT), 'overview plain text → hint')
  assert.equal(s.sent.find((m) => m.text === MSG.TOPICS_OVERVIEW_HINT)?.threadId, overview)

  s.sent.length = 0
  await s.bridge.processUpdate(topicMessage(10, overview, '/sessions', 2))
  assert.ok(s.sent.some((m) => m.text === MSG.TOPICS_OVERVIEW_REFUSED), 'overview /sessions → refused')

  // /help 放行（不走总览提示）。
  s.sent.length = 0
  await s.bridge.processUpdate(topicMessage(10, overview, '/help', 3))
  assert.ok(s.sent.some((m) => m.text === MSG.HELP), 'overview /help passes through')
  assert.ok(!s.sent.some((m) => m.text === MSG.TOPICS_OVERVIEW_HINT), '/help 不触发总览提示')
  await s.bridge.stop()
})

// ── /board 命令 ──────────────────────────────────────────────────────────────

test('/board：总览话题不发提示（刷新板子）；会话话题回提示（带总览深链）', async () => {
  const s = scenario({ topicsMode: true })
  await s.bridge.topicsRuntime.activate(10)
  const overview = s.bridge.topicsRuntime.getOverviewThreadId()!

  s.sent.length = 0
  await s.bridge.processUpdate(topicMessage(10, overview, '/board', 1))
  assert.ok(!s.sent.some((m) => m.text === MSG.TOPICS_BOARD_HINT), 'overview /board 不发提示')

  s.sent.length = 0
  await s.bridge.processUpdate(topicMessage(10, 555, '/board', 2))
  const hint = s.sent.find((m) => m.text === MSG.TOPICS_BOARD_HINT)
  assert.ok(hint, 'session-topic /board gives hint')
  const linkBtn = (hint!.replyMarkup?.inline_keyboard ?? []).flat().find((b) => typeof b.url === 'string')
  assert.equal(linkBtn!.url, `https://t.me/testbot/${String(s.bridge.topicsRuntime.getOverviewThreadId())}`)
  await s.bridge.stop()
})

// ── tb: 回调经 routeCallback 分发 ─────────────────────────────────────────────

test('tb:new 经 routeCallback 分发到 topics（总览话题点板子按钮 → 有响应）', async () => {
  const s = scenario({ topicsMode: true })
  await s.bridge.topicsRuntime.activate(10)
  const overview = s.bridge.topicsRuntime.getOverviewThreadId()!
  // 从板消息提取「➕ 新话题」按钮的 callback_data。
  const board = s.sent.find((m) => m.text.includes('DSH 会话板'))!
  const newData = (board.replyMarkup?.inline_keyboard ?? []).flat()
    .find((b) => (b.callback_data ?? '').startsWith(TB_NEW_CB))!.callback_data!
  s.sent.length = 0
  s.calls.answered.length = 0
  // 总览话题点击 tb:new（catalog 空 → 发「没有可新建话题的会话」，证明分发到位）。
  await s.bridge.processUpdate({
    update_id: 9,
    callback_query: {
      id: 'cq-9',
      from: { id: 1 },
      message: { message_id: 1, date: 0, chat: { id: 10, type: 'private' }, message_thread_id: overview, is_topic_message: true },
      data: newData,
    },
  })
  assert.ok(s.calls.answered.length >= 1, 'tb:new answered')
  assert.ok(
    s.sent.some((m) => m.text === MSG.TOPICS_NO_NEW_SESSIONS || m.text === MSG.TOPICS_PICK_PROMPT),
    'tb:new dispatched to topics workbench',
  )
  await s.bridge.stop()
})

// ── D14：topicsActive 下 completed 默认不推 ───────────────────────────────────

test('D14：topicsActive 默认 errors → turn/end completed 不推完成通知', async () => {
  const s = scenario({ topicsMode: true })
  s.internals.bindings.set('10:0', { chatId: 10, sessionId: 'sess', label: 'X' })
  s.start()
  await sleep(200)
  assert.equal(s.bridge.topicsRuntime.isActive(), true)
  s.sent.length = 0
  s.emit('sess', { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await sleep(150)
  assert.ok(!s.sent.some((m) => m.text.includes('会话已完成')), 'D14: completed not pushed by default')
  await s.bridge.stop()
})

// ── 回退：topicsMode=false 且曾开启 → deactivate ─────────────────────────────

test('回退：topicsMode=false + topics.enabled=true → start 触发 deactivate（setMySettings 关）', async () => {
  const s = scenario({ topicsMode: false })
  // 模拟「曾开启过话题模式」的持久化状态。
  s.internals.topics = { version: 1, chatId: 10, enabled: true, bySession: {} }
  s.start()
  await sleep(200)
  assert.ok(
    s.calls.setMySettings.some((x) => x.has_topics_enabled === false),
    'deactivate calls setMySettings(false)',
  )
  assert.equal((s.internals.topics as { enabled?: boolean }).enabled, false, 'enabled cleared')
  await s.bridge.stop()
})
