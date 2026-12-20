import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatModel, loadSessionModels, selectSessionModel } from '../src/models.ts'

// models.ts 经 hostService 读宿主服务，hostService 会把诊断日志写到
// `${DSH_HOME}/telegram-channel-debug.log`；整个文件共享一个临时 DSH_HOME，
// 避免污染真实 ~/.dsh。断言值均按 src/models.ts 当前实现实测确认。

let home: string
let previousHome: string | undefined

before(() => {
  previousHome = process.env.DSH_HOME
  home = mkdtempSync(join(tmpdir(), 'dsh-tg-models-'))
  process.env.DSH_HOME = home
})

after(() => {
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  rmSync(home, { recursive: true, force: true })
})

type RpcReq = { rpcId: string; payload: unknown }
type RpcFn = (req: RpcReq) => Promise<unknown>

/** 捕获 payload 的 apiProxy RPC mock。 */
function capturingRpc(respond: (payload: any) => unknown): { fn: RpcFn; payloads: any[] } {
  const payloads: any[] = []
  return {
    payloads,
    fn: async (req) => {
      payloads.push(req.payload)
      return respond(req.payload)
    },
  }
}

function ok(value: unknown): unknown {
  return { result: { ok: true, value } }
}

function fail(error?: unknown): unknown {
  return { result: { ok: false, error } }
}

const CATALOG_VALUE = {
  current: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
  routable: true,
  groups: [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      models: [
        { id: 'deepseek-chat', name: 'Chat', reasoning: { efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }] } },
        { id: 'deepseek-reasoner', name: 'Reasoner' },
      ],
    },
    {
      id: 'other',
      name: 'Other',
      models: [{ id: 'm-x', name: 'X' }],
    },
  ],
}

// ---------------------------------------------------------------------------
// loadSessionModels — apiProxy 路径
// ---------------------------------------------------------------------------

test('loadSessionModels (apiProxy) expands groups into options with label and efforts', async () => {
  const rpc = capturingRpc(() => ok(CATALOG_VALUE))
  const ctx = { apiProxy: { sessions: { models: rpc.fn } } }
  const snapshot = await loadSessionModels(ctx as never, 'session-1')
  assert.deepEqual(snapshot.current, CATALOG_VALUE.current)
  assert.equal(snapshot.routable, true)
  assert.deepEqual(rpc.payloads, [{ sessionId: 'session-1' }])
  assert.deepEqual(snapshot.options, [
    {
      provider: 'deepseek',
      model: 'deepseek-chat',
      label: 'DeepSeek/Chat',
      efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }],
    },
    { provider: 'deepseek', model: 'deepseek-reasoner', label: 'DeepSeek/Reasoner', efforts: undefined },
    { provider: 'other', model: 'm-x', label: 'Other/X', efforts: undefined },
  ])
})

test('loadSessionModels (apiProxy) throws the rpc error with code and message', async () => {
  const rpc = capturingRpc(() => fail({ code: 'E_RATE', message: '太频繁' }))
  const ctx = { apiProxy: { sessions: { models: rpc.fn } } }
  await assert.rejects(() => loadSessionModels(ctx as never, 's'), /E_RATE: 太频繁/)
})

test('loadSessionModels (apiProxy) throws "rpc failed" for an error envelope without details', async () => {
  const noError = capturingRpc(() => fail())
  await assert.rejects(
    () => loadSessionModels({ apiProxy: { sessions: { models: noError.fn } } } as never, 's'),
    /rpc failed/,
  )
  const bareFalse = capturingRpc(() => ({ result: { ok: false } }))
  await assert.rejects(
    () => loadSessionModels({ apiProxy: { sessions: { models: bareFalse.fn } } } as never, 's'),
    /rpc failed/,
  )
})

// ---------------------------------------------------------------------------
// loadSessionModels — host 路径（sessionController.modelCatalog）
// ---------------------------------------------------------------------------

test('loadSessionModels (host) builds the snapshot from modelCatalog', async () => {
  const ctx = {
    sessionController: {
      modelCatalog: async () => ({
        default: { provider: 'p', model: 'm', reasoningEffort: 'low' },
        routableProviders: ['p'],
        groups: [
          { id: 'p', name: 'P', models: [{ id: 'm', name: 'M', reasoning: { efforts: [{ id: 'low', name: '低' }] } }] },
        ],
      }),
    },
  }
  const snapshot = await loadSessionModels(ctx as never, 'session-2')
  assert.deepEqual(snapshot.current, { provider: 'p', model: 'm', reasoningEffort: 'low' })
  assert.equal(snapshot.routable, true)
  assert.deepEqual(snapshot.options, [
    { provider: 'p', model: 'm', label: 'P/M', efforts: [{ id: 'low', name: '低' }] },
  ])
})

test('loadSessionModels (host) computes routable from providers or groups', async () => {
  const base = { default: { provider: 'p', model: 'm' } }
  const viaProviders = await loadSessionModels({
    sessionController: { modelCatalog: async () => ({ ...base, routableProviders: ['p'], groups: [] }) },
  } as never, 's')
  assert.equal(viaProviders.routable, true)
  const viaGroups = await loadSessionModels({
    sessionController: { modelCatalog: async () => ({ ...base, routableProviders: [], groups: [{ id: 'g', name: 'G', models: [] }] }) },
  } as never, 's')
  assert.equal(viaGroups.routable, true)
  const neither = await loadSessionModels({
    sessionController: { modelCatalog: async () => ({ ...base, routableProviders: [], groups: [] }) },
  } as never, 's')
  assert.equal(neither.routable, false)
})

