import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import * as nodeZlib from 'node:zlib'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  hostService,
  loadCatalog,
  loadCatalogFromDisk,
  readTitleFromSessionLog,
  resolveSessionTitle,
  sessionLogFile,
  sessionLogInfo,
} from '../src/catalog.ts'

// 磁盘路径测试：每个用例 mkdtempSync 独立 DSH_HOME + 唯一 sessionId + try/finally 清理，
// 不碰真实 ~/.dsh，也不与 catalog.test.ts / 其他用例的模块级缓存相互污染。
// 断言值均按 src/catalog.ts 当前实现实测确认。

type ZlibModule = { zstdCompressSync?: (buf: Buffer) => Buffer }
const ZSTD_OK = typeof (nodeZlib as ZlibModule).zstdCompressSync === 'function'
const ZSTD_SKIP: string | false = ZSTD_OK ? false : 'node:zlib 无 zstdCompressSync，跳过需要压缩日志的用例'

function zstdCompress(text: string): Buffer {
  const zstd = (nodeZlib as ZlibModule).zstdCompressSync!
  return zstd(Buffer.from(text, 'utf8'))
}

let seq = 0
/** 唯一 sessionId：模块级缓存（logInfoCache）按 bare id 键控，唯一 id 避免跨用例命中。 */
function uniqueSessionId(): string {
  seq += 1
  return `disktest-${seq}-${randomUUID().slice(0, 8)}`
}

interface Fixture {
  home: string
}

/** 临时 DSH_HOME + try/finally 恢复与清理。 */
async function withFixture(body: (fx: Fixture) => Promise<void> | void): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'dsh-tg-catalog-disk-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    await body({ home })
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
}

/** 写一个 zstd 压缩的会话日志：sessions/<dirName>/<sessionDirName>/session.v4.jsonl.zstd。 */
function writeSessionLog(home: string, dirName: string, sessionDirName: string, events: unknown[]): string {
  const file = join(home, 'sessions', dirName, sessionDirName, 'session.v4.jsonl.zstd')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, zstdCompress(events.map((e) => JSON.stringify(e)).join('\n')))
  return file
}

function writeWorkspaceJson(home: string, doc: unknown): void {
  const file = join(home, 'storages', 'workspace.json')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(doc))
}

