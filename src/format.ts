export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function inlineToHtml(text: string): string {
  let html = escapeHtml(text)
  html = html.replace(/`([^`\n]+)`/g, '<code>$1</code>')
  html = html.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
  return html
}

/**
 * Display width of a string: CJK and other full-width glyphs take two
 * columns, everything else one.
 */
function displayWidth(text: string): number {
  let width = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    const wide =
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6)
    width += wide ? 2 : 1
  }
  return width
}

/**
 * Telegram's HTML mode has no table element. A markdown table is therefore
 * rendered as a monospace block, which keeps the column alignment readable —
 * much better than shipping the raw `| a | b |` pipes to the phone.
 */
function tableToHtml(table: string[]): string {
  const rows = table.map((row) =>
    row
      .replace(/^\s*\|/, '')
      .replace(/\|\s*$/, '')
      .split('|')
      .map((cell) => cell.trim()),
  )
  const widths: number[] = []
  for (const row of rows) {
    row.forEach((cell, i) => {
      widths[i] = Math.max(widths[i] ?? 0, displayWidth(cell))
    })
  }
  const lines = rows.map((row, rowIndex) => {
    const cells = row.map((cell, i) => cell + ' '.repeat(Math.max(0, (widths[i] ?? 0) - displayWidth(cell))))
    const line = cells.join('  ').replace(/\s+$/, '')
    // The separator row of a markdown table carries no data; draw a rule instead.
    if (rowIndex === 1) return '─'.repeat(Math.min(60, Math.max(1, line.length)))
    return line
  })
  return `<pre>${escapeHtml(lines.join('\n'))}</pre>`
}

/** True when the line is a markdown table row (`| a | b |`). */
function isTableRow(line: string): boolean {
  return /^\s*\|.*\|\s*$/.test(line)
}

/** True when the line is a markdown table separator (`|---|---|`). */
function isTableSeparator(line: string): boolean {
  return /^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/.test(line)
}

/**
 * Render one text segment: inline markers plus table blocks.
 *
 * Inline markers never span a line break (the regexes forbid `\n`), so
 * rendering line by line is equivalent to rendering the whole segment.
 */
function blocksToHtml(text: string): string {
  const lines = text.split('\n')
  const out: string[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (isTableRow(line) && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const table: string[] = []
      while (i < lines.length && isTableRow(lines[i]!)) {
        table.push(lines[i]!)
        i += 1
      }
      out.push(tableToHtml(table))
      continue
    }
    // Telegram HTML has no heading element: render `# …` as a bold line.
    const heading = /^(#{1,6})\s+(.+)$/.exec(line)
    if (heading !== null) {
      out.push(`<b>${inlineToHtml(heading[2]!)}</b>`)
      i += 1
      continue
    }
    // …and no list element: render `- …` with a bullet prefix.
    const bullet = /^(\s*)[-*]\s+(.+)$/.exec(line)
    if (bullet !== null) {
      out.push(`${bullet[1]!}• ${inlineToHtml(bullet[2]!)}`)
      i += 1
      continue
    }
    out.push(inlineToHtml(line))
    i += 1
  }
  return out.join('\n')
}

/**
 * Render markdown to Telegram-flavoured HTML.
 *
 * Supported: fenced code blocks, inline code, bold, headings (as bold lines),
 * unordered lists (as bullet prefixes), and tables (as monospace blocks —
 * Telegram has no table or list element). Everything else is escaped and shown
 * as plain text.
 */
export function markdownToHtml(text: string): string {
  const parts = text.split(/```[\w-]*/)
  if (parts.length % 2 === 0) return blocksToHtml(text)
  let html = ''
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 1) {
      const code = parts[i]!.replace(/^\n/, '').replace(/\n$/, '')
      html += `<pre>${escapeHtml(code)}</pre>`
    } else {
      html += blocksToHtml(parts[i]!)
    }
  }
  return html
}

export function splitMessage(text: string, maxLength: number): string[] {
  if (maxLength < 1) throw new Error('maxLength must be >= 1')
  if (text.length <= maxLength) return [text]
  const chunks: string[] = []
  let rest = text
  while (rest.length > maxLength) {
    const window = rest.slice(0, maxLength)
    const newline = window.lastIndexOf('\n')
    const ideographic = window.lastIndexOf('。')
    const sentence = window.lastIndexOf('. ')
    const breakAt = Math.max(newline, ideographic, sentence)
    const cut = breakAt > 0 ? (breakAt === sentence ? breakAt + 2 : breakAt + 1) : maxLength
    chunks.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  chunks.push(rest)
  return chunks
}