test('loadSessionModels (host) throws when the catalog has no usable default', async () => {
  await assert.rejects(
    () => loadSessionModels({ sessionController: { modelCatalog: async () => ({ groups: [] }) } } as never, 's'),
    /宿主返回了空的模型目录/,
  )
  await assert.rejects(
    () => loadSessionModels({ sessionController: { modelCatalog: async () => ({ default: { provider: 'p' } }) } } as never, 's'),
    /宿主返回了空的模型目录/,
  )
})

test('loadSessionModels (host) throws when no model source exists at all', async () => {
  await assert.rejects(() => loadSessionModels({} as never, 's'), /宿主未返回模型列表/)
  // apiProxy present but without sessions.models also falls through to the host path.
  await assert.rejects(
    () => loadSessionModels({ apiProxy: { sessions: {} } } as never, 's'),
    /宿主未返回模型列表/,
  )
})

// ---------------------------------------------------------------------------
// selectSessionModel
// ---------------------------------------------------------------------------

test('selectSessionModel (apiProxy) omits undefined and empty reasoningEffort from the payload', async () => {
  const rpc = capturingRpc(() => ok({ selected: { provider: 'p', model: 'm' } }))
  const ctx = { apiProxy: { sessions: { selectModel: rpc.fn } } }
  const selected = await selectSessionModel(ctx as never, 'session-3', { provider: 'p', model: 'm' })
  assert.deepEqual(selected, { provider: 'p', model: 'm' })
  assert.deepEqual(rpc.payloads[0], { sessionId: 'session-3', provider: 'p', model: 'm' })
  assert.ok(!('reasoningEffort' in (rpc.payloads[0] as object)))

  const empty = capturingRpc(() => ok({ selected: { provider: 'p', model: 'm' } }))
  await selectSessionModel({ apiProxy: { sessions: { selectModel: empty.fn } } } as never, 's', {
    provider: 'p',
    model: 'm',
    reasoningEffort: '',
  })
  assert.ok(!('reasoningEffort' in (empty.payloads[0] as object)))
})

test('selectSessionModel (apiProxy) passes a real reasoningEffort through', async () => {
  const rpc = capturingRpc(() => ok({ selected: { provider: 'p', model: 'm', reasoningEffort: 'high' } }))
  const selected = await selectSessionModel({ apiProxy: { sessions: { selectModel: rpc.fn } } } as never, 's', {
    provider: 'p',
    model: 'm',
    reasoningEffort: 'high',
  })
  assert.deepEqual(selected, { provider: 'p', model: 'm', reasoningEffort: 'high' })
  assert.equal(rpc.payloads[0].reasoningEffort, 'high')
})

test('selectSessionModel (apiProxy) throws on a failed rpc', async () => {
  const withError = capturingRpc(() => fail({ message: 'nope' }))
  await assert.rejects(
    () => selectSessionModel({ apiProxy: { sessions: { selectModel: withError.fn } } } as never, 's', { provider: 'p', model: 'm' }),
    /nope/,
  )
  const bare = capturingRpc(() => ({ result: { ok: true, value: {} } }))
  await assert.rejects(
    () => selectSessionModel({ apiProxy: { sessions: { selectModel: bare.fn } } } as never, 's', { provider: 'p', model: 'm' }),
    /failed to select model/,
  )
})

test('selectSessionModel (host) installs via sessionController.selectModel and omits empty effort', async () => {
  const requests: unknown[] = []
  const ctx = {
    sessionController: {
      selectModel: async (request: unknown) => {
        requests.push(request)
        return { selected: { provider: 'p', model: 'm', reasoningEffort: 'low' } }
      },
    },
  }
  const selected = await selectSessionModel(ctx as never, 'session-4', {
    provider: 'p',
    model: 'm',
    reasoningEffort: 'low',
  })
  assert.deepEqual(selected, { provider: 'p', model: 'm', reasoningEffort: 'low' })
  assert.deepEqual(requests[0], { sessionId: 'session-4', provider: 'p', model: 'm', reasoningEffort: 'low' })

  const bareRequests: unknown[] = []
  await selectSessionModel({
    sessionController: {
      selectModel: async (request: unknown) => {
        bareRequests.push(request)
        return { selected: { provider: 'p', model: 'm' } }
      },
    },
  } as never, 's', { provider: 'p', model: 'm', reasoningEffort: '' })
  assert.deepEqual(bareRequests[0], { sessionId: 's', provider: 'p', model: 'm' })
})

test('selectSessionModel (host) throws when the host does not confirm the switch', async () => {
  await assert.rejects(
    () => selectSessionModel({ sessionController: { selectModel: async () => ({}) } } as never, 's', { provider: 'p', model: 'm' }),
    /宿主未确认模型切换/,
  )
})

test('selectSessionModel throws when no model-switch service exists', async () => {
  await assert.rejects(
    () => selectSessionModel({} as never, 's', { provider: 'p', model: 'm' }),
    /宿主不支持切换模型/,
  )
  // apiProxy without sessions.selectModel falls through to the host path too.
  await assert.rejects(
    () => selectSessionModel({ apiProxy: { sessions: {} } } as never, 's', { provider: 'p', model: 'm' }),
    /宿主不支持切换模型/,
  )
})

// ---------------------------------------------------------------------------
// formatModel
// ---------------------------------------------------------------------------

test('formatModel appends the effort only when present and non-empty', () => {
  assert.equal(formatModel({ provider: 'p', model: 'm' }), 'p/m')
  assert.equal(formatModel({ provider: 'p', model: 'm', reasoningEffort: 'high' }), 'p/m (high)')
  assert.equal(formatModel({ provider: 'p', model: 'm', reasoningEffort: '' }), 'p/m')
})