function writeProjCache(home: string, sessionId: string, doc: unknown): string {
  const dir = join(home, 'storages', 'session_projcache', 'sessions')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${sessionId.slice('session-'.length)}.json`)
  writeFileSync(file, JSON.stringify(doc))
  return file
}

// ---------------------------------------------------------------------------
// sessionLogFile 命中规则
// ---------------------------------------------------------------------------

test('sessionLogFile finds the log under both <uuid> and session-<uuid> directory spellings', () => {
  return withFixture(({ home }) => {
    const bare = uniqueSessionId()
    const file = writeSessionLog(home, bare, bare, [])
    assert.equal(sessionLogFile(`session-${bare}`), file)
    assert.equal(sessionLogFile(bare), file)

    const bare2 = uniqueSessionId()
    const file2 = writeSessionLog(home, `session-${bare2}`, bare2, [])
    assert.equal(sessionLogFile(bare2), file2)
    assert.equal(sessionLogFile(`session-${bare2}`), file2)
  })
})

test('sessionLogFile probes the cwd-escaped directory first when cwd is given', () => {
  return withFixture(({ home }) => {
    const bare = uniqueSessionId()
    // escapeCwdForStore('/home/me/proj') -> '--home-me-proj--'
    const cwdFile = writeSessionLog(home, '--home-me-proj--', bare, [])
    const bareFile = writeSessionLog(home, bare, bare, [])
    assert.notEqual(cwdFile, bareFile)
    // The cwd-escaped dir is probed before the store-wide scan, so cwd wins.
    assert.equal(sessionLogFile(`session-${bare}`, '/home/me/proj'), cwdFile)
  })
})

test('sessionLogFile scans the store root when no cwd is given', () => {
  return withFixture(({ home }) => {
    const bare = uniqueSessionId()
    const bareFile = writeSessionLog(home, bare, bare, [])
    assert.equal(sessionLogFile(bare), bareFile)
    assert.equal(sessionLogFile(`session-${bare}`), bareFile)
  })
})

test('sessionLogFile returns undefined when nothing matches or the store is absent', () => {
  return withFixture(({ home }) => {
    assert.equal(sessionLogFile(uniqueSessionId()), undefined)
    mkdirSync(join(home, 'sessions'), { recursive: true })
    assert.equal(sessionLogFile(uniqueSessionId()), undefined)
  })
})

// ---------------------------------------------------------------------------
// sessionLogInfo / readTitleFromSessionLog（zstd JSONL）
// ---------------------------------------------------------------------------

test('sessionLogInfo reads the first user message from a zstd JSONL log', { skip: ZSTD_SKIP }, () => {
  return withFixture(({ home }) => {
    const bare = uniqueSessionId()
    writeSessionLog(home, bare, bare, [
      { type: 'session/meta', data: {} },
      { type: 'user/message', data: { source: { kind: 'assistant' }, content: '助手不该被采用' } },
      { type: 'user/message', data: { source: { kind: 'user' }, content: '  帮我 修复\n 登录  ' } },
    ])
    const info = sessionLogInfo(bare)
    assert.equal(info.hasUserMessage, true)
    assert.equal(info.title, '帮我 修复 登录')
    assert.equal(typeof info.mtime, 'number')
    assert.equal(readTitleFromSessionLog(bare), '帮我 修复 登录')
  })
})

test('sessionLogInfo accepts content blocks and message.content, joins text blocks', { skip: ZSTD_SKIP }, () => {
  return withFixture(({ home }) => {
    const bare = uniqueSessionId()
    writeSessionLog(home, bare, bare, [
      {
        type: 'user/message',
        data: {
          source: { kind: 'user' },
          content: [
            { type: 'text', text: '第一段' },
            { type: 'image', url: 'ignored' },
            { type: 'text', text: '第二段' },
          ],
        },
      },
    ])
    // textOfContent joins blocks with \n, but the title flattening collapses
    // every whitespace run (including the newline) into a single space.
    assert.equal(sessionLogInfo(bare).title, '第一段 第二段')

    const bare2 = uniqueSessionId()
    writeSessionLog(home, bare2, bare2, [
      { type: 'user/message', data: { message: { content: '来自 message' }, content: '来自 content' } },
    ])
    assert.equal(sessionLogInfo(bare2).title, '来自 message')
  })
})

test('sessionLogInfo accepts events without source.kind and skips non-user kinds', { skip: ZSTD_SKIP }, () => {
  return withFixture(({ home }) => {
    const bare = uniqueSessionId()
    writeSessionLog(home, bare, bare, [
      { type: 'user/message', data: { content: '无 source 也算用户消息' } },
    ])
    assert.equal(sessionLogInfo(bare).title, '无 source 也算用户消息')

    const bare2 = uniqueSessionId()
    writeSessionLog(home, bare2, bare2, [
      { type: 'user/message', data: { source: { kind: 'tool' }, content: '工具不算' } },
    ])
    const info2 = sessionLogInfo(bare2)
    assert.equal(info2.hasUserMessage, false)
    assert.equal(info2.title, undefined)
  })
})

test('sessionLogInfo truncates titles over 60 chars with an ellipsis', { skip: ZSTD_SKIP }, () => {
  return withFixture(({ home }) => {
    const bare = uniqueSessionId()
    const long = 'a'.repeat(61)
    writeSessionLog(home, bare, bare, [{ type: 'user/message', data: { content: long } }])
    const title = sessionLogInfo(bare).title!
    assert.equal([...title].length, 60)
    assert.ok(title.endsWith('…'))
    assert.equal(title, `${'a'.repeat(59)}…`)

    const bare2 = uniqueSessionId()
    writeSessionLog(home, bare2, bare2, [{ type: 'user/message', data: { content: 'a'.repeat(60) } }])
    assert.equal(sessionLogInfo(bare2).title, 'a'.repeat(60))
  })
})

test('sessionLogInfo survives a corrupt log and reports no user message', { skip: ZSTD_SKIP }, () => {
  return withFixture(({ home }) => {
    const bare = uniqueSessionId()
    const file = join(home, 'sessions', bare, bare, 'session.v4.jsonl.zstd')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x2a]))
    const info = sessionLogInfo(bare)
    assert.equal(info.hasUserMessage, false)
    assert.equal(info.title, undefined)
    assert.equal(typeof info.mtime, 'number')
    assert.equal(readTitleFromSessionLog(bare), undefined)
  })
})

test('sessionLogInfo reports a log without any user message as not blank-named', { skip: ZSTD_SKIP }, () => {
  return withFixture(({ home }) => {
    const bare = uniqueSessionId()
    writeSessionLog(home, bare, bare, [
      { type: 'user/message', data: { source: { kind: 'user' }, content: '   ' } },
    ])
    const info = sessionLogInfo(bare)
    assert.equal(info.hasUserMessage, true)
    assert.equal(info.title, undefined)
  })
})

test('sessionLogInfo caches by bare id: a second call ignores a deleted log', { skip: ZSTD_SKIP }, () => {
  return withFixture(({ home }) => {
    const bare = uniqueSessionId()
    writeSessionLog(home, bare, bare, [{ type: 'user/message', data: { content: '缓存标题' } }])
    const first = sessionLogInfo(bare)
    assert.equal(first.title, '缓存标题')
    rmSync(join(home, 'sessions', bare), { recursive: true, force: true })
    const second = sessionLogInfo(bare)
    assert.deepEqual(second, first)
    assert.equal(second.title, '缓存标题')
    // The cached entry is keyed by the bare id: the session- spelling hits it too.
    assert.equal(sessionLogInfo(`session-${bare}`).title, '缓存标题')
  })
})

test('sessionLogInfo without a log file reports no user message and no mtime', () => {
  return withFixture(() => {
    const bare = uniqueSessionId()
    const info = sessionLogInfo(bare)
    assert.deepEqual(info, { hasUserMessage: false })
    assert.equal(readTitleFromSessionLog(bare), undefined)
  })
})

// ---------------------------------------------------------------------------
// loadCatalogFromDisk
// ---------------------------------------------------------------------------

test('loadCatalogFromDisk assembles workspaces, sessions, titles and the archive set', () => {
  return withFixture(({ home }) => {
    const s1 = `session-${uniqueSessionId()}`
    const s2 = `session-${uniqueSessionId()}`
    writeWorkspaceJson(home, {
      global: { workspaceIds: ['w1'], archivedSessionIds: ['arch-1'] },
      tables: {
        workspaces: {
          w1: { path: '/home/me/proj', title: 'W', sessionIds: [s1, s2] },
        },
      },
    })
    const cacheFile = writeProjCache(home, s1, {
      record: { rows: { title: { val: ' 缓存标题 ' } } },
    })

    const snapshot = loadCatalogFromDisk({} as never)
    assert.ok(snapshot)
    assert.equal(snapshot!.complete, true)
    assert.deepEqual(snapshot!.workspaces, [
      { id: 'w1', title: 'W', path: '/home/me/proj', sessionIds: [s1, s2] },
    ])
    assert.deepEqual([...snapshot!.archivedIds], ['arch-1'])

    const row1 = snapshot!.sessionsById.get(s1)
    assert.ok(row1)
    assert.equal(row1!.title, '缓存标题')
    assert.equal(row1!.named, true)
    assert.equal(row1!.cwd, '/home/me/proj')
    assert.equal(row1!.blank, false)
    assert.equal(row1!.running, false)
    assert.equal(row1!.updatedAt, statSync(cacheFile).mtimeMs)

    // No cache, no log on disk -> updatedAt 0 -> id-tail fallback title.
    const row2 = snapshot!.sessionsById.get(s2)
    assert.ok(row2)
    assert.equal(row2!.named, false)
    assert.equal(row2!.updatedAt, 0)
    assert.equal(row2!.title, `…${s2.slice(-12)}`)
  })
})

test('loadCatalogFromDisk falls back to the cached first message when no title exists', () => {
  return withFixture(({ home }) => {
    const s1 = `session-${uniqueSessionId()}`
    writeWorkspaceJson(home, {
      global: { workspaceIds: ['w1'] },
      tables: { workspaces: { w1: { path: '/p', sessionIds: [s1] } } },
    })
    writeProjCache(home, s1, {
      record: { rows: { titleInput: { val: { first: { text: '第一条消息' } } } } },
    })
    const snapshot = loadCatalogFromDisk({} as never)
    assert.ok(snapshot)
    const row = snapshot!.sessionsById.get(s1)
    assert.equal(row!.title, '第一条消息')
    assert.equal(row!.named, true)
  })
})

test('loadCatalogFromDisk names untitled sessions by the cache mtime date', () => {
  return withFixture(({ home }) => {
    const s1 = `session-${uniqueSessionId()}`
    writeWorkspaceJson(home, {
      global: { workspaceIds: ['w1'] },
      tables: { workspaces: { w1: { path: '/p', sessionIds: [s1] } } },
    })
    writeProjCache(home, s1, { record: { rows: {} } })
    const snapshot = loadCatalogFromDisk({} as never)
    assert.ok(snapshot)
    const row = snapshot!.sessionsById.get(s1)
    assert.equal(row!.named, false)
    assert.match(row!.title, /^会话 · \d{2}\.\d{2} \d{2}:\d{2}$/)
  })
})

test('loadCatalogFromDisk derives the workspace title from the path when empty', () => {
  return withFixture(({ home }) => {
    writeWorkspaceJson(home, {
      global: { workspaceIds: ['w1'] },
      tables: { workspaces: { w1: { path: '/home/me/proj', sessionIds: [] } } },
    })
    const snapshot = loadCatalogFromDisk({} as never)
    assert.ok(snapshot)
    assert.equal(snapshot!.workspaces[0]!.title, 'proj')
  })
})

test('loadCatalogFromDisk follows global.workspaceIds order and ignores extra tables', () => {
  return withFixture(({ home }) => {
    writeWorkspaceJson(home, {
      global: { workspaceIds: ['w2', 'w1'] },
      tables: {
        workspaces: {
          w1: { path: '/p1', sessionIds: [] },
          w2: { path: '/p2', sessionIds: [] },
          w3: { path: '/p3', sessionIds: [] },
        },
      },
    })
    const snapshot = loadCatalogFromDisk({} as never)
    assert.ok(snapshot)
    assert.deepEqual(snapshot!.workspaces.map((w) => w.id), ['w2', 'w1'])
  })
})

test('loadCatalogFromDisk returns undefined for a missing, corrupt or empty store', () => {
  return withFixture(({ home }) => {
    // No workspace.json at all.
    assert.equal(loadCatalogFromDisk({} as never), undefined)
    // Corrupt JSON.
    writeWorkspaceJson(home, { broken: true })
    rmSync(join(home, 'storages', 'workspace.json'))
    writeFileSync(join(home, 'storages', 'workspace.json'), '{not json')
    assert.equal(loadCatalogFromDisk({} as never), undefined)
    // Valid JSON but no workspaces.
    writeWorkspaceJson(home, { global: { workspaceIds: [] }, tables: { workspaces: {} } })
    assert.equal(loadCatalogFromDisk({} as never), undefined)
  })
})

test('loadCatalogFromDisk tolerates one corrupt projcache file', () => {
  return withFixture(({ home }) => {
    const s1 = `session-${uniqueSessionId()}`
    const s2 = `session-${uniqueSessionId()}`
    writeWorkspaceJson(home, {
      global: { workspaceIds: ['w1'] },
      tables: { workspaces: { w1: { path: '/p', title: 'W', sessionIds: [s1, s2] } } },
    })
    const dir = join(home, 'storages', 'session_projcache', 'sessions')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${s2.slice('session-'.length)}.json`), '{corrupt')
    writeProjCache(home, s1, { record: { rows: { title: { val: '好标题' } } } })
    const snapshot = loadCatalogFromDisk({} as never)
    assert.ok(snapshot)
    assert.equal(snapshot!.sessionsById.get(s1)!.title, '好标题')
    assert.equal(snapshot!.sessionsById.get(s2)!.named, false)
  })
})

