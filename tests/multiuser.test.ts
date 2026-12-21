import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { TelegramBridge } from '../src/bridge.ts'
import type { TelegramClientLike, TelegramUpdate } from '../src/client.ts'
import { MSG } from '../src/commands.ts'
import { resolveConfig } from '../src/config.ts'

// Two people on one bot: each has their own chat, both are authorized, a third
// person is refused. The catalog falls back to the DSH store, so isolate it.
const TEST_HOME = mkdtempSync(join(tmpdir(), 'tg-multiuser-test-'))
process.env.DSH_HOME = TEST_HOME
process.env.DSH_TELEGRAM_BINDINGS_FILE = join(TEST_HOME, 'bindings.json')
process.on('exit', () => {
  try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {}
})

/** A live config reference, the shape DSH hands a `.volatile()` field. */
function box<T>(value: T): { get: () => T } {
  return { get: () => value }
}

/** Context double: these tests never start polling, so only the logger is used. */
function fakeContext(): Context {
  return {
    logger: { info() {}, warn() {}, error() {} },
    on() {
      return () => {}
    },
  } as unknown as Context
}

function messageUpdate(chatId: number, userId: number, text: string): TelegramUpdate {
  return {
    update_id: 1,
    message: {
      message_id: 1,
      date: 0,
      chat: { id: chatId, type: 'private' },
      from: { id: userId, first_name: `Person ${userId}` },
      text,
    },
  }
}

function fakeClient(sent: Array<{ chatId: number; text: string }>): TelegramClientLike {
  return {
    getMe: async () => ({ id: 42, username: 'test_bot', first_name: 'Test bot' }),
    getChat: async (chatId) => {
      const handle = typeof chatId === 'string' && chatId.startsWith('@') ? chatId.slice(1) : ''
      const id = handle.length > 0 ? 77 : Number(chatId)
      return {
        id,
        type: 'private',
        first_name: handle.length > 0 ? 'Anna' : `Person ${String(id)}`,
        ...(handle.length > 0 ? { username: handle } : {}),
      }
    },
    getUpdates: async () => [],
    sendMessage: async (chatId, text) => {
      sent.push({ chatId, text })
      return { message_id: 1, date: 0, chat: { id: chatId, type: 'private' }, text }
    },
    sendRichMessage: async (chatId: number, markdown: string) => ({ message_id: 1, date: 0, chat: { id: chatId, type: 'private' }, text: markdown }),
    sendChatAction: async () => true,
    answerCallbackQuery: async () => true,
    setMyCommands: async () => true,
    setMyDescription: async () => true,
    setMyShortDescription: async () => true,
    getFile: async (fileId: string) => ({ file_id: fileId, file_unique_id: fileId }),
    downloadFile: async () => new Uint8Array(),
  }
}

/** A bridge over the given config with a client double; polling never starts. */
function bridgeFor(created: { sent: Array<{ chatId: number; text: string }> }, config: Parameters<typeof resolveConfig>[0]): TelegramBridge {
  const resolved = resolveConfig(config, {} as NodeJS.ProcessEnv)
  return new TelegramBridge(fakeContext(), {
    token: resolved.token,
    allowedUserIds: resolved.effectiveUserIds,
    allowAllUsers: resolved.allowAllUsers,
    users: resolved.users,
    client: fakeClient(created.sent),
  })
}

test('resolved users keep both people and drop the disabled one', () => {
  const resolved = resolveConfig({
    token: box('123:abc'),
    users: box([
      { id: 10, name: '安娜' },
      { id: 11, name: '鲍里斯', enabled: false },
      { id: 12 },
    ]),
  })
  assert.deepEqual(resolved.effectiveUserIds, [10, 12])
  assert.deepEqual(resolved.users.map((user) => user.name ?? ''), ['安娜', '鲍里斯', ''])
})

test('both allowlisted people may talk; a stranger is refused', async () => {
  const created = { sent: [] as Array<{ chatId: number; text: string }> }
  const bridge = bridgeFor(created, { token: '123:abc', users: [{ id: 10, name: '安娜' }, { id: 12 }] })
  await bridge.processUpdate(messageUpdate(10, 10, '/help'))
  await bridge.processUpdate(messageUpdate(12, 12, '/help'))
  await bridge.processUpdate(messageUpdate(99, 99, '/help'))
  assert.deepEqual(created.sent.map((message) => message.chatId), [10, 12, 99])
  assert.notEqual(created.sent[0].text, MSG.DENIED)
  assert.notEqual(created.sent[1].text, MSG.DENIED)
  assert.equal(created.sent[2].text, MSG.DENIED)
})

