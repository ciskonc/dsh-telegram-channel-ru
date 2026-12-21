import assert from 'node:assert/strict'
import test from 'node:test'
import {
  auditGlobalResult,
  enqueueGlobalSave,
  formatGlobalSelection,
  GlobalDefaultError,
  GLOBAL_SAVE_TIMEOUT_MS,
  markWriteInProgress,
  readGlobalDefaultAndCatalog,
  saveGlobalDefault,
} from '../src/global-default.ts'
import { GlobalModelBoard } from '../src/global-model.ts'
import { ModelSelectionError } from '../src/models.ts'
import type { InlineKeyboardMarkup, TelegramClientLike, TelegramCallbackQuery, TelegramMessage } from '../src/client.ts'
import type { Context } from '@deepseek-ai/cordis'

// model-global.test.ts —— /model_global 部署全局默认（方案 v3 §4.8/§6.3）+ 审查护栏 N2/N3。
//
// Part 1：global-default 纯单元（读取/能力预检/漂移/已是当前/校验/保存/回读/审计）。
// Part 2：N2（超时下沉、槽位释放、校验挂起不堵死后续）与 N3（超时后冻结、迟到 settle 解冻、timeout-late 审计）。
// Part 3：GlobalModelBoard 集成（allowAllUsers 拒绝、正常确认保存、TTL 过期、inflight 防重入）。

function catalogDefault() {
  return {
    default: { provider: 'g', model: 'gm' },
    routableProviders: ['g'],
    groups: [{ id: 'g', name: 'G', models: [{ id: 'gm', name: 'GM' }, { id: 'g2', name: 'G2', reasoning: { efforts: [{ id: 'high', name: 'High' }] } }] }],
    failures: [],
  }
}

function gdFixture(opts: {
  current?: { provider: string; model: string; reasoningEffort?: string }
  inCatalog?: boolean
  callConfigThrows?: boolean
  saveThrows?: boolean
  readback?: { provider: string; model: string; reasoningEffort?: string }
  noConfigEditor?: boolean
  noAgentDefault?: boolean
  catalog?: unknown
} = {}) {
  const calls = { saveSelection: 0, edit: 0 }
  let currentGlobal = opts.current ?? { provider: 'g', model: 'gm' }
  const services: Record<string, unknown> = {
    agentDefaultModel: {
      currentSelection: async () => currentGlobal,
      saveSelection: async (sel: Record<string, unknown>) => {
        calls.saveSelection += 1
        if (opts.saveThrows) throw new Error('save boom')
        currentGlobal = opts.readback ?? { ...(sel as { provider: string; model: string }) }
      },
    },
    llm: {
      isModelInCatalog: async () => opts.inCatalog ?? true,
      resolveCallConfig: async (c: Record<string, unknown>) => {
        if (opts.callConfigThrows) throw new Error('does not support reasoning effort')
        return { ...c }
      },
    },
    modelController: { catalog: async () => opts.catalog ?? catalogDefault() },
    configEditor: { edit: async () => { calls.edit += 1 } },
  }
  if (opts.noConfigEditor) delete services['configEditor']
  if (opts.noAgentDefault) delete services['agentDefaultModel']
  return { ctx: { get: (n: string) => services[n] } as Context, calls, setCurrent: (v: { provider: string; model: string }) => { currentGlobal = v } }
}

// ── Part 1：读取与能力预检 ───────────────────────────────────────────────────

test('readGlobalDefaultAndCatalog returns snapshot with current/options/routable', async () => {
  const f = gdFixture({ current: { provider: 'g', model: 'gm' } })
  const snap = await readGlobalDefaultAndCatalog(f.ctx)
  assert.deepEqual(snap.current, { provider: 'g', model: 'gm' })
  assert.equal(snap.routable, true)
  assert.equal(snap.options.length, 2)
  assert.equal(snap.currentAvailable, true)
  assert.ok(snap.readAt > 0)
})

