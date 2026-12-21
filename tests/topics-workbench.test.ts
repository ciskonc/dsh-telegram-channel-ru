import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TopicsWorkbench, OVERVIEW_TOPIC_NAME, TOPIC_ICONS } from '../src/topics.ts'
import type { TopicsWorkbenchDeps } from '../src/topics.ts'
import type { Binding, TopicsState } from '../src/bindings-store.ts'
import { convKey } from '../src/topic-key.ts'
import { MSG, TB_NEW_CB, TB_PICK_CB } from '../src/commands.ts'
import type { InlineKeyboardMarkup, TelegramClientLike } from '../src/client.ts'

// 阶段 3：topics 工作台单元测试（直接构造 TopicsWorkbench，注入可控 deps）。
// 覆盖 activate/降级/D8 迁移/改名节流/总览板/tb:new·tb:pick 回调/回滚/D4 绑定规则。
// bridge 接线（start 触发、D11 路由规则、D14、tb: 分发）在 topics-bridge.test.ts。

const TEST_HOME = mkdtempSync(join(tmpdir(), 'tg-topics-wb-'))
process.env.DSH_HOME = TEST_HOME
process.on('exit', () => { try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {} })

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

type Calls = {
  setMySettings: Array<Record<string, unknown>>
  createForumTopic: Array<{ chatId: number; name: string }>
  editForumTopic: Array<{ chatId: number; threadId: number; name: string }>
  pinChatMessage: Array<{ chatId: number; messageId: number }>
  getMeCount: number
  answered: Array<{ id: string; text?: string }>
}
type Sent = { chatId: number; text: string; threadId?: number; replyMarkup?: InlineKeyboardMarkup }
type Edited = { chatId: number; messageId: number; text: string; replyMarkup?: InlineKeyboardMarkup }

function fakeTopicClient(calls: Calls, sent: Sent[], edited: Edited[]): TelegramClientLike {
  let threadSeq = 100
  let msgSeq = 0
  return {
    getMe: async () => { calls.getMeCount += 1; return { id: 1, username: 'testbot' } },
    getUpdates: async () => [],
    setMySettings: async (settings) => { calls.setMySettings.push({ ...settings }); return true },
    createForumTopic: async (chatId: number, name: string) => {
      calls.createForumTopic.push({ chatId, name })
      threadSeq += 1
      return { message_thread_id: threadSeq, name }
    },
    editForumTopic: async (chatId: number, threadId: number, name: string) => {
      calls.editForumTopic.push({ chatId, threadId, name })
      return true
    },
    pinChatMessage: async (chatId: number, messageId: number) => { calls.pinChatMessage.push({ chatId, messageId }); return true },
    unpinChatMessage: async () => true,
    sendMessage: async (chatId: number, text: string, _parseMode?: string, replyMarkup?: InlineKeyboardMarkup, _disable?: boolean, threadId?: number) => {
      sent.push({ chatId, text, replyMarkup, ...(threadId === undefined ? {} : { threadId }) })
      msgSeq += 1
      return { message_id: msgSeq, date: 0, chat: { id: chatId, type: 'private' }, text }
    },
    editMessageText: async (chatId: number, messageId: number, text: string, _parseMode?: string, replyMarkup?: InlineKeyboardMarkup) => {
      edited.push({ chatId, messageId, text, replyMarkup })
      return true
    },
    editMessageReplyMarkup: async () => true,
    deleteMessage: async () => true,
    sendRichMessage: async () => ({ message_id: 0, date: 0, chat: { id: 1, type: 'private' } }),
    sendChatAction: async () => true,
    answerCallbackQuery: async (id: string, text?: string) => { calls.answered.push({ id, text }); return true },
    setMyCommands: async () => true,
    setMyDescription: async () => true,
    setMyShortDescription: async () => true,
    getFile: async (fileId: string) => ({ file_id: fileId, file_unique_id: fileId }),
    downloadFile: async () => new Uint8Array(),
  } as TelegramClientLike
}

type Harness = {
  wb: TopicsWorkbench
  bindings: Map<string, Binding>
  getTopics: () => TopicsState | undefined
  isActive: () => boolean
  calls: Calls
  sent: Sent[]
  edited: Edited[]
  warns: string[]
}

