import assert from 'node:assert/strict'
import test from 'node:test'
import {
  billedInputTokens,
  cacheHitPercent,
  effortLabel,
  formatDuration,
  formatStatusText,
  formatTokens,
  formatTokensPerSecond,
} from '../src/status.ts'

// 纯函数测试，无 IO；断言值均按 src/status.ts 当前实现实测确认。

test('effortLabel maps the five known efforts to their zh labels', () => {
  assert.equal(effortLabel('off'), '关 (off)')
  assert.equal(effortLabel('low'), '低 (low)')
  assert.equal(effortLabel('medium'), '中 (medium)')
  assert.equal(effortLabel('high'), '高 (high)')
  assert.equal(effortLabel('max'), '最大 (max)')
})

test('effortLabel passes unknown values through and misses to undefined', () => {
  assert.equal(effortLabel('turbo'), 'turbo')
  assert.equal(effortLabel('MEDIUM'), 'MEDIUM')
  assert.equal(effortLabel(undefined), undefined)
  assert.equal(effortLabel(''), undefined)
})

test('formatTokens abbreviates at the K/M boundaries like the Web stats line', () => {
  assert.equal(formatTokens(0), '0')
  assert.equal(formatTokens(999), '999')
  assert.equal(formatTokens(1000), '1K')
  assert.equal(formatTokens(12200), '12.2K')
  // 99.999K rounds to one decimal -> 100 -> "100K" (the <100 branch keeps 1dp).
  assert.equal(formatTokens(99999), '100K')
  assert.equal(formatTokens(100000), '100K')
  // 999.999K is >=100 so it rounds to an integer -> "1000K" (no M rollover here).
  assert.equal(formatTokens(999999), '1000K')
  assert.equal(formatTokens(1_000_000), '1M')
  assert.equal(formatTokens(1_230_000), '1.2M')
})

test('formatDuration keeps one decimal under a minute and rolls over at 60s', () => {
  assert.equal(formatDuration(0), '0s')
  // 1.25s -> round(12.5)=13 -> "1.3s" (JS rounds halves up).
  assert.equal(formatDuration(1250), '1.3s')
  assert.equal(formatDuration(59000), '59s')
  assert.equal(formatDuration(60000), '1m0s')
  assert.equal(formatDuration(60500), '1m1s')
  assert.equal(formatDuration(125000), '2m5s')
})

test('formatTokensPerSecond clamps negatives and rounds at the 10 boundary', () => {
  assert.equal(formatTokensPerSecond(-5), '0')
  assert.equal(formatTokensPerSecond(0), '0')
  assert.equal(formatTokensPerSecond(0.05), '0.1')
  // <10 branch keeps one decimal, but 9.99 rounds up to 10.
  assert.equal(formatTokensPerSecond(9.99), '10')
  assert.equal(formatTokensPerSecond(10), '10')
  assert.equal(formatTokensPerSecond(12.34), '12')
})

test('billedInputTokens sums the three input buckets, missing ones count as 0', () => {
  assert.equal(billedInputTokens({}), 0)
  assert.equal(billedInputTokens({ cacheReadTokens: 7 }), 7)
  assert.equal(billedInputTokens({ uncachedInputTokens: 100 }), 100)
  assert.equal(
    billedInputTokens({ uncachedInputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 50 }),
    1050,
  )
})

test('cacheHitPercent: no billed input returns null, a full hit returns "100"', () => {
  assert.equal(cacheHitPercent({}), null)
  assert.equal(
    cacheHitPercent({ uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }),
    null,
  )
  assert.equal(cacheHitPercent({ cacheReadTokens: 500 }), '100')
  assert.equal(cacheHitPercent({ uncachedInputTokens: 0, cacheReadTokens: 500, cacheWriteTokens: 0 }), '100')
})

test('cacheHitPercent: ordinary integer percents and the near-100 decimal paths', () => {
  assert.equal(cacheHitPercent({ uncachedInputTokens: 50, cacheReadTokens: 50 }), '50')
  // 900/1050 hit -> 86%.
  assert.equal(cacheHitPercent({ uncachedInputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 50 }), '86')
  // Integer percent saturates at 100, so the decimal path kicks in: 999/1000 -> "99.9".
  assert.equal(cacheHitPercent({ uncachedInputTokens: 1, cacheReadTokens: 999 }), '99.9')
  // A smaller miss keeps one more decimal digit: 9999/10000 -> "99.99".
  assert.equal(cacheHitPercent({ uncachedInputTokens: 1, cacheReadTokens: 9999 }), '99.99')
})