test('readGlobalDefaultAndCatalog: missing agentDefaultModel/llm → global-unsupported', async () => {
  const noAd = gdFixture({ noAgentDefault: true })
  await assert.rejects(
    () => readGlobalDefaultAndCatalog(noAd.ctx),
    (e: unknown) => e instanceof GlobalDefaultError && e.code === 'model/global-unsupported',
  )
})

test('readGlobalDefaultAndCatalog: missing configEditor → global-no-persist', async () => {
  const f = gdFixture({ noConfigEditor: true })
  await assert.rejects(
    () => readGlobalDefaultAndCatalog(f.ctx),
    (e: unknown) => e instanceof GlobalDefaultError && e.code === 'model/global-no-persist',
  )
})

// ── Part 1：保存流程（漂移/已是当前/校验/保存/回读）──────────────────────────

test('saveGlobalDefault drifts when live default changed → no write', async () => {
  const f = gdFixture({ current: { provider: 'g', model: 'gm' } })
  f.setCurrent({ provider: 'other', model: 'x' })
  await assert.rejects(
    () => saveGlobalDefault(f.ctx, { provider: 'g', model: 'g2' }, { provider: 'g', model: 'gm' }),
    (e: unknown) => e instanceof GlobalDefaultError && e.code === 'model/global-drift',
  )
  assert.equal(f.calls.saveSelection, 0)
})

test('saveGlobalDefault already-current → no write', async () => {
  const f = gdFixture({ current: { provider: 'g', model: 'gm' } })
  await assert.rejects(
    () => saveGlobalDefault(f.ctx, { provider: 'g', model: 'gm' }, { provider: 'g', model: 'gm' }),
    (e: unknown) => e instanceof GlobalDefaultError && e.code === 'model/global-already',
  )
  assert.equal(f.calls.saveSelection, 0)
})

test('saveGlobalDefault validation failure (not in catalog) → no write', async () => {
  const f = gdFixture({ inCatalog: false })
  // expectedCurrent == 实时默认（gm）→ 通过漂移检查；target=g2（≠默认）→ 通过 already 检查；
  // isModelInCatalog=false → 校验失败（session/model-unavailable），零写。
  await assert.rejects(
    () => saveGlobalDefault(f.ctx, { provider: 'g', model: 'g2' }, { provider: 'g', model: 'gm' }),
    (e: unknown) => e instanceof GlobalDefaultError && e.code === 'session/model-unavailable',
  )
  assert.equal(f.calls.saveSelection, 0)
})

test('saveGlobalDefault success returns before/after/target', async () => {
  const f = gdFixture({ current: { provider: 'g', model: 'gm' } })
  const result = await saveGlobalDefault(f.ctx, { provider: 'g', model: 'g2' }, { provider: 'g', model: 'gm' })
  assert.deepEqual(result.before, { provider: 'g', model: 'gm' })
  assert.deepEqual(result.after, { provider: 'g', model: 'g2' })
  assert.deepEqual(result.target, { provider: 'g', model: 'g2' })
  assert.equal(f.calls.saveSelection, 1)
})

test('saveGlobalDefault save failure → global-save-failed', async () => {
  const f = gdFixture({ current: { provider: 'g', model: 'gm' }, saveThrows: true })
  await assert.rejects(
    () => saveGlobalDefault(f.ctx, { provider: 'g', model: 'g2' }, { provider: 'g', model: 'gm' }),
    (e: unknown) => e instanceof GlobalDefaultError && e.code === 'model/global-save-failed',
  )
})

test('saveGlobalDefault readback mismatch → global-not-confirmed', async () => {
  // saveSelection 成功但 currentSelection 回读仍返回旧值（宿主未真正落盘）。
  const f = gdFixture({ current: { provider: 'g', model: 'gm' }, readback: { provider: 'g', model: 'gm' } })
  await assert.rejects(
    () => saveGlobalDefault(f.ctx, { provider: 'g', model: 'g2' }, { provider: 'g', model: 'gm' }),
    (e: unknown) => e instanceof GlobalDefaultError && e.code === 'model/global-not-confirmed',
  )
})

// ── Part 1：审计与格式化 ─────────────────────────────────────────────────────