test('a disabled person is refused', async () => {
  const created = { sent: [] as Array<{ chatId: number; text: string }> }
  const bridge = bridgeFor(created, { token: '123:abc', users: [{ id: 10 }, { id: 12, enabled: false }] })
  await bridge.processUpdate(messageUpdate(12, 12, '/help'))
  assert.deepEqual(created.sent, [{ chatId: 12, text: MSG.DENIED }])
})

test('describeSettings reports the allowlist, the bot and the people it has seen', async () => {
  const created = { sent: [] as Array<{ chatId: number; text: string }> }
  const bridge = bridgeFor(created, { token: '123:abc', users: [{ id: 10, name: '安娜' }, { id: 12 }] })
  await bridge.processUpdate(messageUpdate(10, 10, '/help'))
  const info = await bridge.describeSettings()

  assert.equal(info.tokenSet, true)
  assert.deepEqual(info.bot, { id: 42, username: 'test_bot', name: 'Test bot' })
  assert.equal(info.allowAllUsers, false)
  assert.deepEqual(info.users.map((user) => user.id), [10, 12])
  // The label from the config wins over the Telegram name; the second person is
  // named from `getChat`, since they never wrote to the bot here.
  assert.equal(info.users[0].name, '安娜')
  assert.equal(info.users[1].name, 'Person 12')
})

test('the allowlist and the seen people survive in the state file', async () => {
  const created = { sent: [] as Array<{ chatId: number; text: string }> }
  const bridge = bridgeFor(created, { token: '123:abc', users: [{ id: 10, name: '安娜' }] })
  await bridge.processUpdate(messageUpdate(10, 10, '/help'))
  const saved = JSON.parse(readFileSync(process.env.DSH_TELEGRAM_BINDINGS_FILE as string, 'utf8')) as {
    people?: Record<string, { name?: string }>
    knownChats?: number[]
  }
  assert.equal(saved.people?.['10']?.name, 'Person 10')
  assert.deepEqual(saved.knownChats, [10])
})

test('resolvePerson resolves an @username through getChat', async () => {
  const created = { sent: [] as Array<{ chatId: number; text: string }> }
  const bridge = bridgeFor(created, { token: '123:abc', users: [{ id: 10 }] })
  assert.deepEqual(await bridge.resolvePerson('@anna'), { id: 77, name: 'Anna', username: 'anna' })
  assert.deepEqual(await bridge.resolvePerson('10'), { id: 10, name: 'Person 10' })
})

// M10: allowAllUsers must not become an anonymous-message bypass. A user id is
// validated first, so an update without a usable `from.id` is still refused and
// never reaches knownChats / people.
test('M10: allowAllUsers still refuses an anonymous update and records nothing', async () => {
  const created = { sent: [] as Array<{ chatId: number; text: string }> }
  const bridge = bridgeFor(created, { token: '123:abc', allowAllUsers: true })
  await bridge.processUpdate({
    update_id: 1,
    message: { message_id: 1, date: 0, chat: { id: 10, type: 'private' }, text: '/help' },
  })
  assert.deepEqual(created.sent, [{ chatId: 10, text: MSG.DENIED }], 'an anonymous update is refused even under allowAllUsers')
  const state = bridge as unknown as { knownChats: Set<number>; people: Map<number, unknown> }
  assert.equal(state.knownChats.size, 0, 'an anonymous update must not write knownChats')
  assert.equal(state.people.size, 0, 'an anonymous update must not write people')
})

// ── H4: 多用户通知隔离 ──
//
// 默认 notifyScope=bound：A 的会话完成只通知绑定 A 的聊天；另一用户即使
// /notify every 收到只读通知，键盘也只有 LAST_CB，绝不携带可操作按钮或
// 裸 sessionId。场景夹具独立于上面的 bridgeFor/fakeClient（需要 session/event
// 监听器与 replyMarkup 捕获），不改既有用例。

type H4Sent = {
  chatId: number
  text: string
  replyMarkup?: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }
}

