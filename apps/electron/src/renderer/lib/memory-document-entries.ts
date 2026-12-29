/**
 * 记忆 Markdown 文档的按条目解析与序列化工具（纯函数，便于单测）。
 *
 * 设计目标：
 * 1. 将 Proma 记忆文件（全局画像 / 项目索引 / 项目主题）按 `##` / `###` 标题分组，
 *    并把列表项（`- ` / `* ` / `+ ` / `1. `）拆成可独立编辑、增删、排序的条目。
 * 2. 保护 `# ` 一级标题、说明段落、围栏代码块与未修改的分组结构，避免用户在编辑单条记忆时误改其它内容。
 */

export interface MemoryEntryItem {
  id: string
  /** 列表前缀（如 '- ' / '* ' / '1. '）；非列表说明块或代码块为空串 */
  marker: string
  /** 去掉首行列表前缀后的条目正文（保留续行缩进与多行内容） */
  text: string
  /** true = 列表记忆条目；false = 一级标题、说明段落或代码块 */
  isListItem: boolean
}

export interface MemoryDocumentSection {
  id: string
  /** 标题行原文（例如 '## 事实'）；文件顶部无二级/三级标题的前言区为空串 */
  headingLine: string
  /** 展示用分组标题（去掉前导 # 和空格） */
  title: string
  /** 该分组下的所有条目与块 */
  entries: MemoryEntryItem[]
}

