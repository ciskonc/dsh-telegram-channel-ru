import assert from 'node:assert/strict'
import test from 'node:test'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  SETTINGS_INFO_PATH,
  SETTINGS_RESOLVE_PATH,
  createSettingsApi,
  createResolveRateLimiter,
  type SettingsInfo,
} from '../src/settings-api.ts'
import { CACHE_LIMIT } from '../src/bounded.ts'

/** Minimal response double: records status, headers and body. */
function makeRes(): ServerResponse & { bodyText: string; headers: Record<string, string>; json: () => any } {
  const headers: Record<string, string> = {}
  let body = ''
  const res = {
    statusCode: 200,
    setHeader(name: string, value: string | number) {
      headers[name.toLowerCase()] = String(value)
    },
    end(chunk?: string) {
      if (typeof chunk === 'string') body += chunk
    },
    headers,
    get bodyText() {
      return body
    },
    json() {
      return JSON.parse(body)
    },
  }
  return res as unknown as ServerResponse & { bodyText: string; headers: Record<string, string>; json: () => any }
}

/**
 * 默认请求头（H3 门禁的「合法非浏览器」通道）：同源 Host + 自定义设置头。
 * 需要测试缺失头场景时显式传 `{}` 或部分头。
 */
const DEFAULT_HEADERS: Record<string, string> = {
  host: '127.0.0.1:3080',
  'x-dsh-telegram-settings': '1',
}

/**
 * Minimal request double with an optional JSON body.
 * @param method - HTTP method.
 * @param headers - request headers; defaults to a same-origin Host plus the
 *   custom settings header, so the existing gates pass unless a case says otherwise.
 * @param body - optional raw body.
 * @param remoteAddress - `req.socket.remoteAddress`; `undefined` simulates a
 *   missing socket (rate limiting falls back to the `unknown` bucket).
 */
function makeReq(
  method: string,
  headers: Record<string, string> = DEFAULT_HEADERS,
  body?: string,
  // rest 参数：区分「未传第 4 参」（默认 127.0.0.1）与「显式传 undefined」
  // （socket 缺失，走限速的 unknown 桶）。默认参数无法表达后者。
  ...remoteArg: Array<string | undefined>
): IncomingMessage {
  const stream = Readable.from(body === undefined ? [] : [Buffer.from(body)])
  const remoteAddress = remoteArg.length === 0 ? '127.0.0.1' : remoteArg[0]
  return Object.assign(stream, {
    method,
    headers,
    socket: remoteAddress === undefined ? undefined : { remoteAddress },
  }) as unknown as IncomingMessage
}

const info: SettingsInfo = {
  ok: true,
  running: true,
  tokenSet: true,
  bot: { id: 42, username: 'dsh_lex1133_bot', name: 'DSH' },
  allowAllUsers: false,
  users: [{ id: 333041652, name: '阿列克谢', username: 'danilinao', enabled: true, bound: true }],
  people: [{ id: 333041652, name: '阿列克谢', username: 'danilinao', at: 1 }],
  bindings: [{ chatId: 333041652, sessionId: 's-topsecret', label: '演示绑定' }],
}

function api(overrides: Partial<Parameters<typeof createSettingsApi>[0]> = {}) {
  const warnings: string[] = []
  return {
    warnings,
    handlers: createSettingsApi({
      describe: async () => info,
      resolve: async (query: string) => ({ id: 7, name: query }),
      logger: { warn: (message: string) => warnings.push(message) },
      ...overrides,
    }),
  }
}

test('route paths live under the package prefix', () => {
  assert.equal(SETTINGS_INFO_PATH, '/plugins/dsh-telegram-channel-zh/settings/info')
  assert.equal(SETTINGS_RESOLVE_PATH, '/plugins/dsh-telegram-channel-zh/settings/resolve')
})

// ── info：既有行为 ──

