import assert from 'node:assert/strict'
import test from 'node:test'
import { MSG, parseCommand } from '../src/commands.ts'

test('parse slash commands for remote control', () => {
  assert.equal(parseCommand('/start').type, 'start')
  assert.equal(parseCommand('/help').type, 'help')
  assert.equal(parseCommand('/sessions').type, 'sessions')
  assert.equal(parseCommand('/list').type, 'sessions')
  assert.equal(parseCommand('/status').type, 'status')
  assert.equal(parseCommand('/unbind').type, 'unbind')
  assert.equal(parseCommand('/disconnect').type, 'unbind')
  assert.equal(parseCommand('/model').type, 'model')
  assert.equal(parseCommand('/last').type, 'last')
  assert.equal(parseCommand('/context').type, 'last')
  assert.equal(parseCommand('/sessions@MyBot').type, 'sessions')
  assert.equal(parseCommand('/foo').type, 'unknown')
  assert.equal(parseCommand('hello').type, 'plain')
})

test('parse /rich with optional mode argument', () => {
  const bare = parseCommand('/rich')
  assert.equal(bare.type, 'rich')
  assert.equal(bare.type === 'rich' ? bare.arg : 'x', undefined)
  const on = parseCommand('/rich on')
  assert.equal(on.type, 'rich')
  assert.equal(on.type === 'rich' ? on.arg : 'x', 'on')
  // P2-1：先赋值再收窄——联合类型上跨两次调用的 `.type` 守卫不能收窄另一调用的 `.arg`。
  const offCmd = parseCommand('/rich off')
  assert.equal(offCmd.type === 'rich' && offCmd.arg, 'off')
  const onCmd = parseCommand('/rich ON')
  assert.equal(onCmd.type === 'rich' && onCmd.arg, 'on')
  const autoCmd = parseCommand('/render auto')
  assert.equal(autoCmd.type === 'rich' && autoCmd.arg, 'auto')
  assert.equal(parseCommand('/setting').type, 'rich')
  const settingCmd = parseCommand('/setting html')
  assert.equal(settingCmd.type === 'rich' && settingCmd.arg, 'html')
})

test('中文文案：拒绝、帮助、欢迎提示', () => {
  assert.match(MSG.DENIED, /无访问权限/)
  assert.ok(MSG.HELP.includes('/sessions'))
  assert.ok(MSG.HELP.includes('/last'))
  assert.ok(MSG.HELP.includes('/model'))
  assert.ok(MSG.NEED_BIND.includes('/sessions'))
  assert.match(MSG.WELCOME, /DeepSeek Harness/)
})

test('parse /compact', () => {
  assert.equal(parseCommand('/compact').type, 'compact')
  assert.equal(parseCommand('/compact@MyBot').type, 'compact')
  assert.equal(parseCommand('/compact now').type, 'compact')
})

test('parse /history keeps the whole tail (seq or a tools subcommand)', () => {
  const bare = parseCommand('/history')
  assert.equal(bare.type === 'history' ? bare.arg : 'x', '')
  const seq = parseCommand('/history 42')
  assert.equal(seq.type === 'history' ? seq.arg : 'x', '42')
  const tools = parseCommand('/history tools off')
  assert.equal(tools.type === 'history' ? tools.arg : 'x', 'tools off')
  // `/log` is the same command under another name.
  assert.equal(parseCommand('/log tools on').type, 'history')
})

test('M3: NEWPROJECT_INVALID 附拒绝原因与用法；示例为中性路径（无私人路径）', () => {
  const msg = MSG.NEWPROJECT_INVALID('路径必须是绝对路径')
  assert.ok(msg.includes('路径必须是绝对路径'), '应包含拒绝原因')
  assert.ok(msg.includes('/newproject'), '应附用法')
  // 消 L1 私人路径：示例改为中性 /path/to/projects/my-game
  assert.ok(MSG.NEWPROJECT_USAGE.includes('/path/to/projects/my-game'), 'USAGE 示例应为中性路径')
  assert.ok(!MSG.NEWPROJECT_USAGE.includes('/home/'), 'USAGE 不应含私人路径')
  assert.ok(MSG.NEWPROJECT_PROMPT.includes('/path/to/projects/my-game'), 'PROMPT 示例应为中性路径')
  assert.ok(!MSG.NEWPROJECT_PROMPT.includes('/home/'), 'PROMPT 不应含私人路径')
})
