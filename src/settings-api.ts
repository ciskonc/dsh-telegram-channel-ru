/**
 * The two tiny HTTP routes the Web settings page uses.
 *
 * The settings *form* itself is DSH's own (`plugins.bundle.config` slot writing
 * through `ctx.configForms`), but two facts cannot come from the config
 * document: who the token belongs to (`getMe`) and the people Telegram knows
 * (`getChat`). Both live in the running bridge, so the host half exposes them
 * here.
 *
 * Everything is read-only metadata: the bot token never crosses this boundary.
 * The routes are plain host routes (`/plugins/<package>/settings/...`). Since
 * DSH 0.2 does not session-gate plugin routes, the handlers enforce a narrow
 * same-origin gate themselves (Host allowlist + full origin comparison + a
 * custom request header), project the info payload down to the fields the page
 * actually consumes, and rate-limit the resolve POST. The bot token never
 * appears in any response or log line (M11 redaction).
 *
 * Security model (plan §2.1 / hard constraint 10): the plugin-level gate stops
 * browser cross-site requests and DNS rebinding through arbitrary Host names.
 * It does NOT stop a non-browser client that can reach the port and forges
 * Host/Origin/headers — that is covered by the deployment hard constraints
 * (loopback-only bind, no reverse proxy, host firewall). DSH 0.3 additionally
 * applies the host's own `auth: 'required'` session gate (index.ts always
 * passes it; 0.2 ignores the unknown field).
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { isIP } from 'node:net'
import { boundedSet, CACHE_LIMIT } from './bounded.js'

/** Where the settings page asks for bot identity, allowlist and known people. */
export const SETTINGS_INFO_PATH = '/plugins/dsh-telegram-channel-zh/settings/info'
/** Where the settings page resolves `@username` → numeric id when adding a person. */
export const SETTINGS_RESOLVE_PATH = '/plugins/dsh-telegram-channel-zh/settings/resolve'

/** Largest accepted resolve body: a username and a little JSON. */
const MAX_BODY_BYTES = 4096

/** Resolve rate limit: burst of 10 requests, refilled at 10 per minute. */
const RESOLVE_RATE_BURST = 10
const RESOLVE_RATE_WINDOW_MS = 60_000

/**
 * F-1（审查 P2）：resolve 限速的按来源令牌桶。令牌语义与原闭包实现逐字一致
 * （burst/窗口回填、耗尽 false），但桶表改经 boundedSet 按 CACHE_LIMIT 裁剪——
 * 原实现只增不删，海量不同 remoteAddress 的请求可让 Map 无界增长。
 *
 * 每次 allow（含拒绝）都经 boundedSet 把桶刷新到队尾，因此淘汰只命中「最久未
 * 访问」的桶：这种桶闲置超过 windowMs 后本就回满，重建不改变限速行为；持续被
 * 访问的桶始终留在队尾，不会被误淘汰后重置突发额度。导出供直测断言有界性与
 * 回填语义（不经 HTTP）。
 */
export function createResolveRateLimiter(
  burst: number = RESOLVE_RATE_BURST,
  windowMs: number = RESOLVE_RATE_WINDOW_MS,
  limit: number = CACHE_LIMIT,
): { allow(key: string): boolean; readonly size: number } {
  const buckets = new Map<string, { tokens: number; last: number }>()
  return {
    allow(key: string): boolean {
      const now = Date.now()
      let bucket = buckets.get(key)
      if (bucket === undefined) bucket = { tokens: burst, last: now }
      const elapsed = Math.max(0, now - bucket.last)
      bucket.last = now
      bucket.tokens = Math.min(burst, bucket.tokens + (elapsed * burst) / windowMs)
      // 访问即刷新队尾位置（含拒绝分支），保证淘汰只命中最久未访问的桶。
      boundedSet(buckets, key, bucket, limit)
      if (bucket.tokens < 1) return false
      bucket.tokens -= 1
      return true
    },
    get size(): number { return buckets.size },
  }
}

/** Custom request header the settings page sends; the gate accepts it when
 *  neither `Origin` nor `Referer` is present (non-browser same-host clients). */
