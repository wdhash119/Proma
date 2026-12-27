/**
 * edit 工具匹配与 diff 引擎。
 *
 * 匹配策略：
 * 1. 精确匹配（oldText 必须在原文中唯一）；
 * 2. 模糊匹配（Unicode NFKC、行尾空白裁剪、智能引号/破折号/特殊空格归一化）；
 * 3. 缩进容错（忽略行首缩进差异，按原行缩进重排 newText 缩进）。
 * 所有 edits 都针对同一份原始内容匹配，禁止重叠；保留原文件 BOM 与 CRLF/LF 风格。
 */
import { normalizeToLf } from './shared.ts'

export interface EditBlock {
  oldText: string
  newText: string
}

export interface EditOutcome {
  content: string
  diff: string
  firstChangedLine?: number
}

interface TextReplacement {
  matchIndex: number
  matchLength: number
  newText: string
}

interface LineSpan {
  start: number
  end: number
}

function splitBom(raw: string): { bom: string; text: string } {
  if (raw.startsWith('\uFEFF')) {
    return { bom: '\uFEFF', text: raw.slice(1) }
  }
  return { bom: '', text: raw }
}

/** 模糊匹配归一化：NFKC、行尾空白、智能引号、破折号、特殊空格。 */
export function normalizeForFuzzyMatch(text: string): string {
  return text
    .normalize('NFKC')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, '-')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' ')
}

function splitLinesWithEndings(content: string): string[] {
  return content.match(/[^\n]*\n|[^\n]+/g) ?? []
}

function getLineSpans(content: string): LineSpan[] {
  let offset = 0
  return splitLinesWithEndings(content).map((line) => {
    const span = { start: offset, end: offset + line.length }
    offset = span.end
    return span
  })
}

function findOccurrences(content: string, needle: string): number[] {
  if (needle.length === 0) {
    return []
  }
  const indices: number[] = []
  let from = 0
  while (from <= content.length - needle.length) {
    const index = content.indexOf(needle, from)
    if (index < 0) {
      break
    }
    indices.push(index)
    from = index + needle.length
  }
  return indices
}

function duplicateError(filePath: string, editIndex: number, totalEdits: number, occurrences: number): Error {
  const target = totalEdits === 1 ? 'oldText' : `edits[${editIndex}].oldText`
  return new Error(
    `在 ${filePath} 中找到 ${occurrences} 处匹配 ${target}，请提供更多上下文使其唯一`,
  )
}

function notFoundError(filePath: string, editIndex: number, totalEdits: number): Error {
  const target = totalEdits === 1 ? 'oldText' : `edits[${editIndex}].oldText`
  return new Error(
    `在 ${filePath} 中找不到要替换的 ${target}：必须精确匹配（含空白与换行）`,
  )
}

function applyReplacements(content: string, replacements: readonly TextReplacement[]): string {
  const sorted = [...replacements].sort((a, b) => a.matchIndex - b.matchIndex)
  let result = ''
  let position = 0
  for (const replacement of sorted) {
    result += content.slice(position, replacement.matchIndex) + replacement.newText
    position = replacement.matchIndex + replacement.matchLength
  }
  result += content.slice(position)
  return result
}

function assertNoOverlap(filePath: string, replacements: readonly TextReplacement[]): void {
  const sorted = [...replacements].sort((a, b) => a.matchIndex - b.matchIndex)
  for (let index = 1; index < sorted.length; index++) {
    const previous = sorted[index - 1]
    const current = sorted[index]
    if (!previous || !current) {
      continue
    }
    if (previous.matchIndex + previous.matchLength > current.matchIndex) {
      throw new Error(
        `edits 在 ${filePath} 中重叠，请合并为一个编辑或选择不相交的区域`,
      )
    }
  }
}

