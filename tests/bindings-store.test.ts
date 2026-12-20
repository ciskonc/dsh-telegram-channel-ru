import assert from 'node:assert/strict'
import test from 'node:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { PEOPLE_MAX, PEOPLE_TTL_MS, TelegramBridge } from '../src/bridge.ts'
import type { TelegramClientLike, TelegramUpdate } from '../src/client.ts'
import { resolveConfig } from '../src/config.ts'

// M5：绑定文件存储的行为测试（原子写、.bak 恢复、people TTL/上限）。
// 目录隔离与 multiuser.test.ts 相同：catalog 回落磁盘 DSH 存储，DSH_HOME 必须
// 指向空目录；绑定文件经 DSH_TELEGRAM_BINDINGS_FILE 指到独立路径——
// bindingsPath() 每次调用动态读 env，因此用例间可各自切换。
const ROOT = mkdtempSync(join(tmpdir(), 'tg-bindings-store-test-'))
process.env.DSH_HOME = join(ROOT, 'home')
mkdirSync(process.env.DSH_HOME, { recursive: true })
process.on('exit', () => {
  try { rmSync(ROOT, { recursive: true, force: true }) } catch {}
})

let caseNo = 0
/** 每个用例一个独立绑定文件路径；返回路径并把 env 指过去。 */
function bindingsFile(): string {
  caseNo += 1
  const dir = join(ROOT, `case-${caseNo}`)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'bindings.json')
  process.env.DSH_TELEGRAM_BINDINGS_FILE = file
  return file
}

interface Log { infos: string[]; warns: string[] }

function newLog(): Log {
  return { infos: [], warns: [] }
}

function fakeContext(log: Log): Context {
  return {
    logger: {
      info: (message: unknown) => { log.infos.push(String(message)) },
      warn: (message: unknown) => { log.warns.push(String(message)) },
      error: (message: unknown) => { log.warns.push(`error:${String(message)}`) },
    },
    on() { return () => {} },
  } as unknown as Context
}

/**
 * 标准客户端替身。绑定存储测试不关心消息内容，只关心落盘；
 * getChat 按入参数字返回同名 id，resolvePerson 经它触发 rememberPerson。
 */
function fakeClient(): TelegramClientLike {
  return {
    getMe: async () => ({ id: 42, username: 'test_bot', first_name: 'Test bot' }),
    getChat: async (chatId) => {
      const id = Number(chatId)
      return { id: Number.isFinite(id) ? id : 1, type: 'private', first_name: `Person ${String(id)}` }
    },
    getUpdates: async () => [],
    sendMessage: async (chatId, text) => ({ message_id: 1, date: 0, chat: { id: chatId, type: 'private' }, text }),
    sendRichMessage: async (chatId: number, markdown: string) => ({ message_id: 1, date: 0, chat: { id: chatId, type: 'private' }, text: markdown }),
    sendChatAction: async () => true,
    answerCallbackQuery: async () => true,
    setMyCommands: async () => true,
    setMyDescription: async () => true,
    setMyShortDescription: async () => true,
    getFile: async (fileId: string) => ({ file_id: fileId, file_unique_id: fileId }),
    downloadFile: async () => new Uint8Array(),
  }
}

/**
 * 构造 bridge（不 start）。userIds 为空时 describeSettings 不会经 getChat
 * 反查联系人名字，避免 rememberPerson→saveBindings 的副作用污染落盘断言。
 */
function bridgeFor(log: Log, userIds: number[] = []): TelegramBridge {
  const resolved = resolveConfig(
    { token: '123:abc', users: userIds.map((id) => ({ id })) },
    {} as NodeJS.ProcessEnv,
  )
  return new TelegramBridge(fakeContext(log), {
    token: resolved.token,
    allowedUserIds: resolved.effectiveUserIds,
    allowAllUsers: resolved.allowAllUsers,
    users: resolved.users,
    client: fakeClient(),
    stopTimeoutMs: 50,
  })
}

/**
 * start() 一个 bridge，在 fn 内执行动作与断言，finally 保证 stop()。
 * 必须这样包：loadBindings 在 start() 里执行，而 pollLoop 的 50ms 定时器
 * 会挂住测试进程——断言失败路径也必须清理，否则整个测试文件不退出。
 */
async function withBridge(
  log: Log,
  userIds: number[],
  fn: (bridge: TelegramBridge) => Promise<void>,
): Promise<void> {
  const bridge = bridgeFor(log, userIds)
  bridge.start()
  try {
    await fn(bridge)
  } finally {
    await bridge.stop()
  }
}

