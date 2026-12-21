import assert from 'node:assert/strict'
import test from 'node:test'
import { TelegramClient } from '../src/client.ts'

/**
 * 阶段 1：client 层的私聊话题（Bot API 10.5）支持——
 * sendMessage/sendRichMessage/sendChatAction 的可选 messageThreadId、
 * messageThreads 登记与淘汰、以及新方法（setMySettings/createForumTopic/
 * editForumTopic/pinChatMessage/unpinChatMessage）的请求体。
 * 旧调用（不传第 6 参）行为零变化——由现有 fakeClient 测试与 typecheck 守护。
 */

/** 记录每次请求的 URL 与 body 的 fetch 替身；result 由 responder 决定。 */
function recordingFetch(
  calls: Array<{ url: string; body: Record<string, unknown> }>,
  responder: (body: Record<string, unknown>) => unknown,
): typeof fetch {
  return async (input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    calls.push({ url: String(input), body })
    return new Response(JSON.stringify({ ok: true, result: responder(body) }), { status: 200 })
  }
}

/** 回显 message_id 的默认响应体（sendMessage/sendRichMessage 用）。 */
function echoMessage(body: Record<string, unknown>): { message_id: number; date: number; chat: { id: number; type: string } } {
  return {
    message_id: typeof body.message_id === 'number' ? body.message_id : 1,
    date: 0,
    chat: { id: Number(body.chat_id), type: 'private' },
  }
}

// ── sendMessage：thread 传递与回归 ──

test('sendMessage carries message_thread_id only for a positive integer thread', async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = []
  const client = new TelegramClient('TOK', { fetch: recordingFetch(calls, echoMessage) })
  await client.sendMessage(10, 'in topic', undefined, undefined, undefined, 735581)
  assert.equal(calls[0]!.body.message_thread_id, 735581)
  // 回归：不传第 6 参（旧调用）→ body 绝无 message_thread_id。
  await client.sendMessage(10, 'legacy')
  assert.equal('message_thread_id' in calls[1]!.body, false)
  // 非正整数一律视为无话题。
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    await client.sendMessage(10, 'x', undefined, undefined, undefined, bad)
    assert.equal('message_thread_id' in calls.at(-1)!.body, false, `thread=${String(bad)} 不应带字段`)
  }
})

test('sendMessage registers the thread of a sent message and threadOfMessage reads it back', async () => {
  let nextId = 100
  const calls: Array<{ url: string; body: Record<string, unknown> }> = []
  const client = new TelegramClient('TOK', {
    fetch: recordingFetch(calls, (body) => ({ ...echoMessage(body), message_id: nextId++ })),
  })
  const sent = await client.sendMessage(10, 'hi', undefined, undefined, undefined, 735581)
  assert.equal(client.threadOfMessage?.(10, sent.message_id), 735581)
  // 别的 chat / 别的 message 查不到。
  assert.equal(client.threadOfMessage?.(11, sent.message_id), undefined)
  assert.equal(client.threadOfMessage?.(10, sent.message_id + 1), undefined)
  // 不带 thread 的发送不登记。
  const plain = await client.sendMessage(10, 'legacy')
  assert.equal(client.threadOfMessage?.(10, plain.message_id), undefined)
})

test('sendMessage does not register when the thread is not a positive integer', async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = []
  const client = new TelegramClient('TOK', { fetch: recordingFetch(calls, echoMessage) })
  const sent = await client.sendMessage(10, 'x', undefined, undefined, undefined, 0)
  assert.equal('message_thread_id' in calls[0]!.body, false)
  assert.equal(client.threadOfMessage?.(10, sent.message_id), undefined)
})

// ── sendRichMessage / sendChatAction ──

test('sendRichMessage carries message_thread_id and registers it', async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = []
  const client = new TelegramClient('TOK', { fetch: recordingFetch(calls, echoMessage) })
  const sent = await client.sendRichMessage(10, '# hi', 735581)
  assert.equal(calls[0]!.body.message_thread_id, 735581)
  assert.deepEqual(calls[0]!.body.rich_message, { markdown: '# hi', skip_entity_detection: true })
  assert.equal(client.threadOfMessage?.(10, sent.message_id), 735581)
  // 回归：旧签名（2 参）行为不变。
  await client.sendRichMessage(10, '# legacy')
  assert.equal('message_thread_id' in calls[1]!.body, false)
})

test('sendChatAction carries message_thread_id only when given a positive integer', async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = []
  const client = new TelegramClient('TOK', { fetch: recordingFetch(calls, () => true) })
  await client.sendChatAction(10, 'typing', 735581)
  assert.equal(calls[0]!.body.message_thread_id, 735581)
  await client.sendChatAction(10, 'typing')
  assert.equal('message_thread_id' in calls[1]!.body, false)
  await client.sendChatAction(10, 'typing', 0)
  assert.equal('message_thread_id' in calls[2]!.body, false)
})