test('info answers GET with the payload and a no-store header', async () => {
  const { handlers } = api()
  const res = makeRes()
  await handlers.info(makeReq('GET'), res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.equal(res.json().bot.username, 'dsh_lex1133_bot')
  assert.equal(res.json().users[0].id, 333041652)
})

test('info answers HEAD without a body', async () => {
  const { handlers } = api()
  const res = makeRes()
  await handlers.info(makeReq('HEAD'), res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.bodyText, '')
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8')
})

test('info refuses a write method before any gate (405 wins over 403)', async () => {
  const { handlers } = api()
  const res = makeRes()
  // 无任何门禁头：方法检查仍先于同源门禁。
  await handlers.info(makeReq('POST', {}), res)
  assert.equal(res.statusCode, 405)
  assert.equal(res.headers.allow, 'GET, HEAD')
})

test('info turns a broken description into a 500 without leaking it', async () => {
  const { handlers, warnings } = api({
    describe: async () => {
      throw new Error('boom with 123:secret')
    },
  })
  const res = makeRes()
  await handlers.info(makeReq('GET'), res)
  assert.equal(res.statusCode, 500)
  assert.equal(res.json().ok, false)
  assert.equal(warnings.length, 1)
})

test('info logs the redacted failure when a redact is provided', async () => {
  const secret = '123456789:AbCdEfGhIjKlMnOpQrStUv'
  const { handlers, warnings } = api({
    describe: async () => {
      throw new Error(`getMe rejected: ${secret}`)
    },
    redact: (message: string) => message.split(secret).join('***'),
  })
  const res = makeRes()
  await handlers.info(makeReq('GET'), res)
  assert.equal(res.statusCode, 500)
  assert.equal(res.json().error, '无法读取机器人状态')
  assert.equal(warnings.length, 1)
  assert.ok(!warnings[0].includes(secret), '日志不得包含原始 token')
  assert.ok(warnings[0].includes('***'), '日志应包含脱敏占位')
})

// ── info：H3 Host 白名单 + 完整 origin 比较（fail-closed）──

test('info refuses a request without a Host header', async () => {
  const { handlers } = api()
  const res = makeRes()
  await handlers.info(makeReq('GET', {}), res)
  assert.equal(res.statusCode, 403)
  assert.deepEqual(res.json(), { ok: false, error: '跨站请求被拒绝' })
})

test('info refuses an arbitrary Host even when the Origin matches it (DNS rebinding)', async () => {
  const { handlers } = api()
  const res = makeRes()
  // rebinding 核心：攻击者域名 Host + 同域 Origin 也必须拒绝。
  await handlers.info(
    makeReq('GET', { host: 'evil.example:3080', origin: 'http://evil.example:3080' }),
    res,
  )
  assert.equal(res.statusCode, 403)
})

test('info accepts a same-origin Origin without the custom header', async () => {
  const { handlers } = api()
  const res = makeRes()
  await handlers.info(makeReq('GET', { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }), res)
  assert.equal(res.statusCode, 200)
})

test('info refuses an Origin that is cross-scheme, cross-port or unusable', async () => {
  const { handlers } = api()
  const cases: Array<[string, string]> = [
    ['https://127.0.0.1:3080', 'scheme 不同'],
    ['http://127.0.0.1:3081', 'port 不同'],
    ['http://evil.example:3080', 'host 不同'],
    ['null', 'Origin: null（沙箱 iframe）'],
    ['not-a-url', '无法解析'],
  ]
  for (const [origin, why] of cases) {
    const res = makeRes()
    await handlers.info(makeReq('GET', { host: '127.0.0.1:3080', origin }), res)
    assert.equal(res.statusCode, 403, `${why}: ${origin}`)
  }
})

test('info compares the full Referer origin, not just the host', async () => {
  const { handlers } = api()
  const sameSite = makeRes()
  await handlers.info(
    makeReq('GET', { host: '127.0.0.1:3080', referer: 'http://127.0.0.1:3080/plugins/dsh-telegram-channel-zh' }),
    sameSite,
  )
  assert.equal(sameSite.statusCode, 200)

  const crossSite = makeRes()
  await handlers.info(makeReq('GET', { host: '127.0.0.1:3080', referer: 'http://evil.example:3080/steal' }), crossSite)
  assert.equal(crossSite.statusCode, 403)
})

test('info refuses when Origin, Referer and the custom header are all absent', async () => {
  const { handlers } = api()
  const res = makeRes()
  await handlers.info(makeReq('GET', { host: '127.0.0.1:3080' }), res)
  assert.equal(res.statusCode, 403)
})

test('info refuses a wrong custom header value', async () => {
  const { handlers } = api()
  for (const value of ['0', 'true', 'yes', '']) {
    const res = makeRes()
    await handlers.info(makeReq('GET', { host: '127.0.0.1:3080', 'x-dsh-telegram-settings': value }), res)
    assert.equal(res.statusCode, 403, `value ${JSON.stringify(value)}`)
  }
})

test('info prefers a cross-origin Origin over the custom header', async () => {
  const { handlers } = api()
  const res = makeRes()
  await handlers.info(
    makeReq('GET', { host: '127.0.0.1:3080', origin: 'http://evil.example:3080', 'x-dsh-telegram-settings': '1' }),
    res,
  )
  assert.equal(res.statusCode, 403)
})

test('info does not trust X-Forwarded-Proto/Host', async () => {
  const { handlers } = api()
  const res = makeRes()
  await handlers.info(
    makeReq('GET', {
      host: '127.0.0.1:3080',
      origin: 'https://127.0.0.1:3080',
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'evil.example',
    }),
    res,
  )
  assert.equal(res.statusCode, 403)
})

test('info allows localhost, IPv6 and LAN Host literals', async () => {
  const { handlers } = api()
  // 带自定义头：让门禁走完，403/200 真正反映 Host 白名单而非缺凭证。
  for (const host of ['localhost:3080', '[::1]:3080', '192.168.5.101:3080', '127.0.0.1']) {
    const res = makeRes()
    await handlers.info(makeReq('GET', { host, 'x-dsh-telegram-settings': '1' }), res)
    assert.equal(res.statusCode, 200, host)
  }
})

test('info refuses non-literal Hosts unless explicitly allowed', async () => {
  const { handlers } = api()
  const refused = makeRes()
  await handlers.info(makeReq('GET', { host: 'myhost.local:3080', 'x-dsh-telegram-settings': '1' }), refused)
  assert.equal(refused.statusCode, 403)

  const allowed = api({ allowedHostNames: ['myhost.local'] })
  const res = makeRes()
  await allowed.handlers.info(makeReq('GET', { host: 'myhost.local:3080', 'x-dsh-telegram-settings': '1' }), res)
  assert.equal(res.statusCode, 200)
})

test('info refuses malformed Host headers', async () => {
  const { handlers } = api()
  const cases: Array<[string, string]> = [
    ['my host:3080', '含空格'],
    ['127.0.0.1:3080/', '含斜杠'],
    ['127.0.0.1:3080@evil', '含 @'],
    ['127.0.0.1:99999', '端口越界'],
    ['127.0.0.1:0', '零端口'],
    ['127.0.0.1:abc', '非数字端口'],
    ['127.0.0.1:3080:3081', '双端口'],
    ['[::1', 'IPv6 未闭合'],
    ['::1', 'IPv6 无括号'],
    ['a..b:3080', '连续点'],
  ]
  for (const [host, why] of cases) {
    const res = makeRes()
    await handlers.info(makeReq('GET', { host }), res)
    assert.equal(res.statusCode, 403, `${why}: ${host}`)
  }
})

test('info HEAD passes the same gate as GET (403 without body)', async () => {
  const { handlers } = api()
  const refused = makeRes()
  await handlers.info(makeReq('HEAD', {}), refused)
  assert.equal(refused.statusCode, 403)
  assert.equal(refused.bodyText, '')

  const allowed = makeRes()
  await handlers.info(makeReq('HEAD'), allowed)
  assert.equal(allowed.statusCode, 200)
  assert.equal(allowed.bodyText, '')
})

// ── info：响应白名单投影 ──

test('info projects the payload: no bindings, sessionId, label or people.at', async () => {
  const { handlers } = api()
  const res = makeRes()
  await handlers.info(makeReq('GET'), res)
  assert.equal(res.statusCode, 200)
  const payload = res.json()
  assert.equal(payload.ok, true)
  // bindings 整段移除；sessionId/label 不得出现在任何位置。
  assert.equal('bindings' in payload, false)
  assert.ok(!res.bodyText.includes('sessionId'))
  assert.ok(!res.bodyText.includes('label'))
  assert.ok(!res.bodyText.includes('s-topsecret'))
  assert.ok(!res.bodyText.includes('演示绑定'))
  // people 裁剪 at，仅保留 id/name/username。
  assert.equal('at' in payload.people[0], false)
  assert.deepEqual(Object.keys(payload.people[0]).sort(), ['id', 'name', 'username'])
  // users 白名单字段保留（含 bound 徽标）。
  assert.equal(payload.users[0].bound, true)
  assert.equal(payload.users[0].enabled, true)
  assert.deepEqual(Object.keys(payload.users[0]).sort(), ['bound', 'enabled', 'id', 'name', 'username'])
  // 顶层字段白名单。
  assert.deepEqual(Object.keys(payload).sort(), ['allowAllUsers', 'bot', 'ok', 'people', 'running', 'tokenSet', 'users'])
})

test('info keeps the error field when the bot is broken', async () => {
  const { handlers } = api({ describe: async () => ({ ...info, error: 'token rejected' }) })
  const res = makeRes()
  await handlers.info(makeReq('GET'), res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().error, 'token rejected')
})

// ── resolve：门禁、状态码与限速 ──

test('resolve answers a POST that names the same origin', async () => {
  const { handlers } = api()
  const res = makeRes()
  await handlers.resolve(
    makeReq('POST', { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }, JSON.stringify({ query: '@danilinao' })),
    res,
  )
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { ok: true, user: { id: 7, name: '@danilinao' } })
})

