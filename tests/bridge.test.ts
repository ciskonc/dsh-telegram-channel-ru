import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { UserMessage } from '@deepseek-ai/dsh-llm/types'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { TelegramBridge, checkWorkspaceDir, validateWorkspacePathSyntax } from '../src/bridge.ts'
import type { InlineKeyboardMarkup, TelegramClientLike, TelegramUpdate } from '../src/client.ts'
import { LAST_CB, MSG } from '../src/commands.ts'
import { spoilerBlock } from '../src/render.ts'

// The catalog falls back to the on-disk DSH store, so every test must point
// DSH_HOME at an empty directory — otherwise the developer's real sessions leak
// into the assertions (and a machine with no sessions cannot reproduce a bug).
const TEST_HOME = mkdtempSync(join(tmpdir(), 'tg-bridge-test-'))
process.env.DSH_HOME = TEST_HOME
// Unconditional assignment: this file must always isolate its bindings store,
// even when the variable was inherited from the environment or another runner.
process.env.DSH_TELEGRAM_BINDINGS_FILE = join(TEST_HOME, 'bindings.json')
process.on('exit', () => {
  try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {}
})

type SentMessage = {
  chatId: number
  text: string
  parseMode?: string
  replyMarkup?: InlineKeyboardMarkup
}

function fakeClient(
  sent: SentMessage[],
  overrides: Partial<TelegramClientLike> = {},
): TelegramClientLike {
  return {
    getMe: async () => ({ id: 1 }),
    getUpdates: async () => [],
    sendMessage: async (chatId, text, parseMode, replyMarkup) => {
      sent.push({ chatId, text, parseMode, replyMarkup })
      return { message_id: 1, date: 0, chat: { id: chatId, type: 'private' }, text }
    },
    sendRichMessage: async (chatId, markdown) => ({ message_id: 1, date: 0, chat: { id: chatId, type: 'private' }, text: markdown }),
    sendChatAction: async () => true,
    answerCallbackQuery: async () => true,
    setMyCommands: async () => true,
    setMyDescription: async () => true,
    setMyShortDescription: async () => true,
    getFile: async (fileId: string) => ({ file_id: fileId, file_unique_id: fileId, file_path: `path/${fileId}` }),
    downloadFile: async () => new Uint8Array([1, 2, 3]),
    ...overrides,
  }
}

function messageUpdate(chatId: number, userId: number, text: string, updateId = 1): TelegramUpdate {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 0,
      chat: { id: chatId, type: 'private' },
      from: { id: userId },
      text,
    },
  }
}

function callbackUpdate(chatId: number, userId: number, data: string, updateId = 2): TelegramUpdate {
  return {
    update_id: updateId,
    callback_query: {
      id: `cq-${updateId}`,
      from: { id: userId },
      message: { message_id: 1, date: 0, chat: { id: chatId, type: 'private' } },
      data,
    },
  }
}

function startTestBridge(bridge: TelegramBridge): void {
  const persistence = bridge as unknown as { loadBindings: () => void; saveBindings: () => void }
  persistence.loadBindings = () => {}
  persistence.saveBindings = () => {}
  bridge.start()
}

function makeAgent(id: string, followups: UserMessage[], opts?: {
  cwd?: string
  title?: string
  /** `subagent` marks the session as a child agent's own log (host header). */
  origin?: 'subagent'
}) {
  const cwd = opts?.cwd ?? `/proj/${id}`
  const events = opts?.title
    ? [{ type: 'session/title', data: { title: opts.title } }]
    : []
  return {
    id: SessionId(id),
    session: {
      header: { cwd, ...(opts?.origin === undefined ? {} : { origin: opts.origin }) },
      meta: { cwd },
      events,
    },
    followup(message: UserMessage) {
      followups.push(message)
    },
  }
}

function rpcOk<T>(value: T) {
  return { rpcId: 'x', result: { ok: true as const, value } }
}

test('unauthorized user gets denied', async () => {
  const sent: SentMessage[] = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  await bridge.processUpdate(messageUpdate(99, 99, 'hi'))
  assert.equal(sent[0]?.text, MSG.DENIED)
})

test('plain text without bind prompts NEED_BIND and does not create', async () => {
  const sent: SentMessage[] = []
  let createCalled = false
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [],
      roots: () => [],
      get: () => undefined,
      create: async () => { createCalled = true },
    },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  await bridge.processUpdate(messageUpdate(10, 1, 'do something'))
  assert.equal(createCalled, false)
  assert.equal(sent[0]?.text, MSG.NEED_BIND)
})

test('/sessions with no sessions shows NO_SESSIONS', async () => {
  const sent: SentMessage[] = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  await bridge.processUpdate(messageUpdate(10, 1, '/sessions'))
  assert.equal(sent[0]?.text, MSG.NO_PROJECTS)
})

test('/sessions lists workspaces then sessions via callbacks', async () => {
  const sent: SentMessage[] = []
  const followups: UserMessage[] = []
  const agent = makeAgent('live-aaa', followups, {
    cwd: 'D:/gitData/demo-app',
    title: '演示会话',
  })
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: (id: ReturnType<typeof SessionId>) => (String(id) === 'live-aaa' ? agent : undefined),
    },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  await bridge.processUpdate(messageUpdate(10, 1, '/sessions'))
  assert.match(sent[0]!.text, /请选择工作区/)
  assert.match(sent[0]!.text, /demo-app/)
  assert.match(sent[0]!.replyMarkup?.inline_keyboard?.[0]?.[0]?.callback_data ?? '', /^ws:[0-9a-f]{8}:0$/)

  await clickButton(bridge, sent, 10, 1, (b) => b.callback_data!.startsWith('ws:'))
  const sessionMsg = sent.at(-1)!
  assert.match(sessionMsg.text, /请选择会话/)
  assert.match(sessionMsg.text, /演示会话/)
  assert.match(sessionMsg.replyMarkup?.inline_keyboard?.[0]?.[0]?.callback_data ?? '', /^sid:[0-9a-f]{8}:0$/)
})

test('/sessions via apiProxy shows all workspaces excluding archived', async () => {
  const sent: SentMessage[] = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    apiProxy: {
      workspace: {
        list: async () => rpcOk({
          items: [
            {
              workspaceId: 'w1',
              path: 'D:/a',
              title: 'Alpha',
              sessionIds: ['s1', 's-archived'],
            },
            {
              workspaceId: 'w2',
              path: 'D:/b',
              title: 'Beta',
              sessionIds: ['s2'],
            },
          ],
          archivedSessionIds: ['s-archived'],
        }),
      },
      sessions: {
        list: async () => rpcOk({
          items: [
            {
              sessionId: 's1',
              updatedAt: 2,
              running: true,
              blank: false,
              cwd: 'D:/a',
              projections: { values: { title: '会话一' } },
            },
            {
              sessionId: 's-archived',
              updatedAt: 1,
              running: false,
              blank: false,
              cwd: 'D:/a',
              projections: { values: { title: '已归档' } },
            },
            {
              sessionId: 's2',
              updatedAt: 3,
              running: false,
              blank: false,
              cwd: 'D:/b',
              projections: { values: { title: '会话二' } },
            },
          ],
        }),
      },
    },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  await bridge.processUpdate(messageUpdate(10, 1, '/sessions'))
  assert.match(sent[0]!.text, /Alpha/)
  assert.match(sent[0]!.text, /Beta/)
  assert.equal(sent[0]!.replyMarkup?.inline_keyboard?.length, 3, '两个工作区 + 「新建项目」按钮')
})

test('callback bind then plain text followups live agent; mirror assistant to chat', async () => {
  const sent: SentMessage[] = []
  const followups: UserMessage[] = []
  const agent = makeAgent('live-bbb', followups)
  let sessionListener: ((session: { id: ReturnType<typeof SessionId>; header?: Record<string, unknown> }, event: unknown) => void) | undefined
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: (id: ReturnType<typeof SessionId>) => (String(id) === 'live-bbb' ? agent : undefined),
    },
    on(event: string, listener: (session: { id: ReturnType<typeof SessionId>; header?: Record<string, unknown> }, event: unknown) => void) {
      if (event === 'session/event') sessionListener = listener
      return () => {}
    },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
    // This case asserts the assistant reply lands in the chat right away, which
    // is the `stream` contract; the card modes defer it to turn/end.
    pushMode: 'stream',
  })
  bridge.start()

  await bindViaPicker(bridge, sent, 10, 1)
  assert.ok(sent.some((m) => m.text.startsWith('会话已绑定')), 'bind confirmation')
  assert.ok(
    sent.some((m) => m.replyMarkup?.inline_keyboard?.[0]?.[0]?.callback_data === LAST_CB),
    'bind card offers the LAST_CB button',
  )

  await bridge.processUpdate(messageUpdate(10, 1, 'hello from phone', 3))
  assert.equal(followups.length, 1)
  assert.equal(followups[0]!.content[0]!.type, 'text')

  await sessionListener?.(
    { id: SessionId('live-bbb') },
    {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'reply from agent' }] } },
    },
  )
  // Delivery is intentionally resilient now (per-chunk retry + rich→HTML
  // fallback), which lengthens the async microtask chain past this listener's
  // void return — flush the event loop before asserting.
  await new Promise((r) => setTimeout(r, 0))
  assert.ok(sent.some((m) => m.text.includes('reply from agent') || m.text.includes('reply')))

  await bridge.stop()
})

test('cold session bind resumes then followups', async () => {
  const sent: SentMessage[] = []
  const followups: UserMessage[] = []
  const agent = makeAgent('cold-1', followups, { cwd: 'D:/proj', title: '冷会话' })
  let resumed = false
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [],
      roots: () => [],
      get: () => (resumed ? agent : undefined),
      resume: async () => {
        resumed = true
        return { agent, dispose: async () => {} }
      },
    },
    apiProxy: {
      workspace: {
        list: async () => rpcOk({
          items: [{ workspaceId: 'w', path: 'D:/proj', title: 'proj', sessionIds: ['cold-1'] }],
          archivedSessionIds: [],
        }),
      },
      sessions: {
        list: async () => rpcOk({
          items: [{
            sessionId: 'cold-1',
            updatedAt: 1,
            running: false,
            blank: false,
            cwd: 'D:/proj',
            projections: { values: { title: '冷会话' } },
          }],
        }),
      },
    },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  await bridge.processUpdate(messageUpdate(10, 1, '/sessions'))
  await clickButton(bridge, sent, 10, 1, (b) => b.callback_data!.startsWith('ws:'))
  await clickButton(bridge, sent, 10, 1, (b) => b.callback_data!.startsWith('sid:'))
  assert.equal(resumed, true)
  assert.ok(sent.some((m) => m.text.startsWith('会话已绑定')), 'bind confirmation')
  await bridge.processUpdate(messageUpdate(10, 1, 'hi cold', 4))
  assert.equal(followups.length, 1)
})

/**
 * S 态（DSH 0.3）模型宿主 ctx 片段：modelController.catalog + llm 校验 + 公开
 * resolveAgent + agent.model（current/select + session.seq）。`selectModel` 与
 * `agentDefaultModel.saveSelection` / `configEditor.edit` 仅计数（断言 0 次：
 * /model 仅会话路径绝不触碰全局默认或旧官方会话选择）。
 */
function sModelServices(opts: {
  catalog: Record<string, unknown>
  current: { provider: string; model: string; reasoningEffort?: string }
  onSelect: (sel: Record<string, unknown>) => void
}): { services: Record<string, unknown>; counters: { selectModel: number; saveSelection: number; configEdit: number } } {
  const counters = { selectModel: 0, saveSelection: 0, configEdit: 0 }
  const modelAgent: Record<string, unknown> = { session: { seq: 1 } }
  modelAgent['model'] = {
    current: () => opts.current,
    select: (sel: unknown) => {
      opts.onSelect(sel as Record<string, unknown>)
      ;(modelAgent['session'] as { seq: number }).seq += 1
    },
  }
  const services: Record<string, unknown> = {
    modelController: { catalog: async () => opts.catalog },
    llm: {
      isModelInCatalog: async () => true,
      resolveCallConfig: async (c: Record<string, unknown>) => ({ ...c }),
    },
    sessionController: {
      resolveAgent: async () => ({ agent: modelAgent }),
      selectModel: async () => { counters.selectModel += 1; return { selected: {} } },
    },
    agentDefaultModel: {
      currentSelection: async () => ({ provider: 'g', model: 'gm' }),
      saveSelection: async () => { counters.saveSelection += 1 },
    },
    configEditor: { edit: async () => { counters.configEdit += 1 } },
  }
  return { services, counters }
}

test('/model lists and selects (DSH 0.3 session-only)', async () => {
  const sent: SentMessage[] = []
  const followups: UserMessage[] = []
  const agent = makeAgent('live-mdl', followups)
  let selected: Record<string, unknown> | undefined
  const { services, counters } = sModelServices({
    current: { provider: 'deepseek', model: 'chat' },
    catalog: {
      default: { provider: 'deepseek', model: 'chat' },
      routableProviders: ['deepseek'],
      groups: [{
        id: 'deepseek',
        name: 'DeepSeek',
        models: [
          { id: 'chat', name: 'Chat' },
          { id: 'reasoner', name: 'Reasoner', reasoning: { efforts: [{ id: 'high', name: 'High' }] } },
        ],
      }],
      failures: [],
    },
    onSelect: (sel) => { selected = sel },
  })
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: () => agent,
    },
    get: (name: string) => services[name],
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  await bindViaPicker(bridge, sent, 10, 1)
  await bridge.processUpdate(messageUpdate(10, 1, '/model', 2))
  assert.match(sent.at(-1)!.text, /当前模型/)
  assert.match(sent.at(-1)!.replyMarkup?.inline_keyboard?.[0]?.[0]?.callback_data ?? '', /^mdl:[0-9a-f]{8}:0$/)

  await clickButton(bridge, sent, 10, 1, (b) => b.callback_data!.startsWith('mdl:'))
  // 仅会话写：agent.model.select 收到裸 normalized（无 sessionId）。
  assert.deepEqual(selected, { provider: 'deepseek', model: 'chat' })
  assert.match(sent.at(-1)!.text, /模型已切换/)
  // 零全局/旧路径副作用。
  assert.equal(counters.selectModel, 0)
  assert.equal(counters.saveSelection, 0)
  assert.equal(counters.configEdit, 0)
})

test('/model effort picker applies reasoningEffort (DSH 0.3 session-only)', async () => {
  const sent: SentMessage[] = []
  const followups: UserMessage[] = []
  const agent = makeAgent('live-eff', followups)
  let selected: Record<string, unknown> | undefined
  const { services, counters } = sModelServices({
    current: { provider: 'deepseek', model: 'reasoner' },
    catalog: {
      default: { provider: 'deepseek', model: 'reasoner' },
      routableProviders: ['deepseek'],
      groups: [{
        id: 'deepseek',
        name: 'DeepSeek',
        models: [{
          id: 'reasoner',
          name: 'Reasoner',
          reasoning: {
            efforts: [
              { id: 'high', name: 'High' },
              { id: 'max', name: 'Max' },
            ],
          },
        }],
      }],
      failures: [],
    },
    onSelect: (sel) => { selected = sel },
  })
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: () => agent,
    },
    get: (name: string) => services[name],
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  await bindViaPicker(bridge, sent, 10, 1)
  await bridge.processUpdate(messageUpdate(10, 1, '/model', 2))
  await clickButton(bridge, sent, 10, 1, (b) => b.callback_data!.startsWith('mdl:'))
  assert.match(sent.at(-1)!.text, /推理深度/)
  assert.match(sent.at(-1)!.replyMarkup?.inline_keyboard?.[0]?.[0]?.callback_data ?? '', /^eff:[0-9a-f]{8}:0$/)
  await clickButton(bridge, sent, 10, 1, (b) => b.callback_data!.startsWith('eff:') && b.callback_data!.endsWith(':1'))
  // 仅会话写：agent.model.select 收到带 effort 的 normalized（无 sessionId）。
  assert.deepEqual(selected, {
    provider: 'deepseek',
    model: 'reasoner',
    reasoningEffort: 'max',
  })
  assert.match(sent.at(-1)!.text, /模型已切换/)
  assert.equal(counters.selectModel, 0)
  assert.equal(counters.saveSelection, 0)
  assert.equal(counters.configEdit, 0)
})

