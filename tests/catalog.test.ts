import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  catalogFromLiveAgents,
  loadCatalogFromDisk,
  visibleSessionsForWorkspace,
  workspacesWithVisibleSessions,
  sessionLogInfo,
  LOG_INFO_CACHE_LIMIT,
  logInfoCacheSize,
  type CatalogSnapshot,
} from '../src/catalog.ts'

test('visible sessions exclude archived blank and subagent', () => {
  const catalog: CatalogSnapshot = {
    complete: true,
    archivedIds: new Set(['arch']),
    sessionsById: new Map([
      ['ok', { sessionId: 'ok', title: 'OK', blank: false, running: true, updatedAt: 1 }],
      ['arch', { sessionId: 'arch', title: 'Arch', blank: false, running: false, updatedAt: 1 }],
      ['blank', { sessionId: 'blank', title: 'Blank', blank: true, running: false, updatedAt: 1 }],
      ['sub', { sessionId: 'sub', title: 'Sub', blank: false, running: false, origin: 'subagent', updatedAt: 1 }],
    ]),
    workspaces: [{
      id: 'w',
      title: 'W',
      path: '/w',
      sessionIds: ['ok', 'arch', 'blank', 'sub', 'missing'],
    }],
  }
  const rows = visibleSessionsForWorkspace(catalog, catalog.workspaces[0]!)
  assert.deepEqual(rows.map((r) => r.sessionId), ['ok'])
  assert.equal(workspacesWithVisibleSessions(catalog).length, 1)
})

test('the live-agent fallback never lists a subagent child as a session', () => {
  const followups: never[] = []
  const make = (id: string, origin?: 'subagent') => ({
    id,
    session: { header: { cwd: '/proj/x', ...(origin ? { origin } : {}) } },
    followup: (m: never) => { followups.push(m) },
  })
  const catalog = catalogFromLiveAgents([
    make('main-1') as never,
    make('child-1', 'subagent') as never,
    make('main-2') as never,
  ])
  assert.deepEqual([...catalog.sessionsById.keys()], ['main-1', 'main-2'])
  assert.deepEqual(catalog.workspaces[0]!.sessionIds, ['main-1', 'main-2'])
  assert.equal(catalog.complete, false)
})

test('the disk catalog stops probing agents once a lookup turns out slow', () => {
  // Regression: `ctx.agents.get()` is synchronous and can be expensive on a
  // cold session. One call per session blocked the event loop for minutes and
  // stalled every Telegram message queued behind it, so a slow probe now
  // disables the lookup for the rest of the catalog.
  const home = mkdtempSync(join(tmpdir(), 'dsh-tg-catalog-'))
  const previousHome = process.env.DSH_HOME
  try {
    mkdirSync(join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })
    writeFileSync(
      join(home, 'storages', 'workspace.json'),
      JSON.stringify({
        global: { workspaceIds: ['w1'], archivedSessionIds: [] },
        tables: {
          workspaces: {
            w1: { path: '/w', title: 'W', sessionIds: ['s1', 's2', 's3', 's4', 's5', 's6'] },
          },
        },
      }),
    )
    process.env.DSH_HOME = home

    let probes = 0
    const ctx = {
      agents: {
        get: () => {
          probes += 1
          // Burn 60ms of wall clock, the way a cold-session lookup does.
          const until = Date.now() + 60
          while (Date.now() < until) { /* block like a synchronous service call */ }
          return undefined
        },
      },
    }

    const started = Date.now()
    const snapshot = loadCatalogFromDisk(ctx as never)
    const elapsed = Date.now() - started

    assert.ok(snapshot, '磁盘目录应仍然可用')
    assert.equal(snapshot!.sessionsById.size, 6, '会话应全部列出')
    assert.equal(snapshot!.workspaces.length, 1)
    // One slow probe is enough to give up on the cosmetic ▶/▷ marker.
    assert.equal(probes, 1, '判定单次查询过慢后不应继续探测')
    assert.ok(elapsed < 2000, `不应长时间阻塞事件循环，实际 ${elapsed}ms`)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  }
})

test('磁盘日志信息缓存有上限，淘汰后重读仍一致', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-tg-logcache-'))
  const previousHome = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = home
    // 同一会话重复读取命中缓存（同一对象）。
    const first = sessionLogInfo('cache-hit', '/proj/x')
    const second = sessionLogInfo('cache-hit', '/proj/x')
    assert.equal(first, second, '重复读取应命中缓存')
    // 超过上限后裁剪：写入超过上限个数的不同会话。
    for (let i = 0; i <= LOG_INFO_CACHE_LIMIT; i++) sessionLogInfo(`cache-sess-${i}`, '/proj/x')
    assert.ok(logInfoCacheSize() <= LOG_INFO_CACHE_LIMIT, 'logInfoCache 应有上限')
    // 关键流程正常：被淘汰的会话重新读取仍得到一致结果（磁盘是真相源）。
    const refetched = sessionLogInfo('cache-hit', '/proj/x')
    assert.equal(refetched.hasUserMessage, false, '淘汰后重读结果应一致')
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  }
})
