import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { TelegramBridge } from '../src/bridge.ts'
import { MSG } from '../src/commands.ts'
import type { InlineKeyboardMarkup, TelegramClientLike, TelegramUpdate } from '../src/client.ts'

// 方案 C 收尾（D4 ②）：`/sessions` 的 `sid:` 回调绑定分支必须真正走到
// topics.findTopicConflict——所选会话已映射到别的话题时回「该会话已有话题」
// + 深链按钮，且**不**覆盖当前绑定 / bySession。E2E 曾未复现冲突提示，本测试
// 把这条接线钉死（bindSession 在 ensureLiveAgent 之后、写绑定之前查冲突）。
//
// 夹具走 apiProxy 目录（loadCatalog 的 apiProxy 路径，确定性最强）+ agents
// mock（ensureLiveAgent 经 ctx.agents.get 解析）。tb:new/tb:pick 入口的已映射
// 拒绝在 topics-workbench.test.ts 覆盖，此处专注 /sessions → sid: 路径。

const TEST_HOME = mkdtempSync(join(tmpdir(), 'tg-topics-conflict-'))
process.env.DSH_HOME = TEST_HOME
process.env.DSH_TELEGRAM_BINDINGS_FILE = join(TEST_HOME, 'bindings.json')
process.on('exit', () => { try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {} })

type Sent = { chatId: number; text: string; threadId?: number; replyMarkup?: InlineKeyboardMarkup }
type Answered = { id: string; text?: string }

function rpcOk<T>(value: T) {
  return { rpcId: 'x', result: { ok: true as const, value } }
}

function agentFor(sessionId: string, title: string) {
  return {
    id: SessionId(sessionId),
    session: {
      header: { cwd: 'D:/proj' },
      meta: { cwd: 'D:/proj' },
      events: [{ type: 'session/title', data: { title } }],
    },
    followup() {},
  }
}

function scenario() {
  const sent: Sent[] = []
  const answered: Answered[] = []
  let threadSeq = 500
  let msgSeq = 0
  const agentX = agentFor('cb-x', '会话X')
  const agentY = agentFor('cb-y', '会话Y')
  const client: TelegramClientLike = {
    getMe: async () => ({ id: 1, username: 'testbot' }),
    getUpdates: async () => [],
    setMySettings: async () => true,
    createForumTopic: async (_chatId: number, _name: string) => { threadSeq += 1; return { message_thread_id: threadSeq, name: _name } },
    editForumTopic: async () => true,
    pinChatMessage: async () => true,
    unpinChatMessage: async () => true,
    sendMessage: async (chatId: number, text: string, _p?: string, replyMarkup?: InlineKeyboardMarkup, _d?: boolean, threadId?: number) => {
      sent.push({ chatId, text, replyMarkup, ...(threadId === undefined ? {} : { threadId }) })
      msgSeq += 1
      return { message_id: msgSeq, date: 0, chat: { id: chatId, type: 'private' }, text }
    },
    editMessageText: async () => true,
    editMessageReplyMarkup: async () => true,
    deleteMessage: async () => true,
    sendRichMessage: async () => ({ message_id: 0, date: 0, chat: { id: 1, type: 'private' } }),
    sendChatAction: async () => true,
    answerCallbackQuery: async (id: string, text?: string) => { answered.push({ id, text }); return true },
    setMyCommands: async () => true,
    setMyDescription: async () => true,
    setMyShortDescription: async () => true,
    getFile: async (fileId: string) => ({ file_id: fileId, file_unique_id: fileId }),
    downloadFile: async () => new Uint8Array(),
  } as TelegramClientLike
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agentX, agentY],
      roots: () => [agentX, agentY],
      get: (id: ReturnType<typeof SessionId>) => {
        const s = String(id)
        if (s === 'cb-x') return agentX
        if (s === 'cb-y') return agentY
        return undefined
      },
    },
    apiProxy: {
      workspace: {
        list: async () => rpcOk({
          items: [{ workspaceId: 'w-1', path: 'D:/proj', title: '项目', sessionIds: ['cb-x', 'cb-y'] }],
          archivedSessionIds: [],
        }),
      },
      sessions: {
        list: async () => rpcOk({
          items: [
            { sessionId: 'cb-x', updatedAt: 2, running: false, blank: false, cwd: 'D:/proj', projections: { values: { title: '会话X' } } },
            { sessionId: 'cb-y', updatedAt: 1, running: false, blank: false, cwd: 'D:/proj', projections: { values: { title: '会话Y' } } },
          ],
        }),
      },
    },
    get(name: string) {
      if (name !== 'sessionController') return undefined
      return { page: async () => ({ records: [], hasMore: false }) }
    },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as never, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client,
    sleep: async () => {},
    completionNoticeDelayMs: 0,
    topicsMode: true,
  })
  const internals = bridge as unknown as {
    loadBindings: () => void
    saveBindings: () => void
    bindings: Map<string, { chatId: number; sessionId: string; label: string; threadId?: number }>
  }
  internals.loadBindings = () => {}
  internals.saveBindings = () => {}
  return { bridge, sent, answered, internals }
}

let nextUpdateId = 2000
function nextUid(): number { nextUpdateId += 1; return nextUpdateId }

function topicMessage(chatId: number, threadId: number, text: string): TelegramUpdate {
  return {
    update_id: nextUid(),
    message: {
      message_id: nextUpdateId,
      date: 0,
      chat: { id: chatId, type: 'private' },
      from: { id: 1 },
      text,
      message_thread_id: threadId,
      is_topic_message: true,
    },
  }
}

