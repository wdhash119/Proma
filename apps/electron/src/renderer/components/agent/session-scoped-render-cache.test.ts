import { describe, expect, test } from 'bun:test'
import { createSessionScopedRenderCacheStore } from './session-scoped-render-cache'

interface Entry {
  id: string
  marker: number
}

function createStore(limit: number) {
  return createSessionScopedRenderCacheStore<Entry>(limit)
}

describe('按 sessionId 索引的有界 LRU 渲染缓存容器', () => {
  test('给定新会话 When 首次 get Then 调用工厂并缓存条目；重复 get 返回同一引用且不新建', () => {
    const store = createStore(3)
    let created = 0

    const first = store.get('s1', (id) => {
      created += 1
      return { id, marker: created }
    })
    const second = store.get('s1', (id) => {
      created += 1
      return { id, marker: created }
    })

    expect(second).toBe(first)
    expect(created).toBe(1)
    expect(store.size()).toBe(1)
  })

  test('Given 不同会话 When 分别 get Then 返回彼此独立的条目且互不覆盖', () => {
    const store = createStore(3)

    const a = store.get('a', (id) => ({ id, marker: 1 }))
    const b = store.get('b', (id) => ({ id, marker: 2 }))

    expect(a).not.toBe(b)
    expect(a.id).toBe('a')
    expect(b.id).toBe('b')
    expect(store.size()).toBe(2)
  })

  test('Given 缓存已满 When 新增会话 Then 淘汰最久未访问的会话并保持容量上限', () => {
    const store = createStore(3)
    store.get('a', (id) => ({ id, marker: 1 }))
    store.get('b', (id) => ({ id, marker: 2 }))
    store.get('c', (id) => ({ id, marker: 3 }))

    store.get('d', (id) => ({ id, marker: 4 }))

    expect(store.size()).toBe(3)
    expect(store.keys()).toEqual(['b', 'c', 'd'])
    expect(store.peek('a')).toBeUndefined()
  })

  test('Given 命中旧会话 When 再次 get Then 刷新其 LRU 热度，下一次淘汰落在其他最旧会话上', () => {
    const store = createStore(3)
    const a = store.get('a', (id) => ({ id, marker: 1 }))
    store.get('b', (id) => ({ id, marker: 2 }))
    store.get('c', (id) => ({ id, marker: 3 }))

    // 再次访问 a，使 b 成为最久未访问项。
    expect(store.get('a', (id) => ({ id, marker: 99 }))).toBe(a)
    store.get('d', (id) => ({ id, marker: 4 }))

    expect(store.keys()).toEqual(['c', 'a', 'd'])
    expect(store.peek('b')).toBeUndefined()
    expect(store.peek('a')).toBe(a)
  })

  test('Given peek When 读取存在的会话 Then 返回条目但不改变淘汰顺序', () => {
    const store = createStore(2)
    const a = store.get('a', (id) => ({ id, marker: 1 }))
    store.get('b', (id) => ({ id, marker: 2 }))

    expect(store.peek('a')).toBe(a)
    expect(store.keys()).toEqual(['a', 'b'])

    store.get('c', (id) => ({ id, marker: 3 }))
    // peek 未提权，a 仍是最旧项被淘汰。
    expect(store.peek('a')).toBeUndefined()
    expect(store.keys()).toEqual(['b', 'c'])
  })

  test('Given 被淘汰或已清理的会话 When 再次 get Then 由工厂重新建立全新条目', () => {
    const store = createStore(1)
    const first = store.get('a', (id) => ({ id, marker: 1 }))
    store.get('b', (id) => ({ id, marker: 2 }))

    const rebuilt = store.get('a', (id) => ({ id, marker: 3 }))

    expect(rebuilt).not.toBe(first)
    expect(rebuilt.marker).toBe(3)
    expect(store.keys()).toEqual(['a'])
  })

  test('Given 清理接口 When remove/clear Then 精确移除目标条目或全部条目', () => {
    const store = createStore(3)
    store.get('a', (id) => ({ id, marker: 1 }))
    store.get('b', (id) => ({ id, marker: 2 }))

    expect(store.remove('a')).toBe(true)
    expect(store.remove('a')).toBe(false)
    expect(store.peek('a')).toBeUndefined()
    expect(store.size()).toBe(1)

    store.clear()
    expect(store.size()).toBe(0)
    expect(store.keys()).toEqual([])
    expect(store.peek('b')).toBeUndefined()
  })

  test('Given 非法容量上限 When 创建容器 Then 抛出 RangeError 而不是静默无界缓存', () => {
    expect(() => createSessionScopedRenderCacheStore<Entry>(0)).toThrow(RangeError)
    expect(() => createSessionScopedRenderCacheStore<Entry>(-1)).toThrow(RangeError)
    expect(() => createSessionScopedRenderCacheStore<Entry>(Number.NaN)).toThrow(RangeError)
    expect(() => createSessionScopedRenderCacheStore<Entry>(1.5)).toThrow(RangeError)
  })
})
