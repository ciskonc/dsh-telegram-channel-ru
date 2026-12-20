/**
 * content.ts —— 宿主消息内容解析纯函数（Track R 阶段 2，迁自 bridge.ts）。
 *
 * contentToText / reasoningToText 把宿主事件（assistant/message、history 页
 * record）的 content blocks 转成纯文本。原先是 bridge 的模块私有函数，拆分后
 * 被 event-mirror.ts（onSessionEvent）与 history-page.ts（renderHistoryPage）
 * 两处使用；抽为独立纯函数模块，避免重复实现，也避免新模块反向 import bridge。
 * 只依赖 @deepseek-ai/dsh-llm 类型，不依赖 bridge / 宿主服务。
 */
import type { TextBlock } from '@deepseek-ai/dsh-llm/types'

export function contentToText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .filter((block): block is TextBlock => (block as { type?: string })?.type === 'text')
    .map((block) => (block as TextBlock).text)
    .join('')
}

/**
 * Reasoning text of one durable assistant message. DSH 0.2 records the model's
 * thinking as `reasoning` content blocks of the finalized `assistant/message`;
 * the streaming `assistant/chunk` events the bridge also understands never reach
 * a `session/event` listener on this host, so this is the reliable source.
 */
export function reasoningToText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .filter((block): block is { type?: string; text?: string } => (block as { type?: string })?.type === 'reasoning')
    .map((block) => (typeof block.text === 'string' ? block.text : ''))
    .filter((text) => text.length > 0)
    .join('\n\n')
}