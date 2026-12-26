import { describe, expect, test } from 'bun:test'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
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

describe('会话 Markdown 源码规范化 > 词内星号不再吞成斜体', () => {
  const processor = unified().use(remarkParse).use(remarkGfm).use(remarkMath)
  const collectText = (source: string): string => {
    const tree = processor.parse(source) as unknown as { children?: Array<Record<string, unknown>> }
    let text = ''
    const walk = (node: Record<string, unknown>): void => {
      if (typeof node.value === 'string') text += node.value
      if (Array.isArray(node.children)) {
        for (const child of node.children) walk(child as Record<string, unknown>)
      }
    }
    walk(tree as Record<string, unknown>)
    return text
  }
  const collectEmphasis = (source: string): string[] => {
    const tree = processor.parse(source) as unknown as { children?: Array<Record<string, unknown>> }
    const found: string[] = []
    const walk = (node: Record<string, unknown>): void => {
      if (node.type === 'emphasis' || node.type === 'strong') found.push(String(node.type))
      if (Array.isArray(node.children)) {
        for (const child of node.children) walk(child as Record<string, unknown>)
      }
    }
    walk(tree as Record<string, unknown>)
    return found
  }

  test('Given 思考段落里的 h*hd / 96*4 / h*96*2 / start*dim When 规范化并解析 Then 不产生强调节点', () => {
    const thinking = [
      '- attention: QKV → F16 buffers',
      '       Convert/scale: C pointer = O + h*hd + row0*dim, ldc = dim;',
      '       h*hd*4 bytes = multiples of 96*4=384 → 16-byte aligned fine.',
      '       A pointer = Q16 + h*hd + row0*dim (2-byte aligned; elements offset h*96*2=192 bytes → 16-byte aligned OK).',
      '       Softmax: write P as __half [Qchunk, Kseg]; use kernel `mg_attn_softmax_f16_kernel`.',
      '       A = Q16 + h*hd + start*dim, lda=dim.',
    ].join('\n')
    expect(collectEmphasis(normalizeChatMarkdownSource(thinking))).toEqual([])
  })

  test('Given 正常斜体 / 中文斜体 / 公式乘法 When 规范化并解析 Then 保留强调与公式语义', () => {
    expect(collectEmphasis(normalizeChatMarkdownSource('这是*重点*内容与 *italic*'))).toEqual(['emphasis', 'emphasis'])
    const tree = processor.parse(normalizeChatMarkdownSource('公式 \\(h*hd\\) 与 $a*b$')) as unknown as {
      children?: Array<{ children?: Array<{ type?: string }> }>
    }
    const inlineTypes = tree.children?.[0]?.children?.map((child) => child.type) ?? []
    expect(inlineTypes).toContain('inlineMath')
    expect(inlineTypes).not.toContain('emphasis')
  })

  test('Given 列表项空行后的缩进代码 When 规范化 Then 不向代码内插入反斜杠', () => {
    const input = '- item\n\n      int x = a*b; **Label:**value'
    expect(normalizeChatMarkdownSource(input)).toBe(input)
  })

  test('Given 正文里的双下划线标识符 When 规范化并解析 Then 显示文本保留原样且不产生 strong 节点', () => {
    const source = '调用 __init__() 初始化 __shared__ 内存，并执行 __syncthreads()'
    const normalized = normalizeChatMarkdownSource(source)
    expect(collectEmphasis(normalized)).toEqual([])
    expect(collectText(normalized)).toBe(source)
  })

  test('Given 多词双下划线粗体与正常斜体 When 规范化并解析 Then 保留强调语义', () => {
    const normalized = normalizeChatMarkdownSource('__bold phrase__ 与 *italic*')
    expect(collectEmphasis(normalized)).toEqual(['strong', 'emphasis'])
  })

  test('Given 反引号或公式里的双下划线标识符 When 规范化 Then 不改写受保护内容', () => {
    expect(normalizeChatMarkdownSource('`__init__` 与 $__shared__$')).toBe('`__init__` 与 $__shared__$')
  })
})