test('auditGlobalResult writes single-line JSON with whitelisted fields only', () => {
  const lines: Array<{ level: string; line: string }> = []
  const logger = { info: (m: string) => lines.push({ level: 'info', line: m }), warn: (m: string) => lines.push({ level: 'warn', line: m }) }
  auditGlobalResult(logger, {
    audit: 'model_global',
    at: '2026-12-22T00:00:00.000Z',
    tgUserId: 42,
    result: 'success',
    before: { provider: 'a', model: 'b' },
    after: { provider: 'c', model: 'd' },
    target: { provider: 'c', model: 'd' },
  })
  auditGlobalResult(logger, {
    audit: 'model_global',
    at: '2026-12-22T00:00:01.000Z',
    tgUserId: 42,
    result: 'timeout',
    errorCode: 'model/global-timeout',
    before: null,
    after: null,
    target: null,
  })
  assert.equal(lines.length, 2)
  assert.equal(lines[0]!.level, 'info', 'success uses info')
  assert.equal(lines[1]!.level, 'warn', 'non-success uses warn')
  const parsed = JSON.parse(lines[0]!.line.replace('dsh-telegram-channel: MODEL_GLOBAL_AUDIT ', ''))
  assert.deepEqual(Object.keys(parsed).sort(), ['after', 'at', 'audit', 'before', 'result', 'target', 'tgUserId'])
  // 无敏感字段。
  assert.ok(!lines[0]!.line.includes('token'))
  assert.ok(!lines[0]!.line.includes('apiKey'))
})

test('formatGlobalSelection shows effort or adapter-default', () => {
  assert.equal(formatGlobalSelection({ provider: 'p', model: 'm', reasoningEffort: 'high' }), 'p/m (high)')
  assert.equal(formatGlobalSelection({ provider: 'p', model: 'm' }), 'p/m（推理深度：适配器默认）')
})

// ── Part 2：N2 超时下沉、槽位释放（校验挂起不堵死后续）───────────────────────

test('N2: a task whose validation hangs times out and frees the slot for the next save', async () => {
  // 校验步永不 resolve（writeInFlight=false，未触碰保存）→ 超时 reject，但链槽位释放。
  const hang = (): Promise<never> => new Promise<never>(() => {})
  await assert.rejects(
    () => enqueueGlobalSave(hang, 40),
    (e: unknown) => e instanceof ModelSelectionError && e.code === 'model/global-timeout',
  )
  // 后续保存仍可成功（槽位未被堵死；未冻结，因为从未 markWriteInProgress）。
  const ok = await enqueueGlobalSave(async () => 'done', 40)
  assert.equal(ok, 'done')
})

// ── Part 2：N3 超时后冻结、迟到 settle 解冻、timeout-late ────────────────────

test('N3: a late-settling save freezes new saves until it settles, then thaws', async () => {
  let lateSettled = false
  const slowTask = async (): Promise<string> => {
    markWriteInProgress() // 模拟 saveSelection 已调用（可能已写入）
    await new Promise((resolve) => setTimeout(resolve, 120)) // 迟到 resolve
    return 'saved'
  }
  await assert.rejects(
    () => enqueueGlobalSave(slowTask, 40, { onLateSettle: () => { lateSettled = true } }),
    (e: unknown) => e instanceof ModelSelectionError && e.code === 'model/global-timeout',
  )
  // 冻结中：新的全局保存被明确拒绝（避免倒序覆盖）。
  await assert.rejects(
    () => enqueueGlobalSave(async () => 'x', 40),
    (e: unknown) => e instanceof ModelSelectionError && e.code === 'model/save-frozen',
  )
  // 等迟到 op settle（120ms > 40ms 超时）→ 解冻 + onLateSettle 触发。
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.ok(lateSettled, 'onLateSettle fired after the late op settled')
  // 解冻后：新保存成功。
  const ok = await enqueueGlobalSave(async () => 'done', 40)
  assert.equal(ok, 'done')
})

test('GLOBAL_SAVE_TIMEOUT_MS is 90s (documented default)', () => {
  assert.equal(GLOBAL_SAVE_TIMEOUT_MS, 90_000)
})

