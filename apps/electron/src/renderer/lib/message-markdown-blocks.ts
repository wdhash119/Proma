/**
 * 聊天 Markdown 顶层分块器。
 *
 * 只负责把 Markdown 切成「顶层块」，不负责渲染。每个块仍由 react-markdown
 * 用同一套插件与组件渲染，因此链接、文件 chip、表格、代码高亮的语义与
 * 整篇渲染完全一致；收益在于流式输出时只有尾块需要重新解析与协调。
 */

import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkParse from 'remark-parse'
import { unified } from 'unified'

export interface MessageMarkdownBlock {
  /** React key。流式期间未完成的尾块使用稳定 key，避免反复 remount。 */
  id: string
  /** 该块的原始 Markdown 片段 */
  source: string
  /** 顶层 mdast 节点类型，用于调试与测试断言 */
  type: string
  /**
   * 块的几何族（list / blockquote / heading-1..6），其余类型为 undefined。
   * 流式尾块被降级成纯文本时，用它给预览盒对齐目标元素的缩进、字号、行高与外边距，
   * 让定型升级时只换元素类型、几何尽量不动。
   */
  previewType?: string
}

/**
 * 增量分块解析状态。
 *
 * 保存上一版完整源码、每块在源码中的起始偏移与是否走了整篇回退，
 * 供下一次追加输出时只重解析最后一个顶层块及之后的尾部。
 */
export interface MessageMarkdownParseState {
  source: string
  blocks: MessageMarkdownBlock[]
  startOffsets: number[]
  /** 是否因链接引用/脚注定义而退化为整篇单块 */
  wholeDocument: boolean
}

interface MdastPositionPoint {
  offset?: number
}

interface MdastTopLevelNode {
  type: string
  depth?: number
  position?: {
    start?: MdastPositionPoint
    end?: MdastPositionPoint
  }
}

interface MdastDocument {
  children: MdastTopLevelNode[]
}

/** 从 mdast 节点提取几何族；标题携带层级，列表与引用各成一族。 */
function previewFamilyOf(node: { type: string; depth?: number }): string | undefined {
  switch (node.type) {
    case 'list':
      return 'list'
    case 'blockquote':
      return 'blockquote'
    case 'heading': {
      const depth = node.depth
      return typeof depth === 'number' && depth >= 1 && depth <= 6 ? `heading-${depth}` : undefined
    }
    default:
      return undefined
  }
}

const markdownProcessor = unified().use(remarkParse).use(remarkGfm).use(remarkMath)

/**
 * 只去掉块与块之间的空行，不碰任何非空行的前导缩进。
 *
 * 缩进代码块依赖行首四个空格；用 trim() 会把它降级成普通段落。
 */
function trimBlankLines(input: string): string {
  return input
    .replace(/^(?:[ \t]*\r?\n)+/, '')
    .replace(/(?:\r?\n[ \t]*)+$/, '')
}

/** 递归查找文档级定义；链接引用与脚注都可能被拆到别的块里。 */
function hasDocumentLevelDefinition(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false
  const typed = node as { type?: unknown; children?: unknown }
  if (typed.type === 'definition' || typed.type === 'footnoteDefinition') return true
  return Array.isArray(typed.children) && typed.children.some(hasDocumentLevelDefinition)
}

/** 简单字符串散列，仅用于生成稳定的块 key。 */
function hashContent(input: string): string {
  let hash = 5381
  for (let index = 0; index < input.length; index += 1) {
    hash = ((hash << 5) + hash + input.charCodeAt(index)) | 0
  }
  return (hash >>> 0).toString(36)
}

/** 无 offset 的节点（理论上只出现在合成文档中）会被跳过。 */
function buildBlocks(
  source: string,
  tree: MdastDocument,
): { blocks: MessageMarkdownBlock[]; offsets: number[] } {
  const blocks: MessageMarkdownBlock[] = []
  const offsets: number[] = []
  for (const node of tree.children) {
    const start = node.position?.start?.offset
    const end = node.position?.end?.offset
    if (typeof start !== 'number' || typeof end !== 'number') continue
    const slice = trimBlankLines(source.slice(start, end))
    if (slice.length === 0) continue
    blocks.push({ id: '', source: slice, type: node.type, previewType: previewFamilyOf(node) })
    offsets.push(start)
  }
  return { blocks, offsets }
}

function emptyParseState(source: string): MessageMarkdownParseState {
  return { source, blocks: [], startOffsets: [], wholeDocument: false }
}