test('resolve accepts the custom header without an Origin, and refuses without it', async () => {
  const { handlers } = api()
  const withHeader = makeRes()
  await handlers.resolve(
    makeReq('POST', { host: '127.0.0.1:3080', 'x-dsh-telegram-settings': '1' }, JSON.stringify({ query: '333041652' })),
    withHeader,
  )
  assert.equal(withHeader.statusCode, 200)
  assert.equal(withHeader.json().ok, true)

  const withoutHeader = makeRes()
  await handlers.resolve(makeReq('POST', { host: '127.0.0.1:3080' }, JSON.stringify({ query: '333041652' })), withoutHeader)
  assert.equal(withoutHeader.statusCode, 403)
  assert.deepEqual(withoutHeader.json(), { ok: false, error: '跨站请求被拒绝' })
})

test('resolve refuses another origin', async () => {
  const { handlers } = api()
  const res = makeRes()
  await handlers.resolve(
    makeReq('POST', { host: '127.0.0.1:3080', origin: 'https://evil.example' }, JSON.stringify({ query: '@x' })),
    res,
  )
  assert.equal(res.statusCode, 403)
  assert.equal(res.json().ok, false)
})

test('resolve refuses a GET before any gate (405 wins over 403)', async () => {
  const { handlers } = api()
  const res = makeRes()
  await handlers.resolve(makeReq('GET', {}), res)
  assert.equal(res.statusCode, 405)
  assert.equal(res.headers.allow, 'POST')
})

