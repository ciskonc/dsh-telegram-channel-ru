import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { TelegramBridge } from '../src/bridge.ts'
import type { InlineKeyboardMarkup, TelegramClientLike, TelegramUpdate } from '../src/client.ts'
import { MSG } from '../src/commands.ts'

// M6 守护测试：遍历所有生成点的 inline keyboard，断言 callback_data 的
// 字节上限、token/nonce 格式与无状态白名单；并验证旧格式/跨快照回调一律
// 按 PICKER_STALE 处理、不执行任何副作用。catalog 回退到磁盘存储，必须
// 把 DSH_HOME 指向空目录隔离（同 bridge.test.ts）。
const TEST_HOME = mkdtempSync(join(tmpdir(), 'tg-callbacks-test-'))
process.env.DSH_HOME = TEST_HOME
process.env.DSH_TELEGRAM_BINDINGS_FILE = join(TEST_HOME, 'bindings.json')
process.on('exit', () => {
  try { rmSync(TEST_HOME, { recursive: true, force: true }) } catch {}
})

type SentMessage = {
  chatId: number
  text: string
  parseMode?: string
  replyMarkup?: InlineKeyboardMarkup
}

function rpcOk<T>(value: T) {
  return { rpcId: 'x', result: { ok: true as const, value } }
}

/** 有状态按钮：`<prefix><8位hex token>:` 前缀；通知操作按钮：不透明 nonce。 */
const STATEFUL_CALLBACK = /^(ws|sid|arc|arcl|ns|unarc|mdl|eff|hist|ht):[0-9a-f]{8}:/
const NONCE_CALLBACK = /^nt:act:[0-9a-f]{12}$/
/** 无状态白名单（不依赖任何快照，点了也不需要校验归属）。 */
const STATELESS = new Set(['last', 'nw', 'bs', 'mb', 'wb'])

/**
 * 守护断言：① 所有 callback_data 的 UTF-8 字节长度 ≤64；② 有状态按钮带
 * token/nonce；③ 无状态按钮仅白名单（q:/ap: 依赖 per-chat pending 映射，
 * 单独按字节上限断言）；④ 生成物不得出现 bind:/me:/裸 sessionId。
 */
function assertWellFormed(label: string, keyboard: InlineKeyboardMarkup, forbidden: readonly string[]): void {
  for (const row of keyboard.inline_keyboard) {
    for (const button of row) {
      const data = button.callback_data
      assert.equal(typeof data, 'string', `${label}: button without callback_data`)
      assert.ok(data!.length > 0, `${label}: empty callback_data`)
      assert.ok(
        Buffer.byteLength(data!, 'utf8') <= 64,
        `${label}: callback_data exceeds 64 bytes (${Buffer.byteLength(data!, 'utf8')}): ${data}`,
      )
      const stateful = STATEFUL_CALLBACK.test(data!) || NONCE_CALLBACK.test(data!)
      const stateless = STATELESS.has(data!)
      const mapped = data!.startsWith('q:') || data!.startsWith('ap:')
      assert.ok(
        stateful || stateless || mapped,
        `${label}: callback_data carries neither token nor nonce and is not whitelisted: ${data}`,
      )
      for (const bad of forbidden) {
        assert.ok(!data!.includes(bad), `${label}: callback_data leaks ${bad}: ${data}`)
      }
    }
  }
}

function messageUpdate(chatId: number, userId: number, text: string, updateId: number): TelegramUpdate {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 0,
      chat: { id: chatId, type: 'private' },
      from: { id: userId },
      text,
    },
  }
}

function callbackUpdate(chatId: number, userId: number, data: string, updateId: number): TelegramUpdate {
  return {
    update_id: updateId,
    callback_query: {
      id: `cq-${updateId}`,
      from: { id: userId },
      message: { message_id: 1, date: 0, chat: { id: chatId, type: 'private' } },
      data,
    },
  }
}