export const SETTINGS_CUSTOM_HEADER = 'x-dsh-telegram-settings'

/** What the info route computes (the full bridge view). */
export interface SettingsInfo {
  ok: true
  running: boolean
  tokenSet: boolean
  bot?: { id: number; username?: string; name?: string }
  /** Human-readable reason the token could not be used (bad token, network). */
  error?: string
  allowAllUsers: boolean
  users: Array<{ id: number; name?: string; username?: string; enabled?: boolean; bound?: boolean }>
  people: Array<{ id: number; name?: string; username?: string; at: number }>
  bindings: Array<{ chatId: number; sessionId: string; label: string }>
}

/**
 * The projected info payload the route actually serves (H3 response
 * allowlist): `bindings` is dropped entirely (the page never consumes it and
 * it carries sessionId/label), and `people[].at` is trimmed (the page only
 * uses id/name/username). `users[].bound` stays — the page renders the
 * "已绑定" badge from it.
 */
export interface ProjectedSettingsInfo {
  ok: true
  running: boolean
  tokenSet: boolean
  bot?: { id: number; username?: string; name?: string }
  error?: string
  allowAllUsers: boolean
  users: Array<{ id: number; name?: string; username?: string; enabled?: boolean; bound?: boolean }>
  people: Array<{ id: number; name?: string; username?: string }>
}

/** What the resolve route answers for one `@username` / id. */
export interface ResolvedPerson {
  id: number
  name?: string
  username?: string
}

export interface SettingsApiDeps {
  /** Everything the page shows; may fail on its own (a dead token is data, not an error). */
  describe: () => Promise<SettingsInfo>
  /** Resolve one person the owner typed. */
  resolve: (query: string) => Promise<ResolvedPerson>
  logger: { warn: (message: string) => void }
  /** Exact-string scrubber applied BEFORE the regex fallback (M11): the host
   *  passes `describeFailure`, which replaces the configured/running token. */
  redact?: (message: string) => string
  /** Explicitly allowed Host names (from `DSH_TELEGRAM_SETTINGS_HOSTS`),
   *  already lowercased. Exact match only, no wildcards. */
  allowedHostNames?: readonly string[]
}

export interface SettingsApiHandlers {
  info: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  resolve: (req: IncomingMessage, res: ServerResponse) => Promise<void>
}

/** Send one JSON response, never cached. */
function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-length', Buffer.byteLength(body))
  res.end(body)
}