function makeWorkbench(
  overrides: Partial<TopicsWorkbenchDeps> & {
    sessionOptions?: (mapped: Set<string>, max: number) => Promise<Array<{ sessionId: string; title: string }>>
    setMySettingsImpl?: (settings: Record<string, unknown>) => Promise<boolean>
    getMeUsername?: string | undefined
    /** 注入 editMessageText 行为（默认记录并成功）；测试 edit 失败/降级路径用。 */
    editMessageTextImpl?: NonNullable<TelegramClientLike['editMessageText']>
  } = {},
): Harness {
  const calls: Calls = { setMySettings: [], createForumTopic: [], editForumTopic: [], pinChatMessage: [], getMeCount: 0, answered: [] }
  const sent: Sent[] = []
  const edited: Edited[] = []
  const warns: string[] = []
  const bindings = new Map<string, Binding>()
  let topics: TopicsState | undefined
  let active = false
  const baseClient = fakeTopicClient(calls, sent, edited)
  const client: TelegramClientLike = {
    ...baseClient,
    getMe: async () => {
      calls.getMeCount += 1
      // getMeUsername 未传（undefined）→ 默认 'testbot'；显式 '' → 无 username（模拟缺失）。
      const username = overrides.getMeUsername ?? 'testbot'
      return { id: 1, ...(username === '' ? {} : { username }) }
    },
    ...(overrides.setMySettingsImpl === undefined
      ? {}
      : {
        setMySettings: async (settings: Record<string, unknown>) => {
          calls.setMySettings.push({ ...settings })
          return overrides.setMySettingsImpl!({ ...settings })
        },
      }),
    ...(overrides.editMessageTextImpl === undefined
      ? {}
      : { editMessageText: overrides.editMessageTextImpl }),
  }
  const deps: TopicsWorkbenchDeps = {
    client,
    chatId: () => 10,
    getTopics: () => topics,
    setTopics: (t) => { topics = t },
    bindings,
    persist: () => {},
    setActive: (a) => { active = a },
    sessionTitle: (sessionId) => `标题-${sessionId}`,
    sessionOptions: overrides.sessionOptions ?? (async () => []),
    warn: (message) => { warns.push(message) },
    redact: (value) => String(value),
    renameThrottleMs: 20,
    boardThrottleMs: 20,
  }
  return {
    wb: new TopicsWorkbench(deps),
    bindings,
    getTopics: () => topics,
    isActive: () => active,
    calls,
    sent,
    edited,
    warns,
  }
}

// ── 激活（D2/D3）─────────────────────────────────────────────────────────────

test('activate：setMySettings(开) + getMe(username) + 建总览话题 + 板消息带 overviewThreadId', async () => {
  const h = makeWorkbench()
  const ok = await h.wb.activate(10)
  assert.equal(ok, true)
  assert.equal(h.isActive(), true)
  // b. 开启 bot 级话题。
  assert.deepEqual(h.calls.setMySettings, [{
    has_topics_enabled: true,
    has_topic_sidebar: true,
    allows_users_to_create_topics: false,
  }])
  // c. getMe 取 username。
  assert.ok(h.calls.getMeCount >= 1)
  // d. 总览话题 + 板消息。
  assert.deepEqual(h.calls.createForumTopic, [{ chatId: 10, name: OVERVIEW_TOPIC_NAME }])
  const state = h.getTopics()
  assert.ok(state?.overviewThreadId && state.overviewThreadId > 0)
  assert.equal(state?.enabled, true)
  // G9：不调用 pinChatMessage。
  assert.equal(h.calls.pinChatMessage.length, 0, 'G9：默认不 pin')
  // 板消息落在总览话题（threadId = overviewThreadId）。
  const board = h.sent.find((m) => m.text.includes('DSH 会话板'))
  assert.ok(board, 'board message sent')
  assert.equal(board!.threadId, state!.overviewThreadId)
  assert.equal(state!.boardMessageId, 1, 'boardMessageId persisted')
})

test('activate 幂等：重复启动不重复 setMySettings / 不重复建总览话题', async () => {
  const h = makeWorkbench()
  await h.wb.activate(10)
  const overviewFirst = h.getTopics()?.overviewThreadId
  await h.wb.activate(10)
  await h.wb.activate(10)
  // enabled 已 true → 不再 setMySettings；overview 在 → 不再 createForumTopic。
  assert.equal(h.calls.setMySettings.length, 1)
  assert.equal(h.calls.createForumTopic.length, 1)
  assert.equal(h.getTopics()?.overviewThreadId, overviewFirst)
})

test('activate 降级：setMySettings 失败 → topicsActive=false + 回滚 setMySettings(关)', async () => {
  const h = makeWorkbench({
    setMySettingsImpl: async (settings) => {
      if (settings.has_topics_enabled === true) throw new Error('404 method not found')
      return true
    },
  })
  const ok = await h.wb.activate(10)
  assert.equal(ok, false)
  assert.equal(h.isActive(), false)
  // D2：setMySettings(开) 本身失败 → 没有成功开启，无需回滚（只调用了一次开）。
  assert.deepEqual(h.calls.setMySettings.map((s) => s.has_topics_enabled), [true])
})