// ---------------------------------------------------------------------------
// resolveSessionTitle
// ---------------------------------------------------------------------------

test('resolveSessionTitle prefers the host projections title', async () => {
  await withFixture(async () => {
    const sid = uniqueSessionId()
    const ctx = {
      sessionController: {
        projections: async () => ({ kind: 'x', values: { title: ' 宿主标题 ' } }),
      },
    }
    assert.equal(await resolveSessionTitle(ctx as never, sid), '宿主标题')
  })
})

test('resolveSessionTitle falls back to titleInput.first and truncates it', { skip: ZSTD_SKIP }, async () => {
  await withFixture(async () => {
    const sid = uniqueSessionId()
    const ctx = {
      sessionController: {
        projections: async () => ({ values: { titleInput: { first: { text: 'b'.repeat(70) } } } }),
      },
    }
    const title = await resolveSessionTitle(ctx as never, sid)
    assert.equal(title, `${'b'.repeat(59)}…`)
  })
})

test('resolveSessionTitle falls back to the disk log when host projections return null', { skip: ZSTD_SKIP }, async () => {
  await withFixture(async ({ home }) => {
    const bare = uniqueSessionId()
    writeSessionLog(home, bare, bare, [{ type: 'user/message', data: { content: '磁盘标题' } }])
    const ctx = { sessionController: { projections: async () => null } }
    assert.equal(await resolveSessionTitle(ctx as never, bare), '磁盘标题')
  })
})