test('/last returns previous Q/A via apiProxy history', async () => {
  const sent: SentMessage[] = []
  const followups: UserMessage[] = []
  const agent = makeAgent('live-last', followups, { title: '有历史' })
  ;(agent as any).session.events = [
    {
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '手机上的问题' }] },
    },
    {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '电脑上的回答' }] } },
    },
  ]
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: () => agent,
    },
    apiProxy: {
      sessions: {
        history: async () => ({
          rpcId: 'h',
          result: {
            ok: true,
            value: {
              events: [
                {
                  event: {
                    type: 'user/message',
                    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '手机上的问题' }] },
                  },
                },
                {
                  event: {
                    type: 'assistant/message',
                    data: { message: { content: [{ type: 'text', text: '电脑上的回答' }] } },
                  },
                },
              ],
              hasMore: false,
            },
          },
        }),
      },
    },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  await bindViaPicker(bridge, sent, 10, 1)
  await bridge.processUpdate(messageUpdate(10, 1, '/last', 2))
  const body = sent.at(-1)!.text
  assert.match(body, /上次对话/)
  assert.match(body, /手机上的问题/)
  assert.match(body, /电脑上的回答/)
})

test('/unbind clears binding without needing create/dispose', async () => {
  const sent: SentMessage[] = []
  const followups: UserMessage[] = []
  const agent = makeAgent('live-ccc', followups)
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: () => agent,
    },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  await bindViaPicker(bridge, sent, 10, 1)
  await bridge.processUpdate(messageUpdate(10, 1, '/unbind', 2))
  assert.equal(sent.at(-1)?.text, MSG.UNBOUND)
  await bridge.processUpdate(messageUpdate(10, 1, 'again', 3))
  assert.equal(sent.at(-1)?.text, MSG.NEED_BIND)
  assert.equal(followups.length, 0)
})

// ── /rich: per-chat rendering mode (rich messages need a recent client) ──

function renderHarness(
  id: string,
  sent: SentMessage[],
  rich: string[],
  followups: UserMessage[],
  maxMessageLength?: number,
): {
  bridge: TelegramBridge
  emitAssistant: (text: string) => Promise<void>
} {
  const agent = makeAgent(id, followups)
  let sessionListener: ((session: { id: ReturnType<typeof SessionId>; header?: Record<string, unknown> }, event: unknown) => void) | undefined
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: (sid: ReturnType<typeof SessionId>) => (String(sid) === id ? agent : undefined),
    },
    on(event: string, listener: (session: { id: ReturnType<typeof SessionId>; header?: Record<string, unknown> }, event: unknown) => void) {
      if (event === 'session/event') sessionListener = listener
      return () => {}
    },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent, {
      sendRichMessage: async (chatId, markdown) => {
        rich.push(markdown)
        return { message_id: 1, date: 0, chat: { id: chatId, type: 'private' }, text: markdown }
      },
    }),
    sleep: async () => {},
    // Rendering-mode assertions need the reply delivered per message (`stream`).
    pushMode: 'stream',
    ...(maxMessageLength === undefined ? {} : { maxMessageLength }),
  })
  bridge.start()
  const emitAssistant = async (text: string): Promise<void> => {
    await sessionListener?.(
      { id: SessionId(id) },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } },
    )
    // deliver() chains async work past the listener's void return — flush.
    await new Promise((r) => setTimeout(r, 0))
  }
  return { bridge, emitAssistant }
}

test('default rendering is HTML compat (no rich messages unless /rich on)', async () => {
  const sent: SentMessage[] = []
  const rich: string[] = []
  const followups: UserMessage[] = []
  const bindingsFile = `/tmp/dsh-tg-test-bindings-default.json`
  process.env.DSH_TELEGRAM_BINDINGS_FILE = bindingsFile
  try {
    const { bridge, emitAssistant } = renderHarness('live-render-1', sent, rich, followups)
    await bindViaPicker(bridge, sent, 10, 1)
    await emitAssistant('default-mode reply')
    assert.equal(rich.length, 0, 'no rich message without /rich on')
    assert.ok(sent.some((m) => m.text.includes('default-mode reply')))
    await bridge.stop()
  } finally {
    delete process.env.DSH_TELEGRAM_BINDINGS_FILE
    rmSync(bindingsFile, { force: true })
  }
})

test('/rich on routes replies to sendRichMessage; /rich off reverts to HTML; status reports state', async () => {
  const sent: SentMessage[] = []
  const rich: string[] = []
  const followups: UserMessage[] = []
  const bindingsFile = `/tmp/dsh-tg-test-bindings-rich.json`
  process.env.DSH_TELEGRAM_BINDINGS_FILE = bindingsFile
  try {
    const { bridge, emitAssistant } = renderHarness('live-render-2', sent, rich, followups)
    await bindViaPicker(bridge, sent, 10, 1)
    // Default: HTML compat → no rich send yet.
    await emitAssistant('before toggle')
    assert.equal(rich.length, 0)

    // /rich (no arg) reports current state.
    await bridge.processUpdate(messageUpdate(10, 1, '/rich', 2))
    assert.match(sent.at(-1)!.text, /HTML \(off\)/)

    // /rich on → assistant replies go through sendRichMessage.
    await bridge.processUpdate(messageUpdate(10, 1, '/rich on', 3))
    assert.match(sent.at(-1)!.text, /Rich 渲染/)
    await emitAssistant('rich-mode reply')
    assert.equal(rich.length, 1)
    assert.match(rich[0]!, /rich-mode reply/)

    // /rich on again is idempotent (still one preference, no dupes).
    await bridge.processUpdate(messageUpdate(10, 1, '/rich on', 4))
    assert.ok(!sent.at(-1)!.text.includes('Rich 渲染') || rich.length === 1)

    // /rich off → back to HTML compat path.
    await bridge.processUpdate(messageUpdate(10, 1, '/rich off', 5))
    assert.match(sent.at(-1)!.text, /HTML 渲染/)
    await emitAssistant('compat-mode reply')
    assert.equal(rich.length, 1, 'no new rich send after /rich off')
    assert.ok(sent.some((m) => m.text.includes('compat-mode reply')))

    await bridge.stop()
  } finally {
    delete process.env.DSH_TELEGRAM_BINDINGS_FILE
    rmSync(bindingsFile, { force: true })
  }
})

// ── /status 通用状态显示（对齐 Web 底部统计条）──

test('/status shows bind/session/workspace/model/effort/context and web-style stats', async () => {
  const sent: SentMessage[] = []
  const followups: UserMessage[] = []
  const sessionId = 'live-st'
  const agent = makeAgent(sessionId, followups, { cwd: '/work/proj-a', title: '演示任务' })
  // S 态（DSH 0.3）模型目录：sendStatus 经 loadSessionModels(modelController.catalog) 读取。
  const services: Record<string, unknown> = {
    modelController: {
      catalog: async () => ({
        default: { provider: 'deepseek', model: 'reasoner', reasoningEffort: 'high' },
        routableProviders: ['deepseek'],
        groups: [],
        failures: [],
      }),
    },
  }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: (id: ReturnType<typeof SessionId>) => (String(id) === sessionId ? agent : undefined),
    },
    get: (name: string) => services[name],
    apiProxy: {
      workspace: {
        list: async () => rpcOk({
          items: [{
            workspaceId: 'w1',
            path: '/work/proj-a',
            title: 'Proj A',
            sessionIds: [sessionId],
          }],
          archivedSessionIds: [],
        }),
      },
      sessions: {
        list: async () => rpcOk({
          items: [{
            sessionId,
            updatedAt: 1,
            running: true,
            blank: false,
            cwd: '/work/proj-a',
          }],
        }),
      },
    },
    sessionProjections: {
      snapshot: () => ({
        asOfSeq: 0,
        values: {
          sessionStats: {
            turns: 3,
            steps: 5,
            llmMs: 4200,
            toolMs: 2100,
            ttftMs: 1500,
            ttftSteps: 5,
            decodeMs: 6000,
            decodeTokens: 3000,
          },
          tokenUsage: {
            uncachedInputTokens: 3000,
            cacheReadTokens: 21000,
            cacheWriteTokens: 500,
            outputTokens: 9000,
          },
          contextPressure: {
            contextWindow: 131072,
            projectedTokens: 64536,
          },
        },
      }),
    },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  // M6：经真实选择器流程绑定，再查状态
  await bindViaPicker(bridge, sent, 10, 1)
  await bridge.processUpdate(messageUpdate(10, 1, '/status', 2))
  const text = sent.at(-1)!.text
  assert.ok(text.includes('会话 ID：live-st'), text)
  assert.ok(text.includes('工作区：Proj A (/work/proj-a)'), text)
  assert.ok(text.includes('模型：deepseek/reasoner'), text)
  assert.ok(text.includes('推理深度：高 (high)'), text)
  assert.ok(text.includes('上下文：64.5K / 131K 令牌数 (49%)'), text)
  assert.ok(text.includes('轮次：3 · 步数：5'), text)
  assert.ok(text.includes('平均 TTFT 0.3s'), text)
  assert.ok(text.includes('500 tok/s'), text)
  assert.ok(text.includes('缓存 '), text)
  assert.ok(text.includes('输入 24.5K tok · 输出 9K tok'), text)
})

test('/status shows the SESSION model (agent.model.current), not catalog.default (P1-1)', async () => {
  const sent: SentMessage[] = []
  const followups: UserMessage[] = []
  const sessionId = 'live-st-diff'
  const agent = makeAgent(sessionId, followups, { cwd: '/work/proj-a', title: '演示任务' })
  // 会话当前模型（agent.model.current）——刻意与 catalog.default 不同，验证 sendStatus 传 agent。
  ;(agent as unknown as { model: unknown }).model = {
    current: () => ({ provider: 'session-model', model: 'sess-only' }),
    select: () => {},
  }
  const services: Record<string, unknown> = {
    modelController: {
      catalog: async () => ({
        default: { provider: 'global-default', model: 'glob' },
        routableProviders: ['session-model', 'global-default'],
        groups: [],
        failures: [],
      }),
    },
  }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: (id: ReturnType<typeof SessionId>) => (String(id) === sessionId ? agent : undefined),
    },
    get: (name: string) => services[name],
    apiProxy: {
      workspace: {
        list: async () => rpcOk({
          items: [{ workspaceId: 'w1', path: '/work/proj-a', title: 'Proj A', sessionIds: [sessionId] }],
          archivedSessionIds: [],
        }),
      },
      sessions: {
        list: async () => rpcOk({
          items: [{ sessionId, updatedAt: 1, running: true, blank: false, cwd: '/work/proj-a' }],
        }),
      },
    },
    sessionProjections: {
      snapshot: () => ({
        asOfSeq: 0,
        values: {
          sessionStats: { turns: 1, steps: 2, llmMs: 1000, toolMs: 500, ttftMs: 300, ttftSteps: 2, decodeMs: 800, decodeTokens: 400 },
          tokenUsage: { uncachedInputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 10, outputTokens: 200 },
          contextPressure: { contextWindow: 100000, projectedTokens: 50000 },
        },
      }),
    },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  // 直接绑定到主线程 convKey '10:0'，绕过 picker（聚焦模型行）。
  const bindings = (bridge as unknown as { bindings: Map<string, { chatId: number; sessionId: string; label: string }> }).bindings
  bindings.set('10:0', { chatId: 10, sessionId, label: '演示会话' })
  await bridge.processUpdate(messageUpdate(10, 1, '/status', 2))
  const text = sent.at(-1)!.text
  // 显示会话当前模型（agent.model.current），而非 catalog.default（全局默认）。
  assert.ok(text.includes('session-model/sess-only'), `status must show the session model, got: ${text}`)
  assert.ok(!text.includes('global-default/glob'), 'status must not fall back to catalog.default')
})

test('/status without bind prompts NEED_BIND', async () => {
  const sent: SentMessage[] = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  await bridge.processUpdate(messageUpdate(10, 1, '/status'))
  assert.equal(sent[0]?.text, MSG.STATUS_NONE)
})

// ── /compact 手动压缩 ──

test('/compact compacts bound session and reports result', async () => {
  const sent: SentMessage[] = []
  const followups: UserMessage[] = []
  const sessionId = 'live-cc'
  const agent = makeAgent(sessionId, followups)
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: (id: ReturnType<typeof SessionId>) => (String(id) === sessionId ? agent : undefined),
    },
    commands: {
      find: () => true,
      execute: async () => ({
        commandId: 'cmd-1',
        result: { kind: 'success', text: 'Compacted 4 history items (~12345 tokens).' },
      }),
    },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  await bindViaPicker(bridge, sent, 10, 1)
  await bridge.processUpdate(messageUpdate(10, 1, '/compact', 2))
  assert.ok(sent.some((m) => m.text.includes('历史压缩已开始')), 'ack sent')
  // runCompaction runs detached; wait for its result notice
  for (let i = 0; i < 100 && !sent.some((m) => m.text.includes('压缩完成')); i++) {
    await new Promise((r) => setTimeout(r, 5))
  }
  assert.ok(sent.some((m) => m.text.includes('压缩完成')), 'compaction result notice arrives')
  assert.ok(
    sent.some((m) => m.text.includes('合并了 4 条记录 (约 12345 令牌数)')),
    'result mentions shadowed range',
  )
})

test('/compact busy agent replies COMPACT_BUSY without starting', async () => {
  const sent: SentMessage[] = []
  const followups: UserMessage[] = []
  const sessionId = 'live-busy'
  const agent = makeAgent(sessionId, followups)
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: (id: ReturnType<typeof SessionId>) => (String(id) === sessionId ? agent : undefined),
    },
    commands: {
      find: () => true,
      execute: async () => ({
        commandId: 'cmd-busy',
        result: {
          kind: 'error',
          text: 'Compaction is unavailable because this process has an active compaction, or the agent is not idle.',
        },
      }),
    },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  await bindViaPicker(bridge, sent, 10, 1)
  sent.length = 0 // drop the bind/picker messages; keep only /compact replies
  await bridge.processUpdate(messageUpdate(10, 1, '/compact', 2))
  assert.ok(sent.some((m) => m.text.includes('历史压缩已开始')), 'ack sent')
  for (let i = 0; i < 100 && !sent.some((m) => m.text.includes(MSG.COMPACT_BUSY)); i++) {
    await new Promise((r) => setTimeout(r, 5))
  }
  assert.ok(sent.some((m) => m.text === MSG.COMPACT_BUSY), 'busy notice arrives')
})

test('/compact without registered /compact command reports unavailable', async () => {
  const sent: SentMessage[] = []
  const followups: UserMessage[] = []
  const sessionId = 'live-noeng'
  const agent = makeAgent(sessionId, followups)
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: (id: ReturnType<typeof SessionId>) => (String(id) === sessionId ? agent : undefined),
    },
    commands: {
      find: () => undefined, // command not registered on this host
    },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  await bindViaPicker(bridge, sent, 10, 1)
  await bridge.processUpdate(messageUpdate(10, 1, '/compact', 2))
  assert.equal(sent.at(-1)!.text, MSG.COMPACT_UNAVAILABLE)
})

test('/compact without bind prompts NEED_BIND', async () => {
  const sent: SentMessage[] = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  await bridge.processUpdate(messageUpdate(10, 1, '/compact'))
  assert.equal(sent[0]?.text, MSG.NEED_BIND)
})

// ── 图片消息 ──

type PromptPayload = { sessionId: string; mode: string; content: Array<{ type: string; text?: string; mediaType?: string; data?: string; name?: string }> }

