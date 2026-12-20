import assert from 'node:assert/strict'
import test from 'node:test'
import { escapeHtml, markdownToHtml, renderHtmlChunks, splitMessage } from '../src/format.ts'

test('escapeHtml escapes five special chars', () => {
  assert.equal(escapeHtml(`&<>"'`), '&amp;&lt;&gt;&quot;&#39;')
})

test('markdownToHtml converts fence bold and inline code', () => {
  const html = markdownToHtml('hi **x** and `y`\n```\nz\n```')
  assert.match(html, /<b>x<\/b>/)
  assert.match(html, /<code>y<\/code>/)
  assert.match(html, /<pre>z<\/pre>/)
})

test('markdownToHtml keeps unbalanced fence without pre', () => {
  const html = markdownToHtml('start ``` not closed')
  assert.equal(html.includes('<pre>'), false)
  assert.match(html, /start/)
})

test('splitMessage prefers newline within window', () => {
  const text = 'aaaa\nbbbb\ncccc'
  assert.deepEqual(splitMessage(text, 6), ['aaaa\n', 'bbbb\n', 'cccc'])
})

test('splitMessage hard-cuts when no break', () => {
  assert.deepEqual(splitMessage('abcdefghij', 4), ['abcd', 'efgh', 'ij'])
})

// ── M7：renderHtmlChunks（先渲染后切分，避免 HTML 膨胀超限丢消息）──

/** 把 renderHtmlChunks 输出的 HTML 反转义回纯文本，用于断言内容不丢。 */
function unescapeHtml(html: string): string {
  return html
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
}

/** 统计 <pre> 与 </pre> 数量，验证标签闭合。 */
function countPreTags(html: string): { open: number; close: number } {
  return {
    open: (html.match(/<pre>/g) ?? []).length,
    close: (html.match(/<\/pre>/g) ?? []).length,
  }
}

test('renderHtmlChunks 对接近上限的满转义字符输入：每块 ≤ maxLength 且内容不丢', () => {
  const source = '<>&"'.repeat(1000) // 4000 个字符，全部需要转义
  const maxLength = 4096
  const chunks = renderHtmlChunks(source, maxLength)
  assert.ok(chunks.length >= 1)
  for (const chunk of chunks) {
    assert.ok(chunk.length <= maxLength, `块长度 ${chunk.length} 超过 ${maxLength}`)
  }
  assert.equal(unescapeHtml(chunks.join('')), source)
  const { open, close } = countPreTags(chunks.join(''))
  assert.equal(open, close)
})

test('renderHtmlChunks 对超大代码块：按行拆成多个闭合 <pre>，内容不丢', () => {
  const codeLines = Array.from({ length: 300 }, (_, i) => `const value${i} = compute(${i});`)
  const source = '```js\n' + codeLines.join('\n') + '\n```'
  const maxLength = 4096
  const chunks = renderHtmlChunks(source, maxLength)
  for (const chunk of chunks) {
    assert.ok(chunk.length <= maxLength, `块长度 ${chunk.length} 超过 ${maxLength}`)
  }
  const joined = chunks.join('\n')
  const { open, close } = countPreTags(joined)
  assert.ok(open >= 2, '超大代码块应被拆成多个 <pre>')
  assert.equal(open, close)
  for (const line of codeLines) assert.ok(joined.includes(line), `缺少代码行：${line}`)
})

test('renderHtmlChunks 对长表格：每块 ≤ maxLength，单元格内容不丢，pre 闭合', () => {
  const rows = ['| 名称 | 说明 | 数值 |', '| --- | --- | --- |']
  for (let i = 0; i < 200; i++) rows.push(`| 项目${i} | ${'描述文本'.repeat(3)} | ${i * 137} |`)
  const source = rows.join('\n')
  const maxLength = 4096
  const chunks = renderHtmlChunks(source, maxLength)
  for (const chunk of chunks) {
    assert.ok(chunk.length <= maxLength, `块长度 ${chunk.length} 超过 ${maxLength}`)
  }
  const joined = chunks.join('\n')
  const { open, close } = countPreTags(joined)
  assert.equal(open, close)
  assert.ok(joined.includes('项目0'))
  assert.ok(joined.includes('项目199'))
  assert.ok(joined.includes('27263')) // 199 * 137
})

test('renderHtmlChunks 超限时在换行边界二分，保留 bold 等 markdown 结构', () => {
  const lines = Array.from({ length: 35 }, (_, i) => `**强调${i}**${'<'.repeat(50)}`)
  const source = lines.join('\n')
  const maxLength = 512
  const chunks = renderHtmlChunks(source, maxLength)
  for (const chunk of chunks) {
    assert.ok(chunk.length <= maxLength, `块长度 ${chunk.length} 超过 ${maxLength}`)
  }
  const joined = chunks.join('\n')
  assert.ok(joined.includes('<b>'), '二分应保留 bold 渲染（而非退化为纯文本硬切）')
  assert.ok(joined.includes('强调0'))
  assert.ok(joined.includes('强调34'))
})

test('renderHtmlChunks 对 CJK 与转义字符混合：真实 4096 限制下每块 ≤ 4096 且内容不丢', () => {
  const parts = Array.from({ length: 200 }, (_, i) => `第${i}段中文内容<标签> & "引用"`)
  const source = parts.join('\n')
  const maxLength = 4096
  const chunks = renderHtmlChunks(source, maxLength)
  for (const chunk of chunks) {
    assert.ok(chunk.length <= maxLength, `块长度 ${chunk.length} 超过 ${maxLength}`)
  }
  const flatJoined = unescapeHtml(chunks.join('')).replace(/\n/g, '')
  const flatSource = source.replace(/\n/g, '')
  assert.equal(flatJoined, flatSource)
})

test('renderHtmlChunks 空输入返回空数组，短输入原样单块渲染', () => {
  assert.deepEqual(renderHtmlChunks('', 4096), [])
  assert.deepEqual(renderHtmlChunks('你好 **世界**', 4096), [markdownToHtml('你好 **世界**')])
})