type Harness = {
  bridge: TelegramBridge
  sent: SentMessage[]
  answered: Array<{ id: string; text?: string }>
  modelSelectCalls: unknown[]
  unarchiveCalls: string[]
  emit: (sessionId: string, event: unknown) => Promise<void>
  questionHook: ((request: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  approvalHook: ((request: unknown, next: () => Promise<string>) => Promise<string>) | undefined
}

/**
 * 一个能触达全部生成点的夹具：两个 live 会话（一个工作区带归档会话）、
 * apiProxy 目录/模型、sessionController 历史页、ask/approval 钩子。
 */
/** S 态（DSH 0.3）模型目录：reasoner 带 high/max 两档 effort，chat 零档。 */
function modelCatalog() {
  return {
    default: { provider: 'deepseek', model: 'reasoner', reasoningEffort: 'high' },
    routableProviders: ['deepseek'],
    groups: [{
      id: 'deepseek',
      name: 'DeepSeek',
      models: [
        { id: 'reasoner', name: 'Reasoner', reasoning: { efforts: [{ id: 'high', name: 'High' }, { id: 'max', name: 'Max' }] } },
        { id: 'chat', name: 'Chat' },
      ],
    }],
    failures: [],
  }
}

function harness(): Harness {
  const sent: SentMessage[] = []
  const answered: Array<{ id: string; text?: string }> = []
  // S 态仅会话写追踪：/model 走 agent.model.select（裸 normalized），不再走旧官方会话选择。
  const modelSelectCalls: unknown[] = []
  const unarchiveCalls: string[] = []
  let sessionListener: ((session: { id: ReturnType<typeof SessionId> }, event: unknown) => void) | undefined
  let questionHook: ((request: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  let approvalHook: ((request: unknown, next: () => Promise<string>) => Promise<string>) | undefined
  const agent = {
    id: SessionId('cb-alpha'),
    session: {
      header: { cwd: 'D:/proj-alpha' },
      meta: { cwd: 'D:/proj-alpha' },
      events: [{ type: 'session/title', data: { title: '阿尔法' } }],
      seq: 1,
    },
    // S 态仅会话写原语：/model 经 agent.model.select 落 model/selection（同值 no-op 时 seq 不变）。
    model: {
      current: () => ({ provider: 'deepseek', model: 'reasoner', reasoningEffort: 'high' }),
      select: (sel: unknown) => {
        modelSelectCalls.push(sel)
        ;(agent.session as { seq: number }).seq += 1
      },
    },
    followup() {},
  }
  const client: TelegramClientLike = {
    getMe: async () => ({ id: 1 }),
    getUpdates: async () => [],
    sendMessage: async (chatId, text, parseMode, replyMarkup) => {
      sent.push({ chatId, text, parseMode, replyMarkup })
      return { message_id: sent.length, date: 0, chat: { id: chatId, type: 'private' }, text }
    },
    sendRichMessage: async (chatId: number, markdown: string) => ({ message_id: 1, date: 0, chat: { id: chatId, type: 'private' }, text: markdown }),
    sendChatAction: async () => true,
    answerCallbackQuery: async (id, text) => {
      answered.push({ id, text })
      return true
    },
    setMyCommands: async () => true,
    setMyDescription: async () => true,
    setMyShortDescription: async () => true,
    getFile: async (fileId: string) => ({ file_id: fileId, file_unique_id: fileId, file_path: `path/${fileId}` }),
    downloadFile: async () => new Uint8Array([1, 2, 3]),
  }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [agent],
      roots: () => [agent],
      get: (id: ReturnType<typeof SessionId>) => (String(id) === 'cb-alpha' ? agent : undefined),
    },
    apiProxy: {
      workspace: {
        list: async () => rpcOk({
          items: [
            { workspaceId: 'w-alpha', path: 'D:/proj-alpha', title: 'Alpha', sessionIds: ['cb-alpha', 'cb-archived'] },
            { workspaceId: 'w-beta', path: 'D:/proj-beta', title: 'Beta', sessionIds: ['cb-beta'] },
          ],
          archivedSessionIds: ['cb-archived'],
        }),
      },
      sessions: {
        list: async () => rpcOk({
          items: [
            { sessionId: 'cb-alpha', updatedAt: 3, running: true, blank: false, cwd: 'D:/proj-alpha', projections: { values: { title: '阿尔法' } } },
            { sessionId: 'cb-archived', updatedAt: 2, running: false, blank: false, cwd: 'D:/proj-alpha', projections: { values: { title: '归档会话' } } },
            { sessionId: 'cb-beta', updatedAt: 1, running: false, blank: false, cwd: 'D:/proj-beta', projections: { values: { title: '贝塔' } } },
          ],
        }),
      },
    },
    get(name: string) {
      if (name === 'sessionController') {
        return {
          // S 态公开会话解析（/model 仅会话路径的入口）；page 供 /history。
          resolveAgent: async () => ({ agent }),
          page: async () => ({
            records: [
              { event: { type: 'user/message', seq: 0, data: { source: { kind: 'user' }, message: { content: [{ type: 'text', text: '问题' }] } } } },
              { event: { type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'reasoning', text: '思考' }, { type: 'text', text: '回答' }] } } } },
              { event: { type: 'tool/call', seq: 2, data: { name: 'read_file', arguments: '{}' } } },
              { event: { type: 'assistant/message', seq: 3, data: { message: { content: [{ type: 'text', text: '第二个回答' }] } } } },
            ],
            hasMore: true,
          }),
        }
      }
      if (name === 'workspaceRegistry') {
        return { unarchiveSession: async (id: string) => { unarchiveCalls.push(id) } }
      }
      // S 态（DSH 0.3）模型服务：目录 + 校验；全局默认/配置仅存在性（/model 绝不触碰）。
      if (name === 'modelController') {
        return { catalog: async () => modelCatalog() }
      }
      if (name === 'llm') {
        return {
          isModelInCatalog: async () => true,
          resolveCallConfig: async (c: Record<string, unknown>) => ({ ...c }),
        }
      }
      if (name === 'agentDefaultModel') {
        return { currentSelection: async () => ({ provider: 'g', model: 'gm' }), saveSelection: async () => {} }
      }
      if (name === 'configEditor') {
        return { edit: async () => {} }
      }
      return undefined
    },
    on(event: string, handler: (...args: any[]) => unknown) {
      if (event === 'session/event') sessionListener = handler as typeof sessionListener
      if (event === 'user-questions/request') questionHook = handler as typeof questionHook
      if (event === 'approval/request') approvalHook = handler as typeof approvalHook
      return () => {}
    },
  }
  const bridge = new TelegramBridge(ctx as any, {
    token: 't',
    allowedUserIds: [1],
    allowAllUsers: false,
    client,
    sleep: async () => {},
    completionNoticeDelayMs: 0,
  })
  const persistence = bridge as unknown as { loadBindings: () => void; saveBindings: () => void }
  persistence.loadBindings = () => {}
  persistence.saveBindings = () => {}
  bridge.start()
  return {
    bridge,
    sent,
    answered,
    modelSelectCalls,
    unarchiveCalls,
    emit: async (sessionId: string, event: unknown): Promise<void> => {
      sessionListener?.({ id: SessionId(sessionId) }, event)
      await new Promise<void>((resolve) => setTimeout(resolve, 30))
    },
    questionHook,
    approvalHook,
  }
}