function topicCallback(chatId: number, threadId: number, data: string): TelegramUpdate {
  return {
    update_id: nextUid(),
    callback_query: {
      id: `cq-${nextUpdateId}`,
      from: { id: 1 },
      message: { message_id: 1, date: 0, chat: { id: chatId, type: 'private' }, message_thread_id: threadId, is_topic_message: true },
      data,
    },
  }
}

/** 最后一条带 inline keyboard 的消息里，匹配按钮的 callback_data。 */
function findButton(sent: Sent[], match: (data: string) => boolean): string {
  for (let i = sent.length - 1; i >= 0; i--) {
    const keyboard = sent[i]!.replyMarkup?.inline_keyboard
    if (!keyboard?.length) continue
    const data = keyboard.flat().map((b) => b.callback_data).find((d): d is string => typeof d === 'string' && match(d))
    if (data !== undefined) return data
  }
  assert.fail(`no button matched in sent messages`)
}

/** 在指定话题里走 /sessions → 工作区 → 会话选择器，返回会话选择器消息。 */
async function openSessionPicker(h: ReturnType<typeof scenario>, threadId: number): Promise<Sent> {
  await h.bridge.processUpdate(topicMessage(10, threadId, '/sessions'))
  const wsData = findButton(h.sent, (d) => d.startsWith('ws:'))
  h.sent.length = 0
  await h.bridge.processUpdate(topicCallback(10, threadId, wsData))
  const sessionPicker = h.sent.find((m) => (m.replyMarkup?.inline_keyboard ?? []).flat().some((b) => (b.callback_data ?? '').startsWith('sid:')))
  assert.ok(sessionPicker, 'session picker shown')
  return sessionPicker!
}

// ── D4 ②：所选会话已映射到别的话题 → 冲突拒绝 ─────────────────────────────────

test('D4 ②：/sessions 选已映射到别的话题的会话 → 回「该会话已有话题」+ 深链，不覆盖绑定', async () => {
  const h = scenario()
  await h.bridge.topicsRuntime.activate(10)
  const state = h.bridge.topicsRuntime.getState()!
  const TOPIC_A = 800 // 当前话题
  const TOPIC_B = 900 // cb-y 已映射到的话题
  state.bySession['cb-y'] = { threadId: TOPIC_B, name: '会话Y', icon: '⚪' }

  const picker = await openSessionPicker(h, TOPIC_A)
  // cb-y 按 updatedAt 排序为 index 1（cb-x=0）。
  const cbYData = findButton([picker], (d) => d.startsWith('sid:') && d.endsWith(':1'))
  h.sent.length = 0
  h.answered.length = 0

  await h.bridge.processUpdate(topicCallback(10, TOPIC_A, cbYData))

  // 回「该会话已有话题」，落在当前话题 TOPIC_A。
  const refuse = h.sent.find((m) => m.text === MSG.TOPICS_SESSION_HAS_TOPIC)
  assert.ok(refuse, 'conflict → TOPICS_SESSION_HAS_TOPIC')
  assert.equal(refuse!.threadId, TOPIC_A, 'refusal lands in the current topic')
  // 带指向已有话题（TOPIC_B）的深链按钮。
  const linkBtn = (refuse!.replyMarkup?.inline_keyboard ?? []).flat().find((b) => typeof b.url === 'string')
  assert.equal(linkBtn!.url, `https://t.me/testbot/${String(TOPIC_B)}`, 'deep link points to the existing topic')
  // callback 应答提示。
  assert.ok(h.answered.some((a) => a.text === '该会话已有话题'), 'callback answered')
  // 不覆盖绑定：当前话题 TOPIC_A 未被绑到 cb-y，bySession 不变。
  assert.equal(h.internals.bindings.get(`10:${String(TOPIC_A)}`), undefined, 'current topic NOT bound')
  assert.equal(state.bySession['cb-y']?.threadId, TOPIC_B, 'bySession untouched')
  assert.ok(!h.sent.some((m) => m.text.startsWith('会话已绑定')), 'no BOUND message')
  await h.bridge.stop()
})

// ── 对照：同话题幂等重绑无冲突（findTopicConflict 的「同话题 → 无冲突」接线）──

test('D4 ②对照：/sessions 重绑当前话题已绑的会话 → 无冲突，正常绑定', async () => {
  const h = scenario()
  await h.bridge.topicsRuntime.activate(10)
  const state = h.bridge.topicsRuntime.getState()!
  const TOPIC_A = 800
  // cb-y 已映射到当前话题 TOPIC_A，且 TOPIC_A 本就绑着 cb-y（幂等重绑场景）。
  state.bySession['cb-y'] = { threadId: TOPIC_A, name: '会话Y', icon: '⚪' }
  h.internals.bindings.set(`10:${String(TOPIC_A)}`, { chatId: 10, threadId: TOPIC_A, sessionId: 'cb-y', label: '会话Y' })

  const picker = await openSessionPicker(h, TOPIC_A)
  const cbYData = findButton([picker], (d) => d.startsWith('sid:') && d.endsWith(':1'))
  h.sent.length = 0
  h.answered.length = 0

  await h.bridge.processUpdate(topicCallback(10, TOPIC_A, cbYData))

  // 同话题 → 无冲突 → 正常绑定（回「会话已绑定」）。
  assert.ok(h.sent.some((m) => m.text.startsWith('会话已绑定')), 'same-topic rebind succeeds')
  assert.ok(!h.sent.some((m) => m.text === MSG.TOPICS_SESSION_HAS_TOPIC), 'no conflict refusal')
  assert.equal(state.bySession['cb-y']?.threadId, TOPIC_A, 'bySession stays on this topic')
  await h.bridge.stop()
})