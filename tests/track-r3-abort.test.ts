import assert from 'node:assert/strict'
import test from 'node:test'
import { QuestionsBoard } from '../src/questions.ts'
import { ApprovalsBoard } from '../src/approvals.ts'
import { ASK_CB, APPROVAL_CB } from '../src/commands.ts'

// Track R 阶段 3：abort 监听器生命周期修复的直测。
// 修复前：registerTgAsk/handleRequest 用 addEventListener('abort', onAbort, { once: true })
// 注册监听器，但 ask/approval 正常 settle（resolve/reject）或 TG 侧清理时监听器不移除——
// 宿主复用同一 AbortSignal 时监听器持续累积。修复后：TgAnswerHandle.detach 在 settle 与
// 清理路径移除监听器（幂等）。这里用记录 add/remove 计数的假 signal 直接验证。

function makeSignal(counter: { added: number; removed: number }): AbortSignal {
  return {
    aborted: false,
    addEventListener: () => { counter.added++ },
    removeEventListener: () => { counter.removed++ },
  } as unknown as AbortSignal
}

test('questions: TG 按钮回答 settle 后移除 abort 监听器', async () => {
  const counter = { added: 0, removed: 0 }
  const signal = makeSignal(counter)
  const sent: Array<{ chatId: number; text: string }> = []
  const board = new QuestionsBoard({
    client: {
      sendMessage: async (chatId: number, text: string) => { sent.push({ chatId, text }); return { message_id: sent.length } },
      answerCallbackQuery: async () => {},
      editMessageText: async () => true,
      editMessageReplyMarkup: async () => true,
    } as never,
    isSubagentSession: () => false,
    boundChatsFor: () => [{ chatId: 10 }],
    notificationMode: () => 'all',
    sessionLabel: () => '会话',
    enqueueNotice: async () => {},
    warn: () => {},
    redact: (value: unknown) => String(value),
  })
  const request = {
    agent: { id: 's-1' },
    questions: [{ id: 'q1', question: '选一个', options: [{ label: 'A' }, { label: 'B' }] }],
    signal,
  }
  // GUI 路径永不回答，race 只等 TG；监听器应已注册。
  const handlePromise = board.handleRequest(request as never, () => new Promise(() => {}))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(counter.added, 1, '注册了一个 abort 监听器')
  // TG 按钮选 A（q:0:0）→ 单选即终答 → maybeResolveAsk → ask.resolve → detach。
  await board.handleCallback({ chatId: 10 }, 'cb1', `${ASK_CB}0:0`)
  assert.equal(counter.removed, 1, 'TG 回答 settle 后移除了 abort 监听器')
  const answer = await handlePromise
  assert.deepEqual(answer, { answers: [{ id: 'q1', selected: ['A'] }] })
})

test('questions: /cancel 关闭提问通道时移除 abort 监听器', async () => {
  const counter = { added: 0, removed: 0 }
  const signal = makeSignal(counter)
  const board = new QuestionsBoard({
    client: {
      sendMessage: async () => ({ message_id: 1 }),
      answerCallbackQuery: async () => {},
      editMessageReplyMarkup: async () => true,
    } as never,
    isSubagentSession: () => false,
    boundChatsFor: () => [{ chatId: 10 }],
    notificationMode: () => 'all',
    sessionLabel: () => '会话',
    enqueueNotice: async () => {},
    warn: () => {},
    redact: (value: unknown) => String(value),
  })
  const request = {
    agent: { id: 's-1' },
    questions: [{ id: 'q1', question: '选一个', options: [{ label: 'A' }] }],
    signal,
  }
  void board.handleRequest(request as never, () => new Promise(() => {}))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(counter.added, 1)
  // /cancel 不 settle ask（promise 留给 GUI），但应移除监听器。
  assert.equal(board.cancelForChat({ chatId: 10 }), true, '确实关闭了一个提问')
  assert.equal(counter.removed, 1, '/cancel 后移除了 abort 监听器')
  assert.equal(board.cancelForChat({ chatId: 10 }), false, '重复 /cancel 无提问可关')
})

