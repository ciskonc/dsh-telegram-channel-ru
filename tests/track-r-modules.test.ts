import assert from 'node:assert/strict'
import test from 'node:test'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { TelegramUpdate } from '../src/client.ts'
import {
  DeliveryLayer,
  redactToken,
  spoilerBlock,
  type DeliveryContext,
} from '../src/render.ts'
import { PollLoopRunner, type PollingDeps } from '../src/polling.ts'
import {
  applyBindingsData,
  isPersonFresh,
  PEOPLE_MAX,
  PEOPLE_TTL_MS,
  prunePeople,
  resolveBindingsPath,
  type BindingsState,
  type TopicsState,
} from '../src/bindings-store.ts'

// Track R 阶段 1：新模块（render/polling/bindings-store/host-api）的直接行为锁定。
// 现有 bridge.test.ts / bindings-store.test.ts 通过 TelegramBridge 公共 API 做黑盒
// characterization；本文件对迁出后的模块导出做白盒单元测试，补足直接缺口：
// redactToken 脱敏（安全）、spoilerBlock 截断、withRetry 退避、deliverHtml 降级、
// H2 毒丸 + offset 显式交接、bindings-store 的 legacy flat / H5 / offset 优先。

// ── render.ts：redactToken（硬约束 5：token 不得泄露）──────────────────────

test('redactToken：Error message 中的 token 全部替换为 ***', () => {
  const err = new Error('boom with 123:abc inside and 123:abc again')
  assert.equal(redactToken(err, '123:abc'), 'boom with *** inside and *** again')
})

test('redactToken：非 Error 走 String()；token 不存在时原样返回', () => {
  assert.equal(redactToken('plain 123:abc text', '123:abc'), 'plain *** text')
  assert.equal(redactToken('nothing here', 'secret'), 'nothing here')
  assert.equal(redactToken(42, 'secret'), '42')
})

// ── render.ts：spoilerBlock（B6 转义 + 截断）───────────────────────────────

test('spoilerBlock：title 与 body 统一转义，且只转义一次', () => {
  const html = spoilerBlock('we<ird>&"tool', 'body <b>text</b>')
  assert.ok(html.startsWith('<blockquote expandable>'))
  assert.ok(html.includes('we&lt;ird&gt;&amp;&quot;tool'), 'title 被转义')
  assert.ok(html.includes('body &lt;b&gt;text&lt;/b&gt;'), 'body 被转义')
  assert.ok(!html.includes('we<ird>'), '不得残留未转义 title')
})

test('spoilerBlock：超过 limit 截断并附「…（已截断）」', () => {
  const long = 'x'.repeat(50)
  const html = spoilerBlock('t', long, 10)
  assert.ok(html.includes('x'.repeat(10)), '保留 limit 长度前缀')
  assert.ok(html.includes('…（已截断）'), '附截断标记')
  assert.ok(!html.includes('x'.repeat(11)), '不超出 limit')
})

// ── render.ts：DeliveryLayer（withRetry / deliverHtml / deliverNotice / enqueueNotice）──

interface SentCall {
  chatId: number
  text: string
  parseMode?: string
}

/** 构造 DeliveryLayer 测试夹具：sendMessage 按调用序记录，sleep 记录参数不真等待。 */
function deliveryFixture(
  sendMessage: (chatId: number, text: string, parseMode?: string) => Promise<unknown>,
): { layer: DeliveryLayer; sent: SentCall[]; sleeps: number[] } {
  const sent: SentCall[] = []
  const sleeps: number[] = []
  const ctx: DeliveryContext = {
    client: {
      sendMessage: async (chatId: number, text: string, parseMode?: string) => {
        sent.push({ chatId, text, parseMode })
        await sendMessage(chatId, text, parseMode)
        return { message_id: sent.length, date: 0, chat: { id: chatId, type: 'private' }, text }
      },
      sendRichMessage: async (chatId: number, markdown: string) => ({ message_id: sent.length, date: 0, chat: { id: chatId, type: 'private' }, text: markdown }),
    },
    sleep: async (ms: number) => { sleeps.push(ms) },
    maxMessageLength: 4096,
    redact: (value) => redactToken(value, 'tok'),
    logger: { warn: () => {}, error: () => {} },
    // P2-1：DeliveryContext 自 Track R 阶段 3 起新增的渲染模式缝隙，夹具补全。
    modeFor: () => 'html',
    renderPrefs: new Map(),
    saveBindings: () => {},
    setRenderingMode: () => {},
  }
  return { layer: new DeliveryLayer(ctx), sent, sleeps }
}