let nextUpdateId = 1000
function nextUid(): number {
  nextUpdateId += 1
  return nextUpdateId
}

/** 最后一条带 inline keyboard 的消息的键盘。 */
function lastKeyboard(sent: SentMessage[]): InlineKeyboardMarkup {
  for (let i = sent.length - 1; i >= 0; i--) {
    const keyboard = sent[i]!.replyMarkup?.inline_keyboard
    if (keyboard?.length) return sent[i]!.replyMarkup!
  }
  assert.fail('no message with an inline keyboard was sent')
}

/** 从实际 replyMarkup 取匹配按钮并回放点击；返回 callback_data。 */
async function click(
  h: Harness,
  match: (button: { text: string; callback_data?: string }) => boolean,
): Promise<string> {
  const keyboard = lastKeyboard(h.sent)
  const button = keyboard.inline_keyboard.flat()
    .find((b) => b.callback_data !== undefined && match(b))
  assert.ok(button?.callback_data !== undefined, `no button matched; saw ${JSON.stringify(keyboard.inline_keyboard.flat())}`)
  await h.bridge.processUpdate(callbackUpdate(10, 1, button.callback_data!, nextUid()))
  return button.callback_data!
}

const byPrefix = (prefix: string) => (b: { callback_data?: string }): boolean =>
  b.callback_data !== undefined && b.callback_data.startsWith(prefix)

