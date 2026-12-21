import assert from 'node:assert/strict'
import test from 'node:test'
import {
  configSignature,
  enabledUserIds,
  envUserIds,
  normalizeUserIds,
  normalizeUsers,
  readVolatile,
  resolveConfig,
  resolveEffectiveUserIds,
} from '../src/config.ts'

/** A live config reference, the shape DSH hands a `.volatile()` field. */
function box<T>(value: T): { get: () => T } {
  return { get: () => value }
}

test('readVolatile unwraps a live box but leaves plain values alone', () => {
  assert.equal(readVolatile(box('abc')), 'abc')
  assert.equal(readVolatile('abc'), 'abc')
  assert.deepEqual(readVolatile([1, 2]), [1, 2])
  assert.equal(readVolatile(undefined), undefined)
})

test('normalizeUsers drops junk, keeps the first duplicate and defaults enabled', () => {
  const users = normalizeUsers([
    { id: 10, name: '  阿廖沙  ' },
    { id: '11', enabled: false },
    { id: 10, name: '重复' },
    { id: -3 },
    { id: 0 },
    { id: 12 },
    { notAUser: true },
    { id: 13, enabled: true },
  ])
  assert.deepEqual(users, [
    { id: 10, name: '阿廖沙', enabled: true },
    { id: 11, enabled: false },
    { id: 12, enabled: true },
    { id: 13, enabled: true },
  ])
  assert.deepEqual(enabledUserIds(users), [10, 12, 13])
})

test('normalizeUsers accepts bare numbers from hand-written YAML', () => {
  assert.deepEqual(normalizeUsers([5, '6']), [
    { id: 5, enabled: true },
    { id: 6, enabled: true },
  ])
  assert.deepEqual(normalizeUsers(undefined), [])
  assert.deepEqual(normalizeUsers('nope'), [])
})

test('normalizeUserIds accepts numbers and numeric strings', () => {
  assert.deepEqual(normalizeUserIds([1, '2', 2, -1, 0, Number.NaN]), [1, 2])
  assert.deepEqual(normalizeUserIds(undefined), [])
})

test('envUserIds splits the environment fallback list', () => {
  assert.deepEqual(envUserIds({ DSH_TELEGRAM_ALLOWED_USER_IDS: '1, 2;3 4' } as NodeJS.ProcessEnv), [1, 2, 3, 4])
  assert.deepEqual(envUserIds({} as NodeJS.ProcessEnv), [])
})

test('the GUI user list wins over the legacy flat list and the environment', () => {
  const env = { DSH_TELEGRAM_ALLOWED_USER_IDS: '99' } as NodeJS.ProcessEnv
  assert.deepEqual(
    resolveEffectiveUserIds([{ id: 1 }, { id: 2, enabled: false }], [7, 8], env),
    [1],
  )
  // An empty user list falls back to the legacy list, then to the environment.
  assert.deepEqual(resolveEffectiveUserIds([], [7, 8], env), [7, 8])
  assert.deepEqual(resolveEffectiveUserIds([], [], env), [99])
  // A user list whose entries are all disabled authorizes nobody, even though
  // the legacy list would have allowed someone.
  assert.deepEqual(resolveEffectiveUserIds([{ id: 3, enabled: false }], [7], env), [])
})

test('resolveConfig unwraps every volatile field and applies the defaults', () => {
  const env = { DSH_TELEGRAM_ALLOWED_USER_IDS: '4' } as NodeJS.ProcessEnv
  const resolved = resolveConfig({
    token: box(' 123:abc '),
    users: box([{ id: 11, name: '安娜' }]),
    allowedUserIds: box([11]),
    allowAllUsers: box(false),
    maxMessageLength: box(2048),
    pollingTimeoutSec: box(5),
    rendering: box('rich'),
  }, env)
  assert.equal(resolved.token, '123:abc')
  assert.deepEqual(resolved.users, [{ id: 11, name: '安娜', enabled: true }])
  assert.deepEqual(resolved.effectiveUserIds, [11])
  assert.equal(resolved.allowAllUsers, false)
  assert.equal(resolved.maxMessageLength, 2048)
  assert.equal(resolved.pollingTimeoutSec, 5)
  assert.equal(resolved.rendering, 'rich')
})