test('resolveSessionTitle falls back to the disk log (with cwd) when no host service exists', { skip: ZSTD_SKIP }, async () => {
  await withFixture(async ({ home }) => {
    const bare = uniqueSessionId()
    // escapeCwdForStore('/home/me/proj') -> '--home-me-proj--'
    writeSessionLog(home, '--home-me-proj--', bare, [{ type: 'user/message', data: { content: 'cwd 回退标题' } }])
    assert.equal(await resolveSessionTitle({} as never, bare, '/home/me/proj'), 'cwd 回退标题')
  })
})

test('resolveSessionTitle falls back to the disk log when host projections throw', { skip: ZSTD_SKIP }, async () => {
  await withFixture(async ({ home }) => {
    const bare = uniqueSessionId()
    writeSessionLog(home, bare, bare, [{ type: 'user/message', data: { content: '异常回退标题' } }])
    const ctx = {
      sessionController: {
        projections: async () => {
          throw new Error('boom')
        },
      },
    }
    assert.equal(await resolveSessionTitle(ctx as never, bare), '异常回退标题')
  })
})

test('resolveSessionTitle uses the apiProxy projections route when present', async () => {
  await withFixture(async () => {
    const sid = uniqueSessionId()
    let seenPayload: unknown
    const ctx = {
      apiProxy: {
        sessions: {
          projections: async (req: { payload: unknown }) => {
            seenPayload = req.payload
            return { result: { ok: true, value: { values: { title: 'apiProxy 标题' } } } }
          },
        },
      },
      sessionController: {
        projections: async () => ({ values: { title: '不该被用' } }),
      },
    }
    assert.equal(await resolveSessionTitle(ctx as never, sid), 'apiProxy 标题')
    assert.deepEqual(seenPayload, { sessionId: sid })
  })
})

