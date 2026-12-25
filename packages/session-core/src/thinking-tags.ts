import type { SDKContentBlock, SDKTextBlock } from '@proma/shared'

const THINK_OPEN_TAG = '<think>'
const THINK_CLOSE_TAG = '</think>'

interface TextRange {
  start: number
  end: number
}

function appendTextBlock(blocks: SDKContentBlock[], text: string): void {
  if (!text.trim()) return
  blocks.push({ type: 'text', text })
}

function appendThinkingBlock(blocks: SDKContentBlock[], thinking: string): void {
  const content = thinking.trim()
  if (!content) return
  blocks.push({ type: 'thinking', thinking: content })
}

/** 去掉行首 blockquote 前缀，便于识别引用块里的代码围栏 */
function stripBlockquotePrefix(line: string): string {
  return line.replace(/^(?: {0,3}> ?)+/, '')
}

/**
 * 找出文本中的代码区域（fenced code、缩进代码、行内代码）。
 *
 * `<think>` 只是模型包装约定，正文里展示标签用法或代码示例时不应被当作思考块切开。
 */
function findCodeRanges(text: string): TextRange[] {
  const ranges: TextRange[] = []
  const lines = text.split('\n')
  let fence: { char: string; length: number } | null = null
  let fenceStart = 0
  let offset = 0

  for (const line of lines) {
    const lineStart = offset
    const lineEnd = offset + line.length
    const unquoted = stripBlockquotePrefix(line)

    if (fence) {
      const close = unquoted.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/)?.[1]
      if (close && close[0] === fence.char && close.length >= fence.length) {
        ranges.push({ start: fenceStart, end: lineEnd })
        fence = null
      }
      offset = lineEnd + 1
      continue
    }

    const open = unquoted.match(/^ {0,3}(`{3,}|~{3,})/)?.[1]
    if (open) {
      fence = { char: open[0]!, length: open.length }
      fenceStart = lineStart
      offset = lineEnd + 1
      continue
    }

    if (/^(?: {4}|\t)/.test(line)) {
      ranges.push({ start: lineStart, end: lineEnd })
    } else {
      let cursor = 0
      while (cursor < line.length) {
        const openIndex = line.indexOf('`', cursor)
        if (openIndex === -1) break
        let openEnd = openIndex
        while (openEnd < line.length && line[openEnd] === '`') openEnd += 1
        const runLength = openEnd - openIndex

        let search = openEnd
        let closeEnd = -1
        while (search < line.length) {
          const next = line.indexOf('`', search)
          if (next === -1) break
          let nextEnd = next
          while (nextEnd < line.length && line[nextEnd] === '`') nextEnd += 1
          if (nextEnd - next === runLength) {
            closeEnd = nextEnd
            break
          }
          search = nextEnd
        }

        if (closeEnd === -1) {
          cursor = openEnd
          continue
        }
        ranges.push({ start: lineStart + openIndex, end: lineStart + closeEnd })
        cursor = closeEnd
      }
    }

    offset = lineEnd + 1
  }

  if (fence) ranges.push({ start: fenceStart, end: text.length })
  ranges.sort((left, right) => left.start - right.start)
  return ranges
}

function isInsideCode(ranges: readonly TextRange[], index: number): boolean {
  for (const range of ranges) {
    if (index < range.start) return false
    if (index < range.end) return true
  }
  return false
}

function findTagOutsideCode(
  lowerText: string,
  tag: string,
  from: number,
  ranges: readonly TextRange[],
): number {
  let index = lowerText.indexOf(tag, from)
  while (index !== -1) {
    if (!isInsideCode(ranges, index)) return index
    const covering = ranges.find((range) => index >= range.start && index < range.end)
    index = lowerText.indexOf(tag, covering ? covering.end : index + tag.length)
  }
  return -1
}

/**
 * 兼容部分模型把思考内容包在 <think> 标签里的返回格式。
 * 未闭合的 <think> 在流式阶段按思考块处理，等闭合标签到达后会自然拆出后续正文。
 * 代码区域（fenced/缩进/行内代码）里的字面量标签保持原样，不参与拆分。
 */
export function parseThinkTagsFromText(text: string): SDKContentBlock[] {
  const lowerText = text.toLowerCase()
  const ranges = findCodeRanges(text)
  const blocks: SDKContentBlock[] = []
  let cursor = 0

  while (cursor < text.length) {
    const openIndex = findTagOutsideCode(lowerText, THINK_OPEN_TAG, cursor, ranges)
    if (openIndex === -1) {
      appendTextBlock(blocks, text.slice(cursor))
      break
    }

    appendTextBlock(blocks, text.slice(cursor, openIndex))

    const contentStart = openIndex + THINK_OPEN_TAG.length
    const closeIndex = findTagOutsideCode(lowerText, THINK_CLOSE_TAG, contentStart, ranges)
    if (closeIndex === -1) {
      appendThinkingBlock(blocks, text.slice(contentStart))
      break
    }

    appendThinkingBlock(blocks, text.slice(contentStart, closeIndex))
    cursor = closeIndex + THINK_CLOSE_TAG.length
  }

  return blocks
}

export function splitThinkTagsInTextBlock(block: SDKTextBlock): SDKContentBlock[] {
  if (!block.text.toLowerCase().includes(THINK_OPEN_TAG)) return [block]
  return parseThinkTagsFromText(block.text)
}

export function normalizeThinkTagsInContentBlocks(blocks: SDKContentBlock[]): SDKContentBlock[] {
  const normalized: SDKContentBlock[] = []
  for (const block of blocks) {
    if (block.type === 'text' && 'text' in block && typeof block.text === 'string') {
      normalized.push(...splitThinkTagsInTextBlock(block as SDKTextBlock))
    } else {
      normalized.push(block)
    }
  }
  return normalized
}