/** 把在 fuzzy 内容中命中的替换扩宽到整行，并映射回原始 base 行。 */
function widenFuzzyReplacementsToBaseLines(
  baseContent: string,
  fuzzyContent: string,
  replacements: readonly TextReplacement[],
): TextReplacement[] | undefined {
  const baseLines = getLineSpans(baseContent)
  const fuzzyLines = getLineSpans(fuzzyContent)
  if (baseLines.length !== fuzzyLines.length) {
    return undefined
  }
  const groups: Array<{ startLine: number; endLine: number; replacements: TextReplacement[] }> = []
  const sorted = [...replacements].sort((a, b) => a.matchIndex - b.matchIndex)
  for (const replacement of sorted) {
    const start = replacement.matchIndex
    const end = replacement.matchIndex + replacement.matchLength
    let startLine = fuzzyLines.findIndex((span) => start >= span.start && start < span.end)
    if (startLine < 0) {
      // 命中位置在最后一行末尾（例如空行替换）时归到最后一行
      startLine = Math.max(0, fuzzyLines.length - 1)
    }
    let endLine = startLine
    while (endLine < fuzzyLines.length && (fuzzyLines[endLine]?.end ?? 0) < end) {
      endLine += 1
    }
    const endLineExclusive = Math.min(fuzzyLines.length, Math.max(endLine + 1, startLine + 1))
    const current = groups[groups.length - 1]
    if (current && startLine < current.endLine) {
      current.endLine = Math.max(current.endLine, endLineExclusive)
      current.replacements.push(replacement)
    } else {
      groups.push({ startLine, endLine: endLineExclusive, replacements: [replacement] })
    }
  }
  return groups.map((group) => {
    const fuzzyStartSpan = fuzzyLines[group.startLine]
    const fuzzyEndSpan = fuzzyLines[group.endLine - 1]
    const baseStartSpan = baseLines[group.startLine]
    const baseEndSpan = baseLines[group.endLine - 1]
    if (!fuzzyStartSpan || !fuzzyEndSpan || !baseStartSpan || !baseEndSpan) {
      throw new Error('无法映射模糊匹配行范围')
    }
    const groupOffset = fuzzyStartSpan.start
    const groupText = fuzzyContent.slice(groupOffset, fuzzyEndSpan.end)
    const relativeReplacements = group.replacements.map((replacement) => ({
      matchIndex: replacement.matchIndex - groupOffset,
      matchLength: replacement.matchLength,
      newText: replacement.newText,
    }))
    const newGroupText = applyReplacements(groupText, relativeReplacements)
    return {
      matchIndex: baseStartSpan.start,
      matchLength: baseEndSpan.end - baseStartSpan.start,
      newText: newGroupText,
    }
  })
}

/** 缩进容错匹配：忽略每行行首缩进与行尾空白，按原行缩进调整 newText。 */
function matchIndentTolerant(
  baseContent: string,
  editIndex: number,
  edit: EditBlock,
  filePath: string,
  totalEdits: number,
): TextReplacement | undefined {
  const baseSpans = getLineSpans(baseContent)
  const baseLines = baseContent.split('\n')
  const oldLines = edit.oldText.split('\n')
  if (oldLines.length === 0 || oldLines.length > baseLines.length) {
    return undefined
  }
  const oldTrimmed = oldLines.map((line) => line.trim())
  const starts: number[] = []
  for (let start = 0; start <= baseLines.length - oldLines.length; start++) {
    let matched = true
    for (let offset = 0; offset < oldLines.length; offset++) {
      if ((baseLines[start + offset] ?? '').trim() !== oldTrimmed[offset]) {
        matched = false
        break
      }
    }
    if (matched) {
      starts.push(start)
    }
  }
  if (starts.length === 0) {
    return undefined
  }
  if (starts.length > 1) {
    throw duplicateError(filePath, editIndex, totalEdits, starts.length)
  }
  const startLine = starts[0]
  if (startLine === undefined) {
    return undefined
  }
  const startSpan = baseSpans[startLine]
  const endSpan = baseSpans[startLine + oldLines.length - 1]
  if (!startSpan || !endSpan) {
    return undefined
  }
  const originalFirstLine = baseLines[startLine] ?? ''
  const originalIndent = /^[ \t]*/.exec(originalFirstLine)?.[0] ?? ''
  const oldIndent = /^[ \t]*/.exec(oldLines[0] ?? '')?.[0] ?? ''
  const adjustedNewText = edit.newText.split('\n').map((line) => {
    if (line.length === 0) {
      return ''
    }
    if (oldIndent.length > 0 && line.startsWith(oldIndent)) {
      return originalIndent + line.slice(oldIndent.length)
    }
    if (/^[ \t]*$/.test(line)) {
      return ''
    }
    return originalIndent + line.replace(/^[ \t]+/, '')
  }).join('\n')
  const lastLineText = baseLines[startLine + oldLines.length - 1] ?? ''
  const endOffset = endSpan.start + lastLineText.length
  return {
    matchIndex: startSpan.start,
    matchLength: endOffset - startSpan.start,
    newText: adjustedNewText,
  }
}

