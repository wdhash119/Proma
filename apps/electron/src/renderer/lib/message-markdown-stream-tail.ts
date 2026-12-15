import type { MessageMarkdownBlock } from './message-markdown-blocks'

/**
 * 流式尾块稳定化。
 *
 * 问题：流式输出时最后一个块还没写完，react-markdown 却已经按「完整块」解析它。
 * 于是 `#`、`$$` 刚出现时，整块会从 `<p>` 立刻换成 `<h1>`/math，字号、行高、
 * 缩进和可用宽度同时改变，用户已经读过的那几行当场重新断行；块高还会跳上百 px，
 * 叠上 StickToBottom 追底就成了「文字在闪、断句在变」。
 *
 * 做法：只有真正会来回跃迁的结构才降级——标题在输入期层级会跳、数学块要等闭合、
 * HTML 要等闭合，它们的尾块先按纯文本渲染（`type: 'text'`，不解析 markdown），
 * 等被空行冻结或自身闭合后才换成真实 markdown 元素。
 * 表格（表头与分隔行被 GFM 认可后列结构即固定，追加行不改已上屏行）、引用
 * （`>` 前缀结构稳定）与已有内容的列表结构一旦成立就实时渲染；空 marker 列表
 * （`-`、`- `、`1.`）仍降级并保留几何预览，避免输入分隔线 `-`→`--`→`---` 时
 * 闪出空列表盒。
 *
 * 段落与纯文本尾块不受影响：它们本来就不是结构化盒子，仍走 react-markdown，
 * 所以 `**粗体**`、`` `代码` ``、链接这些行内语义依旧实时生效。
 */

/** 会从 `<p>` 跳到别的元素、因而会改变断行的块类型 */
const STRUCTURAL_BLOCK_TYPES = new Set([
  'heading',
  'list',
  'math',
  'html',
  'thematicBreak',
  // 故意不含 'table'：GFM 认可表头+分隔行后列数与对齐已固定（解析出 table 尾块
  // 即说明这一点），后续只是追加行、不改已上屏行的结构，应实时渲染。
  // 故意不含 'blockquote'：`>` 前缀结构稳定，不会在 paragraph 与 blockquote 间
  // 来回跃迁，实时渲染更顺滑。
  // 故意不含 'code'：围栏一旦出现就固定为 code，不会来回翻转（实测 paragraph → code
  // 只跃迁一次，之后整段增长形态不变），所以降级只能把跃迁推后，
  // 代价却是代码在闭合前没有语法高亮与等宽展示。代码块即时渲染收益更大。
  // 故意不含 'document'：那是引用式链接/脚注 definition 语义必需的整篇兜底，
  // 降级会把整条消息变成裸文本。它命中后整条消息本来就只有一块，
  // 宽度与字号不变，重新解析不会移动断点，只会重建 DOM。
])

/** 列表 source 中是否已有带内容的列表项（marker + 空白 + 非空内容） */
function hasListContentItem(source: string): boolean {
  return /^\s*(?:[-*+]|\d{1,9}[.)])[ \t]+\S/m.test(source)
}