function messageUpdate(chatId: number, userId: number, text: string): TelegramUpdate {
  return {
    update_id: 1,
    message: {
      message_id: 1,
      date: 0,
      chat: { id: chatId, type: 'private' },
      from: { id: userId, first_name: `Person ${userId}` },
      text,
    },
  }
}

/** 断言 warn 列表里与绑定存储相关的条目（catalog prefetch 等噪音不算）。 */
function bindingWarns(log: Log): string[] {
  return log.warns.filter((w) => /bindings|backup|corrupt|saveBindings/i.test(w))
}

/** 读绑定文件并解析；返回解析后的对象。 */
function readBindings(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
}

/** 目录下匹配 `${base}.corrupt-*` 模式的文件列表。 */
function corruptFiles(file: string): string[] {
  const dir = dirname(file)
  const base = file.slice(dir.length + 1)
  return readdirSync(dir).filter((name) => name.startsWith(`${base}.corrupt-`)).map((name) => join(dir, name))
}

/** 目录下残留的 `${base}.tmp-*` 文件列表。 */
function tmpResidue(file: string): string[] {
  const dir = dirname(file)
  const base = file.slice(dir.length + 1)
  return readdirSync(dir).filter((name) => name.startsWith(`${base}.tmp-`)).map((name) => join(dir, name))
}

// ── loadBindings ──────────────────────────────────────────────────────────

test('首次运行无文件：ENOENT 静默，不 warn、不建文件、空状态', async () => {
  const file = bindingsFile()
  const log = newLog()
  await withBridge(log, [], async (bridge) => {
    const info = await bridge.describeSettings()
    assert.deepEqual(bindingWarns(log), [])
    assert.deepEqual(info.people, [])
    assert.deepEqual(info.bindings, [])
  })
  assert.equal(existsSync(file), false, '加载不应创建绑定文件')
})

test('损坏 JSON + 有效 .bak：从备份恢复、warn、损坏文件改名 .corrupt-*', async () => {
  const file = bindingsFile()
  const broken = '{ broken json'
  const now = Date.now()
  writeFileSync(file, broken)
  writeFileSync(`${file}.bak`, JSON.stringify({
    people: { '10': { id: 10, at: now, name: 'Ann' } },
  }, null, 2))
  const log = newLog()
  let ids: number[] = []
  await withBridge(log, [], async (bridge) => {
    const info = await bridge.describeSettings()
    ids = info.people.map((p) => p.id)
  })
  // 恢复语义要 warn（不能静默）
  assert.ok(
    bindingWarns(log).some((w) => /backup/i.test(w)),
    `warn 应说明已从备份恢复，实际 warns=${JSON.stringify(log.warns)}`,
  )
  // .bak 的内容被加载
  assert.deepEqual(ids, [10])
  // 损坏文件改名 .corrupt-<ts>，内容保留（不覆盖证据）
  const quarantined = corruptFiles(file)
  assert.equal(quarantined.length, 1, `应生成一个 .corrupt-* 文件，目录=${JSON.stringify(readdirSync(dirname(file)))}`)
  assert.equal(readFileSync(quarantined[0], 'utf8'), broken)
  // .bak 仍在（恢复来源不被删除）
  assert.equal(existsSync(`${file}.bak`), true)
})

test('损坏 JSON 且无 .bak：warn、空状态启动，不改名不覆盖损坏文件', async () => {
  const file = bindingsFile()
  const broken = '{ broken json'
  writeFileSync(file, broken)
  const log = newLog()
  let ids: number[] | undefined
  await withBridge(log, [], async (bridge) => {
    const info = await bridge.describeSettings()
    ids = info.people.map((p) => p.id)
  })
  assert.ok(bindingWarns(log).length > 0, '损坏且无备份必须 warn')
  assert.deepEqual(ids, [])
  // 损坏文件原样保留（不改名、不覆盖），等人工处理
  assert.equal(readFileSync(file, 'utf8'), broken)
  assert.deepEqual(corruptFiles(file), [])
})

// ── saveBindings 原子写 ───────────────────────────────────────────────────

test('保存后：文件是合法 JSON、无残留 tmp、.bak 等于旧版', async () => {
  const file = bindingsFile()
  const now = Date.now()
  const v1 = {
    people: { '10': { id: 10, at: now, name: 'Ann' } },
    knownChats: [10],
  }
  writeFileSync(file, JSON.stringify(v1, null, 2))
  const log = newLog()
  await withBridge(log, [10, 11], async (bridge) => {
    // 用 resolvePerson 触发恰好一次 saveBindings：processUpdate 会经
    // rememberChat/rememberPerson 触发多次保存，.bak 成为倒数第二次状态而非
    // 最初旧版；多次保存路径由「保存失败」「多轮往返」「备份失败」用例覆盖。
    await bridge.resolvePerson('11')
  })
  // 主文件：合法 JSON，含旧人 10 与新人 11
  const saved = readBindings(file)
  const people = saved.people as Record<string, { id: number }>
  assert.deepEqual(Object.keys(people).sort(), ['10', '11'])
  // 无残留 tmp
  assert.deepEqual(tmpResidue(file), [])
  // .bak 等于旧版（v1）——单次保存下备份即保存前的文件
  assert.equal(existsSync(`${file}.bak`), true)
  assert.deepEqual(readBindings(`${file}.bak`), v1)
})

