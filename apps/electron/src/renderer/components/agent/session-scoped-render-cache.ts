/**
 * 按 sessionId 索引的有界 LRU 渲染缓存容器。
 *
 * AgentMessages 的消息合并/签名/工具索引/分组缓存原先放在 useRef 中，组件随会话切换卸载后即丢失。
 * 本容器让这些派生缓存跨挂载复用，同时保证：
 * - 严格按 sessionId 隔离：不同会话各自持有独立缓存，互不读取对方状态；
 * - 有界：超出 limit 时淘汰最久未访问的会话，避免切换过的会话无限堆积；
 * - 访问即提权：get 命中时把会话移到最新位置，保证常用会话不被淘汰；
 * - 淘汰只丢弃派生缓存：被淘汰的会话下次渲染会得到一套全新缓存并从头计算，不会返回陈旧数据。
 *
 * 容器本身不保存任何 UI 状态，读写只发生在渲染期的确定性派生计算中：
 * 同一输入重复执行结果一致，因此 StrictMode 双次渲染与并发渲染都可安全重入。
 */
export interface SessionScopedRenderCacheStore<T> {
  /** 允许保留的最大会话数 */
  readonly limit: number
  /** 读取会话缓存并刷新其 LRU 热度；不存在时调用 create 建立新条目。 */
  get: (sessionId: string, create: (sessionId: string) => T) => T
  /** 只读查看会话缓存，不改变 LRU 顺序；不存在时返回 undefined。 */
  peek: (sessionId: string) => T | undefined
  /** 移除单个会话的缓存。 */
  remove: (sessionId: string) => boolean
  /** 清空全部会话缓存。 */
  clear: () => void
  /** 当前缓存的会话数量。 */
  size: () => number
  /** 按「最久未访问 → 最近访问」顺序返回当前缓存的 sessionId（测试与调试用）。 */
  keys: () => string[]
}

export function createSessionScopedRenderCacheStore<T>(limit: number): SessionScopedRenderCacheStore<T> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(`sessionId 渲染缓存上限必须为正整数，收到 ${String(limit)}`)
  }

  // Map 的迭代顺序即插入顺序；命中时先删后插把会话移到末尾，队首始终是最久未访问项。
  const entries = new Map<string, T>()

  return {
    limit,
    get(sessionId, create) {
      if (entries.has(sessionId)) {
        const existing = entries.get(sessionId) as T
        entries.delete(sessionId)
        entries.set(sessionId, existing)
        return existing
      }

      const created = create(sessionId)
      entries.set(sessionId, created)
      while (entries.size > limit) {
        const oldest = entries.keys().next().value
        if (oldest === undefined) break
        entries.delete(oldest)
      }
      return created
    },
    peek(sessionId) {
      return entries.get(sessionId)
    },
    remove(sessionId) {
      return entries.delete(sessionId)
    },
    clear() {
      entries.clear()
    },
    size() {
      return entries.size
    },
    keys() {
      return Array.from(entries.keys())
    },
  }
}