function photoUpdate(chatId: number, userId: number, fileId: string, opts?: {
  caption?: string
  mediaGroupId?: string
  updateId?: number
}): TelegramUpdate {
  const updateId = opts?.updateId ?? 1
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 0,
      chat: { id: chatId, type: 'private' },
      from: { id: userId },
      caption: opts?.caption,
      media_group_id: opts?.mediaGroupId,
      photo: [
        { file_id: `${fileId}-small`, file_unique_id: `${fileId}-small`, width: 90, height: 90 },
        { file_id: fileId, file_unique_id: fileId, width: 1280, height: 960, file_size: 300000 },
      ],
    },
  }
}

let nextUpdateId = 1000
function nextUid(): number {
  nextUpdateId += 1
  return nextUpdateId
}

/**
 * 取最后一条带 inline keyboard 消息的按钮（平铺）。M6：测试一律从实际
 * replyMarkup 取按钮回放，不硬编码 callback_data（token 每次都是随机的）。
 */
function keyboardButtons(sent: SentMessage[]): Array<{ text: string; callback_data?: string }> {
  for (let i = sent.length - 1; i >= 0; i--) {
    const keyboard = sent[i]!.replyMarkup?.inline_keyboard
    if (keyboard?.length) return keyboard.flat()
  }
  return []
}

/** 从实际 replyMarkup 取按钮并回放点击；返回被点击的 callback_data。 */
async function clickButton(
  bridge: TelegramBridge,
  sent: SentMessage[],
  chatId: number,
  userId: number,
  match: (button: { text: string; callback_data?: string }) => boolean,
): Promise<string> {
  const button = keyboardButtons(sent).find((b) => b.callback_data !== undefined && match(b))
  assert.ok(button?.callback_data !== undefined, `no button matched; saw ${JSON.stringify(keyboardButtons(sent))}`)
  await bridge.processUpdate(callbackUpdate(chatId, userId, button.callback_data!, nextUid()))
  return button.callback_data!
}

/**
 * M6：经真实选择器流程绑定（/sessions → 工作区按钮 → 会话按钮），取代
 * legacy bind:<sessionId> 回调（已随 M6 移除）。live agent 夹具每个会话
 * 一个工作区；默认点第一个工作区的第一个会话按钮。
 */
async function bindViaPicker(
  bridge: TelegramBridge,
  sent: SentMessage[],
  chatId: number,
  userId: number,
  matchSession?: (button: { text: string; callback_data?: string }) => boolean,
): Promise<void> {
  await bridge.processUpdate(messageUpdate(chatId, userId, '/sessions', nextUid()))
  await clickButton(bridge, sent, chatId, userId, (b) => b.callback_data!.startsWith('ws:'))
  await clickButton(bridge, sent, chatId, userId, matchSession ?? ((b) => b.callback_data!.startsWith('sid:')))
}

function imageBridgeCtx(sessionId: string, prompts: PromptPayload[], promptResult?: unknown) {
  const agent = makeAgent(sessionId, [])
  return {
    agent,
    ctx: {
      logger: { info() {}, warn() {}, error() {} },
      agents: {
        list: () => [agent],
        roots: () => [agent],
        get: (id: ReturnType<typeof SessionId>) => (String(id) === sessionId ? agent : undefined),
      },
      apiProxy: {
        sessions: {
          prompt: async (req: { payload: unknown }) => {
            prompts.push(req.payload as PromptPayload)
            return promptResult ?? rpcOk({ accepted: true })
          },
        },
      },
      on() { return () => {} },
    },
  }
}

test('photo with caption is admitted via sessions.prompt (largest size, jpeg, base64)', async () => {
  const sent: SentMessage[] = []
  const prompts: PromptPayload[] = []
  const sessionId = 'live-img'
  const { ctx } = imageBridgeCtx(sessionId, prompts)
  const jpegBytes = new Uint8Array([0xff, 0xd8, 1, 2, 3])
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent, {
      getFile: async (fileId: string) => ({ file_id: fileId, file_unique_id: fileId, file_path: `dir/${fileId}` }),
      downloadFile: async (filePath: string) => {
        assert.ok(filePath.includes('big-photo'), 'downloads the largest photo size')
        return jpegBytes
      },
    }),
    sleep: async () => {},
  })
  await bindViaPicker(bridge, sent, 10, 1)
  await bridge.processUpdate(photoUpdate(10, 1, 'big-photo', { caption: '看看这张图', updateId: 2 }))
  assert.equal(prompts.length, 1, 'one prompt RPC')
  const content = prompts[0]!.content
  assert.deepEqual(content[0], { type: 'text', text: '看看这张图' })
  assert.equal(content[1]?.type, 'image')
  assert.equal(content[1]?.mediaType, 'image/jpeg')
  assert.equal(content[1]?.data, Buffer.from(jpegBytes).toString('base64'))
  assert.ok(!sent.some((m) => m.text === MSG.MEDIA_UNSUPPORTED), 'no unsupported notice')
})

test('image document (png) is admitted with its file name', async () => {
  const sent: SentMessage[] = []
  const prompts: PromptPayload[] = []
  const sessionId = 'live-img-doc'
  const { ctx } = imageBridgeCtx(sessionId, prompts)
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  await bindViaPicker(bridge, sent, 10, 1)
  await bridge.processUpdate({
    update_id: 2,
    message: {
      message_id: 2,
      date: 0,
      chat: { id: 10, type: 'private' },
      from: { id: 1 },
      document: {
        file_id: 'doc-png',
        file_unique_id: 'doc-png',
        file_name: 'screenshot.png',
        mime_type: 'image/png',
        file_size: 5000,
      },
    },
  })
  assert.equal(prompts.length, 1)
  const image = prompts[0]!.content.find((p) => p.type === 'image')
  assert.equal(image?.mediaType, 'image/png')
  assert.equal(image?.name, 'screenshot.png')
})

test('non-text document gets FILE_UNSUPPORTED and no prompt', async () => {
  const sent: SentMessage[] = []
  const prompts: PromptPayload[] = []
  const sessionId = 'live-img-pdf'
  const { ctx } = imageBridgeCtx(sessionId, prompts)
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  await bindViaPicker(bridge, sent, 10, 1)
  sent.length = 0
  await bridge.processUpdate({
    update_id: 2,
    message: {
      message_id: 2,
      date: 0,
      chat: { id: 10, type: 'private' },
      from: { id: 1 },
      document: { file_id: 'doc-pdf', file_unique_id: 'doc-pdf', file_name: 'report.pdf', mime_type: 'application/pdf' },
    },
  })
  assert.equal(prompts.length, 0, 'no prompt dispatched')
  assert.ok(sent.some((m) => m.text === MSG.FILE_UNSUPPORTED), 'unsupported file notice sent')
})

test('album photos collapse into a single prompt with all images', async () => {
  const sent: SentMessage[] = []
  const prompts: PromptPayload[] = []
  const sessionId = 'live-img-album'
  const { ctx } = imageBridgeCtx(sessionId, prompts)
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  await bindViaPicker(bridge, sent, 10, 1)
  await bridge.processUpdate(photoUpdate(10, 1, 'album-1', { mediaGroupId: 'g1', updateId: 2 }))
  await bridge.processUpdate(photoUpdate(10, 1, 'album-2', { mediaGroupId: 'g1', updateId: 3 }))
  for (let i = 0; i < 500 && prompts.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.equal(prompts.length, 1, 'album debounced into one prompt')
  assert.equal(prompts[0]!.content.filter((p) => p.type === 'image').length, 2)
})

test('model without image support replies IMAGE_MODEL_UNSUPPORTED', async () => {
  const sent: SentMessage[] = []
  const prompts: PromptPayload[] = []
  const sessionId = 'live-img-nv'
  const { ctx } = imageBridgeCtx(sessionId, prompts, {
    rpcId: 'x',
    result: {
      ok: false,
      error: {
        code: 'attachment-error',
        message: 'Model "deepseek-chat" does not support image input.',
        details: { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' },
      },
    },
  })
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  await bindViaPicker(bridge, sent, 10, 1)
  sent.length = 0
  await bridge.processUpdate(photoUpdate(10, 1, 'nv-photo', { updateId: 2 }))
  for (let i = 0; i < 100 && sent.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 5))
  }
  assert.ok(sent.some((m) => m.text === MSG.IMAGE_MODEL_UNSUPPORTED), 'model unsupported notice')
})

test('photo download failure replies IMAGE_FAILED', async () => {
  const sent: SentMessage[] = []
  const prompts: PromptPayload[] = []
  const sessionId = 'live-img-dl'
  const { ctx } = imageBridgeCtx(sessionId, prompts)
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent, {
      getFile: async () => { throw new Error('telegram timeout') },
    }),
    sleep: async () => {},
  })
  await bindViaPicker(bridge, sent, 10, 1)
  sent.length = 0
  await bridge.processUpdate(photoUpdate(10, 1, 'dl-photo', { updateId: 2 }))
  for (let i = 0; i < 100 && sent.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 5))
  }
  assert.equal(prompts.length, 0, 'no prompt dispatched')
  assert.ok(sent.some((m) => m.text.startsWith('发送图片失败。')), 'failure notice')
})

test('photo without bind prompts NEED_BIND and no prompt', async () => {
  const sent: SentMessage[] = []
  const prompts: PromptPayload[] = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    apiProxy: { sessions: { prompt: async (req: { payload: unknown }) => { prompts.push(req.payload as PromptPayload); return rpcOk({ accepted: true }) } } },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  await bridge.processUpdate(photoUpdate(10, 1, 'unbound-photo', { updateId: 1 }))
  assert.equal(prompts.length, 0)
  assert.ok(sent.some((m) => m.text === MSG.NEED_BIND), 'NEED_BIND sent')
})

test('user-questions/request supports Telegram when the host has no Web answerer', async () => {
  const sent: SentMessage[] = []
  const followups: UserMessage[] = []
  const sessionId = 'live-question-no-provider'
  const agent = makeAgent(sessionId, followups)
  let questionHook: ((request: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  let questionHookDisposed = false
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: (id: ReturnType<typeof SessionId>) => (String(id) === sessionId ? agent : undefined),
    },
    on(event: string, listener: (...args: any[]) => unknown) {
      if (event === 'user-questions/request') {
        questionHook = listener as typeof questionHook
        return () => { questionHookDisposed = true }
      }
      return () => {}
    },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => new Promise<void>((resolve) => setTimeout(resolve, 1)),
  })
  startTestBridge(bridge)
  await bindViaPicker(bridge, sent, 10, 1)
  sent.length = 0

  assert.ok(questionHook, 'user-questions/request hook registered')
  let guiCalled = false
  const answer = questionHook!({
    agent,
    questions: [{
      id: 'mode',
      question: 'Pick a mode',
      options: [{ label: 'Fast' }, { label: 'Careful' }],
    }],
  }, () => {
    guiCalled = true
    return Promise.reject(new Error('NO_PROVIDER'))
  })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(guiCalled, true, 'GUI waterfall continues')
  assert.ok(sent.some((message) => message.text.includes('Pick a mode') && message.text.includes('[B] Careful')))
  const beforeTelegramAnswer = await Promise.race([
    answer.then(() => 'settled', () => 'settled'),
    new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 5)),
  ])
  assert.equal(beforeTelegramAnswer, 'pending', 'NO_PROVIDER does not end the Telegram answer path')

  await bridge.processUpdate(messageUpdate(10, 1, 'B', 2))
  assert.deepEqual(await answer, { answers: [{ id: 'mode', selected: ['Careful'] }] })
  await bridge.stop()
  assert.equal(questionHookDisposed, true, 'waterfall hook disposed on stop')
})

test('user-questions/request without a bound chat stays on the Web path', async () => {
  const sent: SentMessage[] = []
  const agent = makeAgent('live-question-unbound', [])
  let questionHook: ((request: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { list: () => [agent], roots: () => [agent], get: () => agent },
    on(event: string, listener: (...args: any[]) => unknown) {
      if (event === 'user-questions/request') questionHook = listener as typeof questionHook
      return () => {}
    },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => new Promise<void>((resolve) => setTimeout(resolve, 1)),
  })
  startTestBridge(bridge)

  assert.ok(questionHook, 'user-questions/request hook registered')
  let guiCalled = false
  const result = await questionHook!({
    agent,
    questions: [{ id: 'mode', question: 'Pick a mode', options: [{ label: 'Fast' }] }],
  }, async () => {
    guiCalled = true
    return 'web answer'
  })
  assert.equal(result, 'web answer')
  assert.equal(guiCalled, true)
  assert.equal(sent.length, 0, 'no Telegram prompt is sent without a bound chat')
  await bridge.stop()
})

test('user-questions/request announces when the Web answer wins', async () => {
  const sent: SentMessage[] = []
  const followups: UserMessage[] = []
  const sessionId = 'live-question-web-wins'
  const agent = makeAgent(sessionId, followups)
  let questionHook: ((request: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: (id: ReturnType<typeof SessionId>) => (String(id) === sessionId ? agent : undefined),
    },
    on(event: string, listener: (...args: any[]) => unknown) {
      if (event === 'user-questions/request') questionHook = listener as typeof questionHook
      return () => {}
    },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => new Promise<void>((resolve) => setTimeout(resolve, 1)),
  })
  startTestBridge(bridge)
  await bindViaPicker(bridge, sent, 10, 1)
  sent.length = 0

  assert.ok(questionHook, 'user-questions/request hook registered')
  let resolveGui!: (value: unknown) => void
  const gui = new Promise<unknown>((resolve) => { resolveGui = resolve })
  const answer = questionHook!({
    agent,
    questions: [{ id: 'mode', question: 'Pick a mode', options: [{ label: 'Fast' }] }],
  }, () => gui)
  await new Promise<void>((resolve) => setImmediate(resolve))
  resolveGui('web answer')
  assert.equal(await answer, 'web answer')
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.ok(sent.some((message) => message.text.includes('该问题已在 Web 中回答')))

  await bridge.processUpdate(messageUpdate(10, 1, 'follow-up', 2))
  assert.equal(followups.length, 1, 'the answered question is removed from the Telegram pending state')
  await bridge.stop()
})

test('ask_user_question offers option buttons and a button click answers it', async () => {
  const sent: SentMessage[] = []
  const sessionId = 'live-question-buttons'
  const agent = makeAgent(sessionId, [])
  let questionHook: ((request: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: (id: ReturnType<typeof SessionId>) => (String(id) === sessionId ? agent : undefined),
    },
    on(event: string, listener: (...args: any[]) => unknown) {
      if (event === 'user-questions/request') questionHook = listener as typeof questionHook
      return () => {}
    },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => new Promise<void>((resolve) => setTimeout(resolve, 1)),
  })
  startTestBridge(bridge)
  await bindViaPicker(bridge, sent, 10, 1)
  sent.length = 0

  assert.ok(questionHook)
  const answer = questionHook!({
    agent,
    questions: [{
      id: 'mode',
      question: 'Pick a mode',
      options: [{ label: 'Fast' }, { label: 'Careful', description: 'slow but safe' }],
    }],
  }, () => Promise.reject(new Error('NO_PROVIDER')))
  await new Promise<void>((resolve) => setImmediate(resolve))

  const prompt = sent.find((message) => message.text.includes('Pick a mode'))
  assert.ok(prompt, 'the question is offered to Telegram')
  assert.equal(prompt!.replyMarkup?.inline_keyboard?.[0]?.[0]?.callback_data, 'q:0:0')
  assert.equal(prompt!.replyMarkup?.inline_keyboard?.[1]?.[0]?.callback_data, 'q:0:1')
  assert.equal(prompt!.replyMarkup?.inline_keyboard?.[2]?.[0]?.text, MSG.ASK_CUSTOM_BUTTON)

  await bridge.processUpdate(callbackUpdate(10, 1, 'q:0:1', 2))
  assert.deepEqual(await answer, { answers: [{ id: 'mode', selected: ['Careful'] }] })
  await bridge.stop()
})