// ── Part 3：GlobalModelBoard 集成 ────────────────────────────────────────────

function boardFixture(opts: {
  allowAllUsers?: boolean
  inCatalog?: boolean
  current?: { provider: string; model: string; reasoningEffort?: string }
  nowSec?: () => number
  timeoutMs?: number
} = {}) {
  const sent: Array<{ chatId: number; text: string; keyboard?: InlineKeyboardMarkup }> = []
  const answered: Array<{ id: string; text?: string }> = []
  const auditLines: string[] = []
  const calls = { saveSelection: 0 }
  let currentGlobal = opts.current ?? { provider: 'g', model: 'gm' }
  const services: Record<string, unknown> = {
    agentDefaultModel: {
      currentSelection: async () => currentGlobal,
      saveSelection: async (sel: Record<string, unknown>) => {
        calls.saveSelection += 1
        currentGlobal = { ...(sel as { provider: string; model: string }) }
      },
    },
    llm: {
      isModelInCatalog: async () => opts.inCatalog ?? true,
      resolveCallConfig: async (c: Record<string, unknown>) => ({ ...c }),
    },
    modelController: { catalog: async () => catalogDefault() },
    configEditor: { edit: async () => {} },
  }
  const ctx = { get: (n: string) => services[n] } as Context
  const client = {
    sendMessage: async (chatId: number, text: string, _pm: unknown, keyboard?: InlineKeyboardMarkup) => {
      sent.push({ chatId, text, keyboard })
      return { message_id: sent.length, date: 0, chat: { id: chatId, type: 'private' }, text }
    },
    answerCallbackQuery: async (id: string, text?: string) => { answered.push({ id, text }); return true },
  } as unknown as TelegramClientLike
  const board = new GlobalModelBoard({
    client,
    ctx,
    allowAllUsers: opts.allowAllUsers ?? false,
    warn: (m) => auditLines.push(`WARN ${m}`),
    info: (m) => auditLines.push(`INFO ${m}`),
    redact: (v) => String(v),
    ...(opts.nowSec === undefined ? {} : { nowSec: opts.nowSec }),
    ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
  })
  return { board, sent, answered, auditLines, calls }
}

function message(text: string, userId = 1): TelegramMessage {
  return { message_id: 1, date: 0, chat: { id: 10, type: 'private' }, from: { id: userId }, text } as TelegramMessage
}

function callback(data: string, dateSec: number, msgId = 1): TelegramCallbackQuery {
  return {
    id: `cb-${msgId}`,
    from: { id: 1 },
    message: { message_id: 9, date: dateSec, chat: { id: 10, type: 'private' } },
    data,
  } as TelegramCallbackQuery
}

test('board: allowAllUsers=true refuses /model_global with zero host writes + refused-disabled audit', async () => {
  const f = boardFixture({ allowAllUsers: true })
  await f.board.handleCommand({ chatId: 10 }, message('/model_global'))
  assert.ok(f.sent.some((m) => m.text.includes('开放模式')), 'open-mode refusal sent')
  assert.equal(f.calls.saveSelection, 0, 'no global write in open mode')
  assert.ok(f.auditLines.some((l) => l.includes('refused-disabled')), 'refused-disabled audited')
})