test('resolve requires a query and reports Telegram failures as 502 data', async () => {
  const { handlers } = api()
  const empty = makeRes()
  await handlers.resolve(makeReq('POST', DEFAULT_HEADERS, JSON.stringify({})), empty)
  assert.equal(empty.statusCode, 400)
  assert.match(empty.json().error, /username|id/)

  const failing = api({
    resolve: async () => {
      throw new Error('Bad Request: chat not found')
    },
  })
  const res = makeRes()
  await failing.handlers.resolve(makeReq('POST', DEFAULT_HEADERS, JSON.stringify({ query: '@nobody' })), res)
  // M11：上游错误不再 200 回显，改 502 + 脱敏后的安全文案。
  assert.equal(res.statusCode, 502)
  assert.deepEqual(res.json(), { ok: false, error: 'Bad Request: chat not found' })
  assert.equal(failing.warnings.length, 1)
})

test('resolve refuses a malformed or oversized body with 400', async () => {
  const { handlers } = api()
  const malformed = makeRes()
  await handlers.resolve(makeReq('POST', DEFAULT_HEADERS, 'not json'), malformed)
  assert.equal(malformed.statusCode, 400)
  assert.equal(malformed.json().ok, false)
  assert.match(malformed.json().error, /JSON/)

  const oversized = makeRes()
  await handlers.resolve(makeReq('POST', DEFAULT_HEADERS, JSON.stringify({ query: 'x'.repeat(5000) })), oversized)
  assert.equal(oversized.statusCode, 400)
  assert.equal(oversized.json().ok, false)
  assert.match(oversized.json().error, /过大/)
})

