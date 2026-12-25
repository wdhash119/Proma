import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { highlightPattern } from './grep-result'

function renderHighlight(text: string, pattern: string): string {
  return renderToStaticMarkup(React.createElement(React.Fragment, null, highlightPattern(text, pattern)))
}

describe('Grep 搜索结果高亮', () => {
  test('Given 搜索词含正则元字符 When 高亮 Then 按字面量匹配而不误伤其他文本', () => {
    const html = renderHighlight('a.b 与 xax', 'a.b')
    expect(html).toContain('<mark')
    expect(html).toContain('>a.b</mark>')
    expect(html).not.toContain('>xax</mark>')
  })

  test('Given 搜索词是非法正则 When 高亮 Then 不抛错且按字面量高亮', () => {
    const html = renderHighlight('调用 foo( 失败', 'foo(')
    expect(html).toContain('>foo(</mark>')
  })

  test('Given 多次出现同一搜索词 When 高亮 Then 每一处都被标记', () => {
    const html = renderHighlight('foo bar foo', 'foo')
    expect(html.match(/<mark/g)).toHaveLength(2)
  })

  test('Given 空搜索词 When 高亮 Then 原样返回文本', () => {
    expect(renderHighlight('原样文本', '')).toBe('原样文本')
  })
})