test('activate 降级：getMe 无 username → 回滚 + topicsActive=false', async () => {
  const h = makeWorkbench({ getMeUsername: '' })
  const ok = await h.wb.activate(10)
  assert.equal(ok, false)
  assert.equal(h.isActive(), false)
  // 已开启话题但拿不到 username（deep link 必需）→ 回滚关闭。
  assert.deepEqual(h.calls.setMySettings.map((s) => s.has_topics_enabled), [true, false])
})

test('activate 降级：Bot API 话题方法缺失 → 直接 false（不开启不回滚）', async () => {
  const bare = makeWorkbench()
  // 移除话题方法，模拟反代不转发（createForumTopic 是可选方法，delete 合法）。
  delete (bare.wb as unknown as { deps: { client: TelegramClientLike } }).deps.client.createForumTopic
  const ok = await bare.wb.activate(10)
  assert.equal(ok, false)
  assert.equal(bare.isActive(), false)
  // 能力检测在 setMySettings 之前 → 不调用 setMySettings（无需回滚）。
  assert.equal(bare.calls.setMySettings.length, 0)
})

// ── 回退（deactivate）─────────────────────────────────────────────────────────

test('deactivate：setMySettings(关) + topicsActive=false + enabled 置 false', async () => {
  const h = makeWorkbench()
  await h.wb.activate(10)
  await h.wb.deactivate()
  assert.equal(h.isActive(), false)
  // 「清 enabled」= 清除 true 状态（置 false），下次启动不再触发回退。
  assert.equal(h.getTopics()?.enabled, false)
  assert.deepEqual(h.calls.setMySettings.map((s) => s.has_topics_enabled), [true, false])
})

// ── D8 迁移（幂等）────────────────────────────────────────────────────────────

test('D8 迁移：旧 :0 绑定 → 建话题 + bySession + 绑定改 convKey + migratedAt', async () => {
  const h = makeWorkbench()
  h.bindings.set('10:0', { chatId: 10, sessionId: 'old-1', label: '旧会话' })
  const ok = await h_activate(h)
  assert.equal(ok, true)
  const state = h.getTopics()
  // 旧绑定迁到话题：建话题（⚪ 空闲图标）+ bySession + 绑定改 convKey。
  assert.ok(state?.migratedAt)
  const entry = state?.bySession['old-1']
  assert.ok(entry && entry.threadId > 0)
  assert.equal(entry?.icon, TOPIC_ICONS.idle)
  assert.equal(h.bindings.get('10:0'), undefined, '旧 :0 绑定被删除')
  assert.equal(h.bindings.get(convKey(10, entry!.threadId))?.sessionId, 'old-1', '绑定改写到话题 convKey')
  assert.equal(h.bindings.get(convKey(10, entry!.threadId))?.threadId, entry!.threadId)
  // 迁移建的话题名带 ⚪ 前缀。
  assert.ok(h.calls.createForumTopic.some((c) => c.name.startsWith(TOPIC_ICONS.idle)), '迁移话题名带 ⚪')
})

async function h_activate(h: Harness): Promise<boolean> {
  return h.wb.activate(10)
}

test('D8 迁移幂等：migratedAt 已设 → 再次 activate 不重复建话题', async () => {
  const h = makeWorkbench()
  h.bindings.set('10:0', { chatId: 10, sessionId: 'old-1', label: '旧' })
  await h_activate(h)
  const topicCountAfterFirst = h.calls.createForumTopic.length
  // 强制清 active 模拟重启（保留 topics 状态含 migratedAt）。
  await h.wb.deactivate()
  const ok = await h_activate(h)
  assert.equal(ok, true)
  // 总览 + 板子会重建（deactivate 不清 overviewThreadId/boardMessageId），但迁移不重做。
  assert.equal(h.getTopics()?.migratedAt !== undefined, true)
  // 迁移话题只建了一次（old-1）。
  const migrationTopics = h.calls.createForumTopic.filter((c) => c.name.startsWith(TOPIC_ICONS.idle))
  assert.equal(migrationTopics.length, 1, '迁移话题不重复建')
  void topicCountAfterFirst
})

test('D8 迁移失败：createForumTopic 抛错 → 保留旧绑定 + 不写 migratedAt（可重试）', async () => {
  const h = makeWorkbenchWithFailingTopic()
  h.bindings.set('10:0', { chatId: 10, sessionId: 'old-1', label: '旧' })
  await h_activate(h)
  const state = h.getTopics()
  assert.equal(state?.migratedAt, undefined, '迁移失败不写 migratedAt')
  assert.equal(h.bindings.get('10:0')?.sessionId, 'old-1', '旧绑定保留')
  assert.equal(state?.bySession['old-1'], undefined, '失败会话不进 bySession')
})