test('resolveSessionTitle answers apiProxy gaps with the host route', async () => {
  await withFixture(async () => {
    const sid = uniqueSessionId()
    const hostCtx = {
      sessionController: { projections: async () => ({ values: { title: 'host 回退' } }) },
    }
    // apiProxy route present but the envelope fails -> host route.
    const failedEnvelope = {
      apiProxy: { sessions: { projections: async () => ({ result: { ok: false } }) } },
      sessionController: hostCtx.sessionController,
    }
    assert.equal(await resolveSessionTitle(failedEnvelope as never, sid), 'host 回退')
    // apiProxy route throws -> host route.
    const throwing = {
      apiProxy: {
        sessions: {
          projections: async () => {
            throw new Error('boom')
          },
        },
      },
      sessionController: hostCtx.sessionController,
    }
    assert.equal(await resolveSessionTitle(throwing as never, sid), 'host 回退')
    // apiProxy route answers without a title -> host route.
    const emptyValue = {
      apiProxy: { sessions: { projections: async () => ({ result: { ok: true, value: {} } }) } },
      sessionController: hostCtx.sessionController,
    }
    assert.equal(await resolveSessionTitle(emptyValue as never, sid), 'host 回退')
  })
})

test('resolveSessionTitle does not reach the disk log through the apiProxy route', { skip: ZSTD_SKIP }, async () => {
  await withFixture(async ({ home }) => {
    const bare = uniqueSessionId()
    writeSessionLog(home, bare, bare, [{ type: 'user/message', data: { content: '不该出现' } }])
    // apiProxy route throws and no host service exists: the apiProxy branch only
    // falls back to the host route, never to the disk log (unlike the no-apiProxy
    // branch which appends `?? readTitleFromSessionLog(sessionId, cwd)`).
    const ctx = {
      apiProxy: {
        sessions: {
          projections: async () => {
            throw new Error('boom')
          },
        },
      },
    }
    assert.equal(await resolveSessionTitle(ctx as never, bare), undefined)
  })
})

