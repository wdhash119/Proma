import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import {
  isLikelyProseInlineMath,
  remarkGuardInlineMath,
  remarkHeadingIds,
  remarkHtmlBreaks,
  remarkSoftLineBreaks,
  slugifyHeading,
} from './markdown-remark-plugins'

function render(source: string): string {
  return renderToStaticMarkup(
    React.createElement(Markdown, {
      remarkPlugins: [remarkGfm, remarkMath, remarkGuardInlineMath, remarkHeadingIds, remarkHtmlBreaks],
      rehypePlugins: [rehypeKatex],
    }, source),
  )
}

describe('货币/环境变量 inlineMath 降级', () => {
  test.each([
    ['5 到 '],
    ['5 and '],
    ['PATH and '],
    ['HOME:'],
    ['5 '],
    ['100 USD'],
  ])('Given 普通文本片段 %j When 判定 Then 视为非公式', (value) => {
    expect(isLikelyProseInlineMath(value)).toBe(true)
  })

  test.each([
    ['x'],
    ['a+b'],
    ['\\alpha'],
    ['x^2'],
    ['f(x)'],
    ['x y'],
  ])('Given 数学表达式 %j When 判定 Then 保留公式', (value) => {
    expect(isLikelyProseInlineMath(value)).toBe(false)
  })

  test('Given 金额与环境变量文本 When 渲染 Then 不出现 KaTeX 公式', () => {
    const html = render('价格 $5 到 $10 之间，export $PATH 和 $HOME')
    expect(html).not.toContain('class="katex"')
    expect(html).toContain('$5 到 $10')
    expect(html).toContain('$PATH 和 $HOME')
  })

  test('Given 正常行内公式 When 渲染 Then 仍由 KaTeX 输出', () => {
    const html = render('能量 $E = mc^2$ 与 $\\alpha$')
    expect(html).toContain('class="katex"')
  })
})

describe('标题锚点 id', () => {
  test('Given 中文/英文标题 When 生成 slug Then 小写并保留连字符', () => {
    expect(slugifyHeading('会话 Markdown 渲染')).toBe('会话-markdown-渲染')
    expect(slugifyHeading('Step 1: 安装')).toBe('step-1-安装')
  })

  test('Given 正文含同名标题 When 渲染 Then 生成去重 id', () => {
    const html = render('# 结论\n\n## 结论\n\n### 结论')
    expect(html).toContain('id="结论"')
    expect(html).toContain('id="结论-1"')
    expect(html).toContain('id="结论-2"')
  })
})

describe('内联 HTML 换行', () => {
  test('Given 文本含 <br> When 渲染 Then 转成真正换行而不是字面标签', () => {
    const html = render('第一行<br>第二行')
    expect(html).toContain('<br/>')
    expect(html).not.toContain('&lt;br')
  })

  test('Given 多行普通文本 When 启用软换行 Then 保留换行', () => {
    const html = renderToStaticMarkup(
      React.createElement(Markdown, {
        remarkPlugins: [remarkSoftLineBreaks],
      }, '第一行\n第二行'),
    )
    expect(html).toContain('<br/>')
  })
})