function makeWorkbenchWithFailingTopic(): Harness {
  // 总览话题建成功，但迁移建话题失败：用计数器区分（第 1 次 createForumTopic 是总览）。
  let createCount = 0
  const calls: Calls = { setMySettings: [], createForumTopic: [], editForumTopic: [], pinChatMessage: [], getMeCount: 0, answered: [] }
  const sent: Sent[] = []
  const edited: Edited[] = []
  const bindings = new Map<string, Binding>()
  let topics: TopicsState | undefined
  let active = false
  let seq = 100
  const client: TelegramClientLike = {
    getMe: async () => ({ id: 1, username: 'testbot' }),
    getUpdates: async () => [],
    setMySettings: async () => true,
    createForumTopic: async (chatId: number, name: string) => {
      calls.createForumTopic.push({ chatId, name })
      createCount += 1
      if (createCount > 1) throw new Error('createForumTopic boom') // 总览（第1次）成功，迁移（第2次）失败
      seq += 1
      return { message_thread_id: seq, name }
    },
    editForumTopic: async () => true,
    pinChatMessage: async () => true,
    unpinChatMessage: async () => true,
    sendMessage: async (chatId: number, text: string, _p?: string, rm?: InlineKeyboardMarkup, _d?: boolean, tid?: number) => {
      sent.push({ chatId, text, replyMarkup: rm, ...(tid === undefined ? {} : { threadId: tid }) })
      return { message_id: 1, date: 0, chat: { id: chatId, type: 'private' }, text }
    },
    editMessageText: async () => true,
    editMessageReplyMarkup: async () => true,
    deleteMessage: async () => true,
    sendRichMessage: async () => ({ message_id: 0, date: 0, chat: { id: 1, type: 'private' } }),
    sendChatAction: async () => true,
    answerCallbackQuery: async () => true,
    setMyCommands: async () => true,
    setMyDescription: async () => true,
    setMyShortDescription: async () => true,
    getFile: async (fileId: string) => ({ file_id: fileId, file_unique_id: fileId }),
    downloadFile: async () => new Uint8Array(),
  } as TelegramClientLike
  const deps: TopicsWorkbenchDeps = {
    client,
    chatId: () => 10,
    getTopics: () => topics,
    setTopics: (t) => { topics = t },
    bindings,
    persist: () => {},
    setActive: (a) => { active = a },
    sessionTitle: (sid) => `标题-${sid}`,
    sessionOptions: async () => [],
    warn: () => {},
    redact: (v) => String(v),
    renameThrottleMs: 20,
    boardThrottleMs: 20,
  }
  return { wb: new TopicsWorkbench(deps), bindings, getTopics: () => topics, isActive: () => active, calls, sent, edited, warns: [] }
}

// ── 状态改名（D9，节流）──────────────────────────────────────────────────────

test('D9 改名：turn/start → 🟢；turn/end completed → 🏁；error → ⚠️（节流合并最终态）', async () => {
  const h = makeWorkbench()
  await h_activate(h)
  const state = h.getTopics()!
  state.bySession['s1'] = { threadId: 500, name: '会话一', icon: TOPIC_ICONS.idle }
  state.bySession['s2'] = { threadId: 501, name: '会话二', icon: TOPIC_ICONS.idle }

  h.wb.onTurnStart('s1')
  h.wb.onTurnEnd('s1', 'completed') // 合并：最终态 🏁
  h.wb.onTurnEnd('s2', 'error') // 单独：⚠️
  await sleep(60) // 等节流（20ms）触发

  // 节流：每话题最多一次 editForumTopic；最终态正确。
  const s1Edits = h.calls.editForumTopic.filter((e) => e.threadId === 500)
  const s2Edits = h.calls.editForumTopic.filter((e) => e.threadId === 501)
  assert.equal(s1Edits.length, 1, 's1 节流只改一次')
  assert.ok(s1Edits[0]!.name.startsWith(TOPIC_ICONS.completed), 's1 最终态 🏁')
  assert.equal(s2Edits.length, 1)
  assert.ok(s2Edits[0]!.name.startsWith(TOPIC_ICONS.error), 's2 error → ⚠️')
  assert.ok(s1Edits[0]!.name.includes('会话一'))
})

