/**
 * Live Compact 结构化可读视图（严格 TypeScript）。
 *
 * 移植自 references/pi-live-compact/src/penro-structure-view.js（Apache-2.0, Penro Loop v1.2.0）：
 * - 对紧凑长 JSON 输出带 `@@json-layout` 标记的缩进视图（保留空白间隙表，可无损还原原文）；
 * - 对超长单行（>=3000 字节或 >2048 估算 token）或冲突标记行输出带 `@@continued` 的分段视图；
 * - 提供 `recoverView` 把视图逐字还原为原文。
 */

import { estimateTokens } from './text-utils.ts'

const JSON_LEX = /"(?:\\[\s\S]|[^"\\])*"|[{}\[\],:]|[^\s{}\[\],:"]+/g
const MAX_JSON_DEPTH = 80
const MAX_FORMATTED_LENGTH = 4_000_000
const LINE_BYTE_BUDGET = 3000
const LINE_TOKEN_BUDGET = 2048
const CHUNK_BYTE_TARGET = 1000
const COMPACT_JSON_MIN_CHARS = 240

type GapEntry = [index: number, gap: string]

interface ContentBlockLike {
  type?: unknown
  text?: unknown
  name?: unknown
  arguments?: unknown
}

/** 将紧凑 JSON 排版为带 `@@json-layout` 间隙表的缩进视图；非 JSON 或超限则原样返回。 */
export function prettyJsonLayout(text: string): string {
  if (!/^\s*[\[{]/.test(text)) return text
  try {
    JSON.parse(text)
  } catch {
    return text
  }
  const terms = Array.from(text.matchAll(JSON_LEX))
  let depth = 0
  let previous = ''
  let formatted = ''
  let offset = 0
  const gaps: GapEntry[] = []

  for (const [index, term] of terms.entries()) {
    const termIndex = term.index ?? 0
    if (termIndex > offset) gaps.push([index, text.slice(offset, termIndex)])
    offset = termIndex + term[0].length
    const token = term[0]
    const closing = token === ']' || token === '}'
    if (closing) depth -= 1
    if (depth > MAX_JSON_DEPTH || formatted.length > MAX_FORMATTED_LENGTH) return text
    const newline =
      (closing && previous !== '{' && previous !== '[')
      || (!closing && (previous === '{' || previous === '[' || previous === ','))
    formatted += (newline ? `\n${'  '.repeat(Math.max(0, depth))}` : previous === ':' ? ' ' : '') + token
    if (token === '{' || token === '[') depth += 1
    previous = token
  }
  if (offset < text.length) gaps.push([terms.length, text.slice(offset)])
  if (formatted === text) return text
  return `@@json-layout ${JSON.stringify(gaps)}\n${formatted}`
}

function renderContent(content: unknown): string {
  if (Array.isArray(content)) {
    return content
      .map((raw) => {
        if (!raw || typeof raw !== 'object') return JSON.stringify(raw)
        const block = raw as ContentBlockLike
        if (block.type === 'text') return prettyJsonLayout(String(block.text ?? ''))
        if (block.type === 'tool_call' || block.type === 'toolCall') {
          const body = typeof block.arguments === 'string'
            ? prettyJsonLayout(block.arguments)
            : JSON.stringify(block.arguments, null, 2)
          return `tool: ${String(block.name ?? '')}\n${body}`
        }
        return JSON.stringify(block, null, 2)
      })
      .join('\n')
  }
  return prettyJsonLayout(String(content ?? ''))
}

/** 将内容渲染为适合分页回读的可读视图：紧凑 JSON 缩进，超长单行按字节与 token 预算拆为 `@@continued`。 */
export function readableView(content: unknown): string {
  return renderContent(content)
    .split('\n')
    .map((line) => {
      if (
        Buffer.byteLength(line, 'utf8') < LINE_BYTE_BUDGET
        && estimateTokens(`${line}\n`) <= LINE_TOKEN_BUDGET
        && !/^@@ (?:r|x)\d+ revision=/.test(line)
        && !line.startsWith('@@continued ')
      ) {
        return line
      }
      const parts: string[] = []
      let part = ''
      for (const char of line) {
        part += char
        if (Buffer.byteLength(part, 'utf8') >= CHUNK_BYTE_TARGET) {
          parts.push(part)
          part = ''
        }
      }
      if (part) parts.push(part)
      for (let i = 0; i < parts.length; i += 1) {
        const current = parts[i] ?? ''
        if (estimateTokens(`${JSON.stringify(current)}\n`) <= LINE_TOKEN_BUDGET) continue
        const chars = Array.from(current)
        if (chars.length <= 1) throw new Error('Token estimator exceeds archive line budget')
        const mid = Math.floor(chars.length / 2)
        parts.splice(i, 1, chars.slice(0, mid).join(''), chars.slice(mid).join(''))
        i -= 1
      }
      return `@@continued ${parts.length}\n${parts.map((value) => JSON.stringify(value)).join('\n')}`
    })
    .join('\n')
}

/** 将 `readableView` 的输出无损还原为原始文本。 */
export function recoverView(view: string): string {
  const input = view.split('\n')
  const lines: string[] = []
  for (let index = 0; index < input.length; index += 1) {
    const current = input[index] ?? ''
    const marker = /^@@continued (\d+)$/.exec(current)
    if (!marker) {
      lines.push(current)
      continue
    }
    const count = Number(marker[1])
    const joined = input
      .slice(index + 1, index + 1 + count)
      .map((part) => JSON.parse(part) as string)
      .join('')
    lines.push(joined)
    index += count
  }
  const layoutMarker = /^@@json-layout (\[.*\])$/.exec(lines[0] ?? '')
  if (!layoutMarker?.[1]) return lines.join('\n')
  const gapEntries = JSON.parse(layoutMarker[1]) as GapEntry[]
  const gaps = new Map<number, string>(gapEntries)
  const terms = lines.slice(1).join('\n').match(JSON_LEX) ?? []
  return terms.map((term, index) => (gaps.get(index) ?? '') + term).join('') + (gaps.get(terms.length) ?? '')
}

/** 判断文本是否为值得排版展示的紧凑长 JSON。 */
export function isCompactJsonText(text: string): boolean {
  const trimmed = text.trimStart()
  if (trimmed.length < COMPACT_JSON_MIN_CHARS) return false
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false
  const lines = trimmed.split('\n')
  if (lines.length > 4 && Math.max(...lines.map((line) => line.length)) < 240) return false
  try {
    JSON.parse(trimmed)
    return true
  } catch {
    return false
  }
}

/** 判断文本是否包含紧凑长 JSON 或超过可读行预算的超长单行。 */
export function shouldUseStructureView(text: string): boolean {
  if (isCompactJsonText(text)) return true
  for (const line of text.split(/\r?\n/)) {
    if (
      Buffer.byteLength(line, 'utf8') >= LINE_BYTE_BUDGET
      || estimateTokens(`${line}\n`) > LINE_TOKEN_BUDGET
    ) {
      return true
    }
  }
  return false
}