test('ask_user_question 「自定义回答」等待下一条文本消息', async () => {
  const sent: SentMessage[] = []
  const sessionId = 'live-question-custom'
  const agent = makeAgent(sessionId, [])
  let questionHook: ((request: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: (id: ReturnType<typeof SessionId>) => (String(id) === sessionId ? agent : undefined),
    },
    on(event: string, listener: (...args: any[]) => unknown) {
      if (event === 'user-questions/request') questionHook = listener as typeof questionHook
      return () => {}
    },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => new Promise<void>((resolve) => setTimeout(resolve, 1)),
  })
  startTestBridge(bridge)
  await bindViaPicker(bridge, sent, 10, 1)
  sent.length = 0

  assert.ok(questionHook)
  const answer = questionHook!({
    agent,
    questions: [{ id: 'mode', question: 'Pick a mode', options: [{ label: 'Fast' }] }],
  }, () => Promise.reject(new Error('NO_PROVIDER')))
  await new Promise<void>((resolve) => setImmediate(resolve))

  await bridge.processUpdate(callbackUpdate(10, 1, 'q:0:c', 2))
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.ok(sent.some((message) => message.text === MSG.ASK_CUSTOM_PROMPT(1)))

  await bridge.processUpdate(messageUpdate(10, 1, '我的答案', 3))
  assert.deepEqual(await answer, { answers: [{ id: 'mode', selected: [], custom: '我的答案' }] })
  await bridge.stop()
})

test('ask_user_question multiSelect 收集勾选项直到「完成」', async () => {
  const sent: SentMessage[] = []
  const sessionId = 'live-question-multi'
  const agent = makeAgent(sessionId, [])
  let questionHook: ((request: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: (id: ReturnType<typeof SessionId>) => (String(id) === sessionId ? agent : undefined),
    },
    on(event: string, listener: (...args: any[]) => unknown) {
      if (event === 'user-questions/request') questionHook = listener as typeof questionHook
      return () => {}
    },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => new Promise<void>((resolve) => setTimeout(resolve, 1)),
  })
  startTestBridge(bridge)
  await bindViaPicker(bridge, sent, 10, 1)
  sent.length = 0

  assert.ok(questionHook)
  const answer = questionHook!({
    agent,
    questions: [{
      id: 'modes',
      question: 'Pick modes',
      multiSelect: true,
      options: [{ label: 'Fast' }, { label: 'Careful' }],
    }],
  }, () => Promise.reject(new Error('NO_PROVIDER')))
  await new Promise<void>((resolve) => setImmediate(resolve))

  const prompt = sent.find((message) => message.text.includes('Pick modes'))
  assert.ok(prompt)
  assert.equal(prompt!.replyMarkup?.inline_keyboard?.[2]?.[0]?.text, MSG.ASK_CUSTOM_BUTTON)
  assert.equal(prompt!.replyMarkup?.inline_keyboard?.[3]?.[0]?.callback_data, 'q:0:d')

  await bridge.processUpdate(callbackUpdate(10, 1, 'q:0:0', 2))
  await bridge.processUpdate(callbackUpdate(10, 1, 'q:0:1', 3))
  await bridge.processUpdate(callbackUpdate(10, 1, 'q:0:d', 4))
  assert.deepEqual(await answer, { answers: [{ id: 'modes', selected: ['Fast', 'Careful'] }] })
  await bridge.stop()
})

test('approval request offers allow/deny buttons', async () => {
  const sent: SentMessage[] = []
  const sessionId = 'live-approval-buttons'
  const agent = makeAgent(sessionId, [])
  let approvalHook: ((req: unknown, next: () => Promise<string>) => Promise<string>) | undefined
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: (id: ReturnType<typeof SessionId>) => (String(id) === sessionId ? agent : undefined),
    },
    on(event: string, listener: (...args: any[]) => unknown) {
      if (event === 'approval/request') approvalHook = listener as typeof approvalHook
      return () => {}
    },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => new Promise<void>((resolve) => setTimeout(resolve, 1)),
  })
  startTestBridge(bridge)
  await bindViaPicker(bridge, sent, 10, 1)
  sent.length = 0

  assert.ok(approvalHook, 'approval/request hook registered')
  const pending = approvalHook!({ agent, toolName: 'write_file' }, () => new Promise<string>(() => {}))
  await new Promise<void>((resolve) => setImmediate(resolve))

  const prompt = sent.find((message) => message.text.includes('write_file'))
  assert.ok(prompt, 'the approval prompt is sent')
  assert.equal(prompt!.replyMarkup?.inline_keyboard?.[0]?.[0]?.callback_data, 'ap:1')
  assert.equal(prompt!.replyMarkup?.inline_keyboard?.[0]?.[1]?.callback_data, 'ap:0')

  await bridge.processUpdate(callbackUpdate(10, 1, 'ap:1', 2))
  assert.equal(await pending, 'allowed-once')
  await bridge.stop()
})

test('text document is delivered to the session as prompt text', async () => {
  const sent: SentMessage[] = []
  const followups: UserMessage[] = []
  const sessionId = 'live-doc-text'
  const agent = makeAgent(sessionId, followups)
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: (id: ReturnType<typeof SessionId>) => (String(id) === sessionId ? agent : undefined),
    },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent, {
      getFile: async (fileId: string) => ({ file_id: fileId, file_unique_id: fileId, file_path: `path/${fileId}` }),
      downloadFile: async () => new TextEncoder().encode('# 笔记\n文件内容'),
    }),
    sleep: async () => {},
  })
  startTestBridge(bridge)
  await bindViaPicker(bridge, sent, 10, 1)
  sent.length = 0

  await bridge.processUpdate({
    update_id: 3,
    message: {
      message_id: 3,
      date: 0,
      chat: { id: 10, type: 'private' },
      from: { id: 1 },
      caption: '看看',
      document: {
        file_id: 'doc-note',
        file_unique_id: 'doc-note',
        file_name: 'note.md',
        mime_type: 'text/markdown',
        file_size: 20,
      },
    },
  })
  assert.equal(followups.length, 1, 'document became one prompt')
  const body = JSON.stringify(followups[0])
  assert.match(body, /note\.md/)
  assert.match(body, /笔记/)
  assert.match(body, /看看/)
  await bridge.stop()
})

test('turn/end error offers a retry button, and /retry resends the last prompt', async () => {
  const sent: SentMessage[] = []
  const followups: UserMessage[] = []
  const sessionId = 'live-turn-retry'
  const agent = makeAgent(sessionId, followups)
  let listener: ((session: { id: ReturnType<typeof SessionId>; header?: Record<string, unknown> }, event: unknown) => void) | undefined
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: (id: ReturnType<typeof SessionId>) => (String(id) === sessionId ? agent : undefined),
    },
    on(event: string, handler: typeof listener) {
      if (event === 'session/event') listener = handler
      return () => {}
    },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  startTestBridge(bridge)
  try {
    await bindViaPicker(bridge, sent, 10, 1)
    await bridge.processUpdate(messageUpdate(10, 1, '做个报告', 2))
    assert.equal(followups.length, 1, 'the prompt reached the agent')
    sent.length = 0

    listener!({ id: SessionId(sessionId) }, {
      type: 'turn/end',
      data: { reason: { kind: 'error', error: { message: 'boom' } } },
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    // H4: the retry button carries an opaque nonce, never the raw sessionId.
    const notice = sent.find((message) =>
      message.replyMarkup?.inline_keyboard?.some((row) =>
        row.some((button) => (button.callback_data ?? '').startsWith('nt:act:'))))
    assert.ok(notice, 'error notice carries the retry button')
    const retryData = notice!.replyMarkup!.inline_keyboard!.flat()
      .map((button) => button.callback_data ?? '')
      .find((data) => data.startsWith('nt:act:'))!
    assert.ok(!retryData.includes(sessionId), 'the nonce button must not embed the raw sessionId')
    assert.ok(sent.some((message) => message.text.includes('boom')))

    await bridge.processUpdate(callbackUpdate(10, 1, retryData, 3))
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    assert.equal(followups.length, 2, 'retry button resends the prompt')

    await bridge.processUpdate(messageUpdate(10, 1, '/retry', 4))
    assert.equal(followups.length, 3, '/retry resends the prompt too')
  } finally {
    await bridge.stop()
  }
})

test('/find searches session titles and offers bind buttons', async () => {
  const sent: SentMessage[] = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    apiProxy: {
      workspace: {
        list: async () => rpcOk({
          items: [{ workspaceId: 'w1', path: '/proj/demo', title: '演示', sessionIds: ['s1', 's2'] }],
          archivedSessionIds: [],
        }),
      },
      sessions: {
        list: async () => rpcOk({
          items: [
            {
              sessionId: 's1',
              updatedAt: 2,
              running: false,
              blank: false,
              cwd: '/proj/demo',
              projections: { values: { title: '演示会话' } },
            },
            {
              sessionId: 's2',
              updatedAt: 3,
              running: false,
              blank: false,
              cwd: '/proj/other',
              projections: { values: { title: '另一份工作' } },
            },
          ],
        }),
      },
    },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  await bridge.processUpdate(messageUpdate(10, 1, '/find 演示'))
  assert.equal(sent.length, 1)
  assert.match(sent[0]!.text, /找到 1 个/)
  assert.match(sent[0]!.text, /演示会话/)
  assert.match(sent[0]!.replyMarkup?.inline_keyboard?.[0]?.[0]?.callback_data ?? '', /^sid:[0-9a-f]{8}:0$/)
  await bridge.stop()
})

/**
 * 0.12.0 shipped `/history` without the AbortSignal argument. The host's
 * `sessionController.page(request, signal)` starts with `signal.throwIfAborted()`,
 * so the call threw a TypeError before reading anything and the bot answered
 * "История недоступна: хост не отдал страницу сессии." These two tests pin the
 * host-shaped contract: a signal is mandatory, and a host without `page()`
 * still degrades to the friendly message.
 */
function bindDirectly(bridge: TelegramBridge, chatId: number, sessionId: string): void {
  const internals = bridge as unknown as {
    bindings: Map<string, { chatId: number; sessionId: string; label: string }>
  }
  // 阶段 2 话题化：绑定键为 convKey；主线程绑定 = `${chatId}:0`（无 threadId）。
  internals.bindings.set(`${chatId}:0`, { chatId, sessionId, label: '演示会话' })
}

test('/history renders a host page and passes the required AbortSignal', async () => {
  const sent: SentMessage[] = []
  const calls: Array<{ request: Record<string, unknown>; signal: unknown }> = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    get(name: string) {
      if (name !== 'sessionController') return undefined
      return {
        page: async (request: Record<string, unknown>, signal?: AbortSignal) => {
          // Mirrors the host: a missing signal dies on `throwIfAborted()`.
          if (signal === undefined || typeof signal.throwIfAborted !== 'function') {
            throw new TypeError("Cannot read properties of undefined (reading 'throwIfAborted')")
          }
          calls.push({ request, signal })
          return {
            records: [
              {
                event: {
                  type: 'user/message',
                  seq: 0,
                  data: { source: { kind: 'user' }, message: { content: [{ type: 'text', text: '你好' }] } },
                },
              },
              {
                event: {
                  type: 'assistant/message',
                  seq: 1,
                  data: { message: { content: [{ type: 'text', text: '您好' }] } },
                },
              },
            ],
            hasMore: false,
          }
        },
      }
    },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  bindDirectly(bridge, 10, 'h1')
  await bridge.processUpdate(messageUpdate(10, 1, '/history'))
  // The page itself plus the control caption (paging / tool-calls toggle).
  assert.equal(sent.length, 2, JSON.stringify(sent.map((m) => m.text)))
  assert.match(sent[0]!.text, /你好/)
  assert.match(sent[0]!.text, /您好/)
  assert.doesNotMatch(sent[0]!.text, /历史不可用/)
  assert.equal(calls.length, 1)
  assert.equal((calls[0]!.signal as AbortSignal).aborted, false)
  const request = calls[0]!.request as { address?: { kind?: string; sessionId?: string }; throughSeq?: number }
  assert.deepEqual(request.address, { kind: 'session', sessionId: 'h1' })
  assert.equal(request.throughSeq, -1)
  await bridge.stop()
})

test('/history reports the friendly message when the host has no page()', async () => {
  const sent: SentMessage[] = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    // A host service that answers, but does not expose history pagination.
    get(name: string) {
      return name === 'sessionController' ? {} : undefined
    },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  bindDirectly(bridge, 10, 'h1')
  await bridge.processUpdate(messageUpdate(10, 1, '/history'))
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.text, '历史不可用：宿主未返回会话页面。')
  await bridge.stop()
})

/**
 * 0.13.0 `/history`: besides answers the page now carries the model's reasoning
 * (a spoiler, read from the `reasoning` content blocks persisted inside
 * `assistant/message` — verified against a real session store), and a chat can
 * turn the tool-call spoilers off. The toggle is persisted per chat.
 */
type HistoryCtxOptions = { records?: unknown[]; hasMore?: boolean }

function historyCtx(options: HistoryCtxOptions = {}) {
  const calls: Array<Record<string, unknown>> = []
  const records = options.records ?? [
    {
      event: {
        type: 'user/message',
        seq: 0,
        data: { source: { kind: 'user' }, message: { content: [{ type: 'text', text: '问题' }] } },
      },
    },
    {
      event: {
        type: 'assistant/message',
        seq: 1,
        data: {
          message: {
            content: [
              { type: 'reasoning', text: '思考 X' },
              { type: 'text', text: '回答 T' },
            ],
          },
        },
      },
    },
    { event: { type: 'tool/call', seq: 2, data: { name: 'read_file', arguments: '{"path":"a.ts"}' } } },
  ]
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    get(name: string) {
      if (name !== 'sessionController') return undefined
      return {
        page: async (request: Record<string, unknown>, signal?: AbortSignal) => {
          if (signal === undefined || typeof signal.throwIfAborted !== 'function') {
            throw new TypeError("Cannot read properties of undefined (reading 'throwIfAborted')")
          }
          calls.push(request)
          return { records, hasMore: options.hasMore ?? false }
        },
      }
    },
    on() { return () => {} },
  }
  return { ctx, calls }
}

test('/history shows reasoning and tool calls, and /history tools off hides the calls', async () => {
  const sent: SentMessage[] = []
  const { ctx } = historyCtx()
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  bindDirectly(bridge, 10, 'h1')

  await bridge.processUpdate(messageUpdate(10, 1, '/history'))
  const page = sent.map((m) => m.text).join('\n')
  assert.match(page, /🧠 推理过程/)
  assert.match(page, /思考 X/)
  assert.match(page, /回答 T/)
  assert.match(page, /read_file/)
  // Reasoning goes above the answer, like the live mirror.
  assert.ok(page.indexOf('思考 X') < page.indexOf('回答 T'))
  const toggle = sent.at(-1)!.replyMarkup?.inline_keyboard?.flat()
    .find((button) => button.callback_data?.startsWith('ht:') && button.callback_data.endsWith(':off'))
  assert.ok(toggle, 'page must offer a "hide tool calls" button')
  assert.equal(toggle!.text, MSG.HISTORY_TOOLS_ON)

  sent.length = 0
  await bridge.processUpdate(messageUpdate(10, 1, '/history tools off'))
  assert.match(sent.at(-1)!.text, /隐藏/)

  sent.length = 0
  await bridge.processUpdate(messageUpdate(10, 1, '/history'))
  const clean = sent.map((m) => m.text).join('\n')
  assert.match(clean, /思考 X/, 'reasoning stays visible')
  assert.match(clean, /回答 T/)
  assert.doesNotMatch(clean, /read_file/, 'tool calls are gone')
  assert.ok(sent.at(-1)!.replyMarkup?.inline_keyboard?.flat()
    .some((b) => b.callback_data?.startsWith('ht:') && b.callback_data.endsWith(':on')))
  await bridge.stop()
})

test('the history toggle button re-renders the same page', async () => {
  const sent: SentMessage[] = []
  const { ctx, calls } = historyCtx()
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  bindDirectly(bridge, 10, 'h1')
  await bridge.processUpdate(messageUpdate(10, 1, '/history'))
  // M6：先记下实际按钮的 callback_data（带 token），再清消息、回放点击。
  const toggleData = keyboardButtons(sent)
    .find((b) => b.callback_data?.startsWith('ht:') && b.callback_data.endsWith(':off'))!.callback_data!
  sent.length = 0

  await bridge.processUpdate(callbackUpdate(10, 1, toggleData, nextUid()))
  const page = sent.map((m) => m.text).join('\n')
  assert.match(page, /思考 X/)
  assert.doesNotMatch(page, /read_file/)
  assert.equal(calls.length, 2)
  // Re-render of the first page: no cursor, i.e. still the newest page.
  assert.equal('beforeSeq' in calls[1]!, false)
  await bridge.stop()
})