test('D9 completed 用 🏁：onTurnEnd completed → 话题名 🏁 前缀、state icon 与板行均 🏁', async () => {
  const h = makeWorkbench()
  await h_activate(h)
  const state = h.getTopics()!
  state.bySession['s1'] = { threadId: 700, name: '会话X', icon: TOPIC_ICONS.idle }
  h.wb.onTurnEnd('s1', 'completed')
  assert.equal(state.bySession['s1']!.icon, '🏁', 'state icon 立即为 🏁')
  await sleep(60) // 等改名节流（20ms）与板子节流。
  const rename = h.calls.editForumTopic.find((e) => e.threadId === 700)
  assert.ok(rename, 'editForumTopic called')
  assert.ok(rename!.name.startsWith('🏁 '), `topic name starts with 🏁: ${rename!.name}`)
  assert.equal(rename!.name, '🏁 会话X')
  const lastEdit = h.edited.at(-1)
  assert.ok(lastEdit, 'board edited')
  assert.ok(
    lastEdit!.text.split('\n').some((l) => l.startsWith('🏁 ')),
    'board row shows 🏁',
  )
})

test('旧 state 兼容：icon ✅ 在 activate 时归一化为 🏁 + 触发话题改名（🏁 <title>）；幂等', async () => {
  const h = makeWorkbench()
  await h_activate(h)
  const state = h.getTopics()!
  // 模拟 101 旧持久化：bySession 里 icon 仍为 '✅'（旧 completed icon）。
  state.bySession['s1'] = { threadId: 700, name: '会话X', icon: '✅' }
  h.calls.editForumTopic.length = 0
  await h.wb.deactivate()
  await h_activate(h)
  assert.equal(state.bySession['s1']!.icon, '🏁', 'state icon 归一化为 🏁')
  const rename = h.calls.editForumTopic.find((e) => e.threadId === 700)
  assert.ok(rename, 'legacy ✅ 条目触发改名')
  assert.equal(rename!.name, '🏁 会话X', '改名为 🏁 <title>')
  // 幂等：归一化后再次 activate 不重复改名。
  h.calls.editForumTopic.length = 0
  await h.wb.deactivate()
  await h_activate(h)
  assert.equal(h.calls.editForumTopic.find((e) => e.threadId === 700), undefined, '不再重复改名')
})

test('D9 改名：未激活 / 无 bySession 映射时静默', async () => {
  const h = makeWorkbench()
  h.wb.onTurnStart('s1') // 未激活 → 无操作
  await h_activate(h)
  h.wb.onTurnStart('s1') // 激活但 bySession 无 s1 → 无操作
  await sleep(40)
  assert.equal(h.calls.editForumTopic.length, 0)
})

// ── 总览板（D10/D15）─────────────────────────────────────────────────────────

test('D15 板子：最多 8 行 + 溢出提示 + 每会话 URL 深链按钮 + deepLink 格式', async () => {
  const h = makeWorkbench()
  await h_activate(h)
  const state = h.getTopics()!
  // 造 10 个会话话题（直接写 bySession，绕过建话题）。
  for (let i = 1; i <= 10; i += 1) {
    state.bySession[`s${String(i)}`] = { threadId: 600 + i, name: `会话${String(i)}`, icon: TOPIC_ICONS.idle }
  }
  h.wb.scheduleBoardEdit()
  await sleep(60)
  const lastEdit = h.edited.at(-1)
  assert.ok(lastEdit, 'board edited')
  const lines = lastEdit!.text.split('\n')
  assert.ok(lines[0]!.includes('10 个话题'))
  // 8 行会话 + 标题行 + 溢出提示 = 10 行。
  const topicLines = lines.filter((l) => l.startsWith(TOPIC_ICONS.idle))
  assert.equal(topicLines.length, 8, '最多 8 行会话')
  assert.ok(lines.some((l) => l.includes('另有 2 个')), '溢出提示')
  // URL 按钮：每会话一个「打开话题」→ https://t.me/testbot/<threadId>。
  const buttons = (lastEdit!.replyMarkup?.inline_keyboard ?? []).flat()
  const urlButtons = buttons.filter((b) => typeof b.url === 'string')
  assert.equal(urlButtons.length, 8)
  assert.equal(urlButtons[0]!.url, 'https://t.me/testbot/601')
  // 末尾「➕ 新话题」callback 按钮。
  assert.ok(buttons.some((b) => (b.callback_data ?? '').startsWith(TB_NEW_CB)))
})

test('deepLink：username 缺失时 undefined；激活后格式正确', async () => {
  const h = makeWorkbench({ getMeUsername: '' })
  assert.equal(h.wb.deepLink(100), undefined, '未激活无 username')
  const h2 = makeWorkbench()
  await h_activate(h2)
  assert.equal(h2.wb.deepLink(735581), 'https://t.me/testbot/735581')
  assert.equal(h2.wb.getBotUsername(), 'testbot')
})