test('resolveConfig clamps the numbers and tolerates plain config', () => {
  const env = {} as NodeJS.ProcessEnv
  const resolved = resolveConfig({
    token: '',
    maxMessageLength: 99999,
    pollingTimeoutSec: -5,
    rendering: 'nonsense',
  }, env)
  assert.equal(resolved.maxMessageLength, 4096)
  assert.equal(resolved.pollingTimeoutSec, 0)
  assert.equal(resolved.rendering, 'html')
  assert.deepEqual(resolved.effectiveUserIds, [])
})

test('the token falls back to DSH_TELEGRAM_TOKEN', () => {
  const resolved = resolveConfig({ token: '' }, { DSH_TELEGRAM_TOKEN: 'env-token' } as NodeJS.ProcessEnv)
  assert.equal(resolved.token, 'env-token')
})

test('the Bot API base URL defaults to the official endpoint and accepts a proxy', () => {
  const env = {} as NodeJS.ProcessEnv
  // Empty or missing means "the official endpoint", never an empty string.
  assert.equal(resolveConfig({}, env).baseUrl, 'https://api.telegram.org')
  assert.equal(resolveConfig({ baseUrl: '' }, env).baseUrl, 'https://api.telegram.org')
  assert.equal(resolveConfig({ baseUrl: '   ' }, env).baseUrl, 'https://api.telegram.org')
  // A reverse proxy (Cloudflare worker) is accepted, trailing slashes trimmed.
  assert.equal(
    resolveConfig({ baseUrl: 'https://tg.example.com/' }, env).baseUrl,
    'https://tg.example.com',
  )
  assert.equal(
    resolveConfig({ baseUrl: '  https://tg.example.com/  ' }, env).baseUrl,
    'https://tg.example.com',
  )
  // A path prefix survives; a proxy may serve the Bot API under a sub-path.
  assert.equal(
    resolveConfig({ baseUrl: 'https://tg.example.com/bot' }, env).baseUrl,
    'https://tg.example.com/bot',
  )
  // A malformed or non-http(s) value falls back instead of pointing the client
  // at an unrelated host.
  assert.equal(resolveConfig({ baseUrl: 'not a url' }, env).baseUrl, 'https://api.telegram.org')
  assert.equal(resolveConfig({ baseUrl: 'javascript:alert(1)' }, env).baseUrl, 'https://api.telegram.org')
  assert.equal(resolveConfig({ baseUrl: 'file:///etc/passwd' }, env).baseUrl, 'https://api.telegram.org')
})

test('the base URL reaches the resolved config through a volatile box', () => {
  const resolved = resolveConfig({ baseUrl: box('https://tg.example.com') }, {} as NodeJS.ProcessEnv)
  assert.equal(resolved.baseUrl, 'https://tg.example.com')
})

test('a changed base URL changes the config signature', () => {
  const env = {} as NodeJS.ProcessEnv
  const official = resolveConfig({ token: 'a' }, env)
  const proxied = resolveConfig({ token: 'a', baseUrl: 'https://tg.example.com' }, env)
  assert.notEqual(configSignature(official), configSignature(proxied))
})

test('configSignature changes when behavior changes and never leaks into the log', () => {
  const base = resolveConfig({ token: 'a', users: [{ id: 1 }] }, {} as NodeJS.ProcessEnv)
  assert.equal(configSignature(base), configSignature(resolveConfig({ token: 'a', users: [{ id: 1 }] }, {} as NodeJS.ProcessEnv)))
  assert.notEqual(configSignature(base), configSignature(resolveConfig({ token: 'b', users: [{ id: 1 }] }, {} as NodeJS.ProcessEnv)))
  assert.notEqual(configSignature(base), configSignature(resolveConfig({ token: 'a', users: [{ id: 1, enabled: false }] }, {} as NodeJS.ProcessEnv)))
  assert.notEqual(configSignature(base), configSignature(resolveConfig({ token: 'a', users: [{ id: 2 }] }, {} as NodeJS.ProcessEnv)))
})