// ---------------------------------------------------------------------------
// hostService fallback order
// ---------------------------------------------------------------------------

test('hostService tries strict get, loose get, property and root.get in order', () => {
  return withFixture(() => {
    const calls: string[] = []
    const strictHit = {
      get: (name: string) => {
        calls.push(`get:${name}`)
        return { via: 'strict' }
      },
    }
    assert.deepEqual(hostService(strictHit as never, 'svc'), { via: 'strict' })
    assert.deepEqual(calls, ['get:svc'])

    const looseHit = {
      get: (name: string, strict?: boolean) => {
        calls.push(`get:${name}:${strict}`)
        return strict === false ? { via: 'loose' } : undefined
      },
    }
    assert.deepEqual(hostService(looseHit as never, 'svc'), { via: 'loose' })

    const propertyHit = {
      get: (name: string) => {
        calls.push(`get:${name}`)
        return undefined
      },
      svc: { via: 'property' },
    }
    assert.deepEqual(hostService(propertyHit as never, 'svc'), { via: 'property' })

    const rootHit = {
      get: () => undefined,
      root: {
        get: (name: string) => {
          calls.push(`root:${name}`)
          return { via: 'root' }
        },
      },
    }
    assert.deepEqual(hostService(rootHit as never, 'svc'), { via: 'root' })

    assert.equal(hostService({} as never, 'svc'), undefined)
    // null is treated as a miss too.
    assert.equal(hostService({ get: () => null } as never, 'svc'), undefined)
    // A throwing get does not sink the lookup.
    const throwing = {
      get: () => {
        throw new Error('no inject')
      },
      svc: { via: 'after-throw' },
    }
    assert.deepEqual(hostService(throwing as never, 'svc'), { via: 'after-throw' })
  })
})