test('板子编辑节流：burst 多次 scheduleBoardEdit 只发一次 editMessageText', async () => {
  const h = makeWorkbench()
  await h_activate(h)
  const state = h.getTopics()!
  state.bySession['s1'] = { threadId: 700, name: 'A', icon: TOPIC_ICONS.idle }
  const editsBefore = h.edited.length
  h.wb.scheduleBoardEdit()
  h.wb.scheduleBoardEdit()
  h.wb.scheduleBoardEdit()
  await sleep(60)
  assert.equal(h.edited.length - editsBefore, 1, '节流合并为一次')
})

// ── tb:new / tb:pick 回调（H4）────────────────────────────────────────────────

test('tb:new → tb:pick：列未映射会话、建话题 + 绑定 + 确认链接 + 板子刷新', async () => {
  const options = [
    { sessionId: 'sess-X', title: '会话X' },
    { sessionId: 'sess-Y', title: '会话Y' },
  ]
  const h = makeWorkbench({ sessionOptions: async (mapped) => options.filter((o) => !mapped.has(o.sessionId)) })
  await h_activate(h)
  const state = h.getTopics()!
  const overview = state.overviewThreadId!
  // 板子里的「➕ 新话题」token。
  const boardMsg = h.sent.find((m) => m.text.includes('DSH 会话板'))!
  const newBtn = (boardMsg.replyMarkup?.inline_keyboard ?? []).flat().find((b) => (b.callback_data ?? '').startsWith(TB_NEW_CB))
  assert.ok(newBtn)
  const newData = newBtn!.callback_data!

  // H4：非总览话题点 tb:new → 拒绝。
  await h.wb.handleCallback(10, 999, newData, 'cb0')
  assert.ok(h.calls.answered.some((a) => a.text === '请在总览话题操作'))

  // 总览话题点 tb:new → 发选择列表。
  h.sent.length = 0
  const handled = await h.wb.handleCallback(10, overview, newData, 'cb1')
  assert.equal(handled, true)
  const pickMsg = h.sent.find((m) => m.text === MSG.TOPICS_PICK_PROMPT)
  assert.ok(pickMsg, 'pick prompt sent')
  assert.equal(pickMsg!.threadId, overview)
  const pickBtns = (pickMsg!.replyMarkup?.inline_keyboard ?? []).flat()
  assert.equal(pickBtns.length, 2)
  const pickData = pickBtns[0]!.callback_data!
  assert.ok(pickData.startsWith(TB_PICK_CB))

  // tb:pick → 建话题 + 绑定 + 确认链接。
  h.sent.length = 0
  await h.wb.handleCallback(10, overview, pickData, 'cb2')
  assert.ok(state.bySession['sess-X'], 'bySession recorded')
  assert.equal(h.bindings.get(convKey(10, state.bySession['sess-X']!.threadId))?.sessionId, 'sess-X', 'bound to new topic')
  const confirm = h.sent.find((m) => m.text.includes('已为「会话X」新建话题'))
  assert.ok(confirm, 'confirmation sent')
  const openBtn = (confirm!.replyMarkup?.inline_keyboard ?? []).flat().find((b) => typeof b.url === 'string')
  assert.equal(openBtn!.url, `https://t.me/testbot/${String(state.bySession['sess-X']!.threadId)}`)
})

test('tb: 回调 H4：过期 token / 已映射会话 → 拒绝', async () => {
  const options = [{ sessionId: 'sess-X', title: '会话X' }]
  const h = makeWorkbench({ sessionOptions: async () => options })
  await h_activate(h)
  const state = h.getTopics()!
  const overview = state.overviewThreadId!
  // 过期 token（伪造）。
  await h.wb.handleCallback(10, overview, `${TB_NEW_CB}deadbeef`, 'cb0')
  assert.ok(h.sent.some((m) => m.text === MSG.PICKER_STALE), 'stale token → PICKER_STALE')
  // 已映射会话 → 拒绝 + 给已有话题链接。
  state.bySession['sess-X'] = { threadId: 888, name: '会话X', icon: TOPIC_ICONS.idle }
  // 先取板子的 tb:new token（板消息还在 sent 里），再清空 stale 消息走有效流程。
  const newBtnData = await grabNewTopicData(h)
  h.sent.length = 0
  await h.wb.handleCallback(10, overview, newBtnData, 'cb1')
  // 不再清空：tb:new 刚发的选择列表要在 sent 里供下面取 pick 按钮。
  const pickMsg = h.sent.find((m) => m.text === MSG.TOPICS_PICK_PROMPT)!
  const pickData = (pickMsg.replyMarkup?.inline_keyboard ?? []).flat()[0]!.callback_data!
  await h.wb.handleCallback(10, overview, pickData, 'cb2')
  assert.ok(h.sent.some((m) => m.text === MSG.TOPICS_SESSION_HAS_TOPIC), 'already-mapped → refuse with link')
})