test('formatStatusText minimal output falls back to the sessionId when the label is empty', () => {
  const text = formatStatusText({ label: '', sessionId: 's1' })
  assert.deepEqual(text.split('\n'), ['会话状态', '会话：s1', '会话 ID：s1'])
})

test('formatStatusText renders the workspace line for title/path combinations', () => {
  const both = formatStatusText({ label: 'L', sessionId: 's', workspace: { title: 'W', path: '/w' } })
  assert.ok(both.includes('工作区：W (/w)'))
  const titleOnly = formatStatusText({ label: 'L', sessionId: 's', workspace: { title: 'W' } })
  assert.ok(titleOnly.includes('工作区：W'))
  const pathOnly = formatStatusText({ label: 'L', sessionId: 's', workspace: { path: '/w' } })
  assert.ok(pathOnly.includes('工作区：/w'))
  const emptyWorkspace = formatStatusText({ label: 'L', sessionId: 's', workspace: {} })
  assert.ok(!emptyWorkspace.includes('工作区'))
})

test('formatStatusText needs provider+model for the model line; effort defaults when unset', () => {
  const withEffort = formatStatusText({
    label: 'L',
    sessionId: 's',
    model: { provider: 'p', model: 'm', reasoningEffort: 'high' },
  })
  assert.ok(withEffort.includes('模型：p/m'))
  assert.ok(withEffort.includes('推理深度：高 (high)'))
  const noEffort = formatStatusText({ label: 'L', sessionId: 's', model: { provider: 'p', model: 'm' } })
  assert.ok(noEffort.includes('推理深度：默认 (未设置)'))
  // An unknown effort id passes through instead of showing the default.
  const unknownEffort = formatStatusText({
    label: 'L',
    sessionId: 's',
    model: { provider: 'p', model: 'm', reasoningEffort: 'turbo' },
  })
  assert.ok(unknownEffort.includes('推理深度：turbo'))
  // A half-set model (provider only) renders no model lines at all.
  const partial = formatStatusText({ label: 'L', sessionId: 's', model: { provider: 'p' } })
  assert.ok(!partial.includes('模型：'))
  assert.ok(!partial.includes('推理深度'))
})

test('formatStatusText full runtime mirrors the Web stats line', () => {
  const text = formatStatusText({
    label: '主会话',
    sessionId: 's1',
    workspace: { title: 'W', path: '/w' },
    model: { provider: 'p', model: 'm', reasoningEffort: 'high' },
    runtime: {
      contextUsed: 12200,
      contextWindow: 200000,
      steps: 3,
      turns: 2,
      llmMs: 5000,
      toolMs: 1000,
      ttftMs: 800,
      ttftSteps: 2,
      decodeMs: 2000,
      decodeTokens: 300,
      uncachedInputTokens: 100,
      cacheReadTokens: 900,
      cacheWriteTokens: 50,
      outputTokens: 12200,
    },
  })
  assert.ok(text.includes('会话：主会话'))
  assert.ok(text.includes('工作区：W (/w)'))
  assert.ok(text.includes('模型：p/m'))
  assert.ok(text.includes('上下文：12.2K / 200K 令牌数 (6%)'))
  assert.ok(text.includes('轮次：2 · 步数：3'))
  assert.ok(text.includes('LLM 5s · 工具 1s'))
  assert.ok(text.includes('平均 TTFT 0.4s · 150 tok/s'))
  assert.ok(text.includes('缓存 86% · 输入 1.1K tok · 输出 12.2K tok'))
})

test('formatStatusText context line degrades to "window unknown" without a window', () => {
  const text = formatStatusText({ label: 'L', sessionId: 's', runtime: { contextUsed: 500 } })
  assert.ok(text.includes('上下文：500 令牌数 (窗口大小未知)'))
})

test('formatStatusText with an empty runtime object adds no stats block', () => {
  const text = formatStatusText({ label: 'L', sessionId: 's', runtime: {} })
  assert.deepEqual(text.split('\n'), ['会话状态', '会话：L', '会话 ID：s'])
  assert.ok(!text.includes('统计'))
})

test('formatStatusText live:false appends the cold-session note, live:true does not', () => {
  const cold = formatStatusText({ label: 'L', sessionId: 's', live: false })
  assert.ok(cold.includes('(会话当前不在内存中；发送消息时会自动拉起)'))
  const warm = formatStatusText({ label: 'L', sessionId: 's', live: true })
  assert.ok(!warm.includes('不在内存中'))
})