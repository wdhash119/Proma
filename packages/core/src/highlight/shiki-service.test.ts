import { describe, expect, test } from 'bun:test'
import {
  getHighlightTokenCacheStats,
  highlightCode,
  highlightToTokens,
  resetHighlightTokenCache,
} from './shiki-service.ts'

describe('highlightToTokens 模块级缓存', () => {
  test('Given 高亮器尚未初始化 When 同步高亮 Then 返回 null 且不写入缓存', () => {
    resetHighlightTokenCache()
    expect(highlightToTokens({ code: 'const a = 1', language: 'javascript' })).toBeNull()
    expect(getHighlightTokenCacheStats().size).toBe(0)
  })

  test('Given 相同语言主题代码 When 重复同步高亮 Then 命中缓存返回同一冻结对象', async () => {
    await highlightCode({ code: 'const warmup = 1', language: 'javascript' })
    resetHighlightTokenCache()

    const first = highlightToTokens({ code: 'const cacheKey = 1', language: 'js', theme: 'github-dark' })
    expect(first).not.toBeNull()
    const statsAfterFirst = getHighlightTokenCacheStats()
    expect(statsAfterFirst.size).toBe(1)
    expect(statsAfterFirst.weight).toBeGreaterThan(0)
    // 缓存结果必须不可被调用方修改
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(first?.lines)).toBe(true)
    expect(Object.isFrozen(first?.lines[0])).toBe(true)
    expect(first?.lines[0]?.[0] && Object.isFrozen(first.lines[0][0])).toBe(true)

    const second = highlightToTokens({ code: 'const cacheKey = 1', language: 'js', theme: 'github-dark' })
    expect(second).toBe(first)
    expect(getHighlightTokenCacheStats().size).toBe(1)
  })

  test('Given 代码/主题/语言不同 When 同步高亮 Then 各自独立缓存不串用', async () => {
    await highlightCode({ code: 'const warmup = 2', language: 'typescript' })
    resetHighlightTokenCache()

    const base = highlightToTokens({ code: 'const x = 1', language: 'js', theme: 'github-dark' })
    const otherCode = highlightToTokens({ code: 'const y = 2', language: 'js', theme: 'github-dark' })
    const otherTheme = highlightToTokens({ code: 'const x = 1', language: 'js', theme: 'github-light' })
    const otherLang = highlightToTokens({ code: 'const x = 1', language: 'ts', theme: 'github-dark' })

    expect(base).not.toBeNull()
    expect(otherCode).not.toBe(base)
    expect(otherTheme).not.toBe(base)
    expect(otherLang).not.toBe(base)
    expect(otherLang?.language).toBe('typescript')
    expect(base?.language).toBe('javascript')
    expect(otherTheme?.bgColor).not.toBe(base?.bgColor)
    expect(getHighlightTokenCacheStats().size).toBe(4)
  })

  test('Given 重置缓存 When 再次同步高亮 Then 重新计算得到新对象', async () => {
    await highlightCode({ code: 'const warmup = 3', language: 'javascript' })
    resetHighlightTokenCache()

    const first = highlightToTokens({ code: 'const resetMe = 1', language: 'javascript' })
    resetHighlightTokenCache()
    expect(getHighlightTokenCacheStats().size).toBe(0)
    const second = highlightToTokens({ code: 'const resetMe = 1', language: 'javascript' })
    expect(second).not.toBe(first)
    expect(second).toEqual(first)
  })
})
