export function escapeHtml(text) {
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
function inlineToHtml(text) {
    let html = escapeHtml(text);
    html = html.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    html = html.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
    return html;
}
/**
 * Display width of a string: CJK and other full-width glyphs take two
 * columns, everything else one.
 */
function displayWidth(text) {
    let width = 0;
    for (const ch of text) {
        const code = ch.codePointAt(0) ?? 0;
        const wide = (code >= 0x2e80 && code <= 0x9fff) ||
            (code >= 0xac00 && code <= 0xd7af) ||
            (code >= 0xf900 && code <= 0xfaff) ||
            (code >= 0xff00 && code <= 0xff60) ||
            (code >= 0xffe0 && code <= 0xffe6);
        width += wide ? 2 : 1;
    }
    return width;
}
/**
 * Telegram's HTML mode has no table element. A markdown table is therefore
 * rendered as a monospace block, which keeps the column alignment readable —
 * much better than shipping the raw `| a | b |` pipes to the phone.
 */
function tableToHtml(table) {
    const rows = table.map((row) => row
        .replace(/^\s*\|/, '')
        .replace(/\|\s*$/, '')
        .split('|')
        .map((cell) => cell.trim()));
    const widths = [];
    for (const row of rows) {
        row.forEach((cell, i) => {
            widths[i] = Math.max(widths[i] ?? 0, displayWidth(cell));
        });
    }
    const lines = rows.map((row, rowIndex) => {
        const cells = row.map((cell, i) => cell + ' '.repeat(Math.max(0, (widths[i] ?? 0) - displayWidth(cell))));
        const line = cells.join('  ').replace(/\s+$/, '');
        // The separator row of a markdown table carries no data; draw a rule instead.
        if (rowIndex === 1)
            return '─'.repeat(Math.min(60, Math.max(1, line.length)));
        return line;
    });
    return `<pre>${escapeHtml(lines.join('\n'))}</pre>`;
}
/** True when the line is a markdown table row (`| a | b |`). */
function isTableRow(line) {
    return /^\s*\|.*\|\s*$/.test(line);
}
/** True when the line is a markdown table separator (`|---|---|`). */
function isTableSeparator(line) {
    return /^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/.test(line);
}
/**
 * Render one text segment: inline markers plus table blocks.
 *
 * Inline markers never span a line break (the regexes forbid `\n`), so
 * rendering line by line is equivalent to rendering the whole segment.
 */
function blocksToHtml(text) {
    const lines = text.split('\n');
    const out = [];
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        if (isTableRow(line) && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
            const table = [];
            while (i < lines.length && isTableRow(lines[i])) {
                table.push(lines[i]);
                i += 1;
            }
            out.push(tableToHtml(table));
            continue;
        }
        // Telegram HTML has no heading element: render `# …` as a bold line.
        const heading = /^(#{1,6})\s+(.+)$/.exec(line);
        if (heading !== null) {
            out.push(`<b>${inlineToHtml(heading[2])}</b>`);
            i += 1;
            continue;
        }
        // …and no list element: render `- …` with a bullet prefix.
        const bullet = /^(\s*)[-*]\s+(.+)$/.exec(line);
        if (bullet !== null) {
            out.push(`${bullet[1]}• ${inlineToHtml(bullet[2])}`);
            i += 1;
            continue;
        }
        out.push(inlineToHtml(line));
        i += 1;
    }
    return out.join('\n');
}
/**
 * Render markdown to Telegram-flavoured HTML.
 *
 * Supported: fenced code blocks, inline code, bold, headings (as bold lines),
 * unordered lists (as bullet prefixes), and tables (as monospace blocks —
 * Telegram has no table or list element). Everything else is escaped and shown
 * as plain text.
 */
export function markdownToHtml(text) {
    const parts = text.split(/```[\w-]*/);
    if (parts.length % 2 === 0)
        return blocksToHtml(text);
    let html = '';
    for (let i = 0; i < parts.length; i++) {
        if (i % 2 === 1) {
            const code = parts[i].replace(/^\n/, '').replace(/\n$/, '');
            html += `<pre>${escapeHtml(code)}</pre>`;
        }
        else {
            html += blocksToHtml(parts[i]);
        }
    }
    return html;
}
export function splitMessage(text, maxLength) {
    if (maxLength < 1)
        throw new Error('maxLength must be >= 1');
    if (text.length <= maxLength)
        return [text];
    const chunks = [];
    let rest = text;
    while (rest.length > maxLength) {
        const window = rest.slice(0, maxLength);
        const newline = window.lastIndexOf('\n');
        const ideographic = window.lastIndexOf('。');
        const sentence = window.lastIndexOf('. ');
        const breakAt = Math.max(newline, ideographic, sentence);
        const cut = breakAt > 0 ? (breakAt === sentence ? breakAt + 2 : breakAt + 1) : maxLength;
        chunks.push(rest.slice(0, cut));
        rest = rest.slice(cut);
    }
    chunks.push(rest);
    return chunks;
}
// ── M7：renderHtmlChunks —— 先渲染后切分，保证每块 ≤ maxLength 且不丢内容 ──
/** escapeHtml 把每个字符膨胀成的 UTF-16 长度（用于按渲染宽度硬切）。 */
const ESCAPE_WIDTH = { '&': 5, '<': 4, '>': 4, '"': 6, "'": 5 };
/** 文本转义后的 UTF-16 长度（逐码元累加，与 escapeHtml 的展开一致）。 */
function escapedWidth(text) {
    let width = 0;
    for (let i = 0; i < text.length; i++) {
        const w = ESCAPE_WIDTH[text[i]];
        width += w === undefined ? 1 : w;
    }
    return width;
}
/**
 * 按完整围栏代码块切分 markdown，代码块保持原子（不被 splitMessage 切碎）；
 * 围栏判定与 markdownToHtml 一致（不平衡围栏整体按纯文本处理）。
 */
function splitTopLevelBlocks(text) {
    const parts = text.split(/```[\w-]*/);
    if (parts.length % 2 === 0)
        return [{ kind: 'text', content: text }];
    const blocks = [];
    for (let i = 0; i < parts.length; i++) {
        if (i % 2 === 1) {
            blocks.push({ kind: 'code', content: parts[i].replace(/^\n/, '').replace(/\n$/, '') });
        }
        else if (parts[i].length > 0) {
            blocks.push({ kind: 'text', content: parts[i] });
        }
    }
    return blocks;
}
/**
 * 把一段源文本按"转义后的渲染宽度"硬切成若干片，每片 escapeHtml 后 ≤ limit。
 * 用于无换行/句号边界的超长单行；每片至少前进一个字符，保证终止。
 */
function hardSplitByWidth(text, limit) {
    const pieces = [];
    let start = 0;
    while (start < text.length) {
        let end = start;
        let width = 0;
        while (end < text.length) {
            const w = ESCAPE_WIDTH[text[end]] ?? 1;
            if (width + w > limit)
                break;
            width += w;
            end += 1;
        }
        if (end === start)
            end = start + 1;
        pieces.push(escapeHtml(text.slice(start, end)));
        start = end;
    }
    return pieces;
}
/**
 * 在 segment 中点附近找换行/句号边界作为二分切点（切点落在 [1, n-1]，两半非空），
 * 无边界返回 null。用于"渲染超限但源文本可分"的递归二分。
 */
function findBreakCut(segment) {
    const n = segment.length;
    if (n < 2)
        return null;
    const mid = Math.floor(n / 2);
    for (let span = 0; span < n; span++) {
        const r = mid + span;
        if (r < n - 1) {
            const ch = segment[r];
            if (ch === '\n' || ch === '。')
                return r + 1;
            if (ch === '.' && segment[r + 1] === ' ' && r + 2 <= n - 1)
                return r + 2;
        }
        const l = mid - span;
        if (l >= 1) {
            const ch = segment[l];
            if (ch === '\n' || ch === '。')
                return l + 1;
            if (ch === '.' && segment[l + 1] === ' ' && l + 2 <= n - 1)
                return l + 2;
        }
    }
    return null;
}
/** 渲染一个预算段：超限则在边界二分递归；无边界则按渲染宽度硬切。 */
function emitRenderedSegment(chunks, segment, maxLength) {
    if (segment.length === 0)
        return;
    let html;
    try {
        html = markdownToHtml(segment);
    }
    catch {
        // markdownToHtml 抛错：回退纯文本（转义后按渲染宽度切块），不丢内容
        chunks.push(...hardSplitByWidth(segment, maxLength));
        return;
    }
    if (html.length <= maxLength) {
        chunks.push(html);
        return;
    }
    const cut = findBreakCut(segment);
    if (cut !== null) {
        emitRenderedSegment(chunks, segment.slice(0, cut), maxLength);
        emitRenderedSegment(chunks, segment.slice(cut), maxLength);
        return;
    }
    chunks.push(...hardSplitByWidth(segment, maxLength));
}
/** 渲染一个完整代码块：整体 <pre> 超限则按行拆成多个闭合 <pre>。 */
function emitCodeBlock(chunks, code, maxLength) {
    const html = `<pre>${escapeHtml(code)}</pre>`;
    if (html.length <= maxLength) {
        chunks.push(html);
        return;
    }
    const innerLimit = Math.max(1, maxLength - '<pre></pre>'.length);
    const lines = code.split('\n');
    let buf = '';
    let bufWidth = 0;
    const flush = () => {
        if (bufWidth > 0) {
            chunks.push(`<pre>${escapeHtml(buf)}</pre>`);
            buf = '';
            bufWidth = 0;
        }
    };
    for (const line of lines) {
        const lineWidth = escapedWidth(line);
        const joinWidth = bufWidth > 0 ? 1 : 0;
        if (bufWidth + joinWidth + lineWidth > innerLimit) {
            flush();
            if (lineWidth > innerLimit) {
                // 单行就超限：按渲染宽度硬切，每片包一个 <pre>
                for (const piece of hardSplitByWidth(line, innerLimit)) {
                    chunks.push(`<pre>${piece}</pre>`);
                }
                continue;
            }
            buf = line;
            bufWidth = lineWidth;
        }
        else {
            buf = bufWidth > 0 ? `${buf}\n${line}` : line;
            bufWidth += joinWidth + lineWidth;
        }
    }
    flush();
}
/**
 * M7：把 markdown 渲染成一组可直接发送的 Telegram HTML 块，每块 UTF-16 长度
 * ≤ maxLength 且不丢内容。修复"先切分后渲染"导致 HTML 转义膨胀超限、整条回复
 * 被 Telegram 拒绝而丢失的问题：
 *
 * 1. 保守预算 floor(maxLength * 0.8) 先用 splitMessage 切分源文本（留膨胀余量）；
 * 2. 完整围栏代码块保持原子，逐段 markdownToHtml；
 * 3. 渲染后仍超限的段在换行/句号边界递归二分再渲染；
 * 4. 单块不可分（超大代码块）按行拆成多个 <pre>；
 * 5. markdownToHtml 抛错回退纯文本切块；全部按 UTF-16 .length 计算。
 */
export function renderHtmlChunks(markdown, maxLength) {
    if (maxLength < 1)
        throw new Error('maxLength must be >= 1');
    if (markdown.length === 0)
        return [];
    const budget = Math.max(1, Math.floor(maxLength * 0.8));
    const chunks = [];
    for (const block of splitTopLevelBlocks(markdown)) {
        if (block.kind === 'code') {
            emitCodeBlock(chunks, block.content, maxLength);
            continue;
        }
        for (const segment of splitMessage(block.content, budget)) {
            emitRenderedSegment(chunks, segment, maxLength);
        }
    }
    return chunks;
}