test('edit/delete/answer bodies never grow a message_thread_id (R2)', async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = []
  const client = new TelegramClient('TOK', { fetch: recordingFetch(calls, () => true) })
  await client.editMessageText?.(10, 5, 'text')
  await client.editMessageReplyMarkup?.(10, 5)
  await client.deleteMessage?.(10, 5)
  await client.answerCallbackQuery('cb', 'ok')
  for (const call of calls) {
    assert.equal('message_thread_id' in call.body, false, `${call.url} 不应带 thread`)
  }
})

// ── messageThreads 容量与淘汰（D5：封顶 2000，插入序淘汰最旧）──

test('messageThreads evicts the oldest registration past the 2000 cap', async () => {
  let nextId = 1
  const calls: Array<{ url: string; body: Record<string, unknown> }> = []
  const client = new TelegramClient('TOK', {
    fetch: recordingFetch(calls, (body) => ({ ...echoMessage(body), message_id: nextId++ })),
  })
  const ids: number[] = []
  for (let i = 0; i < 2001; i += 1) {
    const sent = await client.sendMessage(10, `m${String(i)}`, undefined, undefined, undefined, 1000 + i)
    ids.push(sent.message_id)
  }
  // 最旧的一条（ids[0]）被淘汰；最新的一条仍在。
  assert.equal(client.threadOfMessage?.(10, ids[0]!), undefined)
  assert.equal(client.threadOfMessage?.(10, ids[1]!), 1001)
  assert.equal(client.threadOfMessage?.(10, ids[2000]!), 3000)
})

test('a repeated message key updates its thread value (Map semantics: one slot)', async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = []
  const client = new TelegramClient('TOK', {
    fetch: recordingFetch(calls, (body) => ({ ...echoMessage(body), message_id: 7 })),
  })
  // 同一 `${chatId}:${messageId}` 键重复登记：值被最新一次覆盖（rememberThread
  // 先 delete 再 set，Map 同键不增加槽位、并刷新到插入序末尾）。
  await client.sendMessage(10, 'a', undefined, undefined, undefined, 111)
  assert.equal(client.threadOfMessage?.(10, 7), 111)
  await client.sendMessage(10, 'b', undefined, undefined, undefined, 222)
  assert.equal(client.threadOfMessage?.(10, 7), 222)
})

// ── 新方法：请求体 ──

test('setMySettings posts the settings object as-is', async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = []
  const client = new TelegramClient('TOK', { fetch: recordingFetch(calls, () => true) })
  const ok = await client.setMySettings?.({
    has_topics_enabled: true,
    has_topic_sidebar: true,
    allows_users_to_create_topics: false,
  })
  assert.equal(ok, true)
  assert.match(calls[0]!.url, /\/botTOK\/setMySettings$/)
  assert.deepEqual(calls[0]!.body, {
    has_topics_enabled: true,
    has_topic_sidebar: true,
    allows_users_to_create_topics: false,
  })
})

test('createForumTopic posts chat_id/name and optional icon fields', async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = []
  const client = new TelegramClient('TOK', {
    fetch: recordingFetch(calls, (body) => ({
      message_thread_id: 735581,
      name: String(body.name),
      icon_color: body.icon_color,
    })),
  })
  const plain = await client.createForumTopic?.(10, '📌 DSH 总览')
  // JSON 往返会丢弃 undefined 键，故 plain 不含 icon_color。
  assert.deepEqual(plain, { message_thread_id: 735581, name: '📌 DSH 总览' })
  assert.deepEqual(calls[0]!.body, { chat_id: 10, name: '📌 DSH 总览' })
  const styled = await client.createForumTopic?.(10, '🟢 会话', { icon_color: 7322096 })
  assert.equal(styled?.icon_color, 7322096)
  assert.deepEqual(calls[1]!.body, { chat_id: 10, name: '🟢 会话', icon_color: 7322096 })
})

test('editForumTopic posts chat_id/message_thread_id/name', async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = []
  const client = new TelegramClient('TOK', { fetch: recordingFetch(calls, () => true) })
  await client.editForumTopic?.(10, 735581, '✅ 已完成 · 演示')
  assert.match(calls[0]!.url, /\/botTOK\/editForumTopic$/)
  assert.deepEqual(calls[0]!.body, { chat_id: 10, message_thread_id: 735581, name: '✅ 已完成 · 演示' })
})

test('pinChatMessage/unpinChatMessage post chat_id/message_id without thread', async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = []
  const client = new TelegramClient('TOK', { fetch: recordingFetch(calls, () => true) })
  await client.pinChatMessage?.(10, 55)
  await client.unpinChatMessage?.(10, 55)
  assert.match(calls[0]!.url, /\/botTOK\/pinChatMessage$/)
  assert.deepEqual(calls[0]!.body, { chat_id: 10, message_id: 55 })
  assert.match(calls[1]!.url, /\/botTOK\/unpinChatMessage$/)
  assert.deepEqual(calls[1]!.body, { chat_id: 10, message_id: 55 })
  for (const call of calls) assert.equal('message_thread_id' in call.body, false)
})