const SECTION_HEADING_RE = /^(#{2,3})\s+(.+?)\s*$/
const LIST_ITEM_RE = /^([-*+]|\d+\.)\s+(.*)$/
const FENCE_RE = /^```/

/** 脚手架默认的空状态占位句；新增第一条真实条目时自动替换。 */
const PLACEHOLDER_PARAGRAPHS = new Set([
  '暂无已确认的项目记忆。',
  '暂无记忆。',
])

function makeId(prefix: string, index: number): string {
  return `${prefix}-${index}`
}

/**
 * 将 Markdown 文本解析为分组与条目列表。
 * 围栏代码块内部的 `#` 与 `-` 不会被误判为标题或列表项。
 */
export function parseMemoryDocument(markdown: string): MemoryDocumentSection[] {
  const normalized = markdown.replace(/\r\n/g, '\n')
  if (normalized.trim() === '') return []

  const lines = normalized.split('\n')
  const sections: MemoryDocumentSection[] = []

  let currentSection: MemoryDocumentSection = {
    id: makeId('sec', 0),
    headingLine: '',
    title: '',
    entries: [],
  }
  let sectionCounter = 1
  let entryCounter = 0

  const pushCurrentSectionIfNeeded = (): void => {
    if (currentSection.headingLine !== '' || currentSection.entries.length > 0) {
      sections.push(currentSection)
    }
  }

  let i = 0
  while (i < lines.length) {
    const line = lines[i] ?? ''

    // 跳过段间空行
    if (line.trim() === '') {
      i += 1
      continue
    }

    // 二级 / 三级标题开启新分组
    const headingMatch = line.match(SECTION_HEADING_RE)
    if (headingMatch) {
      pushCurrentSectionIfNeeded()
      currentSection = {
        id: makeId('sec', sectionCounter++),
        headingLine: line.trimEnd(),
        title: headingMatch[2] ?? '',
        entries: [],
      }
      i += 1
      continue
    }

    // 围栏代码块作为整体非列表块保留
    if (FENCE_RE.test(line.trimStart())) {
      const blockLines: string[] = [line]
      i += 1
      while (i < lines.length) {
        const nextLine = lines[i] ?? ''
        blockLines.push(nextLine)
        i += 1
        if (FENCE_RE.test(nextLine.trimStart())) break
      }
      currentSection.entries.push({
        id: makeId('entry', entryCounter++),
        marker: '',
        text: blockLines.join('\n'),
        isListItem: false,
      })
      continue
    }

    // 列表条目：首行匹配 LIST_ITEM_RE，并吸收紧随其后的缩进续行（如子项或缩进代码块）
    const listMatch = line.match(LIST_ITEM_RE)
    if (listMatch) {
      const marker = `${listMatch[1]} `
      const itemLines: string[] = [listMatch[2] ?? '']
      i += 1
      while (i < lines.length) {
        const nextLine = lines[i] ?? ''
        // 遇到空行：仅当下一非空行仍是缩进续行时才继续吸收，否则结束当前条目
        if (nextLine.trim() === '') {
          let lookahead = i + 1
          while (lookahead < lines.length && (lines[lookahead] ?? '').trim() === '') {
            lookahead += 1
          }
          const afterBlank = lines[lookahead] ?? ''
          if (lookahead < lines.length && /^[ \t]+\S/.test(afterBlank)) {
            itemLines.push('')
            i += 1
            continue
          }
          break
        }
        // 新的标题、新的顶层列表项或围栏代码块结束当前条目
        if (
          SECTION_HEADING_RE.test(nextLine) ||
          LIST_ITEM_RE.test(nextLine) ||
          FENCE_RE.test(nextLine.trimStart())
        ) {
          break
        }
        // 缩进续行属于当前列表条目
        if (/^[ \t]+/.test(nextLine)) {
          itemLines.push(nextLine)
          i += 1
          continue
        }
        break
      }

      currentSection.entries.push({
        id: makeId('entry', entryCounter++),
        marker,
        text: itemLines.join('\n').trimEnd(),
        isListItem: true,
      })
      continue
    }

    // 普通段落 / 一级标题块：逐行收集直到空行、标题、列表或代码块
    const paraLines: string[] = [line]
    i += 1
    while (i < lines.length) {
      const nextLine = lines[i] ?? ''
      if (
        nextLine.trim() === '' ||
        SECTION_HEADING_RE.test(nextLine) ||
        LIST_ITEM_RE.test(nextLine) ||
        FENCE_RE.test(nextLine.trimStart())
      ) {
        break
      }
      paraLines.push(nextLine)
      i += 1
    }

    currentSection.entries.push({
      id: makeId('entry', entryCounter++),
      marker: '',
      text: paraLines.join('\n'),
      isListItem: false,
    })
  }

  pushCurrentSectionIfNeeded()
  return sections
}

/**
 * 将分组与条目列表序列化回规整的 Markdown 正文。
 * - 相邻列表项紧凑排列（单换行），段落与分组间保持单空行。
 * - 非空文档以单个 `\n` 结尾。
 */
export function serializeMemoryDocument(sections: readonly MemoryDocumentSection[]): string {
  const renderedSections: string[] = []

  for (const section of sections) {
    const parts: string[] = []
    if (section.headingLine.trim() !== '') {
      parts.push(section.headingLine.trimEnd())
    }

    let i = 0
    while (i < section.entries.length) {
      const entry = section.entries[i]!
      if (entry.isListItem) {
        const listLines: string[] = []
        while (i < section.entries.length && section.entries[i]!.isListItem) {
          const item = section.entries[i]!
          const marker = item.marker || '- '
          const lines = item.text.replace(/\r\n/g, '\n').split('\n')
          const first = lines[0] ?? ''
          const rest = lines.slice(1)
          // 续行如果未缩进，补两格缩进以维持 Markdown 列表归属
          const formattedRest = rest.map((l) => (l === '' || /^[ \t]/.test(l) ? l : `  ${l}`))
          listLines.push([`${marker}${first}`, ...formattedRest].join('\n'))
          i += 1
        }
        parts.push(listLines.join('\n'))
      } else {
        const text = entry.text.replace(/\r\n/g, '\n').trimEnd()
        if (text !== '') {
          parts.push(text)
        }
        i += 1
      }
    }

    if (parts.length > 0) {
      renderedSections.push(parts.join('\n\n'))
    }
  }

  if (renderedSections.length === 0) return ''
  return `${renderedSections.join('\n\n')}\n`
}

/** 统计文档中的可编辑记忆条目数量（优先计列表项）。 */
export function countMemoryListEntries(sections: readonly MemoryDocumentSection[]): number {
  return sections.reduce(
    (sum, section) => sum + section.entries.filter((entry) => entry.isListItem).length,
    0,
  )
}

/** 更新某分组中的单条内容，返回新的分组数组。 */
export function updateSectionEntry(
  sections: readonly MemoryDocumentSection[],
  sectionId: string,
  entryId: string,
  nextText: string,
): MemoryDocumentSection[] {
  return sections.map((section) => {
    if (section.id !== sectionId) return section
    return {
      ...section,
      entries: section.entries.map((entry) =>
        entry.id === entryId ? { ...entry, text: nextText.trimEnd() } : entry,
      ),
    }
  })
}

/** 删除某分组中的单条内容，返回新的分组数组。 */
export function deleteSectionEntry(
  sections: readonly MemoryDocumentSection[],
  sectionId: string,
  entryId: string,
): MemoryDocumentSection[] {
  return sections.map((section) => {
    if (section.id !== sectionId) return section
    return {
      ...section,
      entries: section.entries.filter((entry) => entry.id !== entryId),
    }
  })
}

/** 在指定分组末尾新增一条列表记忆；自动清理脚手架空占位句。 */
export function appendSectionEntry(
  sections: readonly MemoryDocumentSection[],
  sectionId: string | null,
  rawText: string,
): MemoryDocumentSection[] {
  const cleaned = rawText.replace(/\r\n/g, '\n').trim()
  if (!cleaned) return [...sections]

  const newEntry: MemoryEntryItem = {
    id: `entry-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    marker: '- ',
    text: cleaned,
    isListItem: true,
  }

  if (sections.length === 0) {
    return [
      {
        id: 'sec-0',
        headingLine: '',
        title: '',
        entries: [newEntry],
      },
    ]
  }

  const targetId = sectionId ?? sections[sections.length - 1]!.id
  return sections.map((section) => {
    if (section.id !== targetId) return section
    const filtered = section.entries.filter(
      (entry) => entry.isListItem || !PLACEHOLDER_PARAGRAPHS.has(entry.text.trim()),
    )
    return {
      ...section,
      entries: [...filtered, newEntry],
    }
  })
}

/** 在同一分组内上移或下移某个列表条目。 */
export function moveSectionEntry(
  sections: readonly MemoryDocumentSection[],
  sectionId: string,
  entryId: string,
  direction: 'up' | 'down',
): MemoryDocumentSection[] {
  return sections.map((section) => {
    if (section.id !== sectionId) return section
    const listIndices = section.entries
      .map((entry, idx) => (entry.isListItem ? idx : -1))
      .filter((idx) => idx >= 0)
    const currentIdx = section.entries.findIndex((entry) => entry.id === entryId)
    const posInList = listIndices.indexOf(currentIdx)
    if (posInList < 0) return section
    const swapPos = direction === 'up' ? posInList - 1 : posInList + 1
    if (swapPos < 0 || swapPos >= listIndices.length) return section
    const targetIdx = listIndices[swapPos]!
    const nextEntries = [...section.entries]
    const temp = nextEntries[currentIdx]!
    nextEntries[currentIdx] = nextEntries[targetIdx]!
    nextEntries[targetIdx] = temp
    return { ...section, entries: nextEntries }
  })
}