test('withRetry：首次成功不 sleep；全部失败按 500/1000 退避后抛出', async () => {
  const ok = deliveryFixture(async () => ({ ok: true }))
  assert.deepEqual(await ok.layer.withRetry(async () => 'value'), 'value')
  assert.equal(ok.sleeps.length, 0, '成功路径不 sleep')

  let calls = 0
  const fail = deliveryFixture(async () => {
    calls += 1
    throw new Error('nope tok')
  })
  await assert.rejects(() => fail.layer.withRetry(async () => {
    calls += 1
    throw new Error('nope tok')
  }), /nope/)
  assert.deepEqual(fail.sleeps, [500, 1000], '3 次尝试间退避 500ms、1000ms')
})

test('deliverHtml：HTML 发送失败时降级为去标签纯文本，不丢内容', async () => {
  const { layer, sent } = deliveryFixture(async (chatId, text, parseMode) => {
    if (parseMode === 'HTML') throw new Error('html rejected tok')
    return { ok: true }
  })
  await layer.deliverHtml(7, 'hello <b>world</b>')
  const htmlCalls = sent.filter((s) => s.parseMode === 'HTML')
  const plainCalls = sent.filter((s) => s.parseMode === undefined)
  assert.ok(htmlCalls.length >= 1, '先尝试 HTML')
  assert.ok(plainCalls.length >= 1, '失败后降级纯文本')
  assert.ok(plainCalls.every((s) => !s.text.includes('<b>')), '降级文本去标签')
  assert.ok(plainCalls.some((s) => s.text.includes('hello') && s.text.includes('world')), '内容不丢')
})

test('deliverNotice：保留 > 引用前缀；发送失败不抛出', async () => {
  const ok = deliveryFixture(async () => ({ ok: true }))
  await ok.layer.deliverNotice(3, '> quoted body')
  assert.equal(ok.sent[0]?.text, '> quoted body')

  const fail = deliveryFixture(async () => { throw new Error('dead tok') })
  await fail.layer.deliverNotice(3, 'plain') // 不应抛出
})

test('enqueueNotice：同一 chat 的通知按入队顺序串行送达', async () => {
  const order: string[] = []
  const ctx: DeliveryContext = {
    client: {
      sendMessage: async (chatId: number, text: string) => {
        order.push(`start:${text}`)
        await new Promise((resolve) => setTimeout(resolve, text === 'slow' ? 30 : 5))
        order.push(`end:${text}`)
        return { message_id: 1, date: 0, chat: { id: chatId, type: 'private' }, text }
      },
      sendRichMessage: async (chatId: number, markdown: string) => ({ message_id: 1, date: 0, chat: { id: chatId, type: 'private' }, text: markdown }),
    },
    sleep: async () => {},
    maxMessageLength: 4096,
    redact: (value) => redactToken(value, 'tok'),
    logger: { warn: () => {}, error: () => {} },
    // P2-1：DeliveryContext 自 Track R 阶段 3 起新增的渲染模式缝隙，夹具补全。
    modeFor: () => 'html',
    renderPrefs: new Map(),
    saveBindings: () => {},
    setRenderingMode: () => {},
  }
  const layer = new DeliveryLayer(ctx)
  await Promise.all([layer.enqueueNotice(9, 'slow'), layer.enqueueNotice(9, 'fast')])
  assert.deepEqual(order, ['start:slow', 'end:slow', 'start:fast', 'end:fast'], '串行而非并发')
})

// ── polling.ts：PollLoopRunner（H2 毒丸 / offset 交接 / 退避 / shouldRun）──

function update(id: number): TelegramUpdate {
  return { update_id: id, message: { message_id: id, date: 0, chat: { id: 1, type: 'private' }, text: `u${id}` } }
}

interface PollFixture {
  runner: PollLoopRunner
  offsets: number[]
  poisons: Array<{ id: number; err: unknown }>
  errors: unknown[]
  sleeps: number[]
  getUpdatesCalls: Array<number | undefined>
  processed: number[]
}

