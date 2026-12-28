import { describe, expect, test } from 'bun:test'
import {
  detectLanguage,
  getDetectLanguageCacheStats,
  resetDetectLanguageCache,
} from './language-detector.ts'

describe('detectLanguage 缓存', () => {
  test('Given 空字符串与空白 When 检测 Then 返回 text 且不写入缓存', () => {
    resetDetectLanguageCache()
    expect(detectLanguage('')).toBe('text')
    expect(detectLanguage('   \n\t ')).toBe('text')
    const stats = getDetectLanguageCacheStats()
    expect(stats.size).toBe(0)
    expect(stats.misses).toBe(0)
  })

  test('Given 同一代码 When 重复检测 Then 第二次命中缓存', () => {
    resetDetectLanguageCache()
    const code = 'function greet(name) { return "hello " + name }'
    const first = detectLanguage(code)
    const second = detectLanguage(`  ${code}\n`)
    expect(first).toBe(second)
    const stats = getDetectLanguageCacheStats()
    expect(stats.size).toBe(1)
    expect(stats.misses).toBe(1)
    expect(stats.hits).toBe(1)
  })

  test('Given 写入超过 200 条不同代码 When 再检测最旧项 Then 已按条数上限淘汰需重算', () => {
    resetDetectLanguageCache()
    for (let i = 0; i < 200; i += 1) {
      detectLanguage(`const value${i} = ${i}`)
    }
    expect(getDetectLanguageCacheStats().size).toBe(200)

    // 触发淘汰：最旧的 value0 应被逐出缓存
    detectLanguage('const value200 = 200')
    expect(getDetectLanguageCacheStats().size).toBe(200)

    const missesBefore = getDetectLanguageCacheStats().misses
    detectLanguage('const value0 = 0')
    const statsAfter = getDetectLanguageCacheStats()
    expect(statsAfter.misses).toBe(missesBefore + 1)
    expect(statsAfter.size).toBe(200)
  })

  test('Given 重置缓存 When 再检测 Then 统计清零且重新计算', () => {
    resetDetectLanguageCache()
    detectLanguage('const resetTarget = 1')
    detectLanguage('const resetTarget = 1')
    expect(getDetectLanguageCacheStats().hits).toBe(1)
    resetDetectLanguageCache()
    const stats = getDetectLanguageCacheStats()
    expect(stats.size).toBe(0)
    expect(stats.hits).toBe(0)
    expect(stats.misses).toBe(0)
  })
})
