import { describe, expect, test } from 'bun:test'
import { buildHighlightSegments, formatContentHitLabel, parseQuery } from './file-search-content'

describe('文件搜索模式解析', () => {
  test('默认文件名模式保持输入不变', () => {
    expect(parseQuery('  web-search  ', 'filename')).toEqual({ effectiveMode: 'filename', effectiveQuery: 'web-search' })
  })

  test('grep: 前缀自动切换为内容模式并去掉前缀', () => {
    expect(parseQuery('grep: needle-value', 'filename')).toEqual({ effectiveMode: 'content', effectiveQuery: 'needle-value' })
    expect(parseQuery('GREP:abc', 'filename')).toEqual({ effectiveMode: 'content', effectiveQuery: 'abc' })
  })

  test('内容模式下普通输入保持内容模式', () => {
    expect(parseQuery('needle', 'content')).toEqual({ effectiveMode: 'content', effectiveQuery: 'needle' })
  })
})

describe('内容命中标签与高亮片段', () => {
  test('生成 file:line 标签', () => {
    expect(formatContentHitLabel({ name: 'config.ts', line: 12 })).toBe('config.ts:12')
  })

  test('按命中下标切分高亮片段', () => {
    expect(buildHighlightSegments('web-search-service.ts', [0, 4, 11])).toEqual([
      { text: 'w', highlighted: true },
      { text: 'eb-', highlighted: false },
      { text: 's', highlighted: true },
      { text: 'earch-', highlighted: false },
      { text: 's', highlighted: true },
      { text: 'ervice.ts', highlighted: false },
    ])
    expect(buildHighlightSegments('README.md')).toEqual([{ text: 'README.md', highlighted: false }])
    expect(buildHighlightSegments('README.md', [])).toEqual([{ text: 'README.md', highlighted: false }])
  })
})