test('every Config field is volatile, and the token is a secret', async () => {
  // DSH only builds a settings form for an entry with volatile fields, and only
  // volatile paths may be written from the GUI — a plain field would silently
  // disappear from the page. `role('secret')` keeps the token out of the browser.
  const { Config } = await import('../src/index.ts')
  const dict = (Config as unknown as { dict: Record<string, { meta?: { volatile?: boolean; role?: string } }> }).dict
  assert.deepEqual(
    Object.keys(dict).sort(),
    ['allowAllUsers', 'allowedUserIds', 'baseUrl', 'maxMessageLength', 'pollingTimeoutSec', 'pushMode', 'rendering', 'token', 'topicsMode', 'users'],
  )
  for (const [key, field] of Object.entries(dict)) {
    assert.equal(field.meta?.volatile, true, `${key} 应为 .volatile()`)
  }
  assert.equal(dict.token.meta?.role, 'secret', 'token 应为 .role(\'secret\')')
  // The host serializes the schema into the settings wire document and reads
  // the form schema back through it.
  const wire = JSON.parse(JSON.stringify(Config.toJSON())) as {
    uid: number
    refs: Record<string, { type?: string; dict?: Record<string, unknown> }>
  }
  const root = wire.refs[String(wire.uid)]
  assert.equal(root?.type, 'object')
  assert.deepEqual(Object.keys(root?.dict ?? {}).sort(), Object.keys(dict).sort())
})

test('pushMode accepts the three modes and falls back to the default', () => {
  const env = {} as NodeJS.ProcessEnv
  assert.equal(resolveConfig({ pushMode: 'result' }, env).pushMode, 'result')
  assert.equal(resolveConfig({ pushMode: 'edit' }, env).pushMode, 'edit')
  assert.equal(resolveConfig({ pushMode: 'stream' }, env).pushMode, 'stream')
  assert.equal(resolveConfig({ pushMode: 'EDIT' }, env).pushMode, 'edit')
  assert.equal(resolveConfig({ pushMode: 'fancy' }, env).pushMode, 'edit')
  assert.equal(resolveConfig({}, env).pushMode, 'edit')
})

test('the push mode reaches the resolved config through a volatile box and changes the signature', () => {
  const env = {} as NodeJS.ProcessEnv
  const resolved = resolveConfig({ pushMode: box('stream') }, env)
  assert.equal(resolved.pushMode, 'stream')
  assert.notEqual(configSignature(resolveConfig({ pushMode: 'result' }, env)), configSignature(resolved))
})

test('topicsMode defaults to false and only a literal true opts in', () => {
  const env = {} as NodeJS.ProcessEnv
  assert.equal(resolveConfig({}, env).topicsMode, false)
  assert.equal(resolveConfig({ topicsMode: false }, env).topicsMode, false)
  // 非布尔 junk（字符串 'true'、数字 1、对象）一律 false：开关必须显式。
  assert.equal(resolveConfig({ topicsMode: 'true' as never }, env).topicsMode, false)
  assert.equal(resolveConfig({ topicsMode: 1 as never }, env).topicsMode, false)
  assert.equal(resolveConfig({ topicsMode: box(true) }, env).topicsMode, true)
  assert.equal(resolveConfig({ topicsMode: box(false) }, env).topicsMode, false)
})

test('topicsMode participates in the config signature (R11)', () => {
  const env = {} as NodeJS.ProcessEnv
  // 漏加进签名的话，Web 改 topicsMode 不会重建 bridge（静默失效）。
  assert.notEqual(
    configSignature(resolveConfig({ token: 'a' }, env)),
    configSignature(resolveConfig({ token: 'a', topicsMode: true }, env)),
  )
  assert.equal(
    configSignature(resolveConfig({ token: 'a', topicsMode: true }, env)),
    configSignature(resolveConfig({ token: 'a', topicsMode: box(true) }, env)),
  )
})

test('configSignature 绝不嵌入明文 token，token 以 SHA-256 指纹参与', () => {
  const secret = '123456:AAH-secret-token-xyz'
  const env = {} as NodeJS.ProcessEnv
  const signature = configSignature(resolveConfig({ token: secret }, env))
  // 明文 token 及其片段不得进入签名串（签名可能进日志/调试输出）。
  assert.ok(!signature.includes(secret), '签名串不得含 token 明文')
  assert.ok(!signature.includes('AAH-secret-token-xyz'), '签名串不得含 token 片段')
  // token 以 SHA-256 指纹（64 位十六进制）参与签名。
  assert.match(signature, /"[0-9a-f]{64}"/, 'token 应以 SHA-256 指纹参与')
  // 行为契约不变：同配置同签名、token 不同签名不同。
  assert.equal(signature, configSignature(resolveConfig({ token: secret }, env)), '同配置应同签名')
  assert.notEqual(signature, configSignature(resolveConfig({ token: `${secret}!` }, env)), 'token 不同应签名不同')
})