// ---------------------------------------------------------------------------
// loadCatalog routing
// ---------------------------------------------------------------------------

test('loadCatalog merges the apiProxy workspace and session listings', async () => {
  await withFixture(async () => {
    const ctx = {
      apiProxy: {
        workspace: {
          list: async () => ({
            result: {
              ok: true,
              value: {
                items: [{ workspaceId: 'w1', path: '/w', title: 'W', sessionIds: ['s1', 's2', 'arch1'] }],
                archivedSessionIds: ['ws-arch'],
              },
            },
          }),
        },
        sessions: {
          list: async () => ({
            result: {
              ok: true,
              value: {
                items: [
                  { sessionId: 's1', updatedAt: 5, running: true, blank: false, projections: { values: { title: 'T1' } } },
                  { sessionId: 's2', updatedAt: 6, running: false, blank: true, archived: true },
                ],
                archivedSessionIds: ['sess-arch'],
              },
            },
          }),
        },
      },
    }
    const snapshot = await loadCatalog(ctx as never)
    assert.ok(snapshot)
    assert.equal(snapshot!.complete, true)
    assert.deepEqual(snapshot!.workspaces, [
      { id: 'w1', title: 'W', path: '/w', sessionIds: ['s1', 's2', 'arch1'] },
    ])
    const s1 = snapshot!.sessionsById.get('s1')
    assert.equal(s1!.title, 'T1')
    assert.equal(s1!.named, true)
    assert.equal(s1!.running, true)
    const s2 = snapshot!.sessionsById.get('s2')
    assert.equal(s2!.archived, true)
    assert.equal(s2!.blank, true)
    // Archive set = workspace list + session list + per-item archived flags.
    // 'arch1' is only a member of workspace.sessionIds, not an archived id.
    assert.deepEqual(
      [...snapshot!.archivedIds].sort(),
      ['s2', 'sess-arch', 'ws-arch'].sort(),
    )
  })
})

test('loadCatalog falls back to host services when the apiProxy route is partial', async () => {
  await withFixture(async () => {
    const ctx = {
      // Only workspace.list: sessions.list is missing -> host path must win.
      apiProxy: { workspace: { list: async () => ({ result: { ok: true, value: { items: [] } } }) } },
      sessionController: {
        list: async () => ({ items: [{ sessionId: 's1', updatedAt: 7, projections: { values: { title: 'HostT' } } }] }),
      },
      workspaceRegistry: {
        list: () => [{ id: 'w1', path: '/w', title: 'HW', sessionIds: ['s1'] }],
        archivedSessionIds: ['a1'],
      },
    }
    const snapshot = await loadCatalog(ctx as never)
    assert.ok(snapshot)
    assert.equal(snapshot!.complete, true)
    assert.equal(snapshot!.sessionsById.get('s1')!.title, 'HostT')
    assert.deepEqual(snapshot!.workspaces[0]!.sessionIds, ['s1'])
    assert.deepEqual([...snapshot!.archivedIds], ['a1'])
  })
})

test('loadCatalog reads host services when no apiProxy exists at all', async () => {
  await withFixture(async () => {
    const ctx = {
      sessionController: { list: async () => [{ sessionId: 's1', updatedAt: 1, running: true }] },
      workspaceRegistry: { list: () => ({ workspaces: [{ workspaceId: 'w9', path: '/p', title: '', sessionIds: ['s1'] }] }) },
    }
    const snapshot = await loadCatalog(ctx as never)
    assert.ok(snapshot)
    // Empty workspace title falls back to the path basename.
    assert.equal(snapshot!.workspaces[0]!.title, 'p')
    assert.equal(snapshot!.workspaces[0]!.id, 'w9')
    assert.equal(snapshot!.sessionsById.get('s1')!.running, true)
  })
})