/** Characters that must never appear in a Host header value. */
const HOST_FORBIDDEN = /[\s\x00-\x1f\x7f/\\@?#]/
/** Legal hostname characters AFTER lowercasing (review P2: lowercase first,
 *  then validate, so `MyHost.Local` still resolves to the allowlist entry). */
const HOSTNAME_CHARS = /^[a-z0-9.-]+$/

/**
 * Host header allowlist (H3): only `localhost`, IP literals (IPv4/IPv6,
 * including loopback and LAN addresses) and explicitly configured hostnames
 * pass. Anything else — e.g. an attacker domain pointing at this port — is
 * rejected, which closes DNS rebinding through arbitrary Host names.
 *
 * @param req - the incoming request.
 * @param allowedHostNames - lowercased explicit hostnames from the environment.
 * @returns true when the Host is well-formed AND allowed.
 */
function isAllowedHost(req: IncomingMessage, allowedHostNames: readonly string[]): boolean {
  const host = req.headers.host
  if (typeof host !== 'string' || host.length === 0) return false
  if (HOST_FORBIDDEN.test(host)) return false

  let hostname: string
  let portText = ''
  if (host.startsWith('[')) {
    // Bracketed IPv6 literal, optional port.
    const matched = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(host)
    if (matched === null) return false
    if (isIP(matched[1] as string) !== 6) return false
    hostname = matched[1] as string
    portText = matched[2] ?? ''
  } else {
    // At most one `:` separating an optional port.
    const parts = host.split(':')
    if (parts.length > 2) return false
    hostname = parts[0] as string
    portText = parts[1] ?? ''
    // Lowercase first, then validate characters (no `..`, no leading/trailing
    // dot or hyphen).
    const lower = hostname.toLowerCase()
    if (!HOSTNAME_CHARS.test(lower)) return false
    if (lower.includes('..')) return false
    if (lower.startsWith('.') || lower.endsWith('.')) return false
    if (lower.startsWith('-') || lower.endsWith('-')) return false
    hostname = lower
  }

  if (portText.length > 0) {
    const port = Number(portText)
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false
  }

  const normalized = hostname.toLowerCase()
  if (normalized === 'localhost') return true
  if (isIP(normalized) !== 0) return true
  return allowedHostNames.includes(normalized)
}

/**
 * Reject a cross-site request — fail-closed (H3). The routes carry no session
 * of their own on DSH 0.2, so:
 *  1. the Host header must pass the allowlist;
 *  2. if `Origin` is present it must equal the full expected origin
 *     (scheme + host + port) derived from the socket and the raw Host header;
 *  3. otherwise if `Referer` is present its full origin must match;
 *  4. otherwise the custom `x-dsh-telegram-settings: 1` header is required.
 * `X-Forwarded-*` is never trusted. A missing Host rejects.
 *
 * @param req - the incoming request.
 * @param allowedHostNames - lowercased explicit hostnames from the environment.
 * @returns true when the request may proceed.
 */
function sameOrigin(req: IncomingMessage, allowedHostNames: readonly string[]): boolean {
  if (!isAllowedHost(req, allowedHostNames)) return false
  const host = req.headers.host
  if (typeof host !== 'string' || host.length === 0) return false

  const encrypted = (req.socket as { encrypted?: boolean } | undefined)?.encrypted === true
  const scheme = encrypted ? 'https' : 'http'
  let expectedOrigin: string
  try {
    expectedOrigin = new URL(`${scheme}://${host}`).origin
  } catch {
    return false
  }

  const origin = req.headers.origin
  if (typeof origin === 'string' && origin.length > 0) {
    try {
      return new URL(origin).origin === expectedOrigin
    } catch {
      // `Origin: null` (sandboxed iframe) and garbage both reject.
      return false
    }
  }
  const referer = req.headers.referer
  if (typeof referer === 'string' && referer.length > 0) {
    try {
      return new URL(referer).origin === expectedOrigin
    } catch {
      return false
    }
  }
  return req.headers[SETTINGS_CUSTOM_HEADER] === '1'
}

/**
 * M11 fallback scrubber for error messages. Lookarounds replace the old
 * trailing `\b` so tokens ending with `-`/`_` or followed by more token
 * characters are still matched as a whole.
 */
function sanitizeErrorMessage(message: string): string {
  return message
    .replace(/bot\d+:[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g, 'bot***')
    .replace(/(?<![A-Za-z0-9_-])\d{6,}:[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g, '***')
}

/**
 * One safe error string, in the locked order (M11): injected `redact` first
 * (exact token replacement), then the regex fallback, then truncate to 200
 * characters. Truncating first could cut a token in half and defeat redaction.
 */
function safeErrorMessage(message: string, redact?: (value: string) => string): string {
  const scrubbed = redact === undefined ? message : redact(message)
  return sanitizeErrorMessage(scrubbed).slice(0, 200)
}

/** Project the full info view down to the response allowlist (H3). */
function projectSettingsInfo(info: SettingsInfo): ProjectedSettingsInfo {
  const users = (Array.isArray(info.users) ? info.users : []).map((user) => ({
    id: user.id,
    ...(user.name === undefined ? {} : { name: user.name }),
    ...(user.username === undefined ? {} : { username: user.username }),
    ...(user.enabled === undefined ? {} : { enabled: user.enabled }),
    ...(user.bound === undefined ? {} : { bound: user.bound }),
  }))
  const people = (Array.isArray(info.people) ? info.people : []).map((person) => ({
    id: person.id,
    ...(person.name === undefined ? {} : { name: person.name }),
    ...(person.username === undefined ? {} : { username: person.username }),
  }))
  return {
    ok: true,
    running: info.running === true,
    tokenSet: info.tokenSet === true,
    ...(info.bot === undefined
      ? {}
      : {
        bot: {
          id: info.bot.id,
          ...(info.bot.username === undefined ? {} : { username: info.bot.username }),
          ...(info.bot.name === undefined ? {} : { name: info.bot.name }),
        },
      }),
    ...(info.error === undefined ? {} : { error: info.error }),
    allowAllUsers: info.allowAllUsers === true,
    users,
    people,
  }
}

/** Read at most {@link MAX_BODY_BYTES} of a request body and parse it as JSON. */
async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
    size += buffer.byteLength
    if (size > MAX_BODY_BYTES) throw new Error('请求体过大')
    chunks.push(buffer)
  }
  if (size === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new Error('请求体必须是 JSON')
  }
}

/**
 * Build the route handlers over the plugin's current state.
 * @param deps - state readers owned by the host half.
 * @returns the two `webServer.register` handlers.
 */
export function createSettingsApi(deps: SettingsApiDeps): SettingsApiHandlers {
  const allowedHostNames = deps.allowedHostNames ?? []
  // F-1：按来源令牌桶（有界，见 createResolveRateLimiter）；限速语义不变。
  const limiter = createResolveRateLimiter()

  const info = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('allow', 'GET, HEAD')
      sendJson(res, 405, { ok: false, error: '仅支持 GET' })
      return
    }
    // H3: the gate runs after the method check (405 keeps precedence) and
    // before any business logic; HEAD passes the same door.
    if (!sameOrigin(req, allowedHostNames)) {
      if (req.method === 'HEAD') {
        res.statusCode = 403
        res.setHeader('cache-control', 'no-store')
        res.end()
        return
      }
      sendJson(res, 403, { ok: false, error: '跨站请求被拒绝' })
      return
    }
    try {
      const payload = projectSettingsInfo(await deps.describe())
      if (req.method === 'HEAD') {
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end()
        return
      }
      sendJson(res, 200, payload)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      deps.logger.warn(`dsh-telegram-channel: settings info failed: ${safeErrorMessage(message, deps.redact)}`)
      sendJson(res, 500, { ok: false, error: '无法读取机器人状态' })
    }
  }

  const resolve = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST')
      sendJson(res, 405, { ok: false, error: '仅支持 POST' })
      return
    }
    if (!sameOrigin(req, allowedHostNames)) {
      sendJson(res, 403, { ok: false, error: '跨站请求被拒绝' })
      return
    }
    const remoteKey = req.socket?.remoteAddress ?? 'unknown'
    if (!limiter.allow(remoteKey)) {
      sendJson(res, 429, { ok: false, error: '请求过于频繁' })
      return
    }
    let body: unknown
    try {
      body = await readJson(req)
    } catch (err) {
      // Body problems are client errors (400), never confused with upstream
      // failures; the message is redacted before it is logged or returned.
      const safe = safeErrorMessage(err instanceof Error ? err.message : String(err), deps.redact)
      deps.logger.warn(`dsh-telegram-channel: settings resolve body rejected: ${safe}`)
      sendJson(res, 400, { ok: false, error: safe })
      return
    }
    const query = typeof (body as { query?: unknown })?.query === 'string'
      ? ((body as { query: string }).query).trim()
      : ''
    if (query.length === 0) {
      sendJson(res, 400, { ok: false, error: '请提供 @username 或数字 id' })
      return
    }
    if (query.length > 64) {
      sendJson(res, 400, { ok: false, error: '查询内容过长' })
      return
    }
    try {
      const person = await deps.resolve(query)
      sendJson(res, 200, { ok: true, user: person })
    } catch (err) {
      // M11: an upstream Telegram failure is a 502 with a redacted message,
      // never a 200 echoing the raw error.
      const safe = safeErrorMessage(err instanceof Error ? err.message : String(err), deps.redact)
      deps.logger.warn(`dsh-telegram-channel: settings resolve failed: ${safe}`)
      sendJson(res, 502, { ok: false, error: safe })
    }
  }

  return { info, resolve }
}