/** 生成统一 diff（删除整段变更后添加新段，领头/结尾保留 context 行）。 */
export function generateUnifiedDiff(
  filePath: string,
  oldContent: string,
  newContent: string,
  contextLines = 3,
): { diff: string; firstChangedLine: number } {
  const oldLines = oldContent.split('\n')
  const newLines = newContent.split('\n')
  let prefix = 0
  while (
    prefix < oldLines.length
    && prefix < newLines.length
    && oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < oldLines.length - prefix
    && suffix < newLines.length - prefix
    && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1
  }
  const context = Math.max(0, contextLines)
  const hunkOldStartIndex = Math.max(0, prefix - context)
  const hunkNewStartIndex = Math.max(0, prefix - context)
  const suffixContext = Math.min(context, suffix)
  const hunkOldEndIndex = Math.min(oldLines.length - suffix + suffixContext, oldLines.length)
  const hunkNewEndIndex = Math.min(newLines.length - suffix + suffixContext, newLines.length)

  const prefixContextCount = prefix - hunkOldStartIndex
  const oldMiddle = oldLines.slice(prefix, oldLines.length - suffix)
  const newMiddle = newLines.slice(prefix, newLines.length - suffix)
  const suffixContextLines = oldLines.slice(oldLines.length - suffix, hunkOldEndIndex)

  const body: string[] = []
  for (let index = 0; index < prefixContextCount; index++) {
    body.push(` ${oldLines[hunkOldStartIndex + index] ?? ''}`)
  }
  for (const line of oldMiddle) {
    body.push(`-${line}`)
  }
  for (const line of newMiddle) {
    body.push(`+${line}`)
  }
  for (const line of suffixContextLines) {
    body.push(` ${line}`)
  }

  const oldCount = hunkOldEndIndex - hunkOldStartIndex
  const newCount = hunkNewEndIndex - hunkNewStartIndex
  const header = `@@ -${hunkOldStartIndex + 1},${oldCount} +${hunkNewStartIndex + 1},${newCount} @@`
  const diff = [
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    header,
    ...body,
  ].join('\n')
  return { diff, firstChangedLine: prefix + 1 }
}

