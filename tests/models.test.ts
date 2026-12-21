import assert from 'node:assert/strict'
import test from 'node:test'
import {
  describeModelError,
  describeSessionResolveError,
  formatModel,
  hasSessionOnlyHost,
  loadSessionModels,
  ModelSelectionError,
  normalizeSelection,
  resolveModelSessionAgent,
  sameSelection,
  selectSessionModel,
} from '../src/models.ts'

// models.ts —— DSH 0.3 仅会话路径（方案 v3 §4.4/§6.1）。
// 核心契约：
// - loadSessionModels 经 modelController.catalog() 读目录；current = agent.model.current() ?? catalog.default；
// - selectSessionModel 仅会话写：resolveAgent → llm 校验 → agent.model.select（裸 normalized 返回）；
// - **零全局副作用**：agentDefaultModel.saveSelection / configEditor.edit / sessionController.selectModel 均 0 次。
// 旧 apiProxy.sessions.models/selectModel 与 sessionController.modelCatalog/selectModel 路径已移除（L 态拒绝）。

/** 一个 S 态宿主 fixture：modelController.catalog + llm 校验 + resolveAgent + agent.model + 全局服务（计数）。 */
function sFixture(opts: {
  current?: { provider: string; model: string; reasoningEffort?: string }
  catalog?: unknown
  inCatalog?: boolean
  callConfigThrows?: boolean
  resolveError?: { code: string; message?: string }
  noAgentModel?: boolean
  selectThrows?: boolean
} = {}) {
  const calls = { selectModel: 0, saveSelection: 0, configEdit: 0, resolveAgent: 0 }
  const agent: Record<string, unknown> = {
    session: { seq: 1 },
    selected: undefined as unknown,
  }
  if (!opts.noAgentModel) {
    agent['model'] = {
      current: () => opts.current ?? { provider: 'p', model: 'm' },
      select: (sel: unknown) => {
        if (opts.selectThrows) throw new Error('session not writable')
        agent['selected'] = sel
        ;(agent['session'] as { seq: number }).seq += 1
      },
    }
  }
  const services: Record<string, unknown> = {
    sessionController: {
      resolveAgent: async () => {
        calls.resolveAgent += 1
        if (opts.resolveError) return { error: opts.resolveError }
        return { agent }
      },
      // 旧官方会话选择——存在但绝不应被插件调用（计数断言 0）。
      selectModel: async () => { calls.selectModel += 1; return { selected: {} } },
    },
    modelController: { catalog: async () => opts.catalog ?? defaultCatalog() },
    llm: {
      isModelInCatalog: async () => opts.inCatalog ?? true,
      resolveCallConfig: async (c: Record<string, unknown>) => {
        if (opts.callConfigThrows) throw new Error('does not support reasoning effort')
        return { ...c }
      },
    },
    agentDefaultModel: {
      currentSelection: async () => ({ provider: 'g', model: 'gm' }),
      saveSelection: async () => { calls.saveSelection += 1 },
    },
    configEditor: { edit: async () => { calls.configEdit += 1 } },
  }
  const ctx = { get: (name: string) => services[name] } as never
  return { ctx, agent, calls, services }
}

