import assert from 'node:assert/strict'
import test from 'node:test'
import type { TelegramMessage } from '../src/client.ts'
import {
  TOPIC_NAME_MAX_CODE_POINTS,
  convKey,
  normalizeThread,
  parseConvKey,
  threadOf,
  truncateTopicName,
} from '../src/topic-key.ts'

// ── convKey / parseConvKey ──

test('convKey builds `${chatId}:${threadId ?? 0}`', () => {
  assert.equal(convKey(575885664, 735581), '575885664:735581')
  // 无话题（旧消息/未开启）→ :0 槽位，与旧 String(chatId) 键等价。
  assert.equal(convKey(575885664), '575885664:0')
  assert.equal(convKey(575885664, 0), '575885664:0')
  assert.equal(convKey(10, undefined), '10:0')
})

test('parseConvKey round-trips what convKey produced', () => {
  assert.deepEqual(parseConvKey('575885664:735581'), { chatId: 575885664, threadId: 735581 })
  assert.deepEqual(parseConvKey('575885664:0'), { chatId: 575885664, threadId: 0 })
  assert.deepEqual(parseConvKey(convKey(42, 7)), { chatId: 42, threadId: 7 })
  assert.deepEqual(parseConvKey(convKey(42)), { chatId: 42, threadId: 0 })
})

test('parseConvKey throws on anything malformed (strict by design)', () => {
  // 旧裸键（pre-convKey 的 String(chatId)）不是合法 convKey——归一化由调用层负责。
  const bad = [
    '', 'abc', '10', '1:2:3', '-1:0', '1:-2', ' 1:0', '1:0 ', '1.5:0', '1:0.5',
    '+1:0', '1e3:0', '0x1:0', '1:0x2', '１:０', '1:\t0',
  ]
  for (const key of bad) {
    assert.throws(() => parseConvKey(key), /malformed conversation key/, `应拒绝 ${JSON.stringify(key)}`)
  }
})

// ── threadOf ──

test('threadOf keeps only positive integers', () => {
  assert.equal(threadOf({ message_thread_id: 735581 }), 735581)
  assert.equal(threadOf({ message_thread_id: 1 }), 1)
  assert.equal(threadOf(undefined), undefined)
  assert.equal(threadOf({}), undefined)
  // 主线程消息（阶段 0 G2）：无该字段 → undefined。
  const legacyMessage: TelegramMessage = { message_id: 1, date: 0, chat: { id: 1, type: 'private' } }
  assert.equal(threadOf(legacyMessage), undefined)
  const topicMessage: TelegramMessage = {
    message_id: 2,
    date: 0,
    chat: { id: 1, type: 'private' },
    message_thread_id: 735581,
    is_topic_message: true,
  }
  assert.equal(threadOf(topicMessage), 735581)
  // 非法值一律视为无话题。
  assert.equal(threadOf({ message_thread_id: 0 }), undefined)
  assert.equal(threadOf({ message_thread_id: -3 }), undefined)
  assert.equal(threadOf({ message_thread_id: 1.5 }), undefined)
  assert.equal(threadOf({ message_thread_id: Number.NaN }), undefined)
  assert.equal(threadOf({ message_thread_id: Number.POSITIVE_INFINITY }), undefined)
})

// ── normalizeThread（D13）──

test('normalizeThread forces undefined when topics are inactive', () => {
  // topicsActive=false：即使入站带正数 thread，出站也一律不带（D2 降级安全）。
  assert.equal(normalizeThread(735581, false), undefined)
  assert.equal(normalizeThread(undefined, false), undefined)
  assert.equal(normalizeThread(0, false), undefined)
})

test('normalizeThread keeps positive integers and drops the rest when active', () => {
  assert.equal(normalizeThread(735581, true), 735581)
  assert.equal(normalizeThread(1, true), 1)
  // 主线程（无字段）→ undefined（:0 槽位）。阶段 0 G2：generalThreadId 不需要。
  assert.equal(normalizeThread(undefined, true), undefined)
  assert.equal(normalizeThread(0, true), undefined)
  assert.equal(normalizeThread(-3, true), undefined)
  assert.equal(normalizeThread(1.5, true), undefined)
  assert.equal(normalizeThread(Number.NaN, true), undefined)
})