test('/history tools with no argument reports the current state', async () => {
  const sent: SentMessage[] = []
  const { ctx, calls } = historyCtx()
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  bindDirectly(bridge, 10, 'h1')
  await bridge.processUpdate(messageUpdate(10, 1, '/history tools'))
  assert.match(sent.at(-1)!.text, /工具调用以折叠块/)
  assert.equal(calls.length, 0, 'asking for the state must not fetch a page')
  await bridge.stop()
})

/**
 * 0.13.1 regression: `page({throughSeq: -1})` is an EMPTY page on DSH 0.2 — the
 * host computes `end = min(throughSeq + 1, …) = 0`. 0.12.x shipped exactly that
 * request, so every `/history` answered "Сообщений в сессии пока нет".
 * The page reader needs the session log cursor, and only the `follow()`
 * snapshot frame carries it; older pages then use `page(throughSeq: cursor)`.
 */
function realishHistoryCtx() {
  const calls: Array<{ kind: 'page' | 'follow'; request: Record<string, unknown> }> = []
  const events: Array<{ type: string; seq: number; data: Record<string, unknown> }> = [
    { type: 'user/message', seq: 0, data: { source: { kind: 'user' }, message: { content: [{ type: 'text', text: '第一个问题' }] } } },
    { type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'reasoning', text: '思考' }, { type: 'text', text: '第一个回答' }] } } },
    { type: 'tool/call', seq: 2, data: { name: 'read_file', arguments: '{"path":"a.ts"}' } },
    { type: 'assistant/message', seq: 3, data: { message: { content: [{ type: 'text', text: '第二个回答' }] } } },
    { type: 'user/message', seq: 4, data: { source: { kind: 'user' }, message: { content: [{ type: 'text', text: '第二个问题' }] } } },
  ]
  const bySeq = new Map(events.map((event) => [event.seq, event]))
  const recordsFor = (seqs: number[]) => seqs.map((seq) => ({ event: bySeq.get(seq)! }))
  const controller = {
    // Mirrors the host: -1 is empty, a real cursor slices backwards.
    page: async (request: Record<string, unknown>) => {
      calls.push({ kind: 'page', request })
      const throughSeq = request.throughSeq as number
      if (throughSeq === -1) return { records: [], hasMore: false }
      if (throughSeq === 4) {
        const beforeSeq = request.beforeSeq as number | undefined
        if (beforeSeq === 1) return { records: recordsFor([0]), hasMore: false }
        return { records: recordsFor([1, 2, 3, 4]), hasMore: true }
      }
      return { records: [], hasMore: false }
    },
    follow: async function* (request: Record<string, unknown>) {
      calls.push({ kind: 'follow', request })
      yield { type: 'snapshot', cursor: 4, records: recordsFor([1, 2, 3, 4]), hasMore: true }
      // Real followers keep streaming; the plugin must stop after the snapshot.
      yield { type: 'event', event: bySeq.get(3) }
      yield { type: 'event', event: bySeq.get(4) }
    },
  }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    get(name: string) {
      return name === 'sessionController' ? controller : undefined
    },
    on() { return () => {} },
  }
  return { ctx, calls }
}

test('/history reads the newest page from the follow() snapshot, never throughSeq: -1', async () => {
  const sent: SentMessage[] = []
  const { ctx, calls } = realishHistoryCtx()
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  bindDirectly(bridge, 10, 'h1')

  await bridge.processUpdate(messageUpdate(10, 1, '/history'))
  const page = sent.map((m) => m.text).join('\n')
  assert.match(page, /第二个回答/)
  assert.match(page, /第二个问题/)
  assert.match(page, /🧠 推理过程/)
  assert.match(page, /read_file/)
  assert.deepEqual(calls.map((c) => c.kind), ['follow'], 'newest page must come from follow(), not page(-1)')
  assert.ok(!calls.some((c) => c.request.throughSeq === -1), 'throughSeq: -1 returns an empty page')

  // "⬅ Раньше" from the control message: the toggle row comes first, so reach
  // the paging button by its callback prefix and page with the cached cursor.
  const earlier = sent.at(-1)!.replyMarkup?.inline_keyboard?.flat()
    .find((button) => button.callback_data?.startsWith('hist:'))
  assert.ok(earlier, 'page must offer an "earlier" button')
  // M6：hist:<token>:<beforeSeq>——序号在最后一段。
  const beforeSeq = Number(earlier!.callback_data!.split(':').pop())
  sent.length = 0
  await bridge.processUpdate(callbackUpdate(10, 1, earlier!.callback_data!))
  const older = sent.map((m) => m.text).join('\n')
  assert.match(older, /第一个问题/)
  const pageCall = calls.find((c) => c.kind === 'page')
  assert.ok(pageCall, 'older pages must use page() with the snapshot cursor')
  assert.equal(pageCall!.request.throughSeq, 4)
  assert.equal(pageCall!.request.beforeSeq, beforeSeq)
  await bridge.stop()
})

/**
 * The live host exposes `sessionQuery.observeSession()`, and that is the path
 * `/history` must take: it reports the log cursor without activating the Agent,
 * so paging never promotes a cold or archived session into a live one.
 */
test('/history takes the cursor from sessionQuery.observeSession, not follow()', async () => {
  const sent: SentMessage[] = []
  const calls: Array<{ kind: string; request?: Record<string, unknown>; options?: Record<string, unknown> }> = []
  let disposed = 0
  const events = [
    { type: 'user/message', seq: 0, data: { source: { kind: 'user' }, message: { content: [{ type: 'text', text: '你好' }] } } },
    { type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'reasoning', text: '思考' }, { type: 'text', text: '回答' }] } } },
  ]
  const records = events.map((event) => ({ event }))
  const controller = {
    page: async (request: Record<string, unknown>) => {
      calls.push({ kind: 'page', request })
      if (request.throughSeq === -1) return { records: [], hasMore: false } // host behaviour
      return { records, hasMore: false }
    },
    follow: async function* () {
      calls.push({ kind: 'follow' })
      yield { type: 'snapshot', cursor: 1, records, hasMore: false }
    },
  }
  const query = {
    observeSession: async (_id: string, options: Record<string, unknown>) => {
      calls.push({ kind: 'observe', options })
      return {
        cursor: 1,
        [Symbol.dispose]() { disposed += 1 },
      }
    },
  }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    get(name: string) {
      if (name === 'sessionController') return controller
      if (name === 'sessionQuery') return query
      return undefined
    },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  bindDirectly(bridge, 10, 'h1')

  await bridge.processUpdate(messageUpdate(10, 1, '/history'))
  const page = sent.map((m) => m.text).join('\n')
  assert.match(page, /你好/)
  assert.match(page, /回答/)
  assert.match(page, /🧠 推理过程/)
  assert.ok(calls.some((c) => c.kind === 'observe'))
  assert.ok(!calls.some((c) => c.kind === 'follow'), 'observeSession must be preferred over follow()')
  const pageCall = calls.find((c) => c.kind === 'page')
  assert.equal(pageCall!.request!.throughSeq, 1)
  assert.equal(disposed, 1, 'the observation must be disposed')
  await bridge.stop()
})

// ── Subagents stay invisible on the phone ──────────────────────────────────
//
// The owner asked the bot not to report subagent status: a child agent's own
// session (host header `origin: 'subagent'`) is bookkeeping, not a conversation.
// Its lifecycle pings, ask_user prompts and spawn/steer tool calls must not reach
// any chat — while a normal session keeps behaving exactly as before.

