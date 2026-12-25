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

const PLACEHOLDER = (i: number): string => `\uE000PROMA_LATEX_PROTECT_${i}\uE001`
const PLACEHOLDER_PATTERN = /\uE000PROMA_LATEX_PROTECT_(\d+)\uE001/g

/** 去掉行首的 blockquote 前缀（`> ` 可连续多层），便于识别引用块内的围栏 */
function stripBlockquotePrefix(line: string): string {
  return line.replace(/^(?: {0,3}> ?)+/, '')
}

/** 围栏起始行：0-3 空格缩进 + 至少三个 ` 或 ~ */
function matchFenceOpen(line: string): string | null {
  return stripBlockquotePrefix(line).match(/^ {0,3}(`{3,}|~{3,})/)?.[1] ?? null
}

/** 围栏结束行：同字符且长度不小于起始围栏，行尾只允许空白 */
function isFenceClose(line: string, fence: { char: string; length: number }): boolean {
  const marker = stripBlockquotePrefix(line).match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/)?.[1]
  return !!marker && marker[0] === fence.char && marker.length >= fence.length
}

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

  // 先逐行保护块级代码（围栏代码、缩进代码），未闭合围栏一直保护到文本结尾
  const lines = text.split('\n')
  const protectedLines: string[] = []
  let fence: { char: string; length: number } | null = null

  for (const line of lines) {
    if (fence) {
      protectedLines.push(protect(line))
      if (isFenceClose(line, fence)) fence = null
      continue
    }

    const openMarker = matchFenceOpen(line)
    if (openMarker) {
      fence = { char: openMarker[0]!, length: openMarker.length }
      protectedLines.push(protect(line))
      continue
    }

    // 缩进代码块（4 空格或 Tab）。段落续行即便有缩进也一并保护，宁可少转换也不误改代码。
    if (/^(?: {4}|\t)/.test(line)) {
      protectedLines.push(protect(line))
      continue
    }

    protectedLines.push(line)
  }

  let working = protectInlineCodeSpans(protectedLines.join('\n'), protect)

  working = working.replace(/\\\[([\s\S]+?)\\\]/g, (_m, inner) => `$$${inner}$$`)
  working = working.replace(/\\\(([\s\S]+?)\\\)/g, (_m, inner) => `$${inner}$`)

  working = working.replace(PLACEHOLDER_PATTERN, (_m, i) => protectedSegments[Number(i)] ?? _m)

  return working
}
