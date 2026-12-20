export declare function escapeHtml(text: string): string;
/**
 * Render markdown to Telegram-flavoured HTML.
 *
 * Supported: fenced code blocks, inline code, bold, headings (as bold lines),
 * unordered lists (as bullet prefixes), and tables (as monospace blocks —
 * Telegram has no table or list element). Everything else is escaped and shown
 * as plain text.
 */
export declare function markdownToHtml(text: string): string;
export declare function splitMessage(text: string, maxLength: number): string[];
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
export declare function renderHtmlChunks(markdown: string, maxLength: number): string[];
