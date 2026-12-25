import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { CollapsibleResult } from './collapsible-result'

function render(content: string): string {
  return renderToStaticMarkup(
    React.createElement(CollapsibleResult, {
      content,
      renderContent: (text: string) => React.createElement('pre', null, text),
    }),
  )
}

describe('CollapsibleResult 折叠判定', () => {
  test('Given 超长单行内容 When 渲染 Then 不出现无实际折叠效果的展开按钮', () => {
    const html = render('x'.repeat(4000))
    expect(html).not.toContain('展开全部')
  })

  test('Given 超长多行内容 When 渲染 Then 出现展开全部按钮且只渲染前 15 行', () => {
    const lines = Array.from({ length: 40 }, (_, index) => `line-${index + 1}: ${'x'.repeat(100)}`)
    const html = render(lines.join('\n'))
    expect(html).toContain('展开全部')
    expect(html).toContain('line-15:')
    expect(html).not.toContain('line-16:')
  })
})