function pollFixture(options: {
  updates: TelegramUpdate[][] | ((call: number) => TelegramUpdate[])
  processUpdate?: (update: TelegramUpdate) => Promise<void>
  initialOffset?: number
}): PollFixture {
  const offsets: number[] = []
  const poisons: Array<{ id: number; err: unknown }> = []
  const errors: unknown[] = []
  const sleeps: number[] = []
  const getUpdatesCalls: Array<number | undefined> = []
  const processed: number[] = []
  let running = true
  let call = 0
  const deps: PollingDeps = {
    client: {
      getUpdates: async (offset?: number) => {
        call += 1
        getUpdatesCalls.push(offset)
        if (typeof options.updates === 'function') return options.updates(call)
        const batch = options.updates[call - 1] ?? []
        if (call >= options.updates.length) running = false
        return batch
      },
    },
    getOffset: () => offsets.length === 0 ? options.initialOffset : offsets.at(-1),
    setOffset: (offset) => { offsets.push(offset) },
    shouldRun: () => running,
    processUpdate: options.processUpdate ?? (async (u) => { processed.push(u.update_id) }),
    onPoison: (err, u) => { poisons.push({ id: u.update_id, err }) },
    onError: (err) => { errors.push(err) },
    sleep: async (ms) => { sleeps.push(ms) },
  }
  return { runner: new PollLoopRunner(deps), offsets, poisons, errors, sleeps, getUpdatesCalls, processed }
}

test('pollLoop：H2 毒丸——单条 update 失败记日志、offset 仍推进、后续继续处理', async () => {
  const f = pollFixture({
    updates: [[update(10), update(11)], []],
    initialOffset: 9,
    processUpdate: async (u) => {
      if (u.update_id === 10) throw new Error('poisoned tok')
      f.processed.push(u.update_id)
    },
  })
  await f.runner.run()
  assert.equal(f.poisons.length, 1, '毒丸 update 触发 onPoison')
  assert.equal(f.poisons[0]?.id, 10)
  assert.deepEqual(f.processed, [11], '毒丸之后的 update 仍被处理')
  assert.deepEqual(f.offsets, [11, 12], 'offset 逐条推进，毒丸不阻断')
  assert.equal(f.getUpdatesCalls[0], 9, '首轮用初始 offset')
})

test('pollLoop：外层 getUpdates 失败经 onError 记日志并按 1s/2s 退避', async () => {
  let call = 0
  let running = true
  const errors: unknown[] = []
  const sleeps: number[] = []
  const deps: PollingDeps = {
    client: {
      getUpdates: async () => {
        call += 1
        if (call === 1) throw new Error('network tok')
        if (call === 2) throw new Error('network again')
        running = false
        return []
      },
    },
    getOffset: () => undefined,
    setOffset: () => {},
    shouldRun: () => running,
    processUpdate: async () => {},
    onPoison: () => {},
    onError: (err) => { errors.push(err) },
    sleep: async (ms) => { sleeps.push(ms) },
  }
  await new PollLoopRunner(deps).run()
  assert.equal(errors.length, 2, '两次外层错误都记日志')
  assert.deepEqual(sleeps, [1000, 2000], '退避 1s、2s')
})

test('pollLoop：shouldRun() 翻 false 后循环退出；空 updates 不推进 offset', async () => {
  const f = pollFixture({ updates: [[], []] })
  await f.runner.run()
  assert.equal(f.offsets.length, 0, '无 update 时不写 offset')
  assert.equal(f.poisons.length, 0)
})

// ── bindings-store.ts：路径 / people / 数据应用 ────────────────────────────

test('resolveBindingsPath：DSH_TELEGRAM_BINDINGS_FILE 覆盖；否则 DSH_HOME 下默认名', () => {
  const savedFile = process.env.DSH_TELEGRAM_BINDINGS_FILE
  const savedHome = process.env.DSH_HOME
  try {
    process.env.DSH_TELEGRAM_BINDINGS_FILE = '/tmp/custom-bindings.json'
    assert.equal(resolveBindingsPath(), '/tmp/custom-bindings.json')

    delete process.env.DSH_TELEGRAM_BINDINGS_FILE
    process.env.DSH_HOME = '/tmp/fake-home'
    assert.equal(resolveBindingsPath(), join('/tmp/fake-home', 'telegram-channel-bindings.json'))

    delete process.env.DSH_HOME
    const fallback = resolveBindingsPath()
    assert.equal(fallback, join(homedir(), '.dsh', 'telegram-channel-bindings.json'))
  } finally {
    if (savedFile === undefined) delete process.env.DSH_TELEGRAM_BINDINGS_FILE
    else process.env.DSH_TELEGRAM_BINDINGS_FILE = savedFile
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
  }
})

test('isPersonFresh：at 在 TTL 内为新鲜；过期或 at 非有限按过期处理', () => {
  const now = Date.now()
  assert.equal(isPersonFresh({ id: 1, at: now }), true)
  assert.equal(isPersonFresh({ id: 2, at: now - PEOPLE_TTL_MS - 1 }), false)
  assert.equal(isPersonFresh({ id: 3, at: Number.NaN }), false)
})

