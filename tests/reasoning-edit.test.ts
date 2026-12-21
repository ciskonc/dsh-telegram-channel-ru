import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { TelegramBridge } from '../src/bridge.ts'
import type { InlineKeyboardMarkup, TelegramClientLike } from '../src/client.ts'
import type { PushMode } from '../src/config.ts'

// `edit` mode (the 101 production setting) must keep the turn's reasoning as
// durable spoiler messages: the silent progress card is deleted at turn/end,
// and fast turns (no tool calls) end almost together with assistant/message,
// so the card's throttled edits never became visible before the card was
// removed. The catalog falls back to the DSH store, so every test points
// DSH_HOME at an empty directory.
const TEST_HOME = mkdtempSync(join(tmpdir(), 'tg-reasoning-edit-'))
process.env.DSH_HOME = TEST_HOME
process.env.DSH_TELEGRAM_BINDINGS_FILE = join(TEST_HOME, 'bindings.json')
process.on('exit', () => {
  try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {}
})

/** Per-test state file: a preference saved by one case must not reach another. */
function freshStateFile(name: string): void {
  process.env.DSH_TELEGRAM_BINDINGS_FILE = join(TEST_HOME, `${name}.json`)
}

type SentMessage = {
  chatId: number
  text: string
  parseMode?: string
  replyMarkup?: InlineKeyboardMarkup
  /** `disable_notification` was set — the message must not ping the phone. */
  silent?: boolean
}
type Edit = { chatId: number; messageId: number; text: string; parseMode?: string }
type Deleted = { chatId: number; messageId: number }

/**
 * M6：经真实选择器流程绑定（/sessions → 工作区按钮 → 会话按钮）。
 * 按钮一律从实际 replyMarkup 取。
 */
async function bindViaRealPicker(
  bridge: TelegramBridge,
  sent: Array<{ text: string; replyMarkup?: InlineKeyboardMarkup }>,
): Promise<void> {
  const sendText = async (text: string, updateId: number): Promise<void> => {
    await bridge.processUpdate({
      update_id: updateId,
      message: { message_id: updateId, date: 0, chat: { id: 10, type: 'private' }, from: { id: 1 }, text },
    })
  }
  const clickFirst = async (prefix: string, updateId: number): Promise<void> => {
    const message = [...sent].reverse().find((m) => m.replyMarkup?.inline_keyboard?.length)
    const data = message?.replyMarkup?.inline_keyboard?.flat()
      .map((b) => b.callback_data)
      .find((d): d is string => d !== undefined && d.startsWith(prefix))
    assert.ok(data !== undefined, `no ${prefix} button was offered`)
    await bridge.processUpdate({
      update_id: updateId,
      callback_query: {
        id: `cq-${updateId}`,
        from: { id: 1 },
        message: { message_id: 1, date: 0, chat: { id: 10, type: 'private' } },
        data,
      },
    })
  }
  await sendText('/sessions', 2)
  await clickFirst('ws:', 3)
  await clickFirst('sid:', 4)
}

function fakeClient(
  sent: SentMessage[],
  edits: Edit[],
  opts: { editResult?: boolean; deleted?: Deleted[] } = {},
): TelegramClientLike {
  let messageId = 0
  return {
    getMe: async () => ({ id: 1 }),
    getUpdates: async () => [],
    sendMessage: async (chatId, text, parseMode, replyMarkup, disableNotification) => {
      sent.push({ chatId, text, parseMode, replyMarkup, silent: disableNotification === true })
      messageId += 1
      return { message_id: messageId, date: 0, chat: { id: chatId, type: 'private' }, text }
    },
    editMessageText: async (chatId, id, text, parseMode) => {
      edits.push({ chatId, messageId: id, text, parseMode })
      return opts.editResult ?? true
    },
    deleteMessage: async (chatId, id) => {
      opts.deleted?.push({ chatId, messageId: id })
      return true
    },
    sendRichMessage: async (chatId: number, markdown: string) => ({ message_id: 1, date: 0, chat: { id: chatId, type: 'private' }, text: markdown }),
    sendChatAction: async () => true,
    answerCallbackQuery: async () => true,
    setMyCommands: async () => true,
    setMyDescription: async () => true,
    setMyShortDescription: async () => true,
    getFile: async (fileId: string) => ({ file_id: fileId, file_unique_id: fileId }),
    downloadFile: async () => new Uint8Array(),
  } as TelegramClientLike
}

/** Bind chat 10 to a live session and hand back the bridge + event emitter. */
async function boundBridge(
  t: { after: (fn: () => Promise<void> | void) => void },
  sent: SentMessage[],
  edits: Edit[],
  sessionId: string,
  pushMode?: PushMode,
  opts: { editResult?: boolean; deleted?: Deleted[] } = {},
): Promise<{ bridge: TelegramBridge; emit: (event: unknown) => Promise<void> }> {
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
  const bridge = new TelegramBridge(ctx as never, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client: fakeClient(sent, edits, opts),
    sleep: async () => {},
    pushMode,
  })
  bridge.start()
  await bindViaRealPicker(bridge, sent)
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
  return { bridge, emit }
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function assistantMessage(reasoning: string | undefined, text: string): unknown {
  const content: Array<Record<string, string>> = []
  if (reasoning !== undefined) content.push({ type: 'reasoning', text: reasoning })
  if (text.length > 0) content.push({ type: 'text', text })
  return {
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { role: 'assistant', content } },
  }
}

