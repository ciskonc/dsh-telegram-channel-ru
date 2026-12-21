import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HistoryPages, type HistoryPageDeps } from '../src/history-page.ts'
import type { TelegramClientLike } from '../src/client.ts'

// HistoryPages reads the host's `sessionController.page()` / `sessionQuery.observeSession`
// through hostService(ctx, name); the tests stub both. A fresh `/history`
// (no beforeSeq) must re-derive the log cursor instead of reusing the stale
// snapshot cursor, otherwise the chat is stuck on the very first page forever.
// debugLog writes into DSH_HOME, so point it at a scratch directory.
const TEST_HOME = mkdtempSync(join(tmpdir(), 'tg-hist-cursor-'))
process.env.DSH_HOME = TEST_HOME
process.on('exit', () => {
  try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {}
})

type SentMessage = { chatId: number; text: string }

function fakeClient(sent: SentMessage[]): TelegramClientLike {
  return {
    getMe: async () => ({ id: 1 }),
    getUpdates: async () => [],
    sendMessage: async (chatId, text) => {
      sent.push({ chatId, text })
      return { message_id: sent.length, date: 0, chat: { id: chatId, type: 'private' }, text }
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

/** The session log the stubbed host serves; the cursor decides how much is visible. */
const LOG = [
  { seq: 1, text: '旧问题一' },
  { seq: 2, text: '旧回答一' },
  { seq: 3, text: '旧问题二' },
  { seq: 4, text: '新问题一' },
  { seq: 5, text: '新回答一' },
  { seq: 6, text: '新问题二' },
]

test('/history re-derives the log cursor for a fresh latest page instead of reusing a stale one', async () => {
  const sent: SentMessage[] = []
  let cursorValue = 3
  const observeCalls: string[] = []
  const pageCalls: Array<{ throughSeq: number; beforeSeq?: number }> = []
  const query = {
    observeSession: async (id: string): Promise<{ cursor: number }> => {
      observeCalls.push(id)
      return { cursor: cursorValue }
    },
  }
  const controller = {
    page: async (req: { throughSeq: number; maxMessages?: number; beforeSeq?: number }) => {
      pageCalls.push({ throughSeq: req.throughSeq, beforeSeq: req.beforeSeq })
      const beforeSeq = req.beforeSeq
      let pool = LOG.filter((r) => r.seq <= req.throughSeq)
      if (beforeSeq !== undefined) pool = pool.filter((r) => r.seq < beforeSeq)
      const take = pool.slice(-(req.maxMessages ?? 10))
      return {
        records: take.map((r) => ({
          event: {
            type: 'user/message',
            seq: r.seq,
            data: { source: { kind: 'user' }, message: { content: [{ type: 'text', text: r.text }] } },
          },
        })),
        hasMore: pool.length > take.length,
      }
    },
  }
  const ctx = {
    get: (name: string): unknown =>
      name === 'sessionController' ? controller : name === 'sessionQuery' ? query : undefined,
  }
  const deps: HistoryPageDeps = {
    client: fakeClient(sent),
    ctx: ctx as never,
    ownsSession: () => true,
    showHistoryTools: () => false,
    showReasoning: () => false,
    sendHtml: async (ref, html) => { sent.push({ chatId: ref.chatId, text: html }) },
    redact: (value) => String(value),
    warn: () => {},
  }
  const pages = new HistoryPages(deps)

  // 第一次 /history：现取游标（cursor=3），只看到旧消息。
  await pages.sendPage({ chatId: 10 }, 's1')
  assert.equal(observeCalls.length, 1, 'first latest page derives the cursor')
  assert.equal(pageCalls.at(-1)?.throughSeq, 3)
  assert.ok(sent.some((m) => m.text.includes('旧问题一')), 'the old page is shown')
  assert.ok(!sent.some((m) => m.text.includes('新问题一')), 'cursor=3 hides newer events')

  // 会话推进后再次 /history（无 beforeSeq）：必须重新现取游标，看到新消息。
  cursorValue = 6
  sent.length = 0
  await pages.sendPage({ chatId: 10 }, 's1')
  assert.equal(
    observeCalls.length,
    2,
    'a fresh latest page must re-derive the cursor, not reuse the stale snapshot',
  )
  assert.equal(pageCalls.at(-1)?.throughSeq, 6)
  assert.ok(sent.some((m) => m.text.includes('新问题一')), 'the new page shows events up to the fresh cursor')

  // 翻页（beforeSeq）：复用已保存的游标，不再调用 observeSession。
  sent.length = 0
  await pages.sendPage({ chatId: 10 }, 's1', 2)
  assert.equal(observeCalls.length, 2, 'paging backwards reuses the stored cursor')
  assert.equal(pageCalls.at(-1)?.throughSeq, 6, 'the stored (fresh) cursor is reused for the older page')
  assert.equal(pageCalls.at(-1)?.beforeSeq, 2)
  assert.ok(sent.some((m) => m.text.includes('旧问题一')), 'the older page still renders')
  assert.ok(!sent.some((m) => m.text.includes('旧回答一')), 'beforeSeq=2 only serves seq < 2')
})