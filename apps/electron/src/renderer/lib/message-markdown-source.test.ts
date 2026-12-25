import { describe, expect, test } from 'bun:test'
import { normalizeChatMarkdownSource, trimOuterBlankLines } from './message-markdown-source'

describe('会话 Markdown 源码规范化', () => {
  test('Given 以缩进代码块开头的消息 When 裁剪空行 Then 首行缩进保留', () => {
    expect(trimOuterBlankLines('\n\n    const x = 1\n')).toBe('    const x = 1')
  })

  test('Given 行尾两个空格 When 裁剪空行 Then 硬换行标记保留', () => {
    expect(trimOuterBlankLines('\n第一行  \n第二行\n\n')).toBe('第一行  \n第二行')
  })

  test('Given 畸形粗体与 LaTeX 混合 When 规范化 Then 两者同时生效', () => {
    expect(normalizeChatMarkdownSource('\\*\\*注意:\\*\\*值 与 \\(x\\)')).toBe('**注意:** 值 与 $x$')
  })
})
