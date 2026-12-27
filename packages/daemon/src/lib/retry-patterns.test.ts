import { describe, expect, test } from 'bun:test'
import {
  PI_RETRY_PATCH_ENTRIES,
  PI_RETRY_PATCH_GROUPS,
  PI_RETRY_PATCH_SOURCES,
} from './retry-patterns'
import { isMalformedResponseError, isTransientNetworkError } from './error-patterns'

describe('pi-ai retry 补丁单源', () => {
  test('Given 单源 Then 每条的全部示例都能被自己的正则命中', () => {
    for (const entry of PI_RETRY_PATCH_ENTRIES) {
      const pattern = new RegExp(entry.source, 'i')
      for (const sample of entry.samples) {
        expect({ id: entry.id, sample, hit: pattern.test(sample) }).toEqual({
          id: entry.id,
          sample,
          hit: true,
        })
      }
    }
  })

  test('Given 单源 Then 示例之间不互相覆盖，覆盖判定不会二义', () => {
    for (const entry of PI_RETRY_PATCH_ENTRIES) {
      for (const other of PI_RETRY_PATCH_ENTRIES) {
        if (other.id === entry.id) continue
        for (const sample of entry.samples) {
          const crossed = new RegExp(other.source, 'i').test(sample)
          expect({ pair: `${other.id}->${entry.id}`, sample, crossed }).toEqual({
            pair: `${other.id}->${entry.id}`,
            sample,
            crossed: false,
          })
        }
      }
    }
  })

  test('Given 单源 Then id 唯一、每条至少一个示例且都带来源说明', () => {
    const ids = PI_RETRY_PATCH_ENTRIES.map((entry) => entry.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const entry of PI_RETRY_PATCH_ENTRIES) {
      expect(entry.origin.length).toBeGreaterThan(10)
      expect(entry.samples.length).toBeGreaterThan(0)
    }
  })

  test('Given 一条正则覆盖多个变体 Then 每个变体都单独登记为示例', () => {
    const entry = PI_RETRY_PATCH_ENTRIES.find(
      (item) => item.id === 'stream-ended-before-terminal-event',
    )
    expect(entry?.samples).toEqual([
      'Responses stream ended before a terminal event',
      'OpenAI Responses stream ended before terminal event',
      'stream ended before a terminal response event',
    ])
  })

  test('Given 首条示例别名 Then sample 始终等于 samples[0]', () => {
    for (const entry of PI_RETRY_PATCH_ENTRIES) {
      expect(entry.sample).toBe(entry.samples[0] ?? '')
    }
  })

  test('Given 单源 Then 展平后的 source 顺序与分组顺序一致', () => {
    expect(PI_RETRY_PATCH_SOURCES).toEqual(
      PI_RETRY_PATCH_GROUPS.flatMap((group) => group.entries.map((entry) => entry.source)),
    )
  })

  test('Given 无前缀 stream_read_error Then 不会被上游 upstream_stream_read_error 这条子串掩盖', () => {
    // 上游只有 "upstream_stream_read_error"，字面上包含 "stream_read_error"；
    // 这里锁定「判定方向」：用上游正则去匹配本条示例，不能反过来用本条的 source 去匹配上游字面量。
    const upstreamLiteral = 'upstream_stream_read_error'
    const own = PI_RETRY_PATCH_ENTRIES.find((entry) => entry.id === 'stream-read-error')
    expect(own).toBeDefined()
    if (!own) return
    for (const sample of own.samples) {
      expect(new RegExp(own.source, 'i').test(sample)).toBe(true)
      // 反方向必须不成立：上游那条正则匹配不到任何无前缀示例。
      expect(new RegExp(upstreamLiteral, 'i').test(sample)).toBe(false)
    }
    expect(new RegExp(own.source, 'i').test(upstreamLiteral)).toBe(true)
  })
})

describe('error-patterns 既有导出（#7 复用前置条件）', () => {
  test('Given 既有瞬时网络错误措辞 Then isTransientNetworkError 判定不变', () => {
    expect(isTransientNetworkError('TypeError: Failed to fetch')).toBe(true)
    expect(isTransientNetworkError('peer closed connection')).toBe(true)
    expect(isTransientNetworkError('undici: incomplete chunked read')).toBe(true)
    expect(isTransientNetworkError('Anthropic stream ended before message_stop')).toBe(true)
    expect(isTransientNetworkError('invalid api key')).toBe(false)
  })

  test('Given JSON 尾部脏数据 Then isMalformedResponseError 判定不变', () => {
    expect(
      isMalformedResponseError('Unexpected non-whitespace character after JSON at position 199'),
    ).toBe(true)
    expect(isMalformedResponseError('invalid api key')).toBe(false)
  })
})