/** 整篇解析，返回带起始偏移与回退标记的完整状态 */
function parseFullState(source: string): MessageMarkdownParseState {
  if (source.length === 0 || source.trim().length === 0) return emptyParseState(source)

  const tree = markdownProcessor.parse(source) as unknown as MdastDocument
  // 引用式链接的正文与 definition 必须由同一篇文档解析；拆块会让 [ref] 退化成字面量。
  // 这类文档整体作为一个块，仍保留空行裁剪以外的全部源码语义。
  if (tree.children.some(hasDocumentLevelDefinition)) {
    const whole = trimBlankLines(source)
    return whole.length > 0
      ? { source, blocks: [{ id: '', source: whole, type: 'document' }], startOffsets: [0], wholeDocument: true }
      : emptyParseState(source)
  }
  const { blocks, offsets } = buildBlocks(source, tree)
  return { source, blocks, startOffsets: offsets, wholeDocument: false }
}

/**
 * 把 Markdown 源码拆成顶层块。
 *
 * 依赖 mdast 节点的 offset 信息切回原始源码，避免重新序列化导致格式漂移。
 * 无 offset 的节点（理论上只出现在合成文档中）会被跳过。
 */
export function parseMessageMarkdownBlocks(source: string): MessageMarkdownBlock[] {
  return parseFullState(source).blocks
}

/**
 * 增量顶层分块解析。
 *
 * 仅在「上一版整篇是干净分块 + 新源码以旧源码为前缀」时复用冻结前缀，
 * 从最后一个顶层块的起始偏移开始重解析尾部：
 * - 追加内容只可能延长/改造最后一个顶层块或在其后新增块，不会回改更早的块；
 * - 新尾部若出现链接引用/脚注定义，立即退回整篇解析，保证前置块的引用语义正确；
 * - 单块文档、内容被改写或缩小时直接整篇解析，不尝试猜测历史边界。
 */
export function parseMessageMarkdownBlocksIncremental(
  previous: MessageMarkdownParseState | null,
  source: string,
): MessageMarkdownParseState {
  if (source.length === 0 || source.trim().length === 0) return emptyParseState(source)
  if (!previous) return parseFullState(source)
  if (previous.source === source) return previous

  if (
    previous.wholeDocument
    || previous.blocks.length < 2
    || !source.startsWith(previous.source)
  ) {
    return parseFullState(source)
  }

  const frozenCount = previous.blocks.length - 1
  const restartOffset = previous.startOffsets[frozenCount]
  if (typeof restartOffset !== 'number' || restartOffset <= 0) return parseFullState(source)

  const tailSource = source.slice(restartOffset)
  const tree = markdownProcessor.parse(tailSource) as unknown as MdastDocument
  // 尾部出现文档级定义：早期块里的引用/脚注可能因此生效，必须整篇重解析
  if (tree.children.some(hasDocumentLevelDefinition)) return parseFullState(source)

  const tail = buildBlocks(tailSource, tree)
  if (tail.blocks.length === 0) return parseFullState(source)

  return {
    source,
    blocks: [...previous.blocks.slice(0, frozenCount), ...tail.blocks],
    startOffsets: [
      ...previous.startOffsets.slice(0, frozenCount),
      ...tail.offsets.map((offset) => offset + restartOffset),
    ],
    wholeDocument: false,
  }
}

/**
 * 复用上一帧的块 key。
 *
 * - 内容未变的前缀块沿用原 id，配合 React.memo 跳过重新渲染；
 * - 流式输出时最后一个块固定使用 tail id，避免每个 chunk 都 remount；
 * - 其余变化块按内容散列生成 id。
 */
export function reconcileMessageMarkdownBlocks(
  previous: readonly MessageMarkdownBlock[],
  next: readonly MessageMarkdownBlock[],
  isStreaming: boolean,
): MessageMarkdownBlock[] {
  const lastIndex = next.length - 1
  return next.map((block, index) => {
    const previousBlock = previous[index]
    if (previousBlock && previousBlock.id && previousBlock.source === block.source && previousBlock.type === block.type) {
      // 内容未变（包括已完成的尾块）：直接复用同一个对象，配合 React.memo 的
      // 浅比较跳过重新解析，避免每个流式 chunk 都让历史块重渲染。
      return previousBlock
    }
    // 流式尾块的 key 带索引：既保持跨 chunk 稳定，又不会与更早的已完成块冲突。
    if (isStreaming && index === lastIndex) {
      return { ...block, id: `tail:${index}:${block.type}` }
    }
    return { ...block, id: `${index}:${block.type}:${hashContent(block.source)}` }
  })
}