test('a subagent session never notifies chats that follow every session', async () => {
  const sent: SentMessage[] = []
  const followups: UserMessage[] = []
  const main = makeAgent('main-agent-free-notify', followups)
  let listener: ((session: { id: ReturnType<typeof SessionId>; header?: Record<string, unknown> }, event: unknown) => void) | undefined
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [main],
      roots: () => [main],
      get: (id: ReturnType<typeof SessionId>) => (String(id) === 'main-agent-free-notify' ? main : undefined),
    },
    on(event: string, handler: typeof listener) {
      if (event === 'session/event') listener = handler
      return () => {}
    },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
    completionNoticeDelayMs: 0,
  })
  startTestBridge(bridge)
  // Any authorized message remembers the chat. H4: the default scope is
  // "bound", so this test opts the chat into broadcasts explicitly.
  await bridge.processUpdate(messageUpdate(10, 1, '/help', 3))
  await bridge.processUpdate(messageUpdate(10, 1, '/notify every', 4))
  sent.length = 0

  const childSession = { id: SessionId('child-agent-1'), header: { origin: 'subagent' } }
  listener!(childSession, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  listener!(childSession, { type: 'turn/start', data: {} })
  await new Promise<void>((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(sent, [], 'a finished subagent must not announce itself on the phone')

  // Control: the very same event shape for a real session still gets through.
  listener!({ id: SessionId('main-agent-free-notify'), header: { cwd: '/proj/x' } }, {
    type: 'turn/end',
    data: { reason: { kind: 'completed' } },
  })
  await new Promise<void>((resolve) => setTimeout(resolve, 20))
  assert.ok(
    (sent as SentMessage[]).some((message) => message.text.includes('会话已完成')),
    'a normal session still reports completion',
  )
  await bridge.stop()
})

test('a session that keeps working is announced once, not once per turn', async () => {
  const sent: SentMessage[] = []
  const followups: UserMessage[] = []
  const main = makeAgent('main-agent-debounce', followups)
  let listener: ((session: { id: ReturnType<typeof SessionId>; header?: Record<string, unknown> }, event: unknown) => void) | undefined
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { list: () => [main], roots: () => [main], get: () => undefined },
    on(event: string, handler: typeof listener) {
      if (event === 'session/event') listener = handler
      return () => {}
    },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
    completionNoticeDelayMs: 30,
  })
  startTestBridge(bridge)
  // H4: default scope is "bound"; opt this chat into broadcasts explicitly.
  await bridge.processUpdate(messageUpdate(10, 1, '/help', 3))
  await bridge.processUpdate(messageUpdate(10, 1, '/notify every', 4))
  sent.length = 0

  const completions = (): SentMessage[] => sent.filter((message) => message.text.includes('会话已完成'))
  const session = { id: SessionId('main-agent-debounce'), header: { cwd: '/proj/x' } }
  try {
    // Three turns in a row: the bot must not announce three completions.
    for (let i = 0; i < 3; i++) {
      listener!(session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      listener!(session, { type: 'turn/start', data: {} })
      await new Promise<void>((resolve) => setTimeout(resolve, 5))
    }
    assert.equal(completions().length, 0, '一个仍在工作的会话不应逐轮推送完成通知')

    // Once the session stays idle, the announcement goes out — exactly once.
    listener!(session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    await new Promise<void>((resolve) => setTimeout(resolve, 80))
    assert.equal(completions().length, 1, '静默期后应只推送一条完成通知')
  } finally {
    // The polling loop never ends on its own; without this a failed assertion
    // would hang the whole test process.
    await bridge.stop()
  }
})

test('a subagent turn end is not announced even when the catalog has not listed it yet', async () => {  const sent: SentMessage[] = []
  const followups: UserMessage[] = []
  const main = makeAgent('main-agent-catalog-lag', followups)
  let listener: ((session: { id: ReturnType<typeof SessionId>; header?: Record<string, unknown> }, event: unknown) => void) | undefined
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { list: () => [main], roots: () => [main], get: () => undefined },
    on(event: string, handler: typeof listener) {
      if (event === 'session/event') listener = handler
      return () => {}
    },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  startTestBridge(bridge)
  await bridge.processUpdate(messageUpdate(10, 1, '/help', 3))
  sent.length = 0
  // Only the live header says "subagent"; the catalog fallback has no row at all.
  listener!({ id: SessionId('child-agent-2'), header: { origin: 'subagent' } }, {
    type: 'turn/end',
    data: { reason: { kind: 'error', error: { message: 'child blew up' } } },
  })
  await new Promise<void>((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(sent, [], 'the header alone is enough to stay silent')
  await bridge.stop()
})

test('a delegated session is recognised by delegationDepth even without an origin marker', async () => {
  // DSH 0.2.2-rc.5's live session view carries `delegationDepth` but no
  // `origin`; the on-disk record has `origin: 'subagent'` but the view does
  // not. Checking origin alone let every subagent masquerade as a main
  // session and announce itself on the phone.
  const sent: SentMessage[] = []
  const followups: UserMessage[] = []
  const main = makeAgent('main-agent-delegated', followups)
  let listener: ((session: { id: ReturnType<typeof SessionId>; header?: Record<string, unknown> }, event: unknown) => void) | undefined
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { list: () => [main], roots: () => [main], get: () => undefined },
    on(event: string, handler: typeof listener) {
      if (event === 'session/event') listener = handler
      return () => {}
    },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
    completionNoticeDelayMs: 0,
  })
  startTestBridge(bridge)
  // H4: default scope is "bound"; the depth=0 control needs explicit broadcasts.
  await bridge.processUpdate(messageUpdate(10, 1, '/help', 3))
  await bridge.processUpdate(messageUpdate(10, 1, '/notify every', 4))
  sent.length = 0
  try {
    // A delegated (subagent) session: depth 1, no origin marker.
    listener!({ id: SessionId('child-agent-depth'), header: { delegationDepth: 1 } }, {
      type: 'turn/end',
      data: { reason: { kind: 'completed' } },
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 40))
    assert.deepEqual(sent, [], 'delegationDepth>0 的会话不应推送完成通知')

    // A top-level session: depth 0 — that one still announces itself.
    listener!({ id: SessionId('main-agent-delegated'), header: { delegationDepth: 0 } }, {
      type: 'turn/end',
      data: { reason: { kind: 'completed' } },
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 40))
    assert.ok(
      (sent as SentMessage[]).some((message) => message.text.includes('会话已完成')),
      'depth=0 的主会话仍应推送完成通知',
    )
  } finally {
    await bridge.stop()
  }
})

test('subagent spawn / steer tool calls are not mirrored, other tools are', async () => {
  const sent: SentMessage[] = []
  const followups: UserMessage[] = []
  const sessionId = 'live-subagent-tools'
  const agent = makeAgent(sessionId, followups)
  let listener: ((session: { id: ReturnType<typeof SessionId>; header?: Record<string, unknown> }, event: unknown) => void) | undefined
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: (id: ReturnType<typeof SessionId>) => (String(id) === sessionId ? agent : undefined),
    },
    on(event: string, handler: typeof listener) {
      if (event === 'session/event') listener = handler
      return () => {}
    },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  startTestBridge(bridge)
  await bindViaPicker(bridge, sent, 10, 1)
  sent.length = 0
  const live = { id: SessionId(sessionId), header: { cwd: `/proj/${sessionId}` } }

  for (const name of ['subagent', 'subagent_fork', 'list_agents', 'send_message', 'interrupt_agent']) {
    listener!(live, { type: 'tool/call', data: { name, callId: `c-${name}`, arguments: { prompt: 'secret prompt' } } })
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(sent, [], 'no spoiler for subagent bookkeeping')

  listener!(live, { type: 'tool/call', data: { name: 'bash', callId: 'c-bash', arguments: { command: 'ls' } } })
  await new Promise<void>((resolve) => setTimeout(resolve, 20))
  assert.equal(sent.length, 1, 'ordinary tools keep their spoiler')
  assert.match((sent as SentMessage[])[0].text, /bash/)
  assert.ok(!(sent as SentMessage[]).some((message) => message.text.includes('secret prompt')), 'the child prompt never leaks')
  await bridge.stop()
})

test('a subagent error result is not reported as a tool failure', async () => {
  const sent: SentMessage[] = []
  const followups: UserMessage[] = []
  const sessionId = 'live-subagent-tool-error'
  const agent = makeAgent(sessionId, followups)
  let listener: ((session: { id: ReturnType<typeof SessionId>; header?: Record<string, unknown> }, event: unknown) => void) | undefined
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: (id: ReturnType<typeof SessionId>) => (String(id) === sessionId ? agent : undefined),
    },
    on(event: string, handler: typeof listener) {
      if (event === 'session/event') listener = handler
      return () => {}
    },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  startTestBridge(bridge)
  await bindViaPicker(bridge, sent, 10, 1)
  sent.length = 0
  const live = { id: SessionId(sessionId), header: { cwd: `/proj/${sessionId}` } }

  listener!(live, { type: 'tool/call', data: { name: 'subagent', callId: 'c1', arguments: {} } })
  listener!(live, { type: 'tool/result', data: { error: { name: 'SpawnError' }, message: { tool_use_id: 'c1' } } })
  await new Promise<void>((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(sent, [], 'a failed subagent spawn is internal')

  listener!(live, { type: 'tool/call', data: { name: 'bash', callId: 'c2', arguments: {} } })
  listener!(live, { type: 'tool/result', data: { error: { name: 'ExitError' }, message: { tool_use_id: 'c2' } } })
  await new Promise<void>((resolve) => setTimeout(resolve, 20))
  assert.ok((sent as SentMessage[]).some((message) => message.text.includes('bash')), 'ordinary tool failures still show')
  await bridge.stop()
})

test('a subagent question is never offered to Telegram', async () => {
  const sent: SentMessage[] = []
  const followups: UserMessage[] = []
  const main = makeAgent('main-agent-ask', followups)
  const child = makeAgent('child-agent-ask', followups, { origin: 'subagent' })
  let questionHook: ((request: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [main, child],
      roots: () => [main],
      get: (id: ReturnType<typeof SessionId>) => (String(id) === 'child-agent-ask' ? child : undefined),
    },
    on(event: string, listener: (...args: any[]) => unknown) {
      if (event === 'user-questions/request') {
        questionHook = listener as typeof questionHook
        return () => {}
      }
      return () => {}
    },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  startTestBridge(bridge)
  await bridge.processUpdate(messageUpdate(10, 1, '/help', 3))
  sent.length = 0

  let nextCalled = 0
  const answer = await questionHook!({
    agent: child,
    questions: [{ id: 'q', question: '接下来做什么？', options: [{ label: '是' }] }],
  }, () => {
    nextCalled += 1
    return Promise.resolve('gui-answer')
  })
  assert.equal(nextCalled, 1, 'the host keeps answering')
  assert.equal(answer, 'gui-answer')
  assert.deepEqual(sent, [], 'the phone is never asked on a subagent\'s behalf')
  await bridge.stop()
})

// ── H5: the bot only serves private chats ──

test('H5: non-private chat updates are dropped before auth and state', async () => {
  const sent: SentMessage[] = []
  const warns: string[] = []
  const ctx = {
    logger: { info() {}, warn(msg: string) { warns.push(msg) }, error() {} },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [10],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  // An allowlisted user posting in a supergroup / group / channel: every update
  // must be dropped silently — no reply, no remembered chat, no remembered person.
  await bridge.processUpdate({
    update_id: 1,
    message: { message_id: 1, date: 0, chat: { id: -100123, type: 'supergroup' }, from: { id: 10 }, text: '/help' },
  })
  await bridge.processUpdate({
    update_id: 2,
    message: { message_id: 2, date: 0, chat: { id: -100456, type: 'group' }, from: { id: 10 }, text: '/help' },
  })
  await bridge.processUpdate({
    update_id: 3,
    message: { message_id: 3, date: 0, chat: { id: -100789, type: 'channel' }, from: { id: 10 }, text: '/help' },
  })
  assert.deepEqual(sent, [], 'a group update must never trigger sendMessage')
  // F-2：静默丢弃但留一次性日志——每个被丢弃的群 chatId 记一条 warn，且只记一次。
  assert.equal(warns.length, 3, '每个被丢弃的群记一条一次性 warn')
  assert.ok(warns.every((w) => w.includes('ignored (H5)')), 'warn 标明 H5 丢弃')
  assert.ok(
    warns.some((w) => w.includes('-100123')) && warns.some((w) => w.includes('-100456')) && warns.some((w) => w.includes('-100789')),
    'warn 含各群 chatId',
  )
  // 去重：同一群再来一条消息不再新增 warn，也仍不向群发送任何内容。
  await bridge.processUpdate({
    update_id: 4,
    message: { message_id: 4, date: 0, chat: { id: -100123, type: 'supergroup' }, from: { id: 10 }, text: '/help' },
  })
  assert.equal(warns.length, 3, '同一群的后续更新不重复记日志')
  assert.deepEqual(sent, [], '去重验证后仍不向群发送任何内容')
  const state = bridge as unknown as { knownChats: Set<number>; people: Map<number, unknown> }
  assert.equal(state.knownChats.size, 0, 'a group chat must not enter knownChats')
  assert.equal(state.people.size, 0, 'a group member must not enter people')
  const info = await bridge.describeSettings()
  assert.deepEqual(info.people, [], 'settings people must not reflect a group member')
  assert.deepEqual(info.bindings, [], 'settings bindings must not reflect a group chat')
})

test('H5: a private chat from an allowlisted user is still served (control)', async () => {
  const sent: SentMessage[] = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [10],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  await bridge.processUpdate(messageUpdate(10, 10, '/help'))
  assert.equal(sent.length, 1, 'the private-chat control must receive exactly one reply')
  assert.equal(sent[0].text, MSG.HELP)
  const state = bridge as unknown as { knownChats: Set<number> }
  assert.equal(state.knownChats.has(10), true, 'a private chat is remembered as usual')
})

test('H5: a callback from a non-private chat is only answered, never executed', async () => {
  const sent: SentMessage[] = []
  let answerCount = 0
  const warns: string[] = []
  const ctx = {
    logger: { info() {}, warn(msg: string) { warns.push(msg) }, error() {} },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [10],
    allowAllUsers: false,
    client: fakeClient(sent, { answerCallbackQuery: async () => { answerCount += 1; return true } }),
    sleep: async () => {},
  })
  await bridge.processUpdate({
    update_id: 2,
    callback_query: {
      id: 'cq-group',
      from: { id: 10 },
      message: { message_id: 1, date: 0, chat: { id: -100123, type: 'supergroup' } },
      data: 'sid:0',
    },
  })
  assert.equal(answerCount, 1, 'a group callback must be answered exactly once')
  assert.deepEqual(sent, [], 'a group callback must never send a message')
  // F-2：群聊回调也记一次性 warn（answerCallbackQuery 的 ack 不是向群发消息）。
  assert.equal(warns.length, 1, '群聊回调记一条一次性 warn')
  assert.ok(warns[0].includes('callback') && warns[0].includes('ignored (H5)'), 'warn 标明 callback + H5 丢弃')
  const state = bridge as unknown as { knownChats: Set<number>; people: Map<number, unknown> }
  assert.equal(state.knownChats.size, 0, 'a group callback must not write knownChats')
  assert.equal(state.people.size, 0, 'a group callback must not write people')
})

test('H5: bindings and knownChats with a non-positive chat id are ignored on load', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-neg-chat-'))
  const file = join(dir, 'bindings.json')
  writeFileSync(file, JSON.stringify({
    bindings: {
      '-5': { chatId: -5, sessionId: 'sess-bad', label: 'bad' },
      '0': { chatId: 0, sessionId: 'sess-zero', label: 'zero' },
      '10': { chatId: 10, sessionId: 'sess-good', label: 'good' },
    },
    knownChats: [-5, 0, 10],
  }))
  const prev = process.env.DSH_TELEGRAM_BINDINGS_FILE
  process.env.DSH_TELEGRAM_BINDINGS_FILE = file
  try {
    const sent: SentMessage[] = []
    const ctx = {
      logger: { info() {}, warn() {}, error() {} },
      agents: { list: () => [], roots: () => [], get: () => undefined },
      on() { return () => {} },
    }
    const bridge = new TelegramBridge(ctx as any, {
      token: 't',
      allowedUserIds: [10],
      allowAllUsers: false,
      client: fakeClient(sent),
      sleep: async () => {},
    })
    const state = bridge as unknown as {
      loadBindings: () => void
      bindings: Map<string, { sessionId: string }>
      knownChats: Set<number>
    }
    state.loadBindings()
    // 阶段 2 键归一化：旧裸键 "10" 加载后写为 convKey "10:0"（主线程槽位）。
    assert.deepEqual([...state.bindings.keys()], ['10:0'], 'only the positive chat id survives (normalized to convKey)')
    assert.equal(state.bindings.get('10:0')?.sessionId, 'sess-good')
    assert.deepEqual([...state.knownChats], [10], 'only the positive chat id survives in knownChats')
  } finally {
    if (prev === undefined) delete process.env.DSH_TELEGRAM_BINDINGS_FILE
    else process.env.DSH_TELEGRAM_BINDINGS_FILE = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── M1 / M2 (Track B2)：stop 有界等待、stopped 守卫、下载预检与二次上限 ──

const b2Settle = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function b2Context(logs?: string[]) {
  return {
    logger: {
      info() {},
      warn: (message: string) => logs?.push(message),
      error() {},
    },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    on() { return () => {} },
  }
}

test('stop() resolves within stopTimeoutMs when the poll loop is wedged', { timeout: 5000 }, async () => {
  const logs: string[] = []
  const sent: SentMessage[] = []
  const bridge = new TelegramBridge(b2Context(logs) as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent, {
      // 永不 resolve 且忽略 abort：模拟被钉死的长轮询。修复前 stop() 会无限等待。
      getUpdates: () => new Promise<TelegramUpdate[]>(() => {}),
    }),
    sleep: async () => {},
    stopTimeoutMs: 60,
  })
  startTestBridge(bridge) // stub 掉 load/save，只验证 stop 的有界性
  const started = Date.now()
  await bridge.stop()
  const elapsed = Date.now() - started
  assert.ok(elapsed < 2000, `stop() should give up within the bounded window, took ${elapsed}ms`)
  assert.ok(
    logs.some((line) => /timed out/i.test(line)),
    'expected a warn log when the bounded stop wait expires',
  )
})

test('in-flight processUpdate does not truncate the bindings file when stop races it', { timeout: 8000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-b2-inflight-'))
  const file = join(dir, 'bindings.json')
  writeFileSync(file, JSON.stringify({
    bindings: { 10: { chatId: 10, sessionId: 's-1', label: 'live' } },
    renderPrefs: {}, reasoningPrefs: {}, historyTools: {},
    notifyPrefs: {}, notifyScope: {}, knownChats: [], people: {}, offset: 100,
  }))
  const prev = process.env.DSH_TELEGRAM_BINDINGS_FILE
  process.env.DSH_TELEGRAM_BINDINGS_FILE = file
  try {
    const sent: SentMessage[] = []
    let releaseFile: (() => void) | undefined
    const fileGate = new Promise<void>((resolve) => { releaseFile = resolve })
    let getFileCalls = 0
    let pollCalls = 0
    const bridge = new TelegramBridge(b2Context() as any, {
      token: 't',
      allowedUserIds: [1],
      allowAllUsers: false,
      client: fakeClient(sent, {
        getUpdates: async () => {
          pollCalls += 1
          if (pollCalls > 1) return new Promise<TelegramUpdate[]>(() => {}) // 防御：不再投递更新
          return [{
            update_id: 1,
            message: {
              message_id: 1,
              date: 0,
              chat: { id: 10, type: 'private' },
              from: { id: 1 },
              photo: [{ file_id: 'ph1', file_unique_id: 'u1', width: 100, height: 100 }],
            },
          }]
        },
        getFile: async (fileId: string) => {
          getFileCalls += 1
          await fileGate // 让 processUpdate 停在下载中途，形成 in-flight
          return { file_id: fileId, file_unique_id: fileId, file_path: `photos/${fileId}` }
        },
      }),
      sleep: async () => {},
      stopTimeoutMs: 80,
    })
    bridge.start() // 真实 load/save：loadBindings 读入上面的文件，pollLoop 启动
    // 等 processUpdate 进入 in-flight（getFile 被调用、停在 fileGate）
    const deadline = Date.now() + 3000
    while (getFileCalls === 0 && Date.now() < deadline) await b2Settle(10)
    assert.ok(getFileCalls > 0, 'processUpdate should be in-flight at getFile')
    // stop 与 in-flight processUpdate 并发：有界等待后继续；saveBindings 被 stopped 拦截
    await bridge.stop()
    const afterStop = JSON.parse(readFileSync(file, 'utf8')) as { bindings?: Record<string, unknown> }
    assert.ok(afterStop.bindings?.['10:0'], 'the binding must survive the stop race (file not truncated)')
    // 释放 in-flight 下载：processUpdate 恢复，但其后续 saveBindings 不得再写盘
    releaseFile?.()
    await b2Settle(150)
    const afterResume = JSON.parse(readFileSync(file, 'utf8')) as { bindings?: Record<string, unknown> }
    assert.ok(afterResume.bindings?.['10:0'], 'the binding must survive even after the in-flight update resumes')
  } finally {
    if (prev === undefined) delete process.env.DSH_TELEGRAM_BINDINGS_FILE
    else process.env.DSH_TELEGRAM_BINDINGS_FILE = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test('saveBindings is a no-op after stop()', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-b2-nosave-'))
  const file = join(dir, 'bindings.json')
  const v1 = JSON.stringify({ bindings: {}, knownChats: [], people: {} })
  writeFileSync(file, v1)
  const prev = process.env.DSH_TELEGRAM_BINDINGS_FILE
  process.env.DSH_TELEGRAM_BINDINGS_FILE = file
  try {
    const bridge = new TelegramBridge(b2Context() as any, {
      token: 't',
      allowedUserIds: [1],
      allowAllUsers: false,
      client: fakeClient([]),
      sleep: async () => {},
    })
    const state = bridge as unknown as {
      loadBindings: () => void
      saveBindings: () => void
      people: Map<number, { id: number; name?: string; at: number }>
    }
    state.loadBindings()
    await bridge.stop()
    // stop 之后修改内存再尝试写盘：守卫必须拦截，文件保持原样
    state.people.set(7, { id: 7, name: 'ghost', at: Date.now() })
    state.saveBindings()
    assert.equal(readFileSync(file, 'utf8'), v1, 'saveBindings must not write after stop()')
  } finally {
    if (prev === undefined) delete process.env.DSH_TELEGRAM_BINDINGS_FILE
    else process.env.DSH_TELEGRAM_BINDINGS_FILE = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test('currentOffset survives stop()', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-b2-offset-'))
  const file = join(dir, 'bindings.json')
  writeFileSync(file, JSON.stringify({ bindings: {}, offset: 100 }))
  const prev = process.env.DSH_TELEGRAM_BINDINGS_FILE
  process.env.DSH_TELEGRAM_BINDINGS_FILE = file
  try {
    const bridge = new TelegramBridge(b2Context() as any, {
      token: 't',
      allowedUserIds: [1],
      allowAllUsers: false,
      client: fakeClient([]),
      sleep: async () => {},
    })
    const state = bridge as unknown as { loadBindings: () => void }
    state.loadBindings()
    assert.equal(bridge.currentOffset, 100)
    await bridge.stop()
    // M1：stop 清内存状态但必须保留 offset 字段，currentOffset 仍可读
    assert.equal(bridge.currentOffset, 100, 'currentOffset must remain readable after stop()')
  } finally {
    if (prev === undefined) delete process.env.DSH_TELEGRAM_BINDINGS_FILE
    else process.env.DSH_TELEGRAM_BINDINGS_FILE = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an oversized image is refused before downloadFile', async () => {
  const sent: SentMessage[] = []
  let downloadCalled = false
  const bridge = new TelegramBridge(b2Context() as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent, {
      getFile: async (fileId: string) => ({
        file_id: fileId,
        file_unique_id: fileId,
        file_path: `photos/${fileId}`,
        file_size: 21 * 1024 * 1024, // 21MB > MAX_MEDIA_BYTES (20MB)
      }),
      downloadFile: async () => {
        downloadCalled = true
        return new Uint8Array([1])
      },
    }),
    sleep: async () => {},
  })
  await bridge.processUpdate({
    update_id: 1,
    message: {
      message_id: 1,
      date: 0,
      chat: { id: 10, type: 'private' },
      from: { id: 1 },
      photo: [{ file_id: 'ph1', file_unique_id: 'u1', width: 100, height: 100 }],
    },
  })
  assert.equal(downloadCalled, false, 'an oversized image must not be downloaded')
  assert.ok(sent.some((m) => /发送图片失败/.test(m.text)), 'expected an image failure notice')
})

test('an oversized text document is refused before downloadFile', async () => {
  const sent: SentMessage[] = []
  let downloadCalled = false
  const bridge = new TelegramBridge(b2Context() as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent, {
      getFile: async (fileId: string) => ({
        file_id: fileId,
        file_unique_id: fileId,
        file_path: `documents/${fileId}`,
        file_size: 200 * 1024, // 200KB > MAX_TEXT_FILE_BYTES (128KB)
      }),
      downloadFile: async () => {
        downloadCalled = true
        return new Uint8Array([1])
      },
    }),
    sleep: async () => {},
  })
  const state = bridge as unknown as { bindings: Map<string, { sessionId: string }> }
  // 阶段 2 话题化：绑定键为 convKey（主线程 = "10:0"）。
  state.bindings.set('10:0', { chatId: 10, sessionId: 's-1', label: 'live' } as never)
  await bridge.processUpdate({
    update_id: 2,
    message: {
      message_id: 2,
      date: 0,
      chat: { id: 10, type: 'private' },
      from: { id: 1 },
      document: { file_id: 'doc1', file_unique_id: 'u2', mime_type: 'text/plain', file_name: 'big.txt' },
    },
  })
  assert.equal(downloadCalled, false, 'an oversized text document must not be downloaded')
  assert.ok(sent.some((m) => /文件过大/.test(m.text)), 'expected a too-large notice')
})

test('an image whose base64 exceeds the secondary cap is refused', { timeout: 10000 }, async () => {
  const sent: SentMessage[] = []
  // getFile 报一个限内的大小（预检放行），但实际下载返回超限字节：
  // 验证 base64 之后的二次上限这道独立防线，不依赖 client 层拦截。
  const oversized = new Uint8Array(21 * 1024 * 1024) // 21MB → base64 约 28MB，超过二次上限
  const bridge = new TelegramBridge(b2Context() as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent, {
      getFile: async (fileId: string) => ({
        file_id: fileId,
        file_unique_id: fileId,
        file_path: `photos/${fileId}`,
        file_size: 1024, // 限内，预检放行
      }),
      downloadFile: async () => oversized,
    }),
    sleep: async () => {},
  })
  await bridge.processUpdate({
    update_id: 3,
    message: {
      message_id: 3,
      date: 0,
      chat: { id: 10, type: 'private' },
      from: { id: 1 },
      photo: [{ file_id: 'ph-big', file_unique_id: 'u3', width: 100, height: 100 }],
    },
  })
  assert.ok(sent.some((m) => /发送图片失败/.test(m.text)), 'expected an image failure notice for the oversized base64')
})

// ── H4: 通知归属、不透明 nonce 操作按钮、问答/审批广播收敛 ──
//
// 默认 notifyScope 是 bound：只有绑定会话的 chat 收到通知与可操作按钮；
// /notify every 的观察者只收只读通知（LAST_CB）。通知按钮一律携带
// nt:act:<nonce>，绝不内嵌裸 sessionId；nonce 跨 chat 回放、重启后查表
// 失败、伪造 legacy nt:? 回调，全部按 PICKER_STALE 处理且不执行动作。

type H4Scenario = {
  bridge: TelegramBridge
  agent: ReturnType<typeof makeAgent>
  sent: SentMessage[]
  answered: Array<{ id: string; text?: string }>
  followups: UserMessage[]
  pageCalls: Array<{ address?: { kind?: string; sessionId?: string } }>
  emit: (sessionId: string, event: unknown) => Promise<void>
  readonly questionHook: ((request: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  readonly approvalHook: ((req: unknown, next: () => Promise<string>) => Promise<string>) | undefined
}

function h4Scenario(): H4Scenario {
  const sent: SentMessage[] = []
  const answered: Array<{ id: string; text?: string }> = []
  const followups: UserMessage[] = []
  const pageCalls: Array<{ address?: { kind?: string; sessionId?: string } }> = []
  let sessionListener: ((session: { id: ReturnType<typeof SessionId>; header?: Record<string, unknown> }, event: unknown) => void) | undefined
  let questionHook: ((request: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  let approvalHook: ((req: unknown, next: () => Promise<string>) => Promise<string>) | undefined
  const agent = makeAgent('h4-session', followups)
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: (id: ReturnType<typeof SessionId>) => (String(id) === 'h4-session' ? agent : undefined),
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
      if (event === 'user-questions/request') questionHook = handler as typeof questionHook
      if (event === 'approval/request') approvalHook = handler as typeof approvalHook
      return () => {}
    },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1, 2],
    allowAllUsers: false,
    client: fakeClient(sent, {
      answerCallbackQuery: async (id: string, text?: string) => {
        answered.push({ id, text })
        return true
      },
    }),
    sleep: async () => {},
    completionNoticeDelayMs: 0,
  })
  startTestBridge(bridge)
  return {
    bridge,
    agent,
    sent,
    answered,
    followups,
    pageCalls,
    emit: async (sessionId: string, event: unknown): Promise<void> => {
      sessionListener?.({ id: SessionId(sessionId) }, event)
      // P2-4（审查）：onSessionEvent 是 fire-and-forget，原来固定 30ms 的 sleep 在
      // 慢机器上不够，是 H4 系列偶发失败（flaky）的根因。改为轮询等待 sink 静默：
      // sent/answered/followups/pageCalls 连续 100ms 无新增即认为 await 链已静默，
      // 总上限 2s。不降低断言强度（等待更充分），不改生产代码。
      const sinkCount = (): number => sent.length + answered.length + followups.length + pageCalls.length
      let last = sinkCount()
      let quietMs = 0
      const deadline = Date.now() + 2000
      while (Date.now() < deadline && quietMs < 100) {
        await new Promise<void>((resolve) => setTimeout(resolve, 25))
        const now = sinkCount()
        if (now === last) quietMs += 25
        else { last = now; quietMs = 0 }
      }
    },
    get questionHook() { return questionHook },
    get approvalHook() { return approvalHook },
  }
}

const cbButtons = (message: SentMessage): string[] =>
  (message.replyMarkup?.inline_keyboard ?? []).flat().map((button) => button.callback_data ?? '')

test('H4: default scope is bound — only the bound chat is notified', async () => {
  const s = h4Scenario()
  try {
    bindDirectly(s.bridge, 10, 'h4-session')
    // Chat 20 is remembered (authorized) but bound to nothing.
    await s.bridge.processUpdate(messageUpdate(20, 2, '/help', 3))
    s.sent.length = 0
    await s.emit('h4-session', { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    assert.ok(
      s.sent.some((m) => m.chatId === 10 && m.text.includes('会话已完成')),
      'the bound chat is notified',
    )
    assert.ok(!s.sent.some((m) => m.chatId === 20), 'an unbound chat must not be notified by default')
  } finally {
    await s.bridge.stop()
  }
})

// ── M7：bridge deliverHtml 长消息分块送达（先渲染后切分，防 HTML 膨胀超限丢消息）──

test('M7: 长回复被 renderHtmlChunks 切成多个 ≤maxMessageLength 的 HTML 块，全部送达不丢', async () => {
  const sent: SentMessage[] = []
  const rich: string[] = []
  const followups: UserMessage[] = []
  const id = 'live-m7-long'
  const maxMessageLength = 64
  const { bridge, emitAssistant } = renderHarness(id, sent, rich, followups, maxMessageLength)
  try {
    bindDirectly(bridge, 10, id)
    sent.length = 0
    // 30 行、含加粗与转义字符：渲染后远超 64，必须分块且每块受限
    const longText = Array.from({ length: 30 }, (_, i) => `第${i}行内容 **加粗** <标签${i}> &`).join('\n')
    await emitAssistant(longText)
    await new Promise((r) => setTimeout(r, 100))
    const htmlMessages = sent.filter((m) => m.parseMode === 'HTML')
    assert.ok(htmlMessages.length >= 2, `长回复应被切成多块，实际 ${htmlMessages.length} 块`)
    for (const m of htmlMessages) {
      assert.ok(m.text.length <= maxMessageLength, `块长度 ${m.text.length} 超过上限 ${maxMessageLength}`)
    }
    const joined = htmlMessages.map((m) => m.text).join('')
    assert.ok(joined.includes('第0行内容'), '首行内容不丢')
    assert.ok(joined.includes('第29行内容'), '尾行内容不丢')
  } finally {
    await bridge.stop()
  }
})

// ── M3：/newproject 路径校验（validateWorkspacePathSyntax + checkWorkspaceDir）──

/** 带 workspaceRegistry mock 的 bridge 夹具：记录 create 调用，供路径校验断言。 */
function newProjectHarness() {
  const sent: SentMessage[] = []
  const createCalls: Array<{ path: string; title?: string }> = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { list: () => [], roots: () => [], get: () => undefined },
    get(name: string) {
      if (name === 'workspaceRegistry') {
        return {
          create: async (path: string, title?: string) => {
            createCalls.push({ path, title })
            return { id: 'ws-new', path, title }
          },
        }
      }
      return undefined
    },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  return { bridge, sent, createCalls }
}

test('M3: validateWorkspacePathSyntax 拒绝非绝对路径 / .. 段 / 根路径 / 控制字符 / 超长', () => {
  // 非绝对路径（含盘符无分隔符）
  assert.equal(validateWorkspacePathSyntax('relative/path').ok, false)
  assert.equal(validateWorkspacePathSyntax('./x').ok, false)
  assert.equal(validateWorkspacePathSyntax('C:relative').ok, false)
  assert.equal(validateWorkspacePathSyntax('').ok, false)
  assert.equal(validateWorkspacePathSyntax('   ').ok, false)
  // .. 段：POSIX、Windows、混合分隔符都拒（同时按 / 与 \ 分段）
  assert.equal(validateWorkspacePathSyntax('/a/../b').ok, false)
  assert.equal(validateWorkspacePathSyntax('C:\\a\\..\\b').ok, false)
  assert.equal(validateWorkspacePathSyntax('C:/a\\../b').ok, false)
  assert.equal(validateWorkspacePathSyntax('/a/..').ok, false)
  // 根路径
  assert.equal(validateWorkspacePathSyntax('/').ok, false)
  assert.equal(validateWorkspacePathSyntax('C:\\').ok, false)
  assert.equal(validateWorkspacePathSyntax('C:/').ok, false)
  assert.equal(validateWorkspacePathSyntax('\\\\server\\share').ok, false)
  // NUL / 控制字符
  assert.equal(validateWorkspacePathSyntax('/a\u0000b').ok, false)
  assert.equal(validateWorkspacePathSyntax('/a\nb').ok, false)
  assert.equal(validateWorkspacePathSyntax('/a\u007fb').ok, false)
  // 超长（normalize 后 > 4096）
  assert.equal(validateWorkspacePathSyntax('/' + 'a'.repeat(5000)).ok, false)
  // 合法：POSIX / Windows 盘符 / 正斜杠盘符 / UNC 子路径
  assert.equal(validateWorkspacePathSyntax('/home/user/projects').ok, true)
  assert.equal(validateWorkspacePathSyntax('C:\\Users\\test').ok, true)
  assert.equal(validateWorkspacePathSyntax('C:/Users/test').ok, true)
  assert.equal(validateWorkspacePathSyntax('\\\\server\\share\\project').ok, true)
  // 含 .. 但不是独立段（合法文件名）不应误拒
  assert.equal(validateWorkspacePathSyntax('/a/a..b/c').ok, true)
})

test('M3: validateWorkspacePathSyntax 的 detail 说明拒绝原因（绝对路径 / ..）', () => {
  const rel = validateWorkspacePathSyntax('relative/path')
  assert.equal(rel.ok, false)
  if (!rel.ok) assert.ok(rel.detail.includes('绝对路径'), `detail 应说明需绝对路径：${rel.detail}`)
  const dotdot = validateWorkspacePathSyntax('C:\\a\\..\\b')
  assert.equal(dotdot.ok, false)
  if (!dotdot.ok) assert.ok(dotdot.detail.includes('..'), `detail 应说明 .. 非法：${dotdot.detail}`)
})

test('M3: checkWorkspaceDir 校验目录存在性（mkdtemp 成功，缺失/文件拒绝）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-m3-check-'))
  try {
    assert.equal(checkWorkspaceDir(dir).ok, true)
    assert.equal(checkWorkspaceDir(join(dir, 'nonexistent')).ok, false)
    const file = join(dir, 'afile.txt')
    writeFileSync(file, 'x')
    assert.equal(checkWorkspaceDir(file).ok, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('M3: /newproject 拒绝非法路径且不调用 create；合法 mkdtemp 目录成功', async () => {
  const { bridge, sent, createCalls } = newProjectHarness()
  // 相对路径 → 拒绝（detail 含「绝对路径」），create 未调用
  await bridge.processUpdate(messageUpdate(10, 1, '/newproject relative/path', 1))
  assert.equal(createCalls.length, 0)
  assert.ok(sent.at(-1)!.text.includes('路径无效'), `应回 NEWPROJECT_INVALID：${sent.at(-1)!.text}`)
  assert.ok(sent.at(-1)!.text.includes('绝对路径'))
  // .. 段 → 拒绝
  await bridge.processUpdate(messageUpdate(10, 1, '/newproject /a/../b', 2))
  assert.equal(createCalls.length, 0)
  assert.ok(sent.at(-1)!.text.includes('路径无效'))
  // 根路径 → 拒绝
  await bridge.processUpdate(messageUpdate(10, 1, '/newproject /', 3))
  assert.equal(createCalls.length, 0)
  assert.ok(sent.at(-1)!.text.includes('路径无效'))
  // NUL → 拒绝
  await bridge.processUpdate(messageUpdate(10, 1, '/newproject /a\u0000b', 4))
  assert.equal(createCalls.length, 0)
  assert.ok(sent.at(-1)!.text.includes('路径无效'))
  // 合法 mkdtemp 目录 → create 被调用，回 NEWPROJECT_CREATED
  const dir = mkdtempSync(join(tmpdir(), 'tg-m3-ok-'))
  try {
    await bridge.processUpdate(messageUpdate(10, 1, `/newproject ${dir}`, 5))
    assert.equal(createCalls.length, 1)
    assert.equal(createCalls[0]!.path, dir)
    assert.ok(sent.at(-1)!.text.includes('项目已添加'), `应回 NEWPROJECT_CREATED：${sent.at(-1)!.text}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('M3: 按钮路径（➕ 新建项目）同样校验，/cancel 行为保持', async () => {
  const sent: SentMessage[] = []
  const createCalls: Array<{ path: string; title?: string }> = []
  const agent = makeAgent('live-m3-btn', [], { cwd: '/proj/m3', title: 'M3工作区' })
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: (id: ReturnType<typeof SessionId>) => (String(id) === 'live-m3-btn' ? agent : undefined),
    },
    get(name: string) {
      if (name === 'workspaceRegistry') {
        return {
          create: async (path: string, title?: string) => {
            createCalls.push({ path, title })
            return { id: 'ws-new', path, title }
          },
        }
      }
      return undefined
    },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  await bridge.processUpdate(messageUpdate(10, 1, '/sessions', 1))
  // 点击「➕ 新建项目」按钮（callback_data = 'nw'）进入等待路径状态
  await clickButton(bridge, sent, 10, 1, (b) => b.callback_data === 'nw')
  assert.ok(sent.at(-1)!.text.includes('请发送项目文件夹路径'))
  // 发相对路径 → 拒绝，create 未调用
  await bridge.processUpdate(messageUpdate(10, 1, 'relative/path', 2))
  assert.equal(createCalls.length, 0)
  assert.ok(sent.at(-1)!.text.includes('路径无效'))
  // 重新进入等待状态，/cancel 保持原行为
  await clickButton(bridge, sent, 10, 1, (b) => b.callback_data === 'nw')
  await bridge.processUpdate(messageUpdate(10, 1, '/cancel', 3))
  assert.ok(sent.at(-1)!.text.includes('已取消'), `/cancel 应回 NEWPROJECT_CANCELLED：${sent.at(-1)!.text}`)
})

test('H4: /notify every notifies unbound chats but their keyboard has no action buttons', async () => {
  const s = h4Scenario()
  try {
    bindDirectly(s.bridge, 10, 'h4-session')
    await s.bridge.processUpdate(messageUpdate(20, 2, '/notify every', 3))
    s.sent.length = 0
    await s.emit('h4-session', { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    const observer = s.sent.find((m) => m.chatId === 20 && m.text.includes('会话已完成'))
    assert.ok(observer, 'an every-session observer is notified')
    assert.deepEqual(cbButtons(observer!), [LAST_CB], 'the observer keyboard carries only the read-only last-answer button')
    assert.ok(
      !JSON.stringify(observer!.replyMarkup).includes('h4-session'),
      'no session id leaks into the observer keyboard',
    )
    const bound = s.sent.find((m) => m.chatId === 10 && m.text.includes('会话已完成'))
    assert.ok(bound, 'the bound chat is notified too')
    assert.ok(
      cbButtons(bound!).some((d) => d.startsWith('nt:act:')),
      'the bound chat gets the opaque history button',
    )
    assert.ok(
      !cbButtons(bound!).join(',').includes('h4-session'),
      'the button never embeds the raw session id',
    )
  } finally {
    await s.bridge.stop()
  }
})

test('H4: a nonce button from the bound chat reads the session history', async () => {
  const s = h4Scenario()
  try {
    bindDirectly(s.bridge, 10, 'h4-session')
    s.sent.length = 0
    await s.emit('h4-session', { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    const notice = s.sent.find((m) => m.chatId === 10 && m.text.includes('会话已完成'))
    assert.ok(notice)
    const histData = cbButtons(notice!).find((d) => d.startsWith('nt:act:'))
    assert.ok(histData, 'the bound chat receives a nonce history button')
    await s.bridge.processUpdate(callbackUpdate(10, 1, histData!, 4))
    assert.equal(s.pageCalls.length, 1, 'the nonce click reads exactly one history page')
    assert.equal(s.pageCalls[0]!.address?.sessionId, 'h4-session')
    assert.ok(
      s.sent.some((m) => m.chatId === 10 && /该会话还没有消息|已显示/.test(m.text)),
      'the history page reaches the bound chat',
    )
  } finally {
    await s.bridge.stop()
  }
})

test('H4: nonce buttons retry and continue for the bound chat', async () => {
  const s = h4Scenario()
  try {
    bindDirectly(s.bridge, 10, 'h4-session')
    await s.bridge.processUpdate(messageUpdate(10, 1, '做个报告', 3))
    assert.equal(s.followups.length, 1, 'the prompt reached the agent')
    s.sent.length = 0
    await s.emit('h4-session', { type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'boom' } } } })
    const errNotice = s.sent.find((m) => m.chatId === 10 && m.text.includes('boom'))
    assert.ok(errNotice, 'the error notice reaches the bound chat')
    const retryData = cbButtons(errNotice!).find((d) => d.startsWith('nt:act:'))
    assert.ok(retryData)
    assert.ok(!retryData!.includes('h4-session'), 'the retry nonce must not embed the session id')
    await s.bridge.processUpdate(callbackUpdate(10, 1, retryData!, 4))
    assert.equal(s.followups.length, 2, 'the nonce retry resends the prompt')

    s.sent.length = 0
    await s.emit('h4-session', { type: 'turn/end', data: { reason: { kind: 'max-tokens' } } })
    const mtNotice = s.sent.find((m) => m.chatId === 10 && m.text.includes('Token 上限'))
    assert.ok(mtNotice, 'the max-tokens notice reaches the bound chat')
    const contData = cbButtons(mtNotice!).find((d) => d.startsWith('nt:act:'))
    assert.ok(contData)
    await s.bridge.processUpdate(callbackUpdate(10, 1, contData!, 5))
    assert.equal(s.followups.length, 3, 'the nonce continue resumes the turn')
  } finally {
    await s.bridge.stop()
  }
})

test('H4: a nonce replayed from another chat is refused as stale', async () => {
  const s = h4Scenario()
  try {
    bindDirectly(s.bridge, 10, 'h4-session')
    s.sent.length = 0
    await s.emit('h4-session', { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    const notice = s.sent.find((m) => m.chatId === 10 && m.text.includes('会话已完成'))
    assert.ok(notice)
    const histData = cbButtons(notice!).find((d) => d.startsWith('nt:act:'))
    assert.ok(histData)
    // Chat 20 (authorized, unbound) replays chat 10's nonce.
    await s.bridge.processUpdate(callbackUpdate(20, 2, histData!, 4))
    assert.equal(s.pageCalls.length, 0, 'a replayed nonce must not read history')
    assert.ok(
      s.sent.some((m) => m.chatId === 20 && m.text === MSG.PICKER_STALE),
      'the replay is answered with the stale notice',
    )
    assert.ok(s.answered.length >= 1, 'the callback query is answered, not swallowed')
    // The bound chat can still use its own nonce.
    await s.bridge.processUpdate(callbackUpdate(10, 1, histData!, 5))
    assert.equal(s.pageCalls.length, 1, 'the bound chat still reads history with the same nonce')
  } finally {
    await s.bridge.stop()
  }
})

test('H4: a forged legacy nt:hist: callback from an unbound chat is stale', async () => {
  const s = h4Scenario()
  try {
    bindDirectly(s.bridge, 10, 'h4-session')
    s.sent.length = 0
    await s.bridge.processUpdate(callbackUpdate(20, 2, 'nt:hist:h4-session', 3))
    assert.equal(s.pageCalls.length, 0, 'sessionController.page must not be called for a forged legacy button')
    assert.ok(s.sent.some((m) => m.chatId === 20 && m.text === MSG.PICKER_STALE))
    assert.ok(s.answered.length >= 1, 'the callback query is answered')
    // The bound chat's own legacy callback still works (legacy compatibility).
    await s.bridge.processUpdate(callbackUpdate(10, 1, 'nt:hist:h4-session', 4))
    assert.equal(s.pageCalls.length, 1, 'the bound chat may still use the legacy button')
  } finally {
    await s.bridge.stop()
  }
})

test('H4: forged legacy nt:retry:/nt:continue: callbacks are stale for other chats', async () => {
  const s = h4Scenario()
  try {
    bindDirectly(s.bridge, 10, 'h4-session')
    await s.bridge.processUpdate(messageUpdate(10, 1, '做个报告', 3))
    s.sent.length = 0
    await s.bridge.processUpdate(callbackUpdate(20, 2, 'nt:retry:h4-session', 4))
    assert.equal(s.followups.length, 1, 'a forged retry must not resend the prompt')
    assert.ok(s.sent.some((m) => m.chatId === 20 && m.text === MSG.PICKER_STALE))
    await s.bridge.processUpdate(callbackUpdate(20, 2, 'nt:continue:h4-session', 5))
    assert.equal(s.followups.length, 1, 'a forged continue must not inject a message')
    assert.ok(s.sent.some((m) => m.chatId === 20 && m.text === MSG.PICKER_STALE))
  } finally {
    await s.bridge.stop()
  }
})

test('H4: a nonce from a previous bridge instance is stale after restart', async () => {
  const first = h4Scenario()
  let staleNonce = ''
  try {
    bindDirectly(first.bridge, 10, 'h4-session')
    await first.emit('h4-session', { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    const notice = first.sent.find((m) => m.chatId === 10 && m.text.includes('会话已完成'))
    assert.ok(notice)
    staleNonce = cbButtons(notice!).find((d) => d.startsWith('nt:act:')) ?? ''
    assert.ok(staleNonce.startsWith('nt:act:'))
  } finally {
    await first.bridge.stop()
  }
  // A restart/hot reload clears the nonce table; the binding survives on disk.
  const second = h4Scenario()
  try {
    bindDirectly(second.bridge, 10, 'h4-session')
    second.sent.length = 0
    await second.bridge.processUpdate(callbackUpdate(10, 1, staleNonce, 3))
    assert.equal(second.pageCalls.length, 0, 'a stale nonce must not read history')
    assert.ok(
      second.sent.some((m) => m.chatId === 10 && m.text === MSG.PICKER_STALE),
      'the stale nonce is answered with PICKER_STALE',
    )
    assert.ok(second.answered.length >= 1, 'the callback query is answered, not swallowed')
  } finally {
    await second.bridge.stop()
  }
})

test('H4: /retry without a binding still asks to bind', async () => {
  const s = h4Scenario()
  try {
    await s.bridge.processUpdate(messageUpdate(30, 1, '/retry', 3))
    assert.ok(s.sent.some((m) => m.chatId === 30 && m.text === MSG.NEED_BIND))
  } finally {
    await s.bridge.stop()
  }
})

test('H4: an ask reaches only bound chats, not /notify every observers', async () => {
  const s = h4Scenario()
  try {
    bindDirectly(s.bridge, 10, 'h4-session')
    await s.bridge.processUpdate(messageUpdate(20, 2, '/notify every', 3))
    s.sent.length = 0
    assert.ok(s.questionHook, 'user-questions/request hook registered')
    let guiCalled = false
    void s.questionHook!({
      agent: s.agent,
      questions: [{ id: 'mode', question: '选一个模式', options: [{ label: '快' }, { label: '稳' }] }],
    }, () => {
      guiCalled = true
      return new Promise<never>(() => {})
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    assert.equal(guiCalled, true, 'the Web answer path stays open')
    assert.ok(
      s.sent.some((m) => m.chatId === 10 && m.text.includes('选一个模式')),
      'the bound chat gets the question',
    )
    assert.ok(
      !s.sent.some((m) => m.chatId === 20),
      'an every-session observer must not get answerable ask buttons',
    )
  } finally {
    await s.bridge.stop()
  }
})

test('H4: a bound chat with /notify off gets no ask, the Web path stays open', async () => {
  const s = h4Scenario()
  try {
    bindDirectly(s.bridge, 10, 'h4-session')
    await s.bridge.processUpdate(messageUpdate(10, 1, '/notify off', 3))
    s.sent.length = 0
    assert.ok(s.questionHook, 'user-questions/request hook registered')
    let guiCalled = false
    const result = await s.questionHook!({
      agent: s.agent,
      questions: [{ id: 'mode', question: '选一个模式', options: [{ label: '快' }] }],
    }, async () => {
      guiCalled = true
      return 'web answer'
    })
    assert.equal(result, 'web answer')
    assert.equal(guiCalled, true, 'with no TG target the request falls through to next()')
    assert.equal(s.sent.length, 0, 'an off chat must not receive the ask')
  } finally {
    await s.bridge.stop()
  }
})

test('H4: an approval reaches only bound chats, even with /notify off (no off filter)', async () => {
  const s = h4Scenario()
  try {
    bindDirectly(s.bridge, 10, 'h4-session')
    await s.bridge.processUpdate(messageUpdate(20, 2, '/notify every', 3))
    await s.bridge.processUpdate(messageUpdate(10, 1, '/notify off', 4))
    s.sent.length = 0
    assert.ok(s.approvalHook, 'approval/request hook registered')
    void s.approvalHook!({
      agent: s.agent,
      toolName: 'bash',
      reason: '需要确认',
    }, () => new Promise<string>(() => {}))
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    assert.ok(
      s.sent.some((m) => m.chatId === 10 && m.text.includes('🔐')),
      'the bound chat gets the approval even when /notify off (no off filter for approvals)',
    )
    assert.ok(
      !s.sent.some((m) => m.chatId === 20),
      'an every-session observer must not get approval buttons',
    )
  } finally {
    await s.bridge.stop()
  }
})

test('spoilerBlock 内部统一转义 title，且只转义一次', () => {
  // spoilerBlock 真身在 render.ts（B6 修复点）；Track R 阶段 2 中 bridge 的
  // 委托方法已随 onSessionEvent 迁出而删除（无调用点），故此处直接锁定转义
  // 行为，断言与 B6 时期完全一致。
  const spoiler = spoilerBlock('we<ird>&"tool', 'body text')
  // title 应被转义一次：< > & " → 实体；不得出现双重转义（&amp;lt; 等）。
  assert.ok(spoiler.includes('we&lt;ird&gt;&amp;&quot;tool'), `title 应转义一次：${spoiler}`)
  assert.ok(!spoiler.includes('&amp;lt;'), '不得双重转义 <')
  assert.ok(!spoiler.includes('&amp;quot;'), '不得双重转义 "')
  assert.ok(!spoiler.includes('we<ird'), '原始 title 不得泄漏进 HTML')
  // body 仍正常转义，结构不变。
  assert.match(spoiler, /^<blockquote expandable>/)
  assert.ok(spoiler.includes('<pre>body text</pre>'))
})

test('无界缓存有上限：超限淘汰最旧，最新条目与关键流程正常', async () => {
  const sent: SentMessage[] = []
  const followups: UserMessage[] = []
  const sessionId = 'live-bounded'
  const agent = makeAgent(sessionId, followups)
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: (id: ReturnType<typeof SessionId>) => (String(id) === sessionId ? agent : undefined),
    },
    on() { return () => {} },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent),
    sleep: async () => {},
  })
  startTestBridge(bridge)
  try {
    await bindViaPicker(bridge, sent, 10, 1)
    // 正常路径：绑定会话的 prompt 写入 lastPromptBySession。
    await bridge.processUpdate(messageUpdate(10, 1, 'hello', 2))
    const state = bridge as unknown as {
      lastPromptBySession: Map<string, string>
      // mediaGroups 状态与 accumulateMediaGroup 已迁至 MediaHandler（Track R 阶段 2），
      // 经 bridge.media 访问；断言不变（上限 100、淘汰最旧）。
      media: { mediaGroups: Map<string, unknown>; accumulateMediaGroup: (chatId: number, groupId: string, parts: unknown[]) => void }
      // deliverPrompt 已迁至 UpdateRouter（Track R 阶段 3），经 bridge.router 白盒访问；
      // 它操作注入的 lastPromptBySession 引用，断言不变（上限 500、淘汰最旧）。
      router: { deliverPrompt: (chatId: number, sid: string, agent: unknown, text: string) => void }
    }
    // lastPromptBySession：写入 501 个不同会话（超过上限 500）→ 有界。
    const dummy = { followup() {} }
    for (let i = 0; i < 501; i++) state.router.deliverPrompt(10, `s-${i}`, dummy, `p-${i}`)
    assert.ok(state.lastPromptBySession.size <= 500, 'lastPromptBySession 应有上限')
    assert.ok(!state.lastPromptBySession.has('s-0'), '最旧条目应被淘汰')
    assert.ok(state.lastPromptBySession.has('s-500'), '最新条目应保留')
    // 关键流程正常：绑定会话重新写入 prompt 后 /retry 仍重发最新内容。
    await bridge.processUpdate(messageUpdate(10, 1, 'world', 3))
    await bridge.processUpdate(messageUpdate(10, 1, '/retry', 4))
    assert.ok(
      followups.some((m) => JSON.stringify(m).includes('world')),
      '/retry 应重发最新 prompt（关键流程正常）',
    )
    // mediaGroups：写入 101 个相册（超过上限 100）→ 有界。
    for (let i = 0; i < 101; i++) state.media.accumulateMediaGroup(10, `g-${i}`, [{ type: 'text', text: 'x' }])
    assert.ok(state.media.mediaGroups.size <= 100, 'mediaGroups 应有上限')
  } finally {
    await bridge.stop()
  }
})
