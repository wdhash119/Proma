/**
 * MessageMarkdown — 消息正文与推理内容的增量 Markdown 渲染器。
 *
 * 与整篇 react-markdown 渲染的区别：先把源码切成顶层块，再让每个块独立渲染，
 * 流式输出时只有尾块会重新解析。只有会来回跃迁的结构才降级：标题（`#` 输入期层级会跳）、
 * 数学（`$$` 需闭合）、HTML、空 marker 列表（`-`、`- `、`1.`）会先降级成纯文本，等它被
 * 空行冻结或自身已闭合后才换成真 markdown 元素；表格（列结构成立）、引用
 * （`>` 前缀稳定）与已有内容的列表则结构成立即实时渲染。块的渲染仍复用调用方传入的插件、
 * 组件与 urlTransform，因此行为与整篇渲染保持一致。
 */

import * as React from 'react'
import Markdown, { type Components, type UrlTransform } from 'react-markdown'
import type { PluggableList } from 'unified'
import {
  parseMessageMarkdownBlocksIncremental,
  reconcileMessageMarkdownBlocks,
  type MessageMarkdownBlock,
  type MessageMarkdownParseState,
} from '@/lib/message-markdown-blocks'
import { normalizeChatMarkdownSource } from '@/lib/message-markdown-source'
import { stabilizeMessageMarkdownStreamTail, demotedPreviewClassName } from '@/lib/message-markdown-stream-tail'
import { cn } from '@/lib/utils'

/** 流式期间 Markdown 解析的节流间隔：显示平滑仍由 useSmoothStream 驱动，解析保持约 12fps。 */
const STREAM_PARSE_THROTTLE_MS = 80

interface MessageMarkdownProps {
  /** Markdown 源码 */
  source: string
  /** 已归一化的 remark 插件（稳定引用） */
  remarkPlugins?: PluggableList
  /** 已归一化的 rehype 插件（稳定引用） */
  rehypePlugins?: PluggableList
  /** 自定义 URL 清洗，需与整篇渲染保持一致 */
  urlTransform?: UrlTransform
  /** 自定义渲染组件映射 */
  components?: Components
  /** 是否仍在流式输出；true 时未定型的尾块降级为纯文本，并保持稳定 key */
  isStreaming?: boolean
}

interface MessageMarkdownBlockViewProps {
  block: MessageMarkdownBlock
  remarkPlugins?: PluggableList
  rehypePlugins?: PluggableList
  urlTransform?: UrlTransform
  components?: Components
}

/**
 * 单块渲染。上一层用 React.memo 冻结未变化的块，流式期间不会重复解析历史内容。
 *
 * `type === 'text'` 是流式尾块的降级形态：会来回跃迁的结构（标题、`$$`、HTML、
 * 空 marker 列表）先按纯文本输出，不解析 markdown，避免已上屏的行立刻换盒子重新断行。
 */
const MessageMarkdownBlockView = React.memo(function MessageMarkdownBlockView({
  block,
  remarkPlugins,
  rehypePlugins,
  urlTransform,
  components,
}: MessageMarkdownBlockViewProps): React.ReactElement {
  if (block.type === 'text') {
    return (
      <p className={cn('whitespace-pre-wrap break-words', demotedPreviewClassName(block.previewType))}>
        {block.source}
      </p>
    )
  }
  return (
    <Markdown
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      urlTransform={urlTransform}
      components={components}
    >
      {block.source}
    </Markdown>
  )
})

export const MessageMarkdown = React.memo(function MessageMarkdown({
  source,
  remarkPlugins,
  rehypePlugins,
  urlTransform,
  components,
  isStreaming = false,
}: MessageMarkdownProps): React.ReactElement {
  const previousBlocksRef = React.useRef<readonly MessageMarkdownBlock[]>([])
  const parseStateRef = React.useRef<MessageMarkdownParseState | null>(null)
  const [streamParsedSource, setStreamParsedSource] = React.useState(source)
  const latestSourceRef = React.useRef(source)
  const lastParseAtRef = React.useRef(0)
  const parseTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  latestSourceRef.current = source

  // 流式期间 source 每帧变化（useSmoothStream），但整条消息的 remark 解析降到约 12fps：
  // 解析与显示平滑解耦，避免 60fps 全量解析吃满主线程；流式结束后立即用最终源同步解析。
  React.useEffect(() => {
    if (!isStreaming) {
      if (parseTimerRef.current) {
        clearTimeout(parseTimerRef.current)
        parseTimerRef.current = null
      }
      // 同步一次节流快照：同一组件实例之后若重新进入流式（复用/继续生成），
      // 初始帧不会先闪出上一次的旧文本。
      setStreamParsedSource((prev) => (prev === source ? prev : source))
      return
    }
    const now = Date.now()
    const elapsed = now - lastParseAtRef.current
    if (elapsed >= STREAM_PARSE_THROTTLE_MS) {
      lastParseAtRef.current = now
      setStreamParsedSource(source)
      return
    }
    if (parseTimerRef.current) return
    parseTimerRef.current = setTimeout(() => {
      parseTimerRef.current = null
      lastParseAtRef.current = Date.now()
      setStreamParsedSource(latestSourceRef.current)
    }, STREAM_PARSE_THROTTLE_MS - elapsed)
  }, [source, isStreaming])

  React.useEffect(() => () => {
    if (parseTimerRef.current) clearTimeout(parseTimerRef.current)
  }, [])

  // 非流式（含流式刚结束）始终用当前 source，行为与旧实现完全一致。
  const effectiveSource = isStreaming ? streamParsedSource : source

  // 规范化跟随节流后的 source 执行：流式期间不会按 useSmoothStream 的帧率
  // 对整条消息重复跑（逐行）LaTeX/强调修复与空行裁剪。
  const normalizedSource = React.useMemo(
    () => normalizeChatMarkdownSource(effectiveSource),
    [effectiveSource],
  )

  const blocks = React.useMemo(() => {
    // 增量解析：只在追加输出时复用冻结前缀块，只重解析尾块所在的尾部文本；
    // 出现引用/脚注定义、内容被改写或单块文档时自动退回整篇解析。
    const parseState = parseMessageMarkdownBlocksIncremental(parseStateRef.current, normalizedSource)
    parseStateRef.current = parseState
    const parsed = parseState.blocks
    // 流式中先把未定型的尾块降级成纯文本，定型（被空行冻结或自身已闭合）后才换成真元素。
    const stabilized = isStreaming ? stabilizeMessageMarkdownStreamTail(parsed) : parsed
    const reconciled = reconcileMessageMarkdownBlocks(previousBlocksRef.current, stabilized, isStreaming)
    previousBlocksRef.current = reconciled
    return reconciled
  }, [normalizedSource, isStreaming])

  return (
    <>
      {blocks.map((block) => (
        <MessageMarkdownBlockView
          key={block.id}
          block={block}
          remarkPlugins={remarkPlugins}
          rehypePlugins={rehypePlugins}
          urlTransform={urlTransform}
          components={components}
        />
      ))}
    </>
  )
})