function defaultCatalog() {
  return {
    default: { provider: 'p', model: 'm' },
    routableProviders: ['p'],
    groups: [{
      id: 'p',
      name: 'P',
      models: [
        { id: 'm', name: 'M', reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' } },
        { id: 'm2', name: 'M2' },
      ],
    }],
    failures: [],
  }
}

// ── 纯函数 ───────────────────────────────────────────────────────────────────

test('normalizeSelection trims and omits empty effort', () => {
  assert.deepEqual(normalizeSelection({ provider: ' p ', model: ' m ', reasoningEffort: ' high ' }), { provider: 'p', model: 'm', reasoningEffort: 'high' })
  assert.deepEqual(normalizeSelection({ provider: 'p', model: 'm', reasoningEffort: '' }), { provider: 'p', model: 'm' })
  assert.deepEqual(normalizeSelection({ provider: 'p', model: 'm', reasoningEffort: undefined }), { provider: 'p', model: 'm' })
  assert.deepEqual(normalizeSelection({ provider: 'p', model: 'm' }), { provider: 'p', model: 'm' })
})

test('sameSelection treats undefined effort as empty', () => {
  assert.ok(sameSelection({ provider: 'p', model: 'm' }, { provider: 'p', model: 'm', reasoningEffort: '' }))
  assert.ok(sameSelection({ provider: 'p', model: 'm', reasoningEffort: 'high' }, { provider: 'p', model: 'm', reasoningEffort: 'high' }))
  assert.ok(!sameSelection({ provider: 'p', model: 'm' }, { provider: 'p', model: 'm', reasoningEffort: 'high' }))
  assert.ok(!sameSelection({ provider: 'p', model: 'm' }, { provider: 'q', model: 'm' }))
})

test('formatModel appends the effort only when present', () => {
  assert.equal(formatModel({ provider: 'p', model: 'm' }), 'p/m')
  assert.equal(formatModel({ provider: 'p', model: 'm', reasoningEffort: 'high' }), 'p/m (high)')
})

// ── S 态门禁 ─────────────────────────────────────────────────────────────────

test('hasSessionOnlyHost: true only when resolveAgent is a function', () => {
  assert.equal(hasSessionOnlyHost(sFixture().ctx), true)
  assert.equal(hasSessionOnlyHost({ get: () => undefined } as never), false)
  assert.equal(hasSessionOnlyHost({ get: (n: string) => (n === 'sessionController' ? { prompt: async () => {} } : undefined) } as never), false)
})

// ── loadSessionModels（modelController.catalog）──────────────────────────────

test('loadSessionModels reads catalog and prefers agent.model.current()', async () => {
  const f = sFixture({ current: { provider: 'p', model: 'm2' } })
  const snap = await loadSessionModels(f.ctx, 's', f.agent)
  assert.equal(snap.source, 'modelController.catalog')
  assert.deepEqual(snap.current, { provider: 'p', model: 'm2' })
  assert.equal(snap.routable, true)
  assert.equal(snap.options.length, 2)
  assert.equal(snap.options[0]!.defaultEffort, 'high')
  assert.deepEqual(snap.options[0]!.efforts, [{ id: 'high', name: 'High' }])
  assert.equal(snap.currentAvailable, true)
})

test('loadSessionModels falls back to catalog.default when no agent', async () => {
  const f = sFixture()
  const snap = await loadSessionModels(f.ctx, 's')
  assert.deepEqual(snap.current, { provider: 'p', model: 'm' })
})

test('loadSessionModels flags currentAvailable=false and surfaces failures', async () => {
  const f = sFixture({
    current: { provider: 'gone', model: 'x' },
    catalog: {
      default: { provider: 'gone', model: 'x' },
      routableProviders: ['p'],
      groups: [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M' }] }],
      failures: [{ id: 'q', name: 'Q', message: 'creds missing' }],
    },
  })
  const snap = await loadSessionModels(f.ctx, 's', f.agent)
  assert.equal(snap.currentAvailable, false)
  assert.equal(snap.failures.length, 1)
  assert.equal(snap.failures[0]!.id, 'q')
})

test('loadSessionModels throws model/unavailable when modelController missing', async () => {
  await assert.rejects(
    () => loadSessionModels({ get: () => undefined } as never, 's'),
    (err: unknown) => err instanceof ModelSelectionError && err.code === 'model/unavailable',
  )
})

// ── selectSessionModel（仅会话写，裸返回 + 零全局副作用）─────────────────────

test('P2-3: empty selection is rejected before resolveAgent (zero cold-session resume)', async () => {
  const f = sFixture()
  await assert.rejects(
    () => selectSessionModel(f.ctx, 's', { provider: '', model: '' }),
    (e: unknown) => e instanceof ModelSelectionError && e.code === 'session/model-unavailable',
  )
  // 空选择必须在 resolveAgent 之前被拒——冷会话不会因此被 resume 产生 marker（P2-3）。
  assert.equal(f.calls.resolveAgent, 0, 'empty selection must not trigger resolveAgent')
  assert.equal(f.calls.selectModel, 0, 'and never the legacy host selection')
  // 对照：非空选择会调用 resolveAgent（区分度）。
  const g = sFixture()
  await selectSessionModel(g.ctx, 's', { provider: 'p', model: 'm' })
  assert.ok(g.calls.resolveAgent >= 1, 'non-empty selection resolves the agent')
})

test('selectSessionModel returns bare normalized and writes only via agent.model.select', async () => {
  const f = sFixture()
  const result = await selectSessionModel(f.ctx, 's', { provider: 'p', model: 'm', reasoningEffort: 'high' })
  assert.deepEqual(result, { provider: 'p', model: 'm', reasoningEffort: 'high' })
  assert.equal(result && typeof result === 'object' && 'selected' in result ? 1 : 0, 0, 'not {selected}')
  assert.deepEqual((f.agent as { selected: unknown }).selected, { provider: 'p', model: 'm', reasoningEffort: 'high' })
  // 零全局/旧路径副作用。
  assert.equal(f.calls.selectModel, 0, 'sessionController.selectModel must not be called')
  assert.equal(f.calls.saveSelection, 0, 'agentDefaultModel.saveSelection must not be called')
  assert.equal(f.calls.configEdit, 0, 'configEditor.edit must not be called')
})

test('selectSessionModel omits reasoningEffort key when empty', async () => {
  const f = sFixture()
  await selectSessionModel(f.ctx, 's', { provider: 'p', model: 'm', reasoningEffort: '' })
  const sel = (f.agent as { selected: Record<string, unknown> }).selected
  assert.ok(!('reasoningEffort' in sel), 'empty effort must be omitted from the write')
})

test('selectSessionModel reports changed=true when seq advances', async () => {
  const f = sFixture()
  let outcome: { changed: boolean } | undefined
  await selectSessionModel(f.ctx, 's', { provider: 'p', model: 'm' }, { onOutcome: (o) => { outcome = o } })
  assert.deepEqual(outcome, { changed: true })
})

test('selectSessionModel reports changed=false on same-value no-op (seq unchanged)', async () => {
  const f = sFixture({ current: { provider: 'p', model: 'm' } })
  // select 是真实 no-op（同值）：mock 的 select 仍 +1 seq，故用自定义 agent 模拟 no-op。
  const agent = { session: { seq: 5 }, model: { current: () => ({ provider: 'p', model: 'm' }), select: () => {} } }
  const ctx = {
    get: (n: string) => (n === 'sessionController'
      ? { resolveAgent: async () => ({ agent }) }
      : n === 'llm'
        ? { isModelInCatalog: async () => true, resolveCallConfig: async (c: unknown) => c }
        : undefined),
  } as never
  let outcome: { changed: boolean } | undefined
  const result = await selectSessionModel(ctx, 's', { provider: 'p', model: 'm' }, { onOutcome: (o) => { outcome = o } })
  assert.deepEqual(result, { provider: 'p', model: 'm' })
  assert.deepEqual(outcome, { changed: false })
})

test('selectSessionModel onOutcome throwing does not break the switch', async () => {
  const f = sFixture()
  const result = await selectSessionModel(f.ctx, 's', { provider: 'p', model: 'm' }, {
    onOutcome: () => { throw new Error('listener boom') },
  })
  assert.deepEqual(result, { provider: 'p', model: 'm' })
})

test('selectSessionModel maps resolveAgent errors and never writes', async () => {
  for (const [code, expected] of [
    ['session/not-found', 'session/not-found'],
    ['session/writer-held', 'session/writer-held'],
    ['session/agent-busy', 'session/agent-busy'],
  ] as const) {
    const f = sFixture({ resolveError: { code } })
    await assert.rejects(
      () => selectSessionModel(f.ctx, 's', { provider: 'p', model: 'm' }),
      (err: unknown) => err instanceof ModelSelectionError && err.code === expected,
    )
    assert.equal(f.calls.selectModel, 0)
    assert.equal(f.calls.saveSelection, 0)
  }
})

test('selectSessionModel maps not-in-catalog to session/model-unavailable', async () => {
  const f = sFixture({ inCatalog: false })
  await assert.rejects(
    () => selectSessionModel(f.ctx, 's', { provider: 'p', model: 'm' }),
    (err: unknown) => err instanceof ModelSelectionError && err.code === 'session/model-unavailable',
  )
  assert.equal((f.agent as { selected: unknown }).selected, undefined)
})

test('selectSessionModel maps resolveCallConfig failure (unsupported effort) to session/model-unavailable', async () => {
  const f = sFixture({ callConfigThrows: true })
  await assert.rejects(
    () => selectSessionModel(f.ctx, 's', { provider: 'p', model: 'm', reasoningEffort: 'max' }),
    (err: unknown) => err instanceof ModelSelectionError && err.code === 'session/model-unavailable'
      && /reasoning effort/.test(err.message),
  )
})

test('selectSessionModel maps missing agent.model to model/session-only-unsupported', async () => {
  const f = sFixture({ noAgentModel: true })
  await assert.rejects(
    () => selectSessionModel(f.ctx, 's', { provider: 'p', model: 'm' }),
    (err: unknown) => err instanceof ModelSelectionError && err.code === 'model/session-only-unsupported',
  )
})

test('selectSessionModel maps missing llm to model/session-only-unsupported (no legacy fallback)', async () => {
  // 仅 sessionController.resolveAgent，无 llm → 拒绝（不回退旧 selectModel）。
  const agent = { session: { seq: 0 }, model: { current: () => ({}), select: () => {} } }
  const ctx = { get: (n: string) => (n === 'sessionController' ? { resolveAgent: async () => ({ agent }), selectModel: async () => ({ selected: {} }) } : undefined) } as never
  let selectModelCalled = 0
  await assert.rejects(
    () => selectSessionModel(ctx, 's', { provider: 'p', model: 'm' }),
    (err: unknown) => err instanceof ModelSelectionError && err.code === 'model/session-only-unsupported',
  )
  assert.equal(selectModelCalled, 0)
})

test('selectSessionModel maps agent.model.select throw to model/append-failed', async () => {
  const f = sFixture({ selectThrows: true })
  await assert.rejects(
    () => selectSessionModel(f.ctx, 's', { provider: 'p', model: 'm' }),
    (err: unknown) => err instanceof ModelSelectionError && err.code === 'model/append-failed',
  )
  assert.equal(f.calls.saveSelection, 0)
})

// ── resolveModelSessionAgent ─────────────────────────────────────────────────

test('resolveModelSessionAgent returns the agent and throws mapped errors', async () => {
  const f = sFixture()
  const agent = await resolveModelSessionAgent(f.ctx, 's')
  assert.ok(agent)
  const bad = sFixture({ resolveError: { code: 'session/not-found', message: 'gone' } })
  await assert.rejects(
    () => resolveModelSessionAgent(bad.ctx, 's'),
    (err: unknown) => err instanceof ModelSelectionError && err.code === 'session/not-found',
  )
})

// ── 错误文案映射 ─────────────────────────────────────────────────────────────

test('describeModelError maps codes to user messages', () => {
  assert.match(describeModelError(new ModelSelectionError('model/session-only-unsupported', 'x')), /不支持仅会话模型切换/)
  assert.match(describeModelError(new ModelSelectionError('session/model-unavailable', 'detail-here')), /所选模型或推理深度当前不可用[\s\S]*detail-here/)
  assert.match(describeModelError(new ModelSelectionError('session/writer-held', 'x')), /正被其他 DSH 实例占用/)
  assert.match(describeModelError(new ModelSelectionError('session/not-found', 'x')), /会话不存在或已被删除/)
  assert.match(describeModelError(new ModelSelectionError('session/agent-busy', 'x')), /子代理托管/)
  assert.match(describeModelError(new ModelSelectionError('model/append-failed', 'd')), /写入会话模型选择失败[\s\S]*d/)
  assert.match(describeModelError(new Error('boom')), /切换模型失败[\s\S]*boom/)
})

test('describeSessionResolveError maps list-stage codes', () => {
  assert.match(describeSessionResolveError(new ModelSelectionError('session/not-found', 'x')), /无法列出模型/)
  assert.match(describeSessionResolveError(new ModelSelectionError('session/writer-held', 'x')), /正被其他 DSH 实例占用/)
  assert.match(describeSessionResolveError(new ModelSelectionError('session/agent-busy', 'x')), /子代理托管/)
})