test('loadCatalog prefers apiProxy over host services when both exist', async () => {
  await withFixture(async () => {
    const ctx = {
      apiProxy: {
        workspace: { list: async () => ({ result: { ok: true, value: { items: [{ workspaceId: 'api', path: '/a', title: 'API', sessionIds: [] }] } } }) },
        sessions: { list: async () => ({ result: { ok: true, value: { items: [] } } }) },
      },
      sessionController: { list: async () => [{ sessionId: 'host-only' }] },
      workspaceRegistry: { list: () => [{ id: 'host', path: '/h', title: 'HOST', sessionIds: [] }] },
    }
    const snapshot = await loadCatalog(ctx as never)
    assert.ok(snapshot)
    assert.deepEqual(snapshot!.workspaces.map((w) => w.id), ['api'])
    assert.equal(snapshot!.sessionsById.has('host-only'), false)
  })
})

test('loadCatalog falls back to the disk store when host services give nothing', async () => {
  await withFixture(async ({ home }) => {
    const s1 = `session-${uniqueSessionId()}`
    writeWorkspaceJson(home, {
      global: { workspaceIds: ['w1'] },
      tables: { workspaces: { w1: { path: '/disk', title: 'Disk', sessionIds: [s1] } } },
    })
    const snapshot = await loadCatalog({} as never)
    assert.ok(snapshot)
    assert.equal(snapshot!.complete, true)
    assert.equal(snapshot!.workspaces[0]!.title, 'Disk')
    assert.ok(snapshot!.sessionsById.has(s1))
  })
})

test('loadCatalog falls back to the disk store when host services throw or misshape', async () => {
  await withFixture(async ({ home }) => {
    const s1 = `session-${uniqueSessionId()}`
    writeWorkspaceJson(home, {
      global: { workspaceIds: ['w1'] },
      tables: { workspaces: { w1: { path: '/disk', title: 'Disk2', sessionIds: [s1] } } },
    })
    const throwing = {
      sessionController: {
        list: async () => {
          throw new Error('boom')
        },
      },
      workspaceRegistry: { list: () => [] },
    }
    const snapshot = await loadCatalog(throwing as never)
    assert.ok(snapshot)
    assert.equal(snapshot!.workspaces[0]!.title, 'Disk2')

    const misshaped = {
      sessionController: { list: async () => 'not-a-list' },
      workspaceRegistry: { list: () => 42 },
    }
    const snapshot2 = await loadCatalog(misshaped as never)
    assert.ok(snapshot2)
    assert.equal(snapshot2!.workspaces[0]!.title, 'Disk2')
  })
})

test('loadCatalog returns undefined when nothing answers', async () => {
  await withFixture(async () => {
    assert.equal(await loadCatalog({} as never), undefined)
    // A partial apiProxy with no host services and no disk store -> undefined.
    assert.equal(
      await loadCatalog({ apiProxy: { workspace: { list: async () => ({ result: { ok: true, value: { items: [] } } }) } } } as never),
      undefined,
    )
  })
})

test('loadCatalog does not fall back when the apiProxy route answers with ok:false', async () => {
  await withFixture(async () => {
    const ctx = {
      apiProxy: {
        workspace: { list: async () => ({ result: { ok: true, value: { items: [], archivedSessionIds: [] } } }) },
        sessions: { list: async () => ({ result: { ok: false, error: { message: 'nope' } } }) },
      },
      sessionController: { list: async () => [{ sessionId: 'host-only' }] },
      workspaceRegistry: { list: () => [{ id: 'host', path: '/h', title: 'HOST', sessionIds: [] }] },
    }
    // The apiProxy branch short-circuits with undefined on a failed envelope;
    // host services and the disk store are never consulted.
    assert.equal(await loadCatalog(ctx as never), undefined)
  })
})