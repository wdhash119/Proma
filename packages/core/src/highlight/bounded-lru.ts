/**
 * 有界 LRU 缓存
 *
 * 供渲染侧模块级重复计算结果缓存使用：按条数与总权重双重约束淘汰最久未使用项，
 * 避免长会话中不断累积的代码片段把常驻内存撑大。
 */

export interface BoundedLruCache<V> {
  get(key: string): V | undefined
  set(key: string, value: V): void
  clear(): void
  readonly size: number
  readonly weight: number
}

export interface BoundedLruOptions<V> {
  /** 最大条目数 */
  maxEntries: number
  /** 最大总权重（可选，未设置时只按条数限制） */
  maxWeight?: number
  /** 计算单条权重；未设置时每条权重为 1 */
  weightOf?: (value: V, key: string) => number
}

export function createBoundedLruCache<V>(options: BoundedLruOptions<V>): BoundedLruCache<V> {
  const entries = new Map<string, { value: V; weight: number }>()
  const maxWeight = options.maxWeight ?? Number.POSITIVE_INFINITY
  const weightOf = options.weightOf ?? (() => 1)
  let totalWeight = 0

  const evictOldest = (): void => {
    const oldest = entries.keys().next()
    if (oldest.done) return
    const entry = entries.get(oldest.value)
    entries.delete(oldest.value)
    if (entry) totalWeight -= entry.weight
  }

  return {
    get(key) {
      const entry = entries.get(key)
      if (!entry) return undefined
      // 命中后移到队尾，维持 LRU 顺序
      entries.delete(key)
      entries.set(key, entry)
      return entry.value
    },
    set(key, value) {
      const weight = Math.max(0, weightOf(value, key))
      const existing = entries.get(key)
      if (existing) {
        entries.delete(key)
        totalWeight -= existing.weight
      }
      // 单条就超出总预算时不缓存，避免塞进去立刻把其他项全部淘汰
      if (weight > maxWeight) return
      entries.set(key, { value, weight })
      totalWeight += weight
      while (entries.size > options.maxEntries || totalWeight > maxWeight) {
        evictOldest()
      }
    },
    clear() {
      entries.clear()
      totalWeight = 0
    },
    get size() {
      return entries.size
    },
    get weight() {
      return totalWeight
    },
  }
}
