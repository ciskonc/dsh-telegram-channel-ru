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