test('approvals: 按钮回答 settle 后移除 abort 监听器', async () => {
  const counter = { added: 0, removed: 0 }
  const signal = makeSignal(counter)
  const board = new ApprovalsBoard({
    client: {
      sendMessage: async () => ({ message_id: 1 }),
      answerCallbackQuery: async () => {},
      editMessageReplyMarkup: async () => true,
    } as never,
    targetsFor: (sessionId: string) => (sessionId === 's-1' ? [{ chatId: 10 }] : []),
    enqueueNotice: async () => {},
    warn: () => {},
    redact: (value: unknown) => String(value),
  })
  const request = { agent: { id: 's-1' }, toolName: 'bash', signal }
  // GUI 路径永不回答，race 只等 TG。
  const handlePromise = board.handleRequest(request as never, () => new Promise(() => {}))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(counter.added, 1, '注册了一个 abort 监听器')
  // 允许（ap:1）→ ask.resolve → detach。
  await board.handleCallback({ chatId: 10 }, 'cb1', `${APPROVAL_CB}1`)
  assert.equal(counter.removed, 1, '审批 settle 后移除了 abort 监听器')
  assert.equal(await handlePromise, 'allowed-once')
})

test('approvals: /cancel 关闭审批通道时移除 abort 监听器', async () => {
  const counter = { added: 0, removed: 0 }
  const signal = makeSignal(counter)
  const board = new ApprovalsBoard({
    client: {
      sendMessage: async () => ({ message_id: 1 }),
      answerCallbackQuery: async () => {},
      editMessageReplyMarkup: async () => true,
    } as never,
    targetsFor: (sessionId: string) => (sessionId === 's-1' ? [{ chatId: 10 }] : []),
    enqueueNotice: async () => {},
    warn: () => {},
    redact: (value: unknown) => String(value),
  })
  const request = { agent: { id: 's-1' }, toolName: 'bash', signal }
  void board.handleRequest(request as never, () => new Promise(() => {}))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(counter.added, 1)
  assert.equal(board.cancelForChat({ chatId: 10 }), true, '确实关闭了一个审批')
  assert.equal(counter.removed, 1, '/cancel 后移除了 abort 监听器')
})

// P2-2（审查）：GUI 路径失败（next() reject）时，TG 侧 ask 尚未 settle，
// abort 监听器原停留在宿主 signal 上——修复前 GUI 失败分支只清 pending/键盘
// 不 detach，宿主复用同一 signal 时监听器持续累积。
test('approvals: GUI 路径失败后移除 abort 监听器（P2-2）', async () => {
  const counter = { added: 0, removed: 0 }
  const signal = makeSignal(counter)
  const board = new ApprovalsBoard({
    client: {
      sendMessage: async () => ({ message_id: 1 }),
      answerCallbackQuery: async () => {},
      editMessageReplyMarkup: async () => true,
    } as never,
    targetsFor: (sessionId: string) => (sessionId === 's-1' ? [{ chatId: 10 }] : []),
    enqueueNotice: async () => {},
    warn: () => {},
    redact: (value: unknown) => String(value),
  })
  const request = { agent: { id: 's-1' }, toolName: 'bash', signal }
  // GUI 路径失败：race 被 GUI 的 reject 胜出，TG 侧 ask 未 settle。
  const handlePromise = board.handleRequest(request as never, () => Promise.reject(new Error('gui down')))
  // 立即挂 rejection handler：race 会在下面的 await 窗口期 reject，若此时尚无
  // handler，node 会触发 unhandledRejection 并使 --test 判失败。
  let caught: unknown = undefined
  const guarded = handlePromise.catch((err: unknown) => { caught = err })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(counter.added, 1, '注册了一个 abort 监听器')
  assert.equal(counter.removed, 1, 'GUI 失败后移除了 abort 监听器')
  await guarded
  assert.match(String(caught), /gui down/, 'race 以 GUI 的错误 reject')
})