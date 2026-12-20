import assert from 'node:assert/strict'
import test from 'node:test'
import { TelegramClient } from '../src/client.ts'

test('getUpdates posts timeout and optional offset with callback_query', async () => {
  const calls: Array<{ url: string; body: unknown }> = []
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), body: JSON.parse(String(init?.body)) })
    return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 })
  }
  const client = new TelegramClient('SECRET-TOKEN', { fetch: fetchImpl, pollingTimeoutSec: 12 })
  await client.getUpdates(9)
  assert.match(calls[0]!.url, /\/botSECRET-TOKEN\/getUpdates$/)
  assert.deepEqual(calls[0]!.body, {
    timeout: 12,
    allowed_updates: ['message', 'callback_query'],
    offset: 9,
  })
})

test('errors redact token', async () => {
  const fetchImpl: typeof fetch = async () => {
    throw new Error('boom SECRET-TOKEN leaked')
  }
  const client = new TelegramClient('SECRET-TOKEN', { fetch: fetchImpl })
  await assert.rejects(async () => client.getMe(), (err: Error) => {
    assert.equal(err.message.includes('SECRET-TOKEN'), false)
    assert.match(err.message, /\*\*\*/)
    return true
  })
})

test('empty token throws in constructor', () => {
  assert.throws(() => new TelegramClient(''), /token/)
})

test('sendMessage can include reply_markup', async () => {
  const calls: Array<{ body: Record<string, unknown> }> = []
  const fetchImpl: typeof fetch = async (_input, init) => {
    calls.push({ body: JSON.parse(String(init?.body)) })
    return new Response(JSON.stringify({
      ok: true,
      result: { message_id: 1, date: 0, chat: { id: 1, type: 'private' }, text: 'x' },
    }), { status: 200 })
  }
  const client = new TelegramClient('TOK', { fetch: fetchImpl })
  await client.sendMessage(1, 'pick', undefined, {
    inline_keyboard: [[{ text: 'A', callback_data: 'bind:1' }]],
  })
  assert.deepEqual(calls[0]!.body.reply_markup, {
    inline_keyboard: [[{ text: 'A', callback_data: 'bind:1' }]],
  })
})

test('sendRichMessage posts native rich markdown body', async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = []
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), body: JSON.parse(String(init?.body)) })
    return new Response(JSON.stringify({
      ok: true,
      result: { message_id: 2, date: 0, chat: { id: 1, type: 'private' }, text: '# hi' },
    }), { status: 200 })
  }
  const client = new TelegramClient('TOK', { fetch: fetchImpl })
  await client.sendRichMessage(1, '# hi\n\n- a\n- b')
  assert.match(calls[0]!.url, /\/botTOK\/sendRichMessage$/)
  assert.deepEqual(calls[0]!.body, {
    chat_id: 1,
    rich_message: {
      markdown: '# hi\n\n- a\n- b',
      skip_entity_detection: true,
    },
  })
})

// ── M2 (Track B2)：每次尝试独立超时、外部 abort 不重试、下载安全 ──

/** 一个永不主动 resolve 的 fetch：只在收到 abort 时 reject（模拟真实 fetch 行为）。 */
function hangingFetch(counter?: { attempts: number }): typeof fetch {
  return (_url, init) =>
    new Promise<Response>((_resolve, reject) => {
      if (counter !== undefined) counter.attempts += 1
      const onAbort = () => reject(new Error('The operation was aborted'))
      const signal = init?.signal
      // P2-1：init.signal 类型是 AbortSignal | null | undefined，用 == null 同时排除 null/undefined。
      if (signal == null) return
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    })
}

/** 完全可控的 Response 替身：精确指定 content-length 与 body，避免构造歧义。 */
function forgedResponse(init: {
  ok?: boolean
  status?: number
  headers?: Record<string, string>
  body?: ReadableStream<Uint8Array> | null
}): Response {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    headers: new Headers(init.headers ?? {}),
    body: init.body ?? null,
    arrayBuffer: async () => new ArrayBuffer(0),
  } as unknown as Response
}

test('call() rejects within the per-attempt deadline and retries the internal timeout once', { timeout: 5000 }, async () => {
  const counter = { attempts: 0 }
  const client = new TelegramClient('SECRET-TOKEN', {
    fetch: hangingFetch(counter),
    requestTimeoutMs: 30,
  })
  const started = Date.now()
  await assert.rejects(async () => client.getMe(), (err: Error) => {
    assert.equal(err.message.includes('SECRET-TOKEN'), false)
    return true
  })
  const elapsed = Date.now() - started
  // 内部超时按既有策略重试一次：2 次尝试 × 30ms 截止，外加少量调度余量。
  assert.ok(elapsed >= 25, `expected the deadline to elapse, got ${elapsed}ms`)
  assert.ok(elapsed < 1000, `expected a fast reject, got ${elapsed}ms`)
  assert.equal(counter.attempts, 2)
})