test('prunePeople：过期项删除；超 PEOPLE_MAX 按 at 最旧淘汰', () => {
  const now = Date.now()
  const people = new Map<number, { id: number; at: number }>()
  people.set(1, { id: 1, at: now - PEOPLE_TTL_MS - 1 }) // 过期
  for (let i = 0; i < PEOPLE_MAX + 5; i += 1) people.set(100 + i, { id: 100 + i, at: now - i })
  const state = makeState({ people })
  prunePeople(state)
  // id=100 at 最新（now），id=304 at 最旧（now-204）；excess=5 淘汰最旧 5 个（304..300）。
  assert.equal(state.people.has(1), false, '过期项被删')
  assert.equal(state.people.size, PEOPLE_MAX, '裁剪到上限')
  assert.equal(state.people.has(304), false, 'at 最旧者被淘汰')
  assert.equal(state.people.has(300), false, '淘汰边界：第 5 旧被淘汰')
  assert.equal(state.people.has(299), true, '保留边界：第 6 新保留')
  assert.equal(state.people.has(100), true, '最新者保留')
})

function makeState(overrides: Partial<BindingsState> = {}): BindingsState {
  let offset: number | undefined
  let topics: TopicsState | undefined
  return {
    bindings: new Map(),
    renderPrefs: new Map(),
    reasoningPrefs: new Map(),
    historyToolPrefs: new Map(),
    notifyPrefs: new Map(),
    notifyScope: new Map(),
    knownChats: new Set(),
    people: new Map(),
    getOffset: () => offset,
    setOffset: (v) => { offset = v },
    getTopics: () => topics,
    setTopics: (v) => { topics = v },
    ...overrides,
  }
}

const noopLog = { info: () => {}, warn: () => {}, redact: (v: unknown) => String(v) }

test('applyBindingsData：legacy 平铺绑定 + H5 非正 chatId 跳过 + 裸键归一化为 convKey', () => {
  const state = makeState()
  applyBindingsData({
    // legacy：顶层直接是 chatId → binding（无 bindings 包裹）
    '10': { sessionId: 's-10', label: 'A' },
    '-5': { sessionId: 's-bad' }, // H5：非正 chatId 跳过
    '0': { sessionId: 's-zero' }, // H5：0 跳过
  }, state, noopLog)
  assert.equal(state.bindings.size, 1, '仅保留合法绑定')
  // 阶段 2 键归一化：旧裸数字键 "10" 加载后写为 convKey "10:0"（主线程槽位），
  // 与开启话题模式后的新键格式一致；Binding 无 threadId（主线程）。
  assert.deepEqual(state.bindings.get('10:0'), { chatId: 10, sessionId: 's-10', label: 'A' })
  assert.equal(state.bindings.has('10'), false, '旧裸键不再保留')
})

test('applyBindingsData：构造 offset 优先于文件 offset；文件 offset 仅在构造未提供时生效', () => {
  const withCtor = makeState()
  withCtor.setOffset(500)
  applyBindingsData({ offset: 100 }, withCtor, noopLog)
  assert.equal(withCtor.getOffset(), 500, '构造 offset 胜出')

  const fromFile = makeState()
  applyBindingsData({ offset: 100 }, fromFile, noopLog)
  assert.equal(fromFile.getOffset(), 100, '构造未提供时用文件 offset')

  const invalid = makeState()
  applyBindingsData({ offset: -3 }, invalid, noopLog)
  assert.equal(invalid.getOffset(), undefined, '非正文件 offset 忽略')
})

test('applyBindingsData：偏好/范围/knownChats/people 按合法值填充', () => {
  const state = makeState()
  const now = Date.now()
  applyBindingsData({
    bindings: { '20': { sessionId: 's-20' } },
    renderPrefs: { '20': 'rich', '21': 'bogus' },
    reasoningPrefs: { '20': 'off' },
    historyTools: { '20': 'on' },
    notifyPrefs: { '20': 'errors', '21': 'nope' },
    notifyScope: { '20': 'every' },
    knownChats: [20, -1],
    people: { '30': { id: 30, at: now, name: 'Ann' }, '31': { id: 31, at: now - PEOPLE_TTL_MS - 1 } },
  }, state, noopLog)
  assert.equal(state.renderPrefs.get('20'), 'rich')
  assert.equal(state.renderPrefs.has('21'), false, '非法 render 模式跳过')
  assert.equal(state.reasoningPrefs.get('20'), false)
  assert.equal(state.historyToolPrefs.get('20'), true)
  assert.equal(state.notifyPrefs.get('20'), 'errors')
  assert.equal(state.notifyScope.get('20'), 'every')
  assert.deepEqual([...state.knownChats], [20], '非正 knownChat 跳过')
  assert.equal(state.people.has(30), true)
  assert.equal(state.people.has(31), false, '过期联系人不加载')
})