/** 对原始文件文本应用一组编辑并返回最终文本与统一 diff。 */
export function applyEditsToContent(
  rawContent: string,
  edits: readonly EditBlock[],
  filePath: string,
): EditOutcome {
  if (edits.length === 0) {
    throw new Error('edits 必须至少包含一个替换块')
  }
  const { bom, text } = splitBom(rawContent)
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const base = normalizeToLf(text)
  const normalizedEdits: EditBlock[] = edits.map((edit, index) => {
    const oldText = normalizeToLf(edit.oldText)
    const newText = normalizeToLf(edit.newText)
    if (oldText.length === 0) {
      throw new Error(`edits[${index}].oldText 不能为空（${filePath}）`)
    }
    return { oldText, newText }
  })

  let replacements: TextReplacement[] | undefined

  // 1) 精确匹配
  {
    const collected: TextReplacement[] = []
    let allFound = true
    for (let index = 0; index < normalizedEdits.length; index++) {
      const edit = normalizedEdits[index]
      if (!edit) {
        continue
      }
      const occurrences = findOccurrences(base, edit.oldText)
      if (occurrences.length === 0) {
        allFound = false
        break
      }
      if (occurrences.length > 1) {
        throw duplicateError(filePath, index, normalizedEdits.length, occurrences.length)
      }
      collected.push({
        matchIndex: occurrences[0] ?? 0,
        matchLength: edit.oldText.length,
        newText: edit.newText,
      })
    }
    if (allFound) {
      replacements = collected
    }
  }

  // 2) 模糊匹配（整批在 fuzzy 归一化空间匹配，再按行映射回原始 base）
  if (!replacements) {
    const fuzzyBase = normalizeForFuzzyMatch(base)
    const fuzzyReplacements: TextReplacement[] = []
    let allFound = true
    for (let index = 0; index < normalizedEdits.length; index++) {
      const edit = normalizedEdits[index]
      if (!edit) {
        continue
      }
      const fuzzyOld = normalizeForFuzzyMatch(edit.oldText)
      const occurrences = findOccurrences(fuzzyBase, fuzzyOld)
      if (occurrences.length === 0) {
        allFound = false
        break
      }
      if (occurrences.length > 1) {
        throw duplicateError(filePath, index, normalizedEdits.length, occurrences.length)
      }
      fuzzyReplacements.push({
        matchIndex: occurrences[0] ?? 0,
        matchLength: fuzzyOld.length,
        newText: edit.newText,
      })
    }
    if (allFound) {
      const widened = widenFuzzyReplacementsToBaseLines(base, fuzzyBase, fuzzyReplacements)
      if (widened) {
        replacements = widened
      } else {
        // 行数结构异常时退化为直接使用 fuzzy 文本作为新内容
        const newFuzzy = applyReplacements(fuzzyBase, fuzzyReplacements)
        if (newFuzzy === fuzzyBase) {
          throw new Error(`对 ${filePath} 的替换未产生任何变化`)
        }
        const { diff, firstChangedLine } = generateUnifiedDiff(filePath, base, newFuzzy)
        const finalContent = bom + (eol === '\r\n' ? newFuzzy.replace(/\n/g, '\r\n') : newFuzzy)
        return { content: finalContent, diff, firstChangedLine }
      }
    }
  }

  // 3) 缩进容错匹配
  if (!replacements) {
    const collected: TextReplacement[] = []
    let allFound = true
    for (let index = 0; index < normalizedEdits.length; index++) {
      const edit = normalizedEdits[index]
      if (!edit) {
        continue
      }
      const match = matchIndentTolerant(base, index, edit, filePath, normalizedEdits.length)
      if (!match) {
        allFound = false
        break
      }
      collected.push(match)
    }
    if (allFound) {
      replacements = collected
    }
  }

  if (!replacements) {
    // 报第一个失配 edit 的 not found 错误
    for (let index = 0; index < normalizedEdits.length; index++) {
      const edit = normalizedEdits[index]
      if (!edit) {
        continue
      }
      if (findOccurrences(base, edit.oldText).length === 0
        && findOccurrences(normalizeForFuzzyMatch(base), normalizeForFuzzyMatch(edit.oldText)).length === 0) {
        throw notFoundError(filePath, index, normalizedEdits.length)
      }
    }
    throw notFoundError(filePath, 0, normalizedEdits.length)
  }

  assertNoOverlap(filePath, replacements)
  const newBase = applyReplacements(base, replacements)
  if (newBase === base) {
    throw new Error(`对 ${filePath} 的替换未产生任何变化`)
  }
  const { diff, firstChangedLine } = generateUnifiedDiff(filePath, base, newBase)
  const finalContent = bom + (eol === '\r\n' ? newBase.replace(/\n/g, '\r\n') : newBase)
  return { content: finalContent, diff, firstChangedLine }
}
