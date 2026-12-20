import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { TelegramBridge } from '../src/bridge.ts'
import type { InlineKeyboardMarkup, TelegramClientLike, TelegramUpdate } from '../src/client.ts'
import type { PushMode } from '../src/config.ts'

// Three push modes share one plumbing: `edit` (default) keeps a single SILENT
// card that edits in place and is removed when the turn ends; `result` keeps the
// card as a bare status line; `stream` sends no card and one message per step.
// The catalog falls back to the DSH store, so every test points DSH_HOME at an
// empty directory.
const TEST_HOME = mkdtempSync(join(tmpdir(), 'tg-activity-test-'))
process.env.DSH_HOME = TEST_HOME
process.env.DSH_TELEGRAM_BINDINGS_FILE = join(TEST_HOME, 'bindings.json')
process.on('exit', () => {
  try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {}
})

/** The card writes at most once per 900 ms, so an edit needs one window. */
const EDIT_WINDOW_MS = 1000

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
 * M6：经真实选择器流程绑定（/sessions → 工作区按钮 → 会话按钮），取代已移除
 * 的 legacy bind:<sessionId> 回调。按钮一律从实际 replyMarkup 取。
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

/** Bind chat 10 to a live session and hand back the session/event listener. */
async function boundBridge(
  t: { after: (fn: () => Promise<void> | void) => void },
  sent: SentMessage[],
  edits: Edit[],
  sessionId: string,
  pushMode?: PushMode,
  opts: { editResult?: boolean; deleted?: Deleted[] } = {},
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
  return { emit }
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const textEvent = (text: string): unknown => ({
  type: 'assistant/message',
  data: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
})

test('edit mode: one silent card per turn, tool calls fold into it', async (t) => {
  const sent: SentMessage[] = []
  const edits: Edit[] = []
  const { emit } = await boundBridge(t, sent, edits, 'edit-fold')
  await emit({ type: 'turn/start', data: {} })
  assert.equal(sent.length, 1, 'the card is the only message of the turn')
  assert.equal(sent[0]!.silent, true, 'the progress card is silent')
  assert.match(sent[0]!.text, /思考中/)

  await emit({ type: 'tool/call', data: { name: 'bash', callId: 'c1', arguments: { command: 'ls' } } })
  assert.equal(sent.length, 1, 'a tool call does not add a message')
  await emit({ type: 'tool/result', data: { message: { tool_use_id: 'c1' } } })
  await wait(EDIT_WINDOW_MS)
  const body = edits.at(-1)?.text ?? ''
  assert.match(body, /bash/)
  assert.match(body, /完成/)
})

test('edit mode: turn end delivers the answer and removes the card', async (t) => {
  const sent: SentMessage[] = []
  const edits: Edit[] = []
  const deleted: Deleted[] = []
  const { emit } = await boundBridge(t, sent, edits, 'edit-end', 'edit', { deleted })
  await emit({ type: 'turn/start', data: {} })
  await emit(textEvent('最终答案。'))
  await emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await wait(EDIT_WINDOW_MS)
  const answer = sent.filter((message) => message.text.includes('最终答案'))
  assert.equal(answer.length, 1, 'the answer goes out exactly once')
  assert.equal(answer[0]!.silent, false, 'the answer must notify the phone')
  assert.equal(deleted.length, 1, 'the silent progress card is removed')
})

test('result mode: the card stays a bare silent status line', async (t) => {
  const sent: SentMessage[] = []
  const edits: Edit[] = []
  const { emit } = await boundBridge(t, sent, edits, 'result-bare', 'result')
  await emit({ type: 'turn/start', data: {} })
  await emit({ type: 'tool/call', data: { name: 'bash', callId: 'c1', arguments: {} } })
  await wait(EDIT_WINDOW_MS)
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.text, '⏳ 思考中…')
  assert.equal(sent[0]!.silent, true)
  assert.equal(edits.length, 0, 'result mode never edits the card mid-turn')
})

test('stream mode: no card, every step is its own message', async (t) => {
  const sent: SentMessage[] = []
  const edits: Edit[] = []
  const { emit } = await boundBridge(t, sent, edits, 'stream-steps', 'stream')
  await emit({ type: 'turn/start', data: {} })
  assert.equal(sent.length, 0, 'stream mode sends no progress card')
  await emit({ type: 'tool/call', data: { name: 'bash', callId: 'c1', arguments: { command: 'ls' } } })
  assert.equal(sent.length, 1, 'the tool call is its own message')
  assert.match(sent[0]!.text, /bash/)
  await emit(textEvent('答案。'))
  assert.equal(sent.length, 2, 'the answer is its own message')
  assert.match(sent[1]!.text, /答案/)
})

test('edit mode: a tool call without turn/start still creates the card', async (t) => {
  const sent: SentMessage[] = []
  const edits: Edit[] = []
  const { emit } = await boundBridge(t, sent, edits, 'edit-fallback')
  await emit({ type: 'tool/call', data: { name: 'bash', callId: 'c1', arguments: { command: 'ls' } } })
  assert.equal(sent.length, 1, 'the fallback creates the card')
  assert.match(sent[0]!.text, /bash/)
  assert.equal(sent[0]!.silent, true)
})

test('edit mode: a failed edit falls back to a fresh card', async (t) => {
  const sent: SentMessage[] = []
  const edits: Edit[] = []
  const { emit } = await boundBridge(t, sent, edits, 'edit-fail', 'edit', { editResult: false })
  await emit({ type: 'turn/start', data: {} })
  assert.equal(sent.length, 1)
  await emit({ type: 'tool/call', data: { name: 'bash', callId: 'c1', arguments: {} } })
  await wait(EDIT_WINDOW_MS)
  assert.ok(edits.length >= 1, 'the card was edited first')
  assert.equal(sent.length, 2, 'the failed edit started a new card')
})

test('edit mode: tool 调用 title 只转义一次（含 < & "）', async (t) => {
  const sent: SentMessage[] = []
  const edits: Edit[] = []
  const { emit } = await boundBridge(t, sent, edits, 'spoiler-escape-edit')
  await emit({ type: 'turn/start', data: {} })
  await emit({ type: 'tool/call', data: { name: 'we<ird>&"tool', callId: 'c1', arguments: {} } })
  await wait(EDIT_WINDOW_MS)
  const html = edits.at(-1)?.text ?? ''
  assert.ok(html.length > 0, '卡片应被编辑')
  assert.ok(html.includes('we&lt;ird&gt;&amp;&quot;tool'), `title 应只转义一次：${html}`)
  assert.ok(!html.includes('&amp;lt;'), '不得双重转义')
  assert.ok(!html.includes('we<ird'), '原始 title 不得泄漏')
})

test('stream mode: tool 调用 title 只转义一次（含 < & "）', async (t) => {
  const sent: SentMessage[] = []
  const edits: Edit[] = []
  const { emit } = await boundBridge(t, sent, edits, 'spoiler-escape-stream', 'stream')
  await emit({ type: 'tool/call', data: { name: 'a<b>&"c', callId: 'c1', arguments: {} } })
  const html = sent.at(-1)?.text ?? ''
  assert.ok(html.includes('a&lt;b&gt;&amp;&quot;c'), `title 应只转义一次：${html}`)
  assert.ok(!html.includes('&amp;lt;'), '不得双重转义')
})
