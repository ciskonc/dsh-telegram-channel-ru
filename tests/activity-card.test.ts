import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { TelegramBridge } from '../src/bridge.ts'
import type { InlineKeyboardMarkup, TelegramClientLike, TelegramUpdate } from '../src/client.ts'
import type { CardStyle } from '../src/config.ts'
import { BIND_CB_PREFIX } from '../src/commands.ts'

// One turn is one Telegram message: the card is created on turn/start, tool
// calls fold into it, and only a failed edit starts a new one. The catalog falls
// back to the DSH store, so every test points DSH_HOME at an empty directory.
const TEST_HOME = mkdtempSync(join(tmpdir(), 'tg-activity-test-'))
process.env.DSH_HOME = TEST_HOME
process.env.DSH_TELEGRAM_BINDINGS_FILE = join(TEST_HOME, 'bindings.json')
process.on('exit', () => {
  try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {}
})

/** The card writes at most once per 900 ms, so an edit needs one window. */
const EDIT_WINDOW_MS = 1000

type SentMessage = { chatId: number; text: string; parseMode?: string; replyMarkup?: InlineKeyboardMarkup }
type Edit = { chatId: number; messageId: number; text: string; parseMode?: string }

function fakeClient(sent: SentMessage[], edits: Edit[], editResult = true): TelegramClientLike {
  let messageId = 0
  return {
    getMe: async () => ({ id: 1 }),
    getUpdates: async () => [],
    sendMessage: async (chatId, text, parseMode, replyMarkup) => {
      sent.push({ chatId, text, parseMode, replyMarkup })
      messageId += 1
      return { message_id: messageId, date: 0, chat: { id: chatId, type: 'private' }, text }
    },
    editMessageText: async (chatId, id, text, parseMode) => {
      edits.push({ chatId, messageId: id, text, parseMode })
      return editResult
    },
    sendChatAction: async () => true,
    answerCallbackQuery: async () => true,
    setMyCommands: async () => true,
    setMyDescription: async () => true,
    setMyShortDescription: async () => true,
    getFile: async (fileId: string) => ({ file_id: fileId, file_unique_id: fileId }),
    downloadFile: async () => new Uint8Array(),
  } as TelegramClientLike
}

/** Bind chat 10 to a live session and hand back the session/event listener. */
async function boundBridge(
  t: { after: (fn: () => Promise<void> | void) => void },
  sent: SentMessage[],
  edits: Edit[],
  sessionId: string,
  cardStyle?: CardStyle,
  editResult = true,
): Promise<{ emit: (event: unknown) => Promise<void> }> {
  const agent = {
    id: SessionId(sessionId),
    session: { header: { cwd: `/proj/${sessionId}` }, meta: { cwd: `/proj/${sessionId}` }, events: [] },
    followup() {},
  }
  let listener: ((session: { id: ReturnType<typeof SessionId> }, event: unknown) => void) | undefined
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
    client: fakeClient(sent, edits, editResult),
    sleep: async () => {},
    cardStyle,
  })
  bridge.start()
  const update: TelegramUpdate = {
    update_id: 2,
    callback_query: {
      id: 'cq1',
      from: { id: 1 },
      message: { message_id: 1, date: 0, chat: { id: 10, type: 'private' }, text: 'picker' },
      data: `${BIND_CB_PREFIX}${sessionId}`,
    },
  }
  await bridge.processUpdate(update)
  assert.ok(sent.some((message) => message.text.startsWith('会话已绑定')), 'bind confirmation')
  sent.length = 0
  const emit = async (event: unknown): Promise<void> => {
    listener?.({ id: SessionId(sessionId) }, event)
    // onSessionEvent is fire-and-forget; give its awaits a tick to finish.
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  // Always stop the poll loop, even when an assertion throws.
  t.after(async () => {
    await bridge.stop()
  })
  return { emit }
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

test('a turn is one card: tool calls fold into it instead of new messages', async (t) => {
  const sent: SentMessage[] = []
  const edits: Edit[] = []
  const { emit } = await boundBridge(t, sent, edits, 'card-fold')
  await emit({ type: 'turn/start', data: {} })
  assert.equal(sent.length, 1, 'the card is the only message of the turn')
  assert.match(sent[0]!.text, /思考中/)

  await emit({ type: 'tool/call', data: { name: 'bash', callId: 'c1', arguments: { command: 'ls' } } })
  assert.equal(sent.length, 1, 'a tool call does not add a message')
  await emit({ type: 'tool/result', data: { message: { tool_use_id: 'c1' } } })
  await wait(EDIT_WINDOW_MS)

  assert.equal(sent.length, 1)
  const body = edits.at(-1)?.text ?? ''
  assert.match(body, /bash/)
  assert.match(body, /完成/)
})

test('a tool call without turn/start still gets a card', async (t) => {
  const sent: SentMessage[] = []
  const edits: Edit[] = []
  const { emit } = await boundBridge(t, sent, edits, 'card-fallback')
  await emit({ type: 'tool/call', data: { name: 'bash', callId: 'c1', arguments: { command: 'ls' } } })
  assert.equal(sent.length, 1, 'the fallback creates the card')
  assert.match(sent[0]!.text, /bash/)
})

test('minimal style sends the status line only, without HTML', async (t) => {
  const sent: SentMessage[] = []
  const edits: Edit[] = []
  const { emit } = await boundBridge(t, sent, edits, 'card-minimal', 'minimal')
  await emit({ type: 'turn/start', data: {} })
  await emit({ type: 'tool/call', data: { name: 'bash', callId: 'c1', arguments: {} } })
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.text, '⏳ 思考中…')
  assert.equal(sent[0]!.parseMode, undefined)
})

test('full style adds the metrics line when the turn ends', async (t) => {
  const sent: SentMessage[] = []
  const edits: Edit[] = []
  const { emit } = await boundBridge(t, sent, edits, 'card-full', 'full')
  await emit({ type: 'turn/start', data: {} })
  await emit({ type: 'tool/call', data: { name: 'bash', callId: 'c1', arguments: {} } })
  await emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await wait(EDIT_WINDOW_MS)
  const body = edits.at(-1)?.text ?? ''
  assert.match(body, /⏱/)
  assert.match(body, /🔧1/)
})

test('a failed edit falls back to a fresh card', async (t) => {
  const sent: SentMessage[] = []
  const edits: Edit[] = []
  const { emit } = await boundBridge(t, sent, edits, 'card-edit-fail', undefined, false)
  await emit({ type: 'turn/start', data: {} })
  assert.equal(sent.length, 1)
  await emit({ type: 'tool/call', data: { name: 'bash', callId: 'c1', arguments: {} } })
  await wait(EDIT_WINDOW_MS)
  assert.equal(edits.length, 1, 'the card was edited first')
  assert.equal(sent.length, 2, 'the failed edit started a new card')
  assert.match(sent[1]!.text, /bash/)
})
