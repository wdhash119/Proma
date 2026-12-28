import { describe, expect, test } from 'bun:test'
import { createBoundedLruCache } from './bounded-lru.ts'

describe('有界 LRU 缓存', () => {
  test('Given 超过条数上限 When 写入新项 Then 淘汰最久未使用项', () => {
    const cache = createBoundedLruCache<number>({ maxEntries: 2 })
    cache.set('a', 1)
    cache.set('b', 2)
    // 读取 a 刷新其 LRU 顺序，b 变成最久未使用
    expect(cache.get('a')).toBe(1)
    cache.set('c', 3)
    expect(cache.size).toBe(2)
    expect(cache.get('b')).toBeUndefined()
    expect(cache.get('a')).toBe(1)
    expect(cache.get('c')).toBe(3)
  })

  test('Given 超过总权重预算 When 写入新项 Then 按最久未使用顺序淘汰', () => {
    const cache = createBoundedLruCache<string>({
      maxEntries: 10,
      maxWeight: 10,
      weightOf: (value) => value.length,
    })
    cache.set('a', '12345')
    cache.set('b', '12345')
    expect(cache.weight).toBe(10)
    cache.set('c', '12345')
    expect(cache.size).toBe(2)
    expect(cache.weight).toBe(10)
    expect(cache.get('a')).toBeUndefined()
    expect(cache.get('b')).toBe('12345')
    expect(cache.get('c')).toBe('12345')
  })

  test('Given 单条权重超过总预算 When 写入 Then 不缓存也不清掉其他项', () => {
    const cache = createBoundedLruCache<string>({
      maxEntries: 10,
      maxWeight: 5,
      weightOf: (value) => value.length,
    })
    cache.set('small', '123')
    cache.set('huge', '1234567890')
    expect(cache.get('huge')).toBeUndefined()
    expect(cache.get('small')).toBe('123')
    expect(cache.size).toBe(1)
  })

  test('Given 覆盖同一 key When 写入 Then 只保留最新值且权重不重复累计', () => {
    const cache = createBoundedLruCache<string>({
      maxEntries: 10,
      maxWeight: 10,
      weightOf: (value) => value.length,
    })
    cache.set('k', '12345')
    cache.set('k', '123')
    expect(cache.size).toBe(1)
    expect(cache.weight).toBe(3)
    expect(cache.get('k')).toBe('123')
  })

  test('Given 清空缓存 When clear Then 条目和权重归零', () => {
    const cache = createBoundedLruCache<string>({
      maxEntries: 10,
      weightOf: (value) => value.length,
    })
    cache.set('a', 'abc')
    cache.clear()
    expect(cache.size).toBe(0)
    expect(cache.weight).toBe(0)
    expect(cache.get('a')).toBeUndefined()
  })
})