/**
 * Durable reasoning spoilers: real sends, not the silent progress card body.
 * The card is `disable_notification` and gets deleted at turn/end; the durable
 * re-send is a normal (notifying) message.
 */
function durableReasoning(sent: SentMessage[]): SentMessage[] {
  return sent.filter((m) => m.text.includes('🧠 推理过程') && m.silent !== true)
}

test('edit mode: turn end keeps the reasoning spoiler before the answer and deletes the card', async (t) => {
  freshStateFile('keep-1')
  const sent: SentMessage[] = []
  const edits: Edit[] = []
  const deleted: Deleted[] = []
  const { emit } = await boundBridge(t, sent, edits, 'edit-keep-1', 'edit', { deleted })
  await emit({ type: 'turn/start', data: {} })
  await emit(assistantMessage('先检查文件，然后回答。', '答案是42。'))
  await emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await wait(100)
  const reasoning = durableReasoning(sent)
  assert.equal(reasoning.length, 1, 'the reasoning spoiler survives as a durable message')
  assert.match(reasoning[0]!.text, /先检查文件，然后回答。/)
  assert.match(reasoning[0]!.text, /<blockquote expandable>/)
  assert.equal(reasoning[0]!.silent, false, 'the durable spoiler notifies like the answer does')
  const answerIdx = sent.findIndex((m) => m.text.includes('答案是42'))
  assert.ok(answerIdx >= 0, 'the answer is delivered')
  assert.ok(answerIdx > sent.indexOf(reasoning[0]!), 'reasoning first, answer last')
  assert.equal(deleted.length, 1, 'the silent progress card is still removed')
})

test('edit mode: a tool turn keeps every reasoning block in order, answer last', async (t) => {
  freshStateFile('keep-2')
  const sent: SentMessage[] = []
  const edits: Edit[] = []
  const deleted: Deleted[] = []
  const { emit } = await boundBridge(t, sent, edits, 'edit-keep-2', 'edit', { deleted })
  await emit({ type: 'turn/start', data: {} })
  await emit(assistantMessage('第一步：先看目录。', ''))
  await emit({ type: 'tool/call', data: { name: 'bash', callId: 'c1', arguments: { command: 'ls' } } })
  await emit({ type: 'tool/result', data: { message: { tool_use_id: 'c1' } } })
  await emit(assistantMessage('第二步：总结结果。', '最终答案。'))
  await emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await wait(100)
  const reasoning = durableReasoning(sent)
  assert.equal(reasoning.length, 2, 'both reasoning blocks are re-sent')
  assert.match(reasoning[0]!.text, /第一步：先看目录。/)
  assert.match(reasoning[1]!.text, /第二步：总结结果。/)
  const answerIdx = sent.findIndex((m) => m.text.includes('最终答案'))
  assert.ok(answerIdx > sent.indexOf(reasoning[1]!), 'the answer arrives after the last reasoning block')
  assert.equal(deleted.length, 1, 'the silent progress card is removed once')
})

test('/reasoning off: edit mode sends no reasoning spoiler', async (t) => {
  freshStateFile('keep-3')
  const sent: SentMessage[] = []
  const edits: Edit[] = []
  const deleted: Deleted[] = []
  const { bridge, emit } = await boundBridge(t, sent, edits, 'edit-keep-3', 'edit', { deleted })
  await bridge.processUpdate({
    update_id: 3,
    message: { message_id: 3, date: 0, chat: { id: 10, type: 'private' }, from: { id: 1 }, text: '/reasoning off' },
  })
  sent.length = 0
  await emit({ type: 'turn/start', data: {} })
  await emit(assistantMessage('不该出现的思考。', '回答在这里。'))
  await emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await wait(100)
  assert.equal(durableReasoning(sent).length, 0, 'no reasoning spoiler when /reasoning off')
  assert.ok(sent.some((m) => m.text.includes('回答在这里。')), 'the answer still arrives')
})

test('stream mode is unaffected: reasoning stays a per-step message, no turn-end re-send', async (t) => {
  freshStateFile('stream-1')
  const sent: SentMessage[] = []
  const edits: Edit[] = []
  const deleted: Deleted[] = []
  const { emit } = await boundBridge(t, sent, edits, 'stream-unaffected', 'stream', { deleted })
  await emit({ type: 'turn/start', data: {} })
  await emit(assistantMessage('流式思考。', '流式回答。'))
  await emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await wait(100)
  const reasoning = sent.filter((m) => m.text.includes('🧠 推理过程'))
  assert.equal(reasoning.length, 1, 'exactly one reasoning message in stream mode')
  assert.match(reasoning[0]!.text, /流式思考。/)
  assert.ok(sent.some((m) => m.text.includes('流式回答。')), 'the answer is delivered')
  assert.equal(deleted.length, 0, 'stream mode has no card to delete')
})