test('resolve rate-limits the 11th request per remote address', async () => {
  const { handlers } = api()
  for (let i = 0; i < 10; i += 1) {
    const res = makeRes()
    await handlers.resolve(makeReq('POST', DEFAULT_HEADERS, JSON.stringify({ query: '@x' })), res)
    assert.equal(res.statusCode, 200, `request ${i + 1}`)
  }
  const eleventh = makeRes()
  await handlers.resolve(makeReq('POST', DEFAULT_HEADERS, JSON.stringify({ query: '@x' })), eleventh)
  assert.equal(eleventh.statusCode, 429)
  assert.deepEqual(eleventh.json(), { ok: false, error: '请求过于频繁' })

  // remoteAddress 缺失走独立的 'unknown' 桶，不受 127.0.0.1 桶耗尽影响。
  const noSocket = makeRes()
  await handlers.resolve(makeReq('POST', DEFAULT_HEADERS, JSON.stringify({ query: '@y' }), undefined), noSocket)
  assert.equal(noSocket.statusCode, 200)
})

// F-1（审查 P2）：限速桶表有界 + 限速语义不变。直接实例化 limiter 断言，
// 不经 HTTP；HTTP 级的「第 11 次 429」由上面的既有用例守护。

test('F-1: resolve 限速桶有界——超过 CACHE_LIMIT 个来源后淘汰最久未用者', () => {
  const limiter = createResolveRateLimiter()
  // 501 个不同来源各请求一次：全部放行，但桶数封顶在 CACHE_LIMIT。
  for (let i = 0; i <= CACHE_LIMIT; i += 1) {
    assert.ok(limiter.allow(`10.0.${(i >> 8) & 0xff}.${i & 0xff}`), `source ${i} 应放行`)
  }
  assert.ok(limiter.size <= CACHE_LIMIT, `桶数应 ≤ CACHE_LIMIT(${CACHE_LIMIT})，实际 ${limiter.size}`)
  // 被淘汰的最久未用来源重现时获得全新满额桶（与原「闲置满 window 后回满」等价）。
  assert.ok(limiter.allow('10.0.0.0'), '淘汰后重建的桶应放行')
})

test('F-1: resolve 限速语义不变——耗尽拒绝，且持续访问的桶不被误淘汰回填', () => {
  // 同来源连打 10 次后第 11 次拒绝。
  const hot = createResolveRateLimiter()
  for (let i = 0; i < 10; i += 1) assert.ok(hot.allow('hot'), `第 ${i + 1} 次应放行`)
  assert.ok(!hot.allow('hot'), '同来源第 11 次应拒绝')

  // hot 持续被访问（每次刷新队尾），灌入 500 个新来源后仍在表中且保持耗尽——
  // 淘汰只命中最久未访问的新来源，不会把活跃耗尽桶重置回满额。
  const crowded = createResolveRateLimiter()
  for (let i = 0; i < 10; i += 1) crowded.allow('hot')
  for (let i = 0; i < CACHE_LIMIT; i += 1) {
    crowded.allow(`192.168.${(i >> 8) & 0xff}.${i & 0xff}`)
    crowded.allow('hot')
  }
  assert.ok(!crowded.allow('hot'), '持续访问的耗尽桶不应被淘汰回填')
})

// ── resolve：M11 脱敏（先 redact → 正则兜底 → 截断 ≤200）──

test('resolve returns 502 with a redacted upstream error (regex fallback)', async () => {
  const { handlers, warnings } = api({
    resolve: async () => {
      throw new Error('Bad Request: bot123456:SECRET-abc /getChat rejected')
    },
  })
  const res = makeRes()
  await handlers.resolve(makeReq('POST', DEFAULT_HEADERS, JSON.stringify({ query: '@x' })), res)
  assert.equal(res.statusCode, 502)
  assert.equal(res.json().ok, false)
  assert.ok(!res.json().error.includes('SECRET-abc'), '响应不得含 token')
  assert.ok(!res.json().error.includes('bot123456'), '响应不得含 bot id')
  assert.ok(res.json().error.includes('***'), '响应应含脱敏占位')
  assert.equal(warnings.length, 1)
  assert.ok(!warnings[0].includes('SECRET-abc'), '日志不得含 token')
})

