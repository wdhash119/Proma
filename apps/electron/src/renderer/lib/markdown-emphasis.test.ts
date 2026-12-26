/**
 * markdown 畸形粗体分隔符修复（normalizeMalformedStrongDelimiters）回归测试。
 *
 * 覆盖四层：
 *   1. 受保护内联正则的链接目标捕获（捕获组 [3][4][5] 语义）；
 *   2. 含 `**` 的行上边界链接必须原样保留，防止退回不带结尾 `\\?` 的线性版本；
 *   3. 畸形 `**Label:**value` 正常修正路径仍生效；
 *   4. 性能护栏：未闭合链接 + 38 个连续反斜杠 / 27 段 `\\a` 不得触发指数级回溯。
 */

import { describe, expect, test } from 'bun:test'
import { normalizeInlineEmphasisDelimiters, normalizeMalformedStrongDelimiters } from './markdown-emphasis'

const B = '\\'

// 与生产 markdown-emphasis.ts 中的 protectedInline 逐字一致：模块内部常量未导出，
// 这里保留一份用于捕获组级断言；函数级用例同时兜住生产行为。
const protectedInline = /(`+)(.*?)\1|<\/?[A-Za-z][^>\r\n]*>|(!?\[[^\]\r\n]*\]\()((?:\\[^\r\n]|[^)\r\n\\])*\\?)(\))/g

const destinationCases: Array<{ source: string; prefix: string; dest: string }> = [
  { source: '[a](b)', prefix: '[a](', dest: 'b' },
  { source: `[a](b${B}c)`, prefix: '[a](', dest: `b${B}c` },
  { source: `[a](b${B}${B}c)`, prefix: '[a](', dest: `b${B}${B}c` },
  { source: `[x](a${B})`, prefix: '[x](', dest: `a${B}` }, // 以 \ 结尾：靠结尾 *\\? 保持匹配
  { source: `[x](a${B}${B})`, prefix: '[x](', dest: `a${B}${B}` }, // 偶数尾部反斜杠
  { source: `[x](a${B}))`, prefix: '[x](', dest: `a${B})` }, // 目标内含 \)
  { source: `[x](**B:**y${B})`, prefix: '[x](', dest: `**B:**y${B}` }, // 含 ** 的目标不得失保护
  { source: `[x](a${B}${B}${B})`, prefix: '[x](', dest: `a${B}${B}${B}` }, // 奇数尾部 3 个反斜杠
  { source: `[a](C:${B}Users${B}x${B})y)`, prefix: '[a](', dest: `C:${B}Users${B}x${B})y` },
  { source: '[a](b/c)', prefix: '[a](', dest: 'b/c' },
]

describe('markdown 强调修复 > 受保护链接目标捕获', () => {
  for (const { source, prefix, dest } of destinationCases) {
    test(`Given 边界链接 ${source} When 匹配受保护内联正则 Then 捕获组语义不变`, () => {
      const matches = [...source.matchAll(protectedInline)]
      expect(matches).toHaveLength(1)
      expect(matches[0]![0]).toBe(source)
      expect(matches[0]![3]).toBe(prefix)
      expect(matches[0]![4]).toBe(dest)
      expect(matches[0]![5]).toBe(')')
    })
  }

  test('Given 未闭合链接 When 匹配受保护内联正则 Then 不产生匹配', () => {
    expect([...`[a](b${B}`.matchAll(protectedInline)]).toHaveLength(0)
    expect([...'[a](b'.matchAll(protectedInline)]).toHaveLength(0)
  })
})

describe('markdown 强调修复 > 边界链接原文保留', () => {
  const preserved = [
    `[x](a${B})`,
    `[x](a${B}${B})`,
    `[x](a${B}))`,
    `[x](**B:**y${B})`,
    `[x](a${B}${B}${B})`,
    `[a](C:${B}Users${B}x${B})y)`,
    '[a](b)',
    '[a](b/c)',
  ]

  for (const link of preserved) {
    test(`Given 含 ** 的行 ${link} When 归一化 Then 链接原文保留`, () => {
      const line = `**注意** ${link}`
      expect(normalizeMalformedStrongDelimiters(line)).toBe(line)
    })
  }
})

describe('markdown 强调修复 > 正常修正路径', () => {
  test('Given 畸形 **粗体:**值 When 归一化 Then 补空格修正', () => {
    expect(normalizeMalformedStrongDelimiters('**粗体:**值')).toBe('**粗体:** 值')
    expect(normalizeMalformedStrongDelimiters('这是 **注意：**内容')).toBe('这是 **注意：** 内容')
  })

  test('Given 转义形态 \\*\\*粗体:\\*\\*值 When 归一化 Then 还原为标准粗体标记', () => {
    expect(normalizeMalformedStrongDelimiters(`a \\*\\*粗体:\\*\\*值`)).toBe('a **粗体:** 值')
  })

  test('Given 不含 ** 与 \\* 的普通文本 When 归一化 Then 原样返回', () => {
    const input = '普通文本 [a](b) 无强调标记'
    expect(normalizeMalformedStrongDelimiters(input)).toBe(input)
  })
})

describe('markdown 强调修复 > 性能护栏', () => {
  test('Given 未闭合链接 + 长反斜杠 When 归一化 Then 不成指数回溯（<50ms）', () => {
    const inputs = [
      // 38 个连续反斜杠、无右括号：修复前约 1.1–1.5 s
      `**bold** [x](${B.repeat(38)}`,
      // 27 段 \a 交替、无右括号：修复前约 1.2–1.5 s
      `**注意** [文件](C:${`${B}a`.repeat(27)}`,
    ]
    for (const input of inputs) {
      const startedAt = performance.now()
      const output = normalizeMalformedStrongDelimiters(input)
      const elapsed = performance.now() - startedAt
      expect(output).toBe(input)
      expect(elapsed).toBeLessThan(50)
    }
  })

  test('Given 引用块内的代码围栏 When 归一化 Then 代码内容不被当成粗体改写', () => {
    const input = '> ```\n> \\*\\*Label:\\*\\*value\n> ```'
    expect(normalizeMalformedStrongDelimiters(input)).toBe(input)
  })
})

describe('词内星号修复 > normalizeInlineEmphasisDelimiters', () => {
  test('Given 算式词内乘号 When 归一化 Then 星号转义为字面量', () => {
    expect(normalizeInlineEmphasisDelimiters('C pointer = O + h*hd + row0*dim'))
      .toBe('C pointer = O + h\\*hd + row0\\*dim')
    expect(normalizeInlineEmphasisDelimiters('elements offset h*96*2=192 bytes'))
      .toBe('elements offset h\\*96\\*2=192 bytes')
    expect(normalizeInlineEmphasisDelimiters('RTX 4090*2 cards and 8*8 tiles'))
      .toBe('RTX 4090\\*2 cards and 8\\*8 tiles')
  })

  test('Given 词内幂运算双星号 When 归一化 Then 整串转义', () => {
    expect(normalizeInlineEmphasisDelimiters('x**2 and 2**10')).toBe('x\\*\\*2 and 2\\*\\*10')
  })

  test('Given 正常斜体与中文斜体 When 归一化 Then 原样保留', () => {
    const input = '中文这是*重点*内容，English *italic* text and **bold**'
    expect(normalizeInlineEmphasisDelimiters(input)).toBe(input)
  })

  test('Given 行内代码 / 链接目标 / HTML 属性 / 行内公式 When 归一化 Then 不转义受保护区域', () => {
    const input = '`h*hd` [a*b](http://example.com/x*y*z) <span title="a*b">x</span> $h*hd$'
    expect(normalizeInlineEmphasisDelimiters(input))
      .toBe('`h*hd` [a\\*b](http://example.com/x*y*z) <span title="a*b">x</span> $h*hd$')
  })

  test('Given 围栏代码与缩进代码 When 归一化 Then 不改写代码内容', () => {
    const fenced = '```\na*b and h*hd\n```'
    expect(normalizeInlineEmphasisDelimiters(fenced)).toBe(fenced)
    const indented = '    indented a*b and h*hd'
    expect(normalizeInlineEmphasisDelimiters(indented)).toBe(indented)
    const afterHeading = '# heading\n    indented a*b'
    expect(normalizeInlineEmphasisDelimiters(afterHeading)).toBe(afterHeading)
  })

  test('Given 多行数学块 When 归一化 Then 不改写公式内容', () => {
    const input = '$$\na*b + c*d\nh*hd\n$$'
    expect(normalizeInlineEmphasisDelimiters(input)).toBe(input)
  })

  test('Given 列表项续行中的算式与畸形粗体 When 归一化 Then 续行不再被当成缩进代码', () => {
    expect(normalizeInlineEmphasisDelimiters('- item\n      continuation h*hd'))
      .toBe('- item\n      continuation h\\*hd')
    expect(normalizeMalformedStrongDelimiters('- item\n      **注意:**值'))
      .toBe('- item\n      **注意:** 值')
  })

  test('Given 列表项内空行后的缩进代码 When 归一化 Then 保持代码原样', () => {
    const input = '- item\n\n      **注意:**值 a*b'
    expect(normalizeMalformedStrongDelimiters(input)).toBe(input)
    expect(normalizeInlineEmphasisDelimiters(input)).toBe(input)
  })
})

describe('双下划线标识符修复 > normalizeInlineEmphasisDelimiters', () => {
  test('Given 完整双下划线标识符 When 归一化 Then 定界下划线转义为字面量', () => {
    expect(normalizeInlineEmphasisDelimiters('调用 __init__ 与 __shared__ 内存'))
      .toBe('调用 \\_\\_init\\_\\_ 与 \\_\\_shared\\_\\_ 内存')
    expect(normalizeInlineEmphasisDelimiters('self.__dict__ 与 __shfl_down_sync'))
      .toBe('self.\\_\\_dict\\_\\_ 与 __shfl_down_sync')
  })

  test('Given 函数式前导双下划线 When 归一化 Then 只转义前导下划线', () => {
    expect(normalizeInlineEmphasisDelimiters('__syncthreads() 与 __half2float(x)'))
      .toBe('\\_\\_syncthreads() 与 \\_\\_half2float(x)')
  })

  test('Given 多词双下划线粗体 / 单下划线变量 / 普通粗体 When 归一化 Then 原样保留', () => {
    const input = '__bold phrase__ and foo_bar and **bold**'
    expect(normalizeInlineEmphasisDelimiters(input)).toBe(input)
  })

  test('Given 行内代码 / 公式 / 围栏代码里的双下划线标识符 When 归一化 Then 不改写', () => {
    const input = '`__init__` $__shared__$ <span title="__name__">x</span>'
    expect(normalizeInlineEmphasisDelimiters(input)).toBe(input)
    const fenced = '```\n__init__()\n```'
    expect(normalizeInlineEmphasisDelimiters(fenced)).toBe(fenced)
  })
})