test('an external abort rejects immediately and is not retried', async () => {
  const counter = { attempts: 0 }
  const client = new TelegramClient('TOK', { fetch: hangingFetch(counter) })
  const controller = new AbortController()
  const pending = client.getUpdates(0, controller.signal)
  await new Promise((resolve) => setImmediate(resolve))
  controller.abort()
  const started = Date.now()
  await assert.rejects(pending)
  const elapsed = Date.now() - started
  assert.ok(elapsed < 50, `external abort should reject immediately, got ${elapsed}ms`)
  // 外部 abort（停机/热重载）绝不能再发起第二次尝试。
  assert.equal(counter.attempts, 1)
})

test('getUpdates hands fetch a live merged signal', async () => {
  let seenSignal: AbortSignal | undefined
  const fetchImpl: typeof fetch = async (_url, init) => {
    seenSignal = init?.signal as AbortSignal | undefined
    return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 })
  }
  const client = new TelegramClient('TOK', { fetch: fetchImpl, pollingTimeoutSec: 12 })
  const controller = new AbortController()
  await client.getUpdates(0, controller.signal)
  assert.ok(seenSignal instanceof AbortSignal)
  assert.equal(seenSignal!.aborted, false)
  // AbortSignal.any 合并：外部信号 abort 必须传导到传给 fetch 的合并信号。
  controller.abort()
  assert.equal(seenSignal!.aborted, true)
})

test('getUpdates uses the long-poll deadline, not requestTimeoutMs', { timeout: 8000 }, async () => {
  // pollingTimeoutSec:-14 → 长轮询截止 = (-14+15)*1000 = 1000ms（负值只为把公式
  // 压进可测范围）；requestTimeoutMs 设成 60s：若 getUpdates 误用请求超时，
  // 调用会挂到 60s 而不是在 ~1s/次 处 reject。
  const client = new TelegramClient('TOK', {
    fetch: hangingFetch(),
    pollingTimeoutSec: -14,
    requestTimeoutMs: 60_000,
  })
  const started = Date.now()
  await assert.rejects(() => client.getUpdates())
  const elapsed = Date.now() - started
  assert.ok(elapsed < 5000, `getUpdates should use the ~1s long-poll deadline, got ${elapsed}ms`)
})

test('downloadFile rejects a content-length over the limit', async () => {
  const fetchImpl: typeof fetch = async () => forgedResponse({ headers: { 'content-length': '999999' } })
  const client = new TelegramClient('SECRET-TOKEN', { fetch: fetchImpl, maxDownloadBytes: 10 })
  await assert.rejects(async () => client.downloadFile('photos/a.jpg'), (err: Error) => {
    assert.equal(err.message.includes('SECRET-TOKEN'), false)
    assert.match(err.message, /limit/i)
    return true
  })
})

test('downloadFile aborts a stream that exceeds the limit', { timeout: 5000 }, async () => {
  // 两个 8 字节块共 16 字节 > 10 字节上限；流不关闭，读取方必须主动 cancel。
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(8))
      controller.enqueue(new Uint8Array(8))
    },
  })
  const fetchImpl: typeof fetch = async () => new Response(stream, { status: 200 })
  const client = new TelegramClient('TOK', { fetch: fetchImpl, maxDownloadBytes: 10 })
  await assert.rejects(async () => client.downloadFile('photos/a.jpg'), (err: Error) => {
    assert.match(err.message, /limit/i)
    return true
  })
})

test('downloadFile rejects when the file deadline expires', { timeout: 5000 }, async () => {
  const client = new TelegramClient('SECRET-TOKEN', {
    fetch: hangingFetch(),
    fileTimeoutMs: 30,
  })
  const started = Date.now()
  await assert.rejects(async () => client.downloadFile('photos/a.jpg'), (err: Error) => {
    assert.equal(err.message.includes('SECRET-TOKEN'), false)
    return true
  })
  assert.ok(Date.now() - started < 1000)
})

test('downloadFile rejects an invalid filePath without fetching', async () => {
  let fetchCalled = false
  const fetchImpl: typeof fetch = async () => {
    fetchCalled = true
    return new Response('')
  }
  const client = new TelegramClient('SECRET-TOKEN', { fetch: fetchImpl })
  const bad = [
    '../x', '/abs', '\\abs', 'http://evil/x', 'https://evil/x', 'file:/etc/passwd',
    'a/../b', 'a\\..\\b', './x', 'C:\\Windows\\x', 'a\u0000b', 'a?b', 'a#b', '',
  ]
  for (const filePath of bad) {
    await assert.rejects(async () => client.downloadFile(filePath), (err: Error) => {
      assert.equal(err.message.includes('SECRET-TOKEN'), false)
      return true
    })
  }
  assert.equal(fetchCalled, false)
})

test('downloadFile limits concurrency to the configured maximum', async () => {
  let active = 0
  let peak = 0
  const fetchImpl: typeof fetch = async () => {
    active += 1
    peak = Math.max(peak, active)
    await new Promise((resolve) => setTimeout(resolve, 30))
    active -= 1
    return new Response(new Uint8Array([1, 2, 3]), { status: 200 })
  }
  const client = new TelegramClient('TOK', { fetch: fetchImpl }) // 默认并发 2
  const results = await Promise.all([
    client.downloadFile('a/1'),
    client.downloadFile('a/2'),
    client.downloadFile('a/3'),
  ])
  assert.equal(results.length, 3)
  assert.equal(peak, 2)
  for (const bytes of results) assert.deepEqual([...bytes], [1, 2, 3])
})
