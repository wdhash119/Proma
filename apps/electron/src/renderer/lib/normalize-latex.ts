/**
 * 把 LaTeX 原生分隔符规范化为 remark-math 默认识别的 dollar 形式。
 *
 * 背景：很多模型按 LaTeX 习惯输出 inline \( ... \) 或 display \[ ... \]，
 * 但 react-markdown (CommonMark) 会把这几个反斜杠当作 ASCII 标点转义吃掉，
 * 留下裸的括号，remark-math 自然识别不到。
 *
 * 策略：在 markdown 解析之前完成替换；所有代码区域（``` / ~~~ 围栏、缩进代码、
 * 多反引号行内代码）都先整体保护起来，避免把代码字面量误改成数学公式。
 */

import { classifyProtectedMarkdownLines } from './markdown-emphasis'

const PLACEHOLDER = (i: number): string => `\uE000PROMA_LATEX_PROTECT_${i}\uE001`
const PLACEHOLDER_PATTERN = /\uE000PROMA_LATEX_PROTECT_(\d+)\uE001/g

/**
 * 保护行内代码跨度（支持多反引号，例如 `` ``a`b`` ``）。
 * 不跨越空行，避免一个未闭合的反引号吞掉后续段落。
 */
function protectInlineCodeSpans(input: string, protect: (segment: string) => string): string {
  let output = ''
  let cursor = 0

  while (cursor < input.length) {
    const open = input.indexOf('`', cursor)
    if (open === -1) {
      output += input.slice(cursor)
      break
    }

    let openEnd = open
    while (openEnd < input.length && input[openEnd] === '`') openEnd += 1
    const runLength = openEnd - open

    let search = openEnd
    let closeEnd = -1
    while (search < input.length) {
      const next = input.indexOf('`', search)
      if (next === -1) break
      let nextEnd = next
      while (nextEnd < input.length && input[nextEnd] === '`') nextEnd += 1
      if (nextEnd - next === runLength) {
        const segment = input.slice(openEnd, next)
        if (/\n[ \t]*\n/.test(segment)) break
        closeEnd = nextEnd
        break
      }
      search = nextEnd
    }

    if (closeEnd === -1) {
      output += input.slice(cursor, openEnd)
      cursor = openEnd
      continue
    }

    output += input.slice(cursor, open) + protect(input.slice(open, closeEnd))
    cursor = closeEnd
  }

  return output
}

export function normalizeLatexDelimiters(text: string): string {
  if (!text || (!text.includes('\\(') && !text.includes('\\['))) {
    return text
  }

  const protectedSegments: string[] = []
  const protect = (segment: string): string => {
    const i = protectedSegments.push(segment) - 1
    return PLACEHOLDER(i)
  }

  // 先逐行保护块级代码（围栏代码、缩进代码）与多行数学块；
  // 列表项 / 引用块内紧跟正文的 4+ 空格续行仍是段落正文，继续参与转换。
  const lines = text.split('\n')
  const protectedLineFlags = classifyProtectedMarkdownLines(lines)
  const protectedLines = lines.map((line, index) => (protectedLineFlags[index] ? protect(line) : line))

  let working = protectInlineCodeSpans(protectedLines.join('\n'), protect)

  working = working.replace(/\\\[([\s\S]+?)\\\]/g, (_m, inner) => `$$${inner}$$`)
  working = working.replace(/\\\(([\s\S]+?)\\\)/g, (_m, inner) => `$${inner}$`)

  working = working.replace(PLACEHOLDER_PATTERN, (_m, i) => protectedSegments[Number(i)] ?? _m)

  return working
}