/** 经真实选择器流程绑定到 cb-alpha（/sessions → 工作区 → 会话）。 */
async function bindViaPicker(h: Harness): Promise<void> {
  await h.bridge.processUpdate(messageUpdate(10, 1, '/sessions', nextUid()))
  await click(h, byPrefix('ws:'))
  await click(h, byPrefix('sid:'))
}

// 生成物不得出现的内容：legacy 前缀与裸 sessionId。
const FORBIDDEN = ['bind:', 'me:', 'cb-alpha', 'cb-archived', 'cb-beta'] as const

test('M6 守护：所有生成点的 inline keyboard ≤64 字节且只带 token/nonce/白名单', async (t) => {
  const h = harness()
  t.after(async () => { await h.bridge.stop() })
  const seen: Array<{ name: string; kb: InlineKeyboardMarkup }> = []
  const collect = (name: string): void => {
    seen.push({ name, kb: lastKeyboard(h.sent) })
  }

  // 1. workspace picker（/sessions）
  await h.bridge.processUpdate(messageUpdate(10, 1, '/sessions', nextUid()))
  collect('workspace')
  // 2. session picker（点工作区按钮；Alpha 有 1 个归档会话 → arcl 按钮）
  await click(h, byPrefix('ws:'))
  collect('session')
  // 3. 工作区归档列表（点 arcl 按钮 → unarc/bs）
  await click(h, byPrefix('arcl:'))
  collect('archived-in-ws')
  // 4. /find 结果（sid 按钮）
  await h.bridge.processUpdate(messageUpdate(10, 1, '/find 阿尔法', nextUid()))
  collect('find')
  // 5. 绑定后 /model（mdl 按钮）
  await click(h, byPrefix('sid:'))
  await h.bridge.processUpdate(messageUpdate(10, 1, '/model', nextUid()))
  collect('model')
  // 6. effort picker（点多 effort 的 reasoner → eff/mb）
  await click(h, byPrefix('mdl:'))
  collect('effort')
  // 7. /history（hist/ht）
  await h.bridge.processUpdate(messageUpdate(10, 1, '/history', nextUid()))
  collect('history')
  // 8. 完成通知（nt:act + last；绑定 chat 才有操作按钮）
  await h.emit('cb-alpha', { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  collect('notice')
  // 9. ask（q: 映射按钮，multiSelect 覆盖 :d）
  assert.ok(h.questionHook, 'question hook registered')
  void h.questionHook!({
    agent: { id: SessionId('cb-alpha') },
    questions: [{ id: 'mode', question: '选一个模式', multiSelect: true, options: [{ label: '快' }, { label: '稳' }] }],
  }, () => new Promise<never>(() => {}))
  await new Promise<void>((resolve) => setTimeout(resolve, 30))
  collect('ask')
  // 10. approval（ap: 映射按钮）
  assert.ok(h.approvalHook, 'approval hook registered')
  void h.approvalHook!({
    agent: { id: SessionId('cb-alpha') },
    toolName: 'bash',
    reason: '需要确认',
  }, () => new Promise<string>(() => {}))
  await new Promise<void>((resolve) => setTimeout(resolve, 30))
  collect('approval')

  assert.equal(seen.length, 10, 'all ten generator surfaces were collected')
  for (const { name, kb } of seen) assertWellFormed(name, kb, FORBIDDEN)
  // 逐个生成面都实际产出了按钮（防止「收集到空键盘」的假阳性）。
  for (const { name, kb } of seen) {
    assert.ok(kb.inline_keyboard.flat().length > 0, `${name}: keyboard is empty`)
  }
})

test('M6：/sessions 的会话按钮在 /find 之后过期（token 校验），不绑定', async (t) => {
  const h = harness()
  t.after(async () => { await h.bridge.stop() })
  await h.bridge.processUpdate(messageUpdate(10, 1, '/sessions', nextUid()))
  await click(h, byPrefix('ws:'))
  // 记下 session picker 的会话按钮（不点）。
  const staleSid = lastKeyboard(h.sent).inline_keyboard.flat()
    .find((b) => b.callback_data?.startsWith('sid:'))!.callback_data!
  // /find 推进了 picker（新 token），旧按钮必须失效。
  await h.bridge.processUpdate(messageUpdate(10, 1, '/find 阿尔法', nextUid()))
  await h.bridge.processUpdate(callbackUpdate(10, 1, staleSid, nextUid()))
  assert.ok(h.sent.some((m) => m.text === MSG.PICKER_STALE), 'stale button answers PICKER_STALE')
  assert.ok(!h.sent.some((m) => m.text.startsWith('会话已绑定')), 'stale button must not bind')
  assert.ok(h.answered.some((a) => a.text === '列表已过期'), 'callback is answered as stale')
})

test('M6：旧格式回调（sid:0/unarc:0/me:0/bind:x 等）一律提示过期且无副作用', async (t) => {
  const h = harness()
  t.after(async () => { await h.bridge.stop() })
  const legacy = [
    'sid:0', 'unarc:0', 'me:0', 'me:1', 'bind:cb-alpha', 'bind:whatever',
    'ws:0', 'arc:0', 'arcl:0', 'ns:0', 'mdl:0', 'eff:0', 'hist:0', 'ht:off', 'ht:on',
  ]
  for (const data of legacy) {
    await h.bridge.processUpdate(callbackUpdate(10, 1, data, nextUid()))
  }
  // 每个旧格式都得到「列表已过期」应答 + PICKER_STALE 消息。
  assert.equal(h.answered.filter((a) => a.text === '列表已过期').length, legacy.length)
  assert.equal(h.sent.filter((m) => m.text === MSG.PICKER_STALE).length, legacy.length)
  // 无副作用：未绑定、未切模型、未恢复归档、未改工具调用偏好。
  assert.ok(!h.sent.some((m) => m.text.startsWith('会话已绑定')), 'no bind happened')
  assert.equal(h.modelSelectCalls.length, 0, 'no model was selected')
  assert.equal(h.unarchiveCalls.length, 0, 'nothing was unarchived')
  assert.ok(!h.sent.some((m) => m.text.includes('工具调用')), 'history tool pref untouched')
})

test('M6：同一快照内点击正常（/sessions → 工作区 → 会话 → 绑定）', async (t) => {
  const h = harness()
  t.after(async () => { await h.bridge.stop() })
  await bindViaPicker(h)
  assert.ok(h.sent.some((m) => m.text.startsWith('会话已绑定')), 'same-snapshot click binds')
  const bindings = (h.bridge as unknown as { bindings: Map<string, unknown> }).bindings
  // 阶段 2 话题化：绑定键为 convKey（主线程 = "10:0"）。
  assert.ok(bindings.has('10:0'), 'binding is recorded')
})

test('M6：eff:<token> 切换成功后旧 model token 失效', async (t) => {
  const h = harness()
  t.after(async () => { await h.bridge.stop() })
  await bindViaPicker(h)
  await h.bridge.processUpdate(messageUpdate(10, 1, '/model', nextUid()))
  const staleModelButton = await click(h, byPrefix('mdl:'))
  // reasoner 有 2 个 effort → effort picker。
  assert.ok(h.sent.some((m) => m.text.includes('推理深度')), 'effort picker shown')
  await click(h, (b) => b.callback_data!.startsWith('eff:') && b.callback_data!.endsWith(':1'))
  assert.equal(h.modelSelectCalls.length, 1, 'effort applied')
  // 仅会话写：agent.model.select 收到裸 normalized（无 sessionId）。
  assert.deepEqual(h.modelSelectCalls[0], {
    provider: 'deepseek',
    model: 'reasoner',
    reasoningEffort: 'max',
  })
  // 切换成功后 picker 作废：旧 model token 再点 → PICKER_STALE，不再调模型。
  h.sent.length = 0
  await h.bridge.processUpdate(callbackUpdate(10, 1, staleModelButton, nextUid()))
  assert.ok(h.sent.some((m) => m.text === MSG.PICKER_STALE), 'stale model token goes stale')
  assert.equal(h.modelSelectCalls.length, 1, 'stale model token does not re-apply')
})

test('M6：归档列表的 unarc 按钮跨快照过期', async (t) => {
  const h = harness()
  t.after(async () => { await h.bridge.stop() })
  await h.bridge.processUpdate(messageUpdate(10, 1, '/archived', nextUid()))
  const staleUnarc = lastKeyboard(h.sent).inline_keyboard.flat()
    .find((b) => b.callback_data?.startsWith('unarc:'))!.callback_data!
  // /sessions 推进 picker（新 token），旧 unarc 按钮必须失效。
  await h.bridge.processUpdate(messageUpdate(10, 1, '/sessions', nextUid()))
  await h.bridge.processUpdate(callbackUpdate(10, 1, staleUnarc, nextUid()))
  assert.ok(h.sent.some((m) => m.text === MSG.PICKER_STALE), 'stale unarc goes stale')
  assert.equal(h.unarchiveCalls.length, 0, 'stale unarc does not restore')
  // 同一快照内点击正常：重新 /archived 并立刻点击。
  await h.bridge.processUpdate(messageUpdate(10, 1, '/archived', nextUid()))
  await click(h, byPrefix('unarc:'))
  assert.deepEqual(h.unarchiveCalls, ['cb-archived'], 'same-snapshot unarc restores')
})

test('M6：hist/ht 按钮在新历史页后过期', async (t) => {
  const h = harness()
  t.after(async () => { await h.bridge.stop() })
  await bindViaPicker(h)
  await h.bridge.processUpdate(messageUpdate(10, 1, '/history', nextUid()))
  const earlier = lastKeyboard(h.sent).inline_keyboard.flat()
    .find((b) => b.callback_data?.startsWith('hist:'))!.callback_data!
  const toggle = lastKeyboard(h.sent).inline_keyboard.flat()
    .find((b) => b.callback_data?.startsWith('ht:'))!.callback_data!
  // 重新 /history：新 token，旧按钮失效。
  await h.bridge.processUpdate(messageUpdate(10, 1, '/history', nextUid()))
  await h.bridge.processUpdate(callbackUpdate(10, 1, earlier, nextUid()))
  assert.ok(h.sent.some((m) => m.text === MSG.PICKER_STALE), 'stale hist goes stale')
  await h.bridge.processUpdate(callbackUpdate(10, 1, toggle, nextUid()))
  assert.ok(h.sent.filter((m) => m.text === MSG.PICKER_STALE).length >= 2, 'stale ht goes stale')
  assert.ok(!h.sent.some((m) => m.text.includes('工具调用')), 'stale ht does not flip the preference')
})