import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as built from '../../lib/index.js'
import * as source from '../../src/index.ts'

// DSH runs `lib/` (`main: lib/index.js`), so a stale build is invisible at
// runtime and only shows up as "the fix did nothing". This test fails loudly
// when `lib/` was not rebuilt from `src/`.
test('lib/ 导出与 src/ 相同的公共接口', () => {
  assert.equal(built.name, source.name)
  assert.equal(typeof built.apply, 'function')
  assert.deepEqual(Object.keys(built).sort(), Object.keys(source).sort())
})

test('lib/ 的命令文案与 src/ 一致 (构建是新鲜的)', async () => {
  const builtMsg = (await import('../../lib/commands.js')).MSG as Record<string, unknown>
  const sourceMsg = (await import('../../src/commands.ts')).MSG as Record<string, unknown>
  assert.deepEqual(Object.keys(builtMsg).sort(), Object.keys(sourceMsg).sort())
  for (const [key, value] of Object.entries(sourceMsg)) {
    if (typeof value === 'string') assert.equal(builtMsg[key], value, `MSG.${key} 不一致`)
  }
})

test('构建产物的行为与 src/ 一致 (渲染与状态)', async () => {
  const builtFormat = await import('../../lib/format.js')
  const sourceFormat = await import('../../src/format.ts')
  const sample = '**加粗** 和 `代码`\n\n```js\nlet a = 1 < 2\n```'
  assert.equal(builtFormat.markdownToHtml(sample), sourceFormat.markdownToHtml(sample))
  assert.equal(builtFormat.escapeHtml('<a&b>'), sourceFormat.escapeHtml('<a&b>'))

  const builtStatus = await import('../../lib/status.js')
  const sourceStatus = await import('../../src/status.ts')
  const info = {
    sessionId: 's-1',
    label: '演示',
    workspace: { title: 'proj', path: '/p' },
    model: { provider: 'deepseek', model: 'chat', reasoningEffort: 'high' },
    runtime: { contextUsed: 64536, contextWindow: 131072, turns: 3, steps: 5 },
    live: true,
  }
  assert.equal(builtStatus.formatStatusText(info as never), sourceStatus.formatStatusText(info as never))
})