// ── truncateTopicName（D9）──

/** 用 Array.from 数 Unicode 码点（代理对算 1）。 */
function codePoints(text: string): number {
  return Array.from(text).length
}

test('truncateTopicName keeps a name that fits exactly at 128 code points', () => {
  // '🟢' = 1 码点 + ' ' = 1 → title 恰好 126 码点时整体 128。
  const title = '会'.repeat(126)
  const name = truncateTopicName('🟢', title)
  assert.equal(codePoints(name), 128)
  assert.equal(name, `🟢 ${title}`)
  assert.ok(!name.endsWith('…'), '恰好 128 不应加省略号')
})

test('truncateTopicName cuts a 129-code-point name to 128 with an ellipsis', () => {
  // 整体 129（emoji 1 + 空格 1 + title 127）→ 截到 127 码点 + '…' = 128。
  // 127 码点 = emoji(1) + 空格(1) + 125 个 a。
  const title = 'a'.repeat(127)
  const name = truncateTopicName('🟢', title)
  assert.equal(codePoints(name), 128)
  assert.ok(name.endsWith('…'), '超限应以 … 收尾')
  assert.equal(name, `🟢 ${'a'.repeat(125)}…`)
})

test('truncateTopicName counts surrogate-pair emoji as one code point', () => {
  // 代理对 emoji（U+1F7E2，UTF-16 两个 code unit）按 Array.from 只算 1。
  const emoji = '🟢'
  assert.equal(emoji.length, 2, '前置条件：代理对在 UTF-16 里是 2 个 code unit')
  assert.equal(codePoints(emoji), 1)
  // emoji(1) + 空格(1) + 126 个 x = 恰好 128 码点 → 原样保留。
  const title = 'x'.repeat(TOPIC_NAME_MAX_CODE_POINTS - 2)
  const name = truncateTopicName(emoji, title)
  assert.equal(codePoints(name), TOPIC_NAME_MAX_CODE_POINTS)
  assert.equal(name, `${emoji} ${title}`)
  // 极端：emoji 本身占满预算时整体仍 ≤128。
  const huge = truncateTopicName('🟢'.repeat(200), 't')
  assert.ok(codePoints(huge) <= TOPIC_NAME_MAX_CODE_POINTS)
})

test('truncateTopicName counts CJK one character per code point', () => {
  const title = '会话标题测试'.repeat(30) // 180 码点
  const name = truncateTopicName('🟢', title)
  assert.equal(codePoints(name), TOPIC_NAME_MAX_CODE_POINTS)
  assert.ok(name.startsWith('🟢 会话标题测试'))
  assert.ok(name.endsWith('…'))
})

test('truncateTopicName replaces newlines in the title with spaces', () => {
  assert.equal(truncateTopicName('🟢', 'a\nb'), '🟢 a b')
  assert.equal(truncateTopicName('🟢', 'a\r\nb'), '🟢 a b')
  // 换行被压平后整体仍可能超限 → 截断逻辑照旧生效。
  const name = truncateTopicName('🟢', `${'x'.repeat(126)}\nmore`)
  assert.ok(codePoints(name) <= TOPIC_NAME_MAX_CODE_POINTS)
  assert.ok(!name.includes('\n'))
})

test('truncateTopicName falls back to the emoji for an empty/blank title', () => {
  assert.equal(truncateTopicName('🟢', ''), '🟢')
  assert.equal(truncateTopicName('🟢', '   '), '🟢')
  assert.equal(truncateTopicName('🟢', '\n\r\n'), '🟢')
  // 无 emoji 时标题原样（防御分支）。
  assert.equal(truncateTopicName('', '标题'), '标题')
})
