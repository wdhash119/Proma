import { describe, expect, test } from 'bun:test'
import {
  MERMAID_SVG_CACHE_MAX_ENTRIES,
  getCachedMermaidSvg,
  getMermaidSvgCacheSize,
  mermaidSvgCacheKey,
  resetMermaidSvgCache,
  setCachedMermaidSvg,
} from './mermaid-svg-cache.ts'

describe('Mermaid SVG 模块级缓存', () => {
  test('Given 同一源码不同主题 When 生成 key Then key 区分明暗主题', () => {
    expect(mermaidSvgCacheKey('graph TD; A-->B', true)).not.toBe(mermaidSvgCacheKey('graph TD; A-->B', false))
    expect(mermaidSvgCacheKey('graph TD; A-->B', true)).toBe(mermaidSvgCacheKey('graph TD; A-->B', true))
  })

  test('Given 已写入 SVG When 按相同源码与主题读取 Then 命中缓存', () => {
    resetMermaidSvgCache()
    setCachedMermaidSvg('graph TD; A-->B', true, '<svg>dark</svg>')
    expect(getCachedMermaidSvg('graph TD; A-->B', true)).toBe('<svg>dark</svg>')
    expect(getCachedMermaidSvg('graph TD; A-->B', false)).toBeNull()
    expect(getCachedMermaidSvg('graph TD; A-->C', true)).toBeNull()
    expect(getMermaidSvgCacheSize()).toBe(1)
  })

  test('Given 超过上限 When 写入新 SVG Then 淘汰最久未使用项', () => {
    resetMermaidSvgCache()
    for (let i = 0; i < MERMAID_SVG_CACHE_MAX_ENTRIES; i += 1) {
      setCachedMermaidSvg(`graph TD; A-->B${i}`, true, `<svg>${i}</svg>`)
    }
    expect(getMermaidSvgCacheSize()).toBe(MERMAID_SVG_CACHE_MAX_ENTRIES)

    // 读取第 0 项刷新为最近使用，第 1 项成为最久未使用
    expect(getCachedMermaidSvg('graph TD; A-->B0', true)).toBe('<svg>0</svg>')
    setCachedMermaidSvg('graph TD; A-->B-new', true, '<svg>new</svg>')

    expect(getMermaidSvgCacheSize()).toBe(MERMAID_SVG_CACHE_MAX_ENTRIES)
    expect(getCachedMermaidSvg('graph TD; A-->B0', true)).toBe('<svg>0</svg>')
    expect(getCachedMermaidSvg('graph TD; A-->B1', true)).toBeNull()
    expect(getCachedMermaidSvg('graph TD; A-->B-new', true)).toBe('<svg>new</svg>')
  })

  test('Given 重置缓存 When 读取 Then 全部未命中', () => {
    setCachedMermaidSvg('graph TD; A-->B', false, '<svg>light</svg>')
    resetMermaidSvgCache()
    expect(getMermaidSvgCacheSize()).toBe(0)
    expect(getCachedMermaidSvg('graph TD; A-->B', false)).toBeNull()
  })
})