test('board: full choosing → confirm → save flow writes global default and audits success', async () => {
  const f = boardFixture({ current: { provider: 'g', model: 'gm' }, nowSec: () => 1000 })
  const ref = { chatId: 10 }
  await f.board.handleCommand(ref, message('/model_global'))
  const listMsg = f.sent.at(-1)!
  assert.ok(listMsg.text.includes('当前全局默认模型'), 'picker shown')
  assert.ok(listMsg.keyboard?.inline_keyboard.flat()[0]?.callback_data!.startsWith('gmd:'), 'model button uses gmd:')
  // 点 g2（models[1]，非当前默认 gm）→ 单 effort → 直接进确认页。
  // （点 gm == 当前默认会走 GLOBAL_ALREADY 短路，不发确认页。）
  const g2Btn = listMsg.keyboard?.inline_keyboard.flat()
    .find((b) => b.callback_data?.startsWith('gmd:') && b.callback_data!.endsWith(':1'))!
  assert.ok(g2Btn, 'g2 button present')
  const now = 1_000
  await f.board.handleCallback(ref, callback(g2Btn.callback_data!, now), g2Btn.callback_data!)
  const confirmMsg = f.sent.at(-1)!
  assert.ok(confirmMsg.text.includes('即将修改部署的全局默认模型'), 'confirm page shown')
  const confirmBtns = confirmMsg.keyboard?.inline_keyboard.flat() ?? []
  const okBtn = confirmBtns.find((b) => b.callback_data?.startsWith('gok:'))!
  // 确认保存。
  await f.board.handleCallback(ref, callback(okBtn.callback_data!, now), okBtn.callback_data!)
  assert.equal(f.calls.saveSelection, 1, 'global default saved once')
  assert.ok(f.sent.some((m) => m.text.includes('已将部署全局默认模型设为')), 'success message sent')
  assert.ok(f.auditLines.some((l) => l.includes('"result":"success"')), 'success audited')
})

test('board: cancel (gx:0) deletes snapshot and writes nothing', async () => {
  const f = boardFixture({ current: { provider: 'g', model: 'gm' }, nowSec: () => 1000 })
  const ref = { chatId: 10 }
  await f.board.handleCommand(ref, message('/model_global'))
  // 点 g2（非当前默认）进确认页；点 gm（==当前默认）会走 already 短路。
  const g2Btn = f.sent.at(-1)!.keyboard?.inline_keyboard.flat()
    .find((b) => b.callback_data?.startsWith('gmd:') && b.callback_data!.endsWith(':1'))!
  const now = 1_000
  await f.board.handleCallback(ref, callback(g2Btn.callback_data!, now), g2Btn.callback_data!)
  const cancelBtn = f.sent.at(-1)!.keyboard?.inline_keyboard.flat().find((b) => b.callback_data?.startsWith('gx:'))!
  await f.board.handleCallback(ref, callback(cancelBtn.callback_data!, now), cancelBtn.callback_data!)
  assert.equal(f.calls.saveSelection, 0, 'cancel writes nothing')
  assert.ok(f.sent.some((m) => m.text.includes('已取消')), 'cancel message sent')
})

test('board: expired snapshot (TTL) is stale with zero host calls', async () => {
  const f = boardFixture({ current: { provider: 'g', model: 'gm' }, nowSec: () => 10_000 })
  const ref = { chatId: 10 }
  await f.board.handleCommand(ref, message('/model_global'))
  const firstBtn = f.sent.at(-1)!.keyboard?.inline_keyboard.flat()[0]!
  // cq.message.date = 1000（秒），nowSec=10000 → age=9000 > 600 → stale。
  await f.board.handleCallback(ref, callback(firstBtn.callback_data!, 1000), firstBtn.callback_data!)
  assert.ok(f.sent.some((m) => m.text.includes('选择列表已过期')), 'stale message sent')
  assert.equal(f.calls.saveSelection, 0, 'no host call on stale')
})

test('board: invalid payload on gok/gx is stale (fixed-payload semantics)', async () => {
  const f = boardFixture({ current: { provider: 'g', model: 'gm' }, nowSec: () => 1000 })
  const ref = { chatId: 10 }
  await f.board.handleCommand(ref, message('/model_global'))
  const firstBtn = f.sent.at(-1)!.keyboard?.inline_keyboard.flat()[0]!
  const now = 1_000
  await f.board.handleCallback(ref, callback(firstBtn.callback_data!, now), firstBtn.callback_data!)
  // gok 必须是 :1；发 :0 → stale，不保存。
  const token = firstBtn.callback_data!.slice('gmd:'.length).split(':')[0]!
  await f.board.handleCallback(ref, callback(`gok:${token}:0`, now), `gok:${token}:0`)
  assert.equal(f.calls.saveSelection, 0, 'gok:0 must not save')
  assert.ok(f.sent.some((m) => m.text.includes('选择列表已过期')), 'gok:0 stale')
})
