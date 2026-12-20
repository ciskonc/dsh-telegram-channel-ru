/**
 * bounded.ts —— 有界缓存写入工具（Track R 阶段 2，迁自 bridge.ts）。
 *
 * B6：bridge 的多张会话/聊天级内存缓存（titleCache、chatLookupFailed、
 * historyCursors、pendingModels、thinkingSessions、callNames、lastTodos、
 * lastPromptBySession 等）共用同一上限与淘汰策略。阶段 2 拆分后，pickers /
 * history-page / event-mirror 各自持有部分缓存，但仍需同一写入语义；抽为独立
 * 纯函数模块，避免重复实现，也避免新模块反向 import bridge（循环依赖）。
 */

/**
 * B6：会话/聊天级内存缓存的统一上限（titleCache、chatLookupFailed、
 * historyCursors、pendingModels、thinkingSessions、callNames、lastTodos、
 * lastPromptBySession 等）。正常负载远小于此值；超限按插入序淘汰最旧。
 * 淘汰只影响未被正常清理的陈旧条目（重读即恢复），不改变正常语义。
 * 导出供测试直接引用，避免测试硬编码阈值。
 */
export const CACHE_LIMIT = 500

/**
 * B6：有界缓存写入。超过上限时按插入序淘汰最旧条目（Map 迭代序即插入序）；
 * 重新写入已有键会先删后写，使其回到队尾（最近使用优先保留）。淘汰只影响
 * 未被正常清理的陈旧条目——磁盘/宿主才是真相源，淘汰后重读即可，正常语义不变。
 */
export function boundedSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > max) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}