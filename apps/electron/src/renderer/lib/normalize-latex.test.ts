import { describe, expect, test } from 'bun:test'
import { normalizeLatexDelimiters } from './normalize-latex'

describe('LaTeX 分隔符规范化 > 代码保护', () => {
  test('Given 波浪号围栏代码 When 规范化 Then 代码内分隔符保持原样', () => {
    expect(normalizeLatexDelimiters('~~~\n\\(x+y\\)\n~~~')).toBe('~~~\n\\(x+y\\)\n~~~')
  })

  test('Given 未闭合的波浪号围栏 When 规范化 Then 后续内容保持原样', () => {
    expect(normalizeLatexDelimiters('~~~\n\\(x+y\\)')).toBe('~~~\n\\(x+y\\)')
  })

  test('Given 缩进代码块 When 规范化 Then 代码内分隔符保持原样', () => {
    expect(normalizeLatexDelimiters('    \\(x+y\\)')).toBe('    \\(x+y\\)')
  })

  test('Given 多反引号行内代码 When 规范化 Then 代码内分隔符保持原样', () => {
    expect(normalizeLatexDelimiters('``\\(x\\)``')).toBe('``\\(x\\)``')
  })

  test('Given 三反引号围栏 When 规范化 Then 围栏内容仍保持原样', () => {
    expect(normalizeLatexDelimiters('```\n\\(x\\)\n```')).toBe('```\n\\(x\\)\n```')
  })

  test('Given 引用块内的围栏 When 规范化 Then 围栏内容保持原样', () => {
    expect(normalizeLatexDelimiters('> ```\n> \\(x\\)\n> ```')).toBe('> ```\n> \\(x\\)\n> ```')
  })
})

describe('LaTeX 分隔符规范化 > 正常转换', () => {
  test('Given 正文中的行内与块级分隔符 When 规范化 Then 转为 dollar 形式', () => {
    expect(normalizeLatexDelimiters('设 \\(x+y\\) 满足 \\[E = mc^2\\] 即可')).toBe(
      '设 $x+y$ 满足 $$E = mc^2$$ 即可',
    )
  })

  test('Given 代码与正文混合 When 规范化 Then 只改正文', () => {
    const source = '设 \\(x\\) 满足：\n\n`\\(y\\)`'
    expect(normalizeLatexDelimiters(source)).toBe('设 $x$ 满足：\n\n`\\(y\\)`')
  })

  test('Given 不包含反斜杠分隔符 When 规范化 Then 原样返回', () => {
    const source = '普通文本 $x$ 与 `\\(y\\)`'
    expect(normalizeLatexDelimiters(source)).toBe(source)
  })
})

describe('LaTeX 分隔符规范化 > 列表项续行不再是缩进代码', () => {
  test('Given 列表项内 6 空格续行中的行内公式 When 规范化 Then 正常转为 dollar 形式', () => {
    expect(normalizeLatexDelimiters('- item\n      \\(x+y\\) 满足')).toBe('- item\n      $x+y$ 满足')
  })

  test('Given 列表项空行后的缩进代码 When 规范化 Then 保持代码原样', () => {
    const source = '- item\n\n      \\(x+y\\)'
    expect(normalizeLatexDelimiters(source)).toBe(source)
  })
})