async function grabNewTopicData(h: Harness): Promise<string> {
  const boardMsg = h.sent.find((m) => m.text.includes('DSH 会话板'))!
  return (boardMsg.replyMarkup?.inline_keyboard ?? []).flat().find((b) => (b.callback_data ?? '').startsWith(TB_NEW_CB))!.callback_data!
}

// ── D4 绑定规则 ──────────────────────────────────────────────────────────────

test('D4 findTopicConflict：已映射到别的话题 → 冲突；同话题 / 未映射 → 无冲突', async () => {
  const h = makeWorkbench()
  await h_activate(h)
  const state = h.getTopics()!
  state.bySession['sX'] = { threadId: 900, name: 'X', icon: TOPIC_ICONS.idle }
  assert.deepEqual(h.wb.findTopicConflict(900, 'sX'), undefined, '同话题无冲突')
  assert.deepEqual(h.wb.findTopicConflict(901, 'sX'), { threadId: 900 }, '别的话题冲突')
  assert.equal(h.wb.findTopicConflict(900, 'unmapped'), undefined, '未映射无冲突')
})

test('D4 onSessionBound：话题绑定更新 bySession + 移除旧会话映射', async () => {
  const h = makeWorkbench()
  await h_activate(h)
  const state = h.getTopics()!
  // 当前话题 950 已绑旧会话 oldX。
  state.bySession['oldX'] = { threadId: 950, name: '旧', icon: TOPIC_ICONS.idle }
  h.bindings.set('10:950', { chatId: 10, threadId: 950, sessionId: 'oldX', label: '旧' })
  // 重绑到 newX。
  h.wb.onSessionBound(10, 950, 'newX')
  assert.equal(state.bySession['oldX'], undefined, '旧会话映射移除')
  assert.equal(state.bySession['newX']?.threadId, 950, '新会话映射到当前话题')
  // 主线程绑定（threadId undefined）不动 bySession。
  h.wb.onSessionBound(10, undefined, 'mainX')
  assert.equal(state.bySession['mainX'], undefined)
})

test('D12 onSessionUnbound / onSessionArchived：移除映射；归档改名 📁', async () => {
  const h = makeWorkbench()
  await h_activate(h)
  const state = h.getTopics()!
  state.bySession['sU'] = { threadId: 960, name: '待解绑', icon: TOPIC_ICONS.idle }
  state.bySession['sA'] = { threadId: 961, name: '待归档', icon: TOPIC_ICONS.idle }
  h.wb.onSessionUnbound('sU')
  assert.equal(state.bySession['sU'], undefined)
  await h.wb.onSessionArchived('sA')
  assert.equal(state.bySession['sA'], undefined, '归档后移除映射')
  const archEdit = h.calls.editForumTopic.find((e) => e.threadId === 961)
  assert.ok(archEdit)
  assert.ok(archEdit!.name.startsWith(TOPIC_ICONS.archived), '归档改名 📁')
  assert.ok(archEdit!.name.includes('已归档 · 待归档'))
})

// ── /board 与总览文本（D11）───────────────────────────────────────────────────

test('handleBoardCommand：总览话题刷新板子；会话话题回提示（带总览深链）', async () => {
  const h = makeWorkbench()
  await h_activate(h)
  const state = h.getTopics()!
  const overview = state.overviewThreadId!
  h.sent.length = 0
  h.edited.length = 0
  await h.wb.handleBoardCommand(10, overview)
  await sleep(60)
  assert.ok(h.edited.length >= 1, 'overview /board refreshes board')
  assert.equal(h.sent.length, 0, 'overview /board 不发提示')

  h.sent.length = 0
  await h.wb.handleBoardCommand(10, 123) // 会话话题
  const hint = h.sent.find((m) => m.text === MSG.TOPICS_BOARD_HINT)
  assert.ok(hint, 'session-topic /board gives hint')
  const linkBtn = (hint!.replyMarkup?.inline_keyboard ?? []).flat().find((b) => typeof b.url === 'string')
  assert.equal(linkBtn!.url, `https://t.me/testbot/${String(overview)}`)
  assert.equal(hint!.threadId, 123)
})