/** 围栏代码块是否已经出现闭合围栏 */
function hasClosedFence(source: string): boolean {
  const lines = source.split('\n')
  let open: string | null = null
  for (const line of lines) {
    const match = line.trimStart().match(/^(`{3,}|~{3,})/)
    if (!match) continue
    const marker = match[1] as string
    if (!open) {
      open = marker
      continue
    }
    // CommonMark：闭合围栏长度必须不小于开启围栏，且行内无其他内容
    if (marker[0] === open[0] && marker.length >= open.length && line.trim() === marker) return true
  }
  return false
}

/** 数学块（`$$`）是否已经闭合 */
function hasClosedMathBlock(source: string): boolean {
  const lines = source.split('\n')
  let open = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('$$')) continue
    const rest = trimmed.slice(2)
    if (!open) {
      // `$$ 公式 $$` 同行闭合；否则一律视为开启，含 `$$ 公式` 这种开启行带内容的写法
      // （remark-math 会把它解析成 math 块，随后独立一行的 `$$` 即闭合）。
      if (rest.trim().length > 0 && rest.trimEnd().endsWith('$$')) return true
      open = true
      continue
    }
    // 已在块内：遇到 `$$`（可为行尾闭合）即结束
    if (trimmed === '$$' || trimmed.startsWith('$$')) return true
  }
  return false
}

/**
 * 尾块是否已经定型：定型后可以按真实结构渲染，之后不会再被改写。
 *
 * 目前 `'code'` 不在降级集合里，这里的 `case 'code'` 保留为围栏闭合语义的单一出口，
 * 便于以后需要降级代码块时直接加回集合。
 *
 * @param source 尾块源码
 * @param type 解析出的块类型
 */
export function isMessageMarkdownTailSettled(source: string, type: string): boolean {
  switch (type) {
    // ATX 标题到行尾就结束了；只要尾块里还有第二行，标题本身已经冻结。
    case 'heading':
      return source.includes('\n')
    case 'code':
      return hasClosedFence(source)
    case 'math':
      return hasClosedMathBlock(source)
    // `---` 一旦被判成分隔线就是终态。
    case 'thematicBreak':
      return true
    // 表格：尾块被解析为 table 即说明 GFM 已认可完整表头+分隔行，列数与对齐固定；
    // 之后只追加行，不完整尾行也按 GFM 部分行实时渲染，不改已上屏行的结构。
    case 'table':
      return true
    // 引用：`>` 前缀结构稳定、无来回跃迁，结构一旦成立即实时渲染。
    case 'blockquote':
      return true
    // 列表：出现带内容的列表项即定型实时渲染；空 marker（`-`、`- `、`1.`）
    // 仍降级纯文本并保留 previewType:'list' 几何预览，避免输入分隔线
    // `-`→`--`→`---` 过程闪出空列表盒。
    case 'list':
      return hasListContentItem(source)
    // HTML 块需等闭合标签，整篇文档兜底保持降级。
    case 'html':
      return false
    default:
      return true
  }
}

/**
 * 把尚未定型的流式尾块降级成纯文本块。
 *
 * 只改最后一个块：前面的块已经由 reconcile 冻结，形态不会变。
 * 降级块保留 parse 阶段写入的 `previewType`（几何族），渲染层据此给纯文本盒
 * 对齐目标元素的缩进、字号、行高与外边距，把定型升级时的跳变压到最小。
 *
 * @param blocks 当前帧解析出的块序列
 */
export function stabilizeMessageMarkdownStreamTail(
  blocks: readonly MessageMarkdownBlock[],
): readonly MessageMarkdownBlock[] {
  if (blocks.length === 0) return blocks
  const tail = blocks[blocks.length - 1] as MessageMarkdownBlock
  if (!tail) return blocks
  if (!STRUCTURAL_BLOCK_TYPES.has(tail.type)) return blocks
  if (isMessageMarkdownTailSettled(tail.source, tail.type)) return blocks
  const next = blocks.slice(0, -1)
  next.push({ ...tail, type: 'text' })
  return next
}

/**
 * 降级预览盒的几何类名：与 @tailwindcss/typography 基础 prose 的目标元素对齐
 * （ul/ol padding 1.625em、blockquote padding 1em、标题字号/行高/字重与上下边距）。
 * 这些是 utilities 层类名，优先级高于 prose 的 `:where()` 组件规则，能覆盖降级 p 的默认几何。
 */
const DEMOTED_PREVIEW_CLASS_BY_FAMILY: Record<string, string> = {
  list: 'my-[1.25em] pl-[1.625em]',
  blockquote: 'my-[1.6em] border-l-2 border-border/50 pl-[1em]',
  'heading-1': 'mb-[0.889em] text-[2.25em] font-semibold leading-[1.111]',
  'heading-2': 'mt-[2em] mb-[1em] text-[1.5em] font-semibold leading-[1.333]',
  'heading-3': 'mt-[1.6em] mb-[0.6em] text-[1.25em] font-semibold leading-[1.6]',
  'heading-4': 'mt-[1.5em] mb-[0.5em] font-semibold leading-[1.5]',
  'heading-5': 'text-[0.83em] font-semibold leading-[1.2]',
  'heading-6': 'text-[0.67em] font-semibold leading-[1.2]',
}

/** 按几何族取降级预览类名；无几何族（表格、数学、代码等）返回 undefined。 */
export function demotedPreviewClassName(previewType: string | undefined): string | undefined {
  if (!previewType) return undefined
  return DEMOTED_PREVIEW_CLASS_BY_FAMILY[previewType]
}