function h4Setup(): {
  bridge: TelegramBridge
  sent: H4Sent[]
  bindings: Map<string, { chatId: number; sessionId: string; label: string }>
  emit: (sessionId: string, event: unknown) => Promise<void>
} {
  const sent: H4Sent[] = []
  const agent = {
    id: SessionId('sess-a'),
    session: { header: { cwd: '/proj/a' }, meta: { cwd: '/proj/a' }, events: [] },
    followup() {},
  }
  let listener: ((session: { id: ReturnType<typeof SessionId> }, event: unknown) => void) | undefined
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: (id: ReturnType<typeof SessionId>) => (String(id) === 'sess-a' ? agent : undefined),
    },
    on(event: string, handler: (...args: any[]) => unknown) {
      if (event === 'session/event') listener = handler as typeof listener
      return () => {}
    },
  } as unknown as Context
  const client = {
    getMe: async () => ({ id: 42, username: 'test_bot', first_name: 'Test bot' }),
    getUpdates: async () => [],
    sendMessage: async (chatId: number, text: string, _parseMode?: string, replyMarkup?: H4Sent['replyMarkup']) => {
      sent.push({ chatId, text, ...(replyMarkup === undefined ? {} : { replyMarkup }) })
      return { message_id: 1, date: 0, chat: { id: chatId, type: 'private' }, text }
    },
    sendRichMessage: async (chatId: number, markdown: string) => ({ message_id: 1, date: 0, chat: { id: chatId, type: 'private' }, text: markdown }),
    sendChatAction: async () => true,
    answerCallbackQuery: async () => true,
    setMyCommands: async () => true,
    setMyDescription: async () => true,
    setMyShortDescription: async () => true,
    getFile: async (fileId: string) => ({ file_id: fileId, file_unique_id: fileId }),
    downloadFile: async () => new Uint8Array(),
  } as unknown as TelegramClientLike
  const bridge = new TelegramBridge(ctx, {
    token: '123:abc',
    allowedUserIds: [10, 12],
    allowAllUsers: false,
    users: [{ id: 10 }, { id: 12 }],
    client,
    sleep: async () => {},
    completionNoticeDelayMs: 0,
  })
  // Same isolation as bridge.test.ts: no disk reads/writes, polling started.
  const persistence = bridge as unknown as { loadBindings: () => void; saveBindings: () => void }
  persistence.loadBindings = () => {}
  persistence.saveBindings = () => {}
  bridge.start()
  const internals = bridge as unknown as { bindings: Map<string, { chatId: number; sessionId: string; label: string }> }
  return {
    bridge,
    sent,
    bindings: internals.bindings,
    emit: async (sessionId: string, event: unknown): Promise<void> => {
      listener?.({ id: SessionId(sessionId) }, event)
      await new Promise<void>((resolve) => setTimeout(resolve, 30))
    },
  }
}

const h4Buttons = (message: H4Sent): string[] =>
  (message.replyMarkup?.inline_keyboard ?? []).flat().map((button) => button.callback_data)

test('H4: with the default bound scope another user session stays private', async () => {
  const s = h4Setup()
  try {
    // Person 10 binds session A; person 12 stays unbound.
    // 阶段 2 话题化：绑定键为 convKey（主线程 = "10:0"）。
    s.bindings.set('10:0', { chatId: 10, sessionId: 'sess-a', label: '会话A' })
    await s.bridge.processUpdate(messageUpdate(12, 12, '/help'))
    await s.emit('sess-a', { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    assert.ok(
      s.sent.some((m) => m.chatId === 10 && m.text.includes('会话已完成')),
      'the bound chat is notified about its own session',
    )
    assert.ok(
      !s.sent.some((m) => m.chatId === 12 && m.text.includes('会话已完成')),
      'the default bound scope keeps another user session private',
    )
  } finally {
    await s.bridge.stop()
  }
})

test('H4: /notify every gives another user a read-only notice without action buttons', async () => {
  const s = h4Setup()
  try {
    // 阶段 2 话题化：绑定键为 convKey（主线程 = "10:0"）。
    s.bindings.set('10:0', { chatId: 10, sessionId: 'sess-a', label: '会话A' })
    await s.bridge.processUpdate(messageUpdate(12, 12, '/notify every'))
    await s.emit('sess-a', { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    const observer = s.sent.find((m) => m.chatId === 12 && m.text.includes('会话已完成'))
    assert.ok(observer, 'the every-session observer receives the notice')
    assert.deepEqual(h4Buttons(observer!), ['last'], 'the observer keyboard carries only the read-only button')
    assert.ok(!JSON.stringify(observer!.replyMarkup).includes('sess-a'), 'no session id leaks to the observer')
    const bound = s.sent.find((m) => m.chatId === 10 && m.text.includes('会话已完成'))
    assert.ok(bound, 'the bound chat is notified too')
    assert.ok(h4Buttons(bound!).some((d) => d.startsWith('nt:act:')), 'the bound chat gets opaque action buttons')
    assert.ok(!h4Buttons(bound!).join(',').includes('sess-a'), 'the buttons never embed the raw session id')
  } finally {
    await s.bridge.stop()
  }
})