test('/board 即时刷新：总览 /board 立即 edit，且清除待执行的节流定时器（不重复 flush）', async () => {
  const h = makeWorkbench()
  await h_activate(h)
  await sleep(40) // 让 activate 末尾的 scheduleBoardEdit flush 完成。
  const state = h.getTopics()!
  h.edited.length = 0
  h.sent.length = 0
  // 先排一个节流刷新（boardTimer 待执行），随即显式 /board。
  h.wb.scheduleBoardEdit()
  await h.wb.handleBoardCommand(10, state.overviewThreadId!)
  await sleep(60) // 超过 boardThrottleMs(20)：若定时器未被清除，会再 flush 一次。
  assert.equal(h.edited.length, 1, 'refreshBoardNow 立即刷新一次，待执行定时器被清除')
  assert.equal(h.sent.filter((m) => m.text.includes('DSH 会话板')).length, 0, 'edit 成功不重发板子消息')
})

test('/board 容错：edit 报「message is not modified」→ 静默（不重发、不记降级 warn）', async () => {
  const h = makeWorkbench({
    editMessageTextImpl: async () => {
      throw new Error('Bad Request: message is not modified: specified new message content is the same')
    },
  })
  await h_activate(h)
  await sleep(40) // activate 的 flush 同样走 not-modified → 静默。
  h.sent.length = 0
  h.warns.length = 0
  await h.wb.handleBoardCommand(10, h.getTopics()!.overviewThreadId!)
  await sleep(40)
  assert.equal(h.sent.length, 0, 'not-modified 不重发板子消息')
  assert.ok(!h.warns.some((w) => w.includes('board edit failed')), 'not-modified 不记降级 warn')
})

test('/board 降级：edit 报 not-found 等错误 → 重发板子消息并更新 boardMessageId', async () => {
  let failEdit = false
  const h = makeWorkbench({
    editMessageTextImpl: async () => {
      if (failEdit) throw new Error('Bad Request: message to edit not found')
      return true
    },
  })
  await h_activate(h)
  await sleep(40) // 激活阶段 failEdit=false，flush 成功。
  const state = h.getTopics()!
  const overview = state.overviewThreadId!
  const oldBoardId = state.boardMessageId
  failEdit = true
  h.sent.length = 0
  h.warns.length = 0
  await h.wb.handleBoardCommand(10, overview)
  await sleep(40)
  const resend = h.sent.find((m) => m.text.includes('DSH 会话板'))
  assert.ok(resend, 'edit 失败 → 降级重发板子消息')
  assert.equal(resend!.threadId, overview, '重发落在总览话题')
  assert.ok(state.boardMessageId !== undefined && state.boardMessageId !== oldBoardId, 'boardMessageId 更新为新消息')
  assert.ok(h.warns.some((w) => w.includes('board edit failed')), '降级记 warn')
})

test('/board 降级：板消息丢失（boardMessageId 缺失）→ 总览 /board 直接重发板子', async () => {
  const h = makeWorkbench()
  await h_activate(h)
  await sleep(40)
  const state = h.getTopics()!
  state.boardMessageId = undefined // 模拟板消息被删 / 旧状态无 id。
  h.sent.length = 0
  await h.wb.handleBoardCommand(10, state.overviewThreadId!)
  await sleep(40)
  const resend = h.sent.find((m) => m.text.includes('DSH 会话板'))
  assert.ok(resend, '板消息缺失 → 重发')
  assert.equal(resend!.threadId, state.overviewThreadId)
  assert.ok(state.boardMessageId !== undefined, '重发后 boardMessageId 恢复')
})

test('handleOverviewText：总览话题纯文本 → 提示（落在总览话题）', async () => {
  const h = makeWorkbench()
  await h_activate(h)
  const overview = h.getTopics()!.overviewThreadId!
  h.sent.length = 0
  await h.wb.handleOverviewText(10)
  const hint = h.sent.at(-1)
  assert.equal(hint?.text, MSG.TOPICS_OVERVIEW_HINT)
  assert.equal(hint?.threadId, overview)
})

// ── isOverviewThread / topicForSession ───────────────────────────────────────

test('isOverviewThread / topicForSession 语义', async () => {
  const h = makeWorkbench()
  assert.equal(h.wb.isOverviewThread(100), false, '未激活无总览')
  await h_activate(h)
  const overview = h.getTopics()!.overviewThreadId!
  assert.equal(h.wb.isOverviewThread(overview), true)
  assert.equal(h.wb.isOverviewThread(overview + 1), false)
  assert.equal(h.wb.isOverviewThread(undefined), false)
  const state = h.getTopics()!
  state.bySession['sZ'] = { threadId: 970, name: 'Z', icon: TOPIC_ICONS.idle }
  assert.deepEqual(h.wb.topicForSession('sZ'), { threadId: 970 })
  assert.equal(h.wb.topicForSession('nope'), undefined)
})