test('resolve redacts tokens ending with - or _ and tokens followed by letters', async () => {
  const cases: Array<[string, string]> = [
    // token 以 - 结尾（旧尾部 \b 正则会漏掉整段）。
    ['Bad Request: bot123456789:AbCdEfGhIjKlMnOp- rejected', 'AbCdEfGhIjKlMnOp'],
    // 数字 id 形式、token 以 _ 结尾。
    ['Bad Request: 123456789:AbCdEfGhIjKlMnOpQrStUvWx_ rejected', 'AbCdEfGhIjKlMnOpQrStUvWx'],
    // token 段后紧跟字母仍属同一 token，必须整段脱敏。
    ['Bad Request: bot123456789:AbCdEf12XYZ tail', 'AbCdEf12XYZ'],
  ]
  for (const [message, fragment] of cases) {
    const { handlers, warnings } = api({
      resolve: async () => {
        throw new Error(message)
      },
    })
    const res = makeRes()
    await handlers.resolve(makeReq('POST', DEFAULT_HEADERS, JSON.stringify({ query: '@x' })), res)
    assert.equal(res.statusCode, 502, message)
    assert.ok(!res.json().error.includes(fragment), `泄露片段: ${message}`)
    assert.ok(res.json().error.includes('***'), message)
    assert.ok(!warnings[0].includes(fragment), `日志泄露: ${message}`)
  }
})

test('resolve redaction replaces the whole token including a trailing - or _ (no \\b leak)', async () => {
  // 精确断言：正确的前后瞻正则把整个 token（含 -/_ 尾部）替换为占位符；
  // 旧的尾部 \b 正则会回溯、在响应里留下尾部标点（如 'bot***-' / '***_'），
  // 该用例据此守护 lookaround 修复（变异自检 M3）。
  const cases: Array<[string, string]> = [
    ['Bad Request: bot123456789:AbCdEfGhIjKlMnOp- rejected', 'Bad Request: bot*** rejected'],
    ['Bad Request: 123456789:AbCdEfGhIjKlMnOpQrStUvWx_ rejected', 'Bad Request: *** rejected'],
  ]
  for (const [message, expected] of cases) {
    const { handlers } = api({
      resolve: async () => {
        throw new Error(message)
      },
    })
    const res = makeRes()
    await handlers.resolve(makeReq('POST', DEFAULT_HEADERS, JSON.stringify({ query: '@x' })), res)
    assert.equal(res.statusCode, 502)
    assert.equal(res.json().error, expected)
  }
})

test('resolve redacts before truncating at 200 characters', async () => {
  // token 跨越 200 字符截断点：先截断会留下 <10 字符的残段（正则不匹配 → 泄露）。
  const token = 'bot123456789:AbCdEfGhIjKlMnOpQr'
  const message = 'x'.repeat(180) + ' ' + token + ' tail'
  const { handlers } = api({
    resolve: async () => {
      throw new Error(message)
    },
  })
  const res = makeRes()
  await handlers.resolve(makeReq('POST', DEFAULT_HEADERS, JSON.stringify({ query: '@x' })), res)
  assert.equal(res.statusCode, 502)
  const safe: string = res.json().error
  assert.ok(safe.length <= 200, '错误文案必须 ≤200 字符')
  assert.ok(!safe.includes('AbCdEf'), '先截断会泄露 token 残段')
  assert.ok(!safe.includes('bot123456789'), '先截断会泄露 bot id 前缀')
  assert.ok(safe.includes('***'))
})

test('resolve applies an injected redact before the regex fallback', async () => {
  const { handlers } = api({
    resolve: async () => {
      throw new Error('Bad Request: chat TOPSECRET not found')
    },
    redact: (message: string) => message.split('TOPSECRET').join('***'),
  })
  const res = makeRes()
  await handlers.resolve(makeReq('POST', DEFAULT_HEADERS, JSON.stringify({ query: '@x' })), res)
  assert.equal(res.statusCode, 502)
  assert.equal(res.json().error, 'Bad Request: chat *** not found')
})