test('保存失败（目标只读，rename 被拒）：旧文件完整可解析、无 tmp 残留、warn', async () => {
  const file = bindingsFile()
  const now = Date.now()
  const v1 = { people: { '10': { id: 10, at: now, name: 'Ann' } } }
  writeFileSync(file, JSON.stringify(v1, null, 2))
  if (process.platform === 'win32') {
    // Windows：renameSync 覆盖只读目标抛 EPERM（实测确认），tmp+rename 失败时旧文件完好。
    chmodSync(file, 0o400)
  } else {
    // POSIX：父目录只读 → 创建 tmp 新文件抛 EACCES；直接覆盖写已有文件则可能成功，
    // 这正是原子写保护旧文件的场景。
    chmodSync(dirname(file), 0o500)
  }
  const log = newLog()
  try {
    await withBridge(log, [10, 11], async (bridge) => {
      await bridge.processUpdate(messageUpdate(11, 11, '/help'))
    })
  } finally {
    // 恢复权限，保证收尾清理可删
    try {
      if (process.platform === 'win32') chmodSync(file, 0o600)
      else chmodSync(dirname(file), 0o700)
    } catch {}
  }
  // 旧文件完整、仍是合法 JSON、内容未被破坏
  assert.deepEqual(readBindings(file), v1)
  assert.ok(
    bindingWarns(log).some((w) => /saveBindings failed/i.test(w)),
    `保存失败必须 warn，实际 warns=${JSON.stringify(log.warns)}`,
  )
  // 失败路径不留 tmp 残留
  assert.deepEqual(tmpResidue(file), [])
})

test('备份失败不致命（.bak 位置被目录占用）：warn 但主文件仍原子更新', async () => {
  const file = bindingsFile()
  const now = Date.now()
  writeFileSync(file, JSON.stringify({ people: { '10': { id: 10, at: now, name: 'Ann' } } }, null, 2))
  mkdirSync(`${file}.bak`) // copyFileSync(file, file+'.bak') 对已存在目录抛 EPERM/EISDIR
  const log = newLog()
  await withBridge(log, [10, 11], async (bridge) => {
    await bridge.processUpdate(messageUpdate(11, 11, '/help'))
  })
  // 备份失败只 warn，不阻断保存
  assert.ok(
    bindingWarns(log).some((w) => /backup/i.test(w)),
    `备份失败应 warn，实际 warns=${JSON.stringify(log.warns)}`,
  )
  // 主文件仍被原子更新（含 10 与 11）
  const saved = readBindings(file)
  const people = saved.people as Record<string, { id: number }>
  assert.deepEqual(Object.keys(people).sort(), ['10', '11'])
  assert.deepEqual(tmpResidue(file), [])
})

test('多轮 save/load 往返一致', async () => {
  const file = bindingsFile()
  // 轮 1：空文件起步，写入联系人 10
  const log1 = newLog()
  await withBridge(log1, [10], async (bridge) => {
    await bridge.processUpdate(messageUpdate(10, 10, '/help'))
  })
  assert.deepEqual(Object.keys((readBindings(file).people as Record<string, unknown>)).sort(), ['10'])
  // 轮 2：重新加载（新 bridge 实例），再写入联系人 11
  const log2 = newLog()
  await withBridge(log2, [10, 11], async (bridge) => {
    await bridge.processUpdate(messageUpdate(11, 11, '/help'))
  })
  const after2 = readBindings(file)
  assert.deepEqual(Object.keys(after2.people as Record<string, unknown>).sort(), ['10', '11'])
  // 轮 3：再次加载，10 与 11 都在且名字往返保留
  const log3 = newLog()
  await withBridge(log3, [10, 11], async (bridge) => {
    const info = await bridge.describeSettings()
    const byId = new Map(info.people.map((p) => [p.id, p]))
    assert.equal(byId.get(10)?.name, 'Person 10')
    assert.equal(byId.get(11)?.name, 'Person 11')
  })
  assert.deepEqual(Object.keys((readBindings(file).people as Record<string, unknown>)).sort(), ['10', '11'])
})

// ── people TTL / 上限 ─────────────────────────────────────────────────────

test('加载丢弃过期联系人与 at 非有限项（按过期处理）', async () => {
  const file = bindingsFile()
  const now = Date.now()
  writeFileSync(file, JSON.stringify({
    people: {
      '1': { id: 1, at: now - PEOPLE_TTL_MS - 86_400_000, name: 'Old' },
      '2': { id: 2, at: now, name: 'Fresh' },
      '3': { id: 3, at: 'not-a-number', name: 'Bogus' },
      '4': { id: 4, name: 'MissingAt' },
    },
  }, null, 2))
  const log = newLog()
  let ids: number[] = []
  await withBridge(log, [], async (bridge) => {
    const info = await bridge.describeSettings()
    ids = info.people.map((p) => p.id)
  })
  assert.deepEqual(ids, [2], '只保留未过期且 at 有限的联系人')
})

test('超过 PEOPLE_MAX 按 at 最旧淘汰；rememberPerson 写入后同样裁剪', async () => {
  const file = bindingsFile()
  const now = Date.now()
  // 预置 250 人：id 越大 at 越新（间隔 1 分钟）
  const people: Record<string, { id: number; at: number; name: string }> = {}
  for (let id = 1; id <= 250; id += 1) {
    people[String(id)] = { id, at: now - (250 - id) * 60_000, name: `Person ${id}` }
  }
  writeFileSync(file, JSON.stringify({ people }, null, 2))
  const log = newLog()
  let top20: number[] = []
  await withBridge(log, [], async (bridge) => {
    const info = await bridge.describeSettings()
    top20 = info.people.map((p) => p.id)
    // 触发一次保存（resolvePerson → rememberPerson → 裁剪 → saveBindings）
    await bridge.resolvePerson('12345')
  })
  // 加载裁剪：describeSettings 最新 20 人应为 id 250..231
  assert.deepEqual(top20, Array.from({ length: 20 }, (_, i) => 250 - i))
  // 新人 12345 进来后超上限，最旧者被淘汰，文件里恰为 PEOPLE_MAX 人
  const saved = readBindings(file)
  const ids = Object.keys(saved.people as Record<string, { id: number }>).map(Number)
  assert.equal(ids.length, PEOPLE_MAX)
  assert.ok(ids.includes(12345), '新写入的人应保留')
  assert.equal(ids.includes(51), false, '淘汰最旧（id 51 是裁剪后最旧者）')
  assert.equal(ids.includes(250), true, '最新者保留')
})

test('TTL 在保存与响应路径生效：内存过期项不进文件、不进 describeSettings', async () => {
  const file = bindingsFile()
  const t0 = Date.now()
  writeFileSync(file, JSON.stringify({
    people: { '10': { id: 10, at: t0, name: 'Ann' } },
  }, null, 2))
  const log = newLog()
  await withBridge(log, [], async (bridge) => {
    // 此刻未过期：响应里有 10
    const fresh = await bridge.describeSettings()
    assert.deepEqual(fresh.people.map((p) => p.id), [10])
    // 把时间拨到 TTL 之后（内存里的 10 变过期；不触发 rememberPerson，故未裁剪）
    const realNow = Date.now
    Date.now = () => t0 + PEOPLE_TTL_MS + 1000
    try {
      // describeSettings 的响应过滤：过期项不出现
      const stale = await bridge.describeSettings()
      assert.deepEqual(stale.people, [], 'describeSettings 应过滤过期联系人')
      // 保存路径：经 resolvePerson 触发 rememberPerson→裁剪→saveBindings
      await bridge.resolvePerson('777')
    } finally {
      Date.now = realNow
    }
  })
  const saved = readBindings(file)
  const savedPeople = saved.people as Record<string, { id: number }>
  assert.equal('10' in savedPeople, false, '过期项不应被序列化')
  assert.equal('777' in savedPeople, true, '新联系人应保留')
})

// ── 文件权限（POSIX）──────────────────────────────────────────────────────

test('保存后主文件与 .bak 权限收紧为 0600（POSIX）', { skip: process.platform === 'win32' }, async () => {
  const file = bindingsFile()
  const now = Date.now()
  writeFileSync(file, JSON.stringify({ people: { '10': { id: 10, at: now, name: 'Ann' } } }, null, 2))
  const log = newLog()
  await withBridge(log, [10, 11], async (bridge) => {
    await bridge.processUpdate(messageUpdate(11, 11, '/help'))
  })
  assert.equal(statSync(file).mode & 0o777, 0o600, '主文件应为 0600')
  assert.equal(statSync(`${file}.bak`).mode & 0o777, 0o600, '.bak 应与主文件一致 0600')
})