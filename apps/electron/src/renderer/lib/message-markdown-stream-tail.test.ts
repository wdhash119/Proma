import { describe, expect, test } from 'bun:test'
import { parseMessageMarkdownBlocks } from './message-markdown-blocks'
import { demotedPreviewClassName, isMessageMarkdownTailSettled, stabilizeMessageMarkdownStreamTail } from './message-markdown-stream-tail'

/** 解析后再做流式尾块稳定化，返回 [类型序列, 尾块类型]。 */
function streamTypes(source: string): { types: string[]; tailType: string } {
  const blocks = stabilizeMessageMarkdownStreamTail(parseMessageMarkdownBlocks(source))
  const types = blocks.map((block) => block.type)
  return { types, tailType: types[types.length - 1] ?? '' }
}

describe('流式尾块降级', () => {
  test('Given 段落尾块 When 稳定化 Then 不降级，行内语义仍由 markdown 解析', () => {
    expect(streamTypes('先把结论**讲清楚**，还带了 `代码`').tailType).toBe('paragraph')
  })

  test('Given 列表尾块已有内容 When 稳定化 Then 实时渲染为 list', () => {
    expect(streamTypes('- 第一条：70px 近底窗口').tailType).toBe('list')
    expect(streamTypes('- 第一条\n- 第二条').tailType).toBe('list')
  })

  test('Given 只有空 marker 的列表 When 稳定化 Then 降级为纯文本并保留 list 几何预览', () => {
    for (const source of ['-', '- ', '1.']) {
      const blocks = stabilizeMessageMarkdownStreamTail(parseMessageMarkdownBlocks(source))
      expect(blocks[0]?.type).toBe('text')
      expect(blocks[0]?.previewType).toBe('list')
    }
  })

  test('Given 逐字输入分隔线 When 稳定化 Then 不出现实时 list 闪跳', () => {
    expect(streamTypes('-').tailType).toBe('text')
    expect(streamTypes('--').tailType).toBe('paragraph')
    expect(streamTypes('---').tailType).toBe('thematicBreak')
  })

  test('Given 列表已被后续块冻结 When 稳定化 Then 列表保持原类型', () => {
    // 列表不再是尾块 → 不再降级，恢复成真实 list 结构
    const { types } = streamTypes('- 第一条\n- 第二条\n\n收尾段落')
    expect(types).toEqual(['list', 'paragraph'])
  })

  test('Given 标题尾块仍在输入 When 稳定化 Then 先按纯文本渲染，避免空标题占位与字号跳变', () => {
    expect(streamTypes('#').tailType).toBe('text')
    expect(streamTypes('# 会话标题').tailType).toBe('text')
  })

  test('Given 标题已有后续行 When 稳定化 Then 标题保持 heading', () => {
    // 尾块是「标题 + 换行」时标题本身已冻结
    expect(isMessageMarkdownTailSettled('# 会话标题\n正文起步', 'heading')).toBe(true)
    expect(isMessageMarkdownTailSettled('# 会话标题', 'heading')).toBe(false)
  })

  test('Given 围栏未闭合 When 稳定化 Then 代码块不降级，仍即时渲染 code', () => {
    const { types } = streamTypes('说明段落\n\n```ts\nconst a = 1')
    expect(types).toEqual(['paragraph', 'code'])
  })

  test('Given 围栏已闭合 When 稳定化 Then 保持 code', () => {
    const { types } = streamTypes('说明段落\n\n```ts\nconst a = 1\n```')
    expect(types).toEqual(['paragraph', 'code'])
  })

  test('Given 波浪号围栏 When 判定闭合 Then 长度与字符都要匹配', () => {
    expect(isMessageMarkdownTailSettled('~~~\ncode\n~~~', 'code')).toBe(true)
    expect(isMessageMarkdownTailSettled('~~~~\ncode\n~~~', 'code')).toBe(false)
    expect(isMessageMarkdownTailSettled('```js\ncode\n``` ', 'code')).toBe(true)
  })

  test('Given 数学块 When 判定闭合 Then 同行与独立闭合都算已定型', () => {
    expect(isMessageMarkdownTailSettled('$$\n\\frac{a}{b}\n$$', 'math')).toBe(true)
    expect(isMessageMarkdownTailSettled('$$E = mc^2$$', 'math')).toBe(true)
    expect(isMessageMarkdownTailSettled('$$\n\\frac{a}{b}', 'math')).toBe(false)
  })

  test('Given 开启行带内容的数学块 When 判定闭合 Then 独立闭合行也算已定型', () => {
    // remark-math 把 `$$ x` 解析成 math 块的开启行；随后独立一行 `$$` 即闭合。
    expect(isMessageMarkdownTailSettled('$$ x\n$$', 'math')).toBe(true)
    expect(isMessageMarkdownTailSettled('$$ x\ny', 'math')).toBe(false)
  })

  test('Given 表格尾块结构成立 When 稳定化 Then 实时渲染为 table', () => {
    const { types } = streamTypes('结论如下\n\n| 指标 | 实测 |\n| --- | --- |\n| 块签名变化 | 26/32 帧 |')
    expect(types).toEqual(['paragraph', 'table'])
  })

  test('Given 表格带不完整尾行 When 稳定化 Then 仍为实时 table', () => {
    const { types } = streamTypes('| a | b |\n| --- | --- |\n| 半行')
    expect(types).toEqual(['table'])
  })

  test('Given 只有表头无分隔行 When 稳定化 Then 仍为 paragraph', () => {
    const { types } = streamTypes('| a | b |')
    expect(types).toEqual(['paragraph'])
  })

  test('Given 分隔行列数与表头不匹配 When 稳定化 Then 不构成表格，仍为 paragraph', () => {
    const { types } = streamTypes('| a | b |\n| --- |')
    expect(types).toEqual(['paragraph'])
  })

  test('Given 引用尾块 When 稳定化 Then 实时渲染为 blockquote', () => {
    expect(streamTypes('> 需要应用层显式管状态').tailType).toBe('blockquote')
  })

  test('Given 整篇文档兜底 When 稳定化 Then 不降级，保留引用式链接语义', () => {
    const source = '结论见 [文档][docs]。\n\n[docs]: https://proma.cool/docs'
    const parsed = parseMessageMarkdownBlocks(source)
    expect(parsed.map((b) => b.type)).toEqual(['document'])
    expect(stabilizeMessageMarkdownStreamTail(parsed).map((b) => b.type)).toEqual(['document'])
  })

  test('Given 分隔线尾块 When 稳定化 Then 保持原类型（已是终态）', () => {
    expect(isMessageMarkdownTailSettled('---', 'thematicBreak')).toBe(true)
    expect(streamTypes('段落\n\n---').types).toEqual(['paragraph', 'thematicBreak'])
  })
})

describe('尾块降级预览的几何对齐', () => {
  test('Given 空 marker 列表尾块 When 稳定化 Then 携带 list 几何族与列表缩进预览', () => {
    const blocks = stabilizeMessageMarkdownStreamTail(parseMessageMarkdownBlocks('- '))
    expect(blocks[0]?.type).toBe('text')
    expect(blocks[0]?.previewType).toBe('list')
    expect(demotedPreviewClassName(blocks[0]?.previewType)).toContain('pl-[1.625em]')
  })

  test('Given 标题尾块 When 稳定化 Then 几何族携带层级', () => {
    const blocks = stabilizeMessageMarkdownStreamTail(parseMessageMarkdownBlocks('## 章节标题'))
    expect(blocks[0]?.previewType).toBe('heading-2')
    expect(demotedPreviewClassName('heading-2')).toContain('text-[1.5em]')
  })

  test('Given 引用尾块 When 稳定化 Then 实时渲染为 blockquote，不再降级', () => {
    const blocks = stabilizeMessageMarkdownStreamTail(parseMessageMarkdownBlocks('> 需要应用层显式管状态'))
    expect(blocks[0]?.type).toBe('blockquote')
  })

  test('Given 表格尾块 When 稳定化 Then 实时渲染为 table', () => {
    const blocks = stabilizeMessageMarkdownStreamTail(parseMessageMarkdownBlocks('| a | b |\n| --- | --- |'))
    expect(blocks[0]?.type).toBe('table')
  })

  test('Given 未降级块 When 取预览类名 Then 不影响真实元素渲染', () => {
    const blocks = parseMessageMarkdownBlocks('- 第一条\n- 第二条')
    expect(blocks[0]?.previewType).toBe('list')
    // 未降级时 type 仍是 list，渲染层只看 type === 'text' 才用预览类名。
    expect(blocks[0]?.type).toBe('list')
  })
})

describe('流式尾块稳定化的边界', () => {
  test('Given 空块序列 When 稳定化 Then 返回同一引用', () => {
    const empty = parseMessageMarkdownBlocks('')
    expect(stabilizeMessageMarkdownStreamTail(empty)).toBe(empty)
  })

  test('Given 多个块 When 稳定化 Then 只改最后一个块，前面块引用不变', () => {
    // 尾块必须是真正会降级的形态（空 marker 列表），已有内容的列表现已实时渲染。
    const parsed = parseMessageMarkdownBlocks('第一段\n\n- ')
    const stabilized = stabilizeMessageMarkdownStreamTail(parsed)
    expect(stabilized[0]).toBe(parsed[0])
    expect(stabilized[1]).not.toBe(parsed[1])
    expect(stabilized[1]?.type).toBe('text')
    expect(stabilized[1]?.source).toBe(parsed[1]?.source)
  })

  test('Given 逐字流式序列 When 每帧稳定化 Then 尾块类型只在定型时变化一次', () => {
    const full = '说明段落。\n\n- 第一项\n- 第二项\n\n收尾。'
    const tailTypes: string[] = []
    for (let i = 1; i <= full.length; i++) {
      tailTypes.push(streamTypes(full.slice(0, i)).tailType)
    }
    const transitions: string[] = []
    for (let i = 1; i < tailTypes.length; i++) {
      if (tailTypes[i] !== tailTypes[i - 1]) transitions.push(`${tailTypes[i - 1]}→${tailTypes[i]}`)
    }
    // 段落（行内语义实时）→ 空 marker 降级为纯文本 → 列表有内容后实时渲染 list →
    // 空行后列表被冻结，尾块换成新段落。
    expect(transitions).toEqual(['paragraph→text', 'text→list', 'list→paragraph'])
  })
})
