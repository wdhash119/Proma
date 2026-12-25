/**
 * AI Elements - 消息组件原语
 *
 * 简化迁移自 proma-frontend 的 ai-elements/message.tsx，
 * 保留核心消息展示组件，适配 Electron + Jotai 架构。
 *
 * 包含：
 * - Message — 根容器，`from` 属性区分 user/assistant
 * - MessageHeader — 头像 + 模型名
 * - MessageContent — 内容区域
 * - MessageActions — 操作按钮容器
 * - MessageAction — 单个操作按钮（可选 Tooltip）
 * - MessageResponse — react-markdown 渲染
 * - UserMessageContent — 长文本自动折叠
 */

import * as React from 'react'
import { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import { CalendarDays, ChevronDown, ChevronUp, FileText, ListTodo, Sparkles, Server, MessageSquareText, Quote } from 'lucide-react'
import { cn } from '@/lib/utils'
import { shouldInspectMermaidCodeBlock, shouldRenderMermaidCodeBlock } from '@/lib/mermaid-detection'
import { remarkGuardInlineMath, remarkHeadingIds, remarkHtmlBreaks } from '@/lib/markdown-remark-plugins'
import { copyTextToClipboard } from '@/lib/clipboard'
import { Button } from '@/components/ui/button'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { CodeBlock, MermaidBlock } from '@proma/ui'
import { detectLanguage } from '@proma/core'
import { FilePathChip, ResolvableFilePathChip, isAbsoluteFilePath, isImageFilePath, isLocalFileReference, isRelativeFilePath } from './file-path-chip'
import { getFileName } from './file-path-chip-utils'
import { MessageMarkdown } from '@/components/markdown/MessageMarkdown'
import { buildAgentHistoryQuoteLabel, parseAgentHistoryQuoteMention } from '@/lib/quoted-selection'
import { createMentionPattern } from '@/lib/mention-patterns'
import { resolveSkillMentionName } from '@/lib/skill-mention-name'
import { useSkillMentionNames } from '@/components/agent/SkillMentionNamesProvider'
import { useAgentBrowserLink } from '@/components/browser/AgentBrowserLinkProvider'
import type { HTMLAttributes, ComponentProps, ReactNode } from 'react'
import type { QuotedSelection } from '@/atoms/preview-atoms'

// ===== Message 根容器 =====

type MessageRole = 'user' | 'assistant' | 'system'

interface MessageProps extends HTMLAttributes<HTMLDivElement> {
  /** 消息发送者角色 */
  from: MessageRole
}

/** 消息根容器，user 整块靠右对齐，assistant 靠左对齐 */
export function Message({ className, from, ...props }: MessageProps): React.ReactElement {
  return (
    <div
      className={cn(
        'message-item group flex w-full flex-col gap-0.5 rounded-[10px] px-2.5 py-2.5',
        // 用户发出的内容整体贴右边缘，与靠左的 Agent 回复形成位置区分
        from === 'user' ? 'is-user items-end' : 'is-assistant items-start',
        className
      )}
      {...props}
    />
  )
}

// ===== MessageHeader 头像 + 模型名 =====

interface MessageHeaderProps extends HTMLAttributes<HTMLDivElement> {
  /** 模型名称 */
  model?: string
  /** 头像元素 */
  logo?: ReactNode
  /** 消息时间戳 */
  time?: string
}

/** 消息头部（user 时自动隐藏） */
export function MessageHeader({
  model,
  logo,
  time,
  className,
  children,
  ...props
}: MessageHeaderProps): React.ReactElement {
  return (
    <div
      className={cn(
        'flex items-start gap-2.5 mb-2.5',
        'group-[.is-user]:hidden',
        className
      )}
      {...props}
    >
      {logo && (
        <div className="flex size-[35px] shrink-0 items-center justify-center overflow-hidden rounded-[25%]">
          {logo}
        </div>
      )}
      <div className="flex flex-col justify-between h-[35px]">
        {model && <span className="text-sm font-semibold text-foreground/60 leading-none">{model}</span>}
        {time && <span className="message-time text-[10px] text-foreground/[0.38] leading-none">{time}</span>}
      </div>
      {children}
    </div>
  )
}

// ===== MessageContent 内容区域 =====

type MessageContentProps = HTMLAttributes<HTMLDivElement>

/**
 * 消息内容区域
 * - 两侧都保留 px-[46px]（35px 头像 + 间距），等于给彼此留出一个头像槽：
 *   长消息容器只到对方的头像边缘为止，不会从头像下面横穿过去
 * - user 消息：靠右排布 + 浅色气泡背景；assistant 消息：靠左排布
 * - 对齐方向写在 role 变体里，缩进是双方共用的 base 值，不存在互相覆盖
 */
export function MessageContent({
  children,
  className,
  ...props
}: MessageContentProps): React.ReactElement {
  return (
    <div
      className={cn(
        'flex max-w-full min-w-0 flex-col gap-2 overflow-hidden px-[46px] [&>*]:min-w-0 [&>*]:max-w-full',
        'group-[.is-user]:w-full group-[.is-user]:items-end group-[.is-user]:text-foreground',
        'group-[.is-assistant]:w-full group-[.is-assistant]:text-foreground',
        className
      )}
      {...props}
    >
      {children}
    </div>
  )
}

// ===== MessageActions 操作按钮容器 =====

type MessageActionsProps = ComponentProps<'div'>

/** 操作按钮容器（复制、删除等），默认显示淡色，hover 时加深 */
export function MessageActions({
  className,
  children,
  ...props
}: MessageActionsProps): React.ReactElement {
  return (
    <div
      className={cn(
        'flex items-center gap-2.5 text-muted-foreground/60 hover:text-muted-foreground/90 transition-colors duration-200',
        className
      )}
      {...props}
    >
      {children}
    </div>
  )
}

// ===== MessageAction 单个操作按钮 =====

interface MessageActionProps extends ComponentProps<typeof Button> {
  /** 悬停提示文字 */
  tooltip?: string
  /** 无障碍标签 */
  label?: string
}

/** 单个操作按钮（含可选 Tooltip 包装，复用全局 TooltipProvider） */
export function MessageAction({
  tooltip,
  children,
  label,
  variant = 'ghost',
  size = 'icon-sm',
  ...props
}: MessageActionProps): React.ReactElement {
  const button = (
    <Button size={size} type="button" variant={variant} {...props}>
      {children}
      <span className="sr-only">{label || tooltip}</span>
    </Button>
  )

  if (tooltip) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>{button}</TooltipTrigger>
        <TooltipContent>
          <p>{tooltip}</p>
        </TooltipContent>
      </Tooltip>
    )
  }

  return button
}

// ===== MessageResponse Markdown 渲染 =====

// ----- mdast 节点类型（remark 自定义插件用） -----

interface MdastTextNode {
  type: 'text'
  value: string
}

interface MdastLinkNode {
  type: 'link'
  url: string
  children: MdastNode[]
}

interface MdastBreakNode {
  type: 'break'
}

interface MdastGenericNode {
  type: string
  children?: MdastNode[]
  value?: string
}

type MdastNode = MdastTextNode | MdastLinkNode | MdastBreakNode | MdastGenericNode

interface MdastParent {
  type: string
  children: MdastNode[]
}

// ----- mdast 工具函数 -----

/** 递归遍历 mdast text 节点（自动跳过 code / inlineCode 子树） */
function walkMdastText(
  node: MdastParent,
  visitor: (node: MdastTextNode, index: number, parent: MdastParent) => number | void
): void {
  if (!node.children) return
  for (let i = 0; i < node.children.length; i++) {
    const child = node.children[i]!
    if (child.type === 'text') {
      const result = visitor(child as MdastTextNode, i, node)
      if (typeof result === 'number') i = result - 1
    } else if (child.type !== 'code' && child.type !== 'inlineCode') {
      const asParent = child as MdastParent
      if (asParent.children) walkMdastText(asParent, visitor)
    }
  }
}

// ----- MentionChip 组件 -----

type MentionType = 'file' | 'skill' | 'mcp' | 'session' | 'todo' | 'calendar_event' | 'quote'

const MENTION_STYLES: Record<MentionType, { icon: typeof FileText; className: string }> = {
  file: { icon: FileText, className: 'bg-primary/10 text-primary' },
  skill: { icon: Sparkles, className: 'bg-[hsl(270_60%_60%/0.15)] text-[hsl(270_60%_50%)]' },
  mcp: { icon: Server, className: 'bg-[hsl(160_60%_45%/0.15)] text-[hsl(160_60%_35%)]' },
  session: { icon: MessageSquareText, className: 'bg-[hsl(200_80%_50%/0.14)] text-[hsl(200_80%_40%)]' },
  todo: { icon: ListTodo, className: 'bg-amber-500/15 text-amber-800 dark:text-amber-200' },
  calendar_event: { icon: CalendarDays, className: 'bg-cyan-500/15 text-cyan-800 dark:text-cyan-200' },
  quote: { icon: Quote, className: 'bg-primary/10 text-primary' },
}

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

/**
 * 消息所属会话的路径解析上下文。嵌入显示子会话时，不能借用主会话的授权边界。
 */
interface MessagePathResolutionContext {
  basePaths?: string[]
  sessionId?: string
}

const BasePathsContext = React.createContext<MessagePathResolutionContext | undefined>(undefined)
const AgentHistoryQuoteClickContext = React.createContext<((quote: QuotedSelection) => void) | undefined>(undefined)

/** 提供会话与附加目录候选给所有内嵌的 MessageResponse。 */
export function BasePathsProvider({ basePaths, sessionId, children }: MessagePathResolutionContext & { children: React.ReactNode }): React.ReactElement {
  const value = React.useMemo(() => ({ basePaths, sessionId }), [basePaths, sessionId])
  return <BasePathsContext.Provider value={value}>{children}</BasePathsContext.Provider>
}

/** 读取消息列表所属的 sessionId（不订阅 activeSessionIdAtom，避免切 Tab 唤醒所有历史消息）。 */
export function useBasePathsSessionId(): string | undefined {
  return React.useContext(BasePathsContext)?.sessionId
}

/** 仅在普通文本中转换旧引用，避免改写 inline code、fenced code 和缩进代码块。 */
function normalizeNamedReferenceDelimiters(markdown: string): string {
  const normalizeText = (text: string): string => text.replace(
    /(&(?:session|todo|calendar_event):[A-Za-z0-9-]+)~(\S+)/g,
    '$1::$2'
  )
  const normalizeInlineCodeSafeText = (text: string): string => {
    let normalized = ''
    let cursor = 0

    while (cursor < text.length) {
      const openingIndex = text.indexOf('`', cursor)
      if (openingIndex === -1) return normalized + normalizeText(text.slice(cursor))
      const delimiter = text.slice(openingIndex).match(/^`+/)?.[0]
      if (!delimiter) return normalized + normalizeText(text.slice(cursor))
      const closingIndex = text.indexOf(delimiter, openingIndex + delimiter.length)
      if (closingIndex === -1) return normalized + normalizeText(text.slice(cursor))

      normalized += normalizeText(text.slice(cursor, openingIndex))
      normalized += text.slice(openingIndex, closingIndex + delimiter.length)
      cursor = closingIndex + delimiter.length
    }

    return normalized
  }

  const lines = markdown.split('\n')
  let inFence: { marker: '`' | '~'; length: number } | null = null
  return lines.map((line) => {
    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})/)
    const indentedCode = !inFence && /^(?: {4}|\t)/.test(line)
    const isCode = Boolean(inFence || indentedCode || fenceMatch)
    const result = isCode ? line : normalizeInlineCodeSafeText(line)

    if (fenceMatch) {
      const markerText = fenceMatch[1] ?? ''
      const marker = markerText[0] as '`' | '~'
      if (!inFence) {
        inFence = { marker, length: markerText.length }
      } else if (marker === inFence.marker && markerText.length >= inFence.length) {
        inFence = null
      }
    }

    return result
  }).join('\n')
}

/** 只有 Skill 标签订阅名称；文件、MCP 等引用不随 Skill 改名重渲染。 */
function SkillMentionLabel({ slug }: { slug: string }): React.ReactElement {
  const names = useSkillMentionNames()
  return <>{resolveSkillMentionName(slug, names)}</>
}

function MentionChip({ type, value }: { type: MentionType; value: string }): React.ReactElement {
  const style = MENTION_STYLES[type]
  const Icon = style.icon
  const pathResolutionContext = React.useContext(BasePathsContext)
  const contextBasePaths = pathResolutionContext?.basePaths
  const onAgentHistoryQuoteClick = React.useContext(AgentHistoryQuoteClickContext)

  if (type === 'quote') {
    const quote = parseAgentHistoryQuoteMention(`&quote:${value}`)
    if (!quote) {
      return <span>{`&quote:${value}`}</span>
    }
    const canNavigate = Boolean(
      onAgentHistoryQuoteClick
        && quote.messageId
        && quote.selectionStart != null
        && quote.selectionEnd != null
        && quote.selectionEnd > quote.selectionStart,
    )
    return (
      <button
        type="button"
        disabled={!canNavigate}
        onClick={canNavigate ? () => onAgentHistoryQuoteClick?.(quote) : undefined}
        className={cn(
          'inline-flex items-center gap-0.5 rounded px-1 py-[1px] text-[13px] font-medium whitespace-nowrap align-baseline',
          style.className,
          canNavigate ? 'cursor-pointer hover:bg-primary/[0.16]' : 'cursor-default',
        )}
        title={canNavigate ? '点击跳转到原消息并高亮引用内容' : buildAgentHistoryQuoteLabel(quote)}
      >
        <Icon className="size-3 inline shrink-0" />
        {buildAgentHistoryQuoteLabel(quote)}
      </button>
    )
  }

  const decoded = safeDecode(value)
  // 避免用户只能看到文件名而无法查看内容。
  if (type === 'file' && isImageFilePath(decoded)) {
    return <FilePathChip filePath={decoded} basePaths={contextBasePaths} sessionId={pathResolutionContext?.sessionId} />
  }

  const isNamedReference = type === 'session' || type === 'todo' || type === 'calendar_event'
  const [referenceId = '', ...labelParts] = isNamedReference ? decoded.split('::') : [decoded]
  const label = labelParts.length > 0 ? labelParts.join('::') : undefined
  const display = type === 'file'
    ? (getFileName(decoded) || decoded)
    : type === 'session'
      ? (label || `会话 ${referenceId.slice(0, 8)}`)
      : type === 'todo'
        ? (label || `Todo ${referenceId.slice(0, 8)}`)
        : type === 'calendar_event'
          ? (label || `日程 ${referenceId.slice(0, 8)}`)
          : decoded
  return (
    <span
      className={cn(
        'inline-flex items-center gap-0.5 rounded px-1 py-[1px] text-[13px] font-medium whitespace-nowrap align-baseline',
        style.className
      )}
      title={type === 'file' || isNamedReference ? (label || referenceId) : undefined}
    >
      <Icon className="size-3 inline shrink-0" />
      {type === 'skill' ? <SkillMentionLabel slug={decoded} /> : display}
    </span>
  )
}

// ----- remarkMentions：将 @file: /skill: #mcp: &session: &todo: &calendar_event: 转为 mention:// link 节点 -----

function remarkMentions() {
  return (tree: MdastParent) => {
    walkMdastText(tree, (node, index, parent) => {
      const text = node.value
      // 每次调用创建独立正则实例，避免 /g 状态在并发 remark pipeline 间互相干扰。
      // Mention 值已编码，遇到紧邻的 CJK 普通文本时应立即结束。
      const mentionPattern = createMentionPattern()
      if (!mentionPattern.test(text)) return
      mentionPattern.lastIndex = 0

      const parts: MdastNode[] = []
      let lastIdx = 0
      let m: RegExpExecArray | null

      while ((m = mentionPattern.exec(text)) !== null) {
        if (m.index > lastIdx) {
          parts.push({ type: 'text', value: text.slice(lastIdx, m.index) })
        }
        const mType: MentionType = m[1]
          ? 'file'
          : m[2]
            ? 'skill'
            : m[3]
              ? 'mcp'
              : m[4]
                ? 'session'
                : m[6]
                  ? 'todo'
                  : m[8]
                    ? 'calendar_event'
                    : 'quote'
        const referenceId = m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[6] ?? m[8] ?? m[10] ?? ''
        const encodedLabel = m[5] ?? m[7] ?? m[9]
        const rawValue = encodedLabel ? `${referenceId}::${safeDecode(encodedLabel)}` : referenceId
        // 文件/Skill/MCP 旧消息可能已经编码；带标题的 named reference 始终重新编码整个值。
        const alreadyEncoded = !encodedLabel && /%[0-9A-Fa-f]{2}/.test(referenceId)
        const safeValue = alreadyEncoded ? referenceId : encodeURIComponent(rawValue)
        parts.push({
          type: 'link',
          url: `mention://${mType}/${safeValue}`,
          children: [{ type: 'text', value: m[0] }],
        })
        lastIdx = m.index + m[0].length
      }

      if (lastIdx < text.length) {
        parts.push({ type: 'text', value: text.slice(lastIdx) })
      }

      parent.children.splice(index, 1, ...parts)
      return index + parts.length
    })
  }
}

// ----- remarkPreserveBreaks：在 text 节点中将 \n 转为 break 节点（跳过代码块） -----

function remarkPreserveBreaks() {
  return (tree: MdastParent) => {
    walkMdastText(tree, (node, index, parent) => {
      const text = node.value
      if (!text.includes('\n')) return

      const lines = text.split('\n')
      const parts: MdastNode[] = []

      for (let i = 0; i < lines.length; i++) {
        if (i > 0) parts.push({ type: 'break' })
        if (lines[i]) parts.push({ type: 'text', value: lines[i] })
      }

      parent.children.splice(index, 1, ...parts)
      return index + parts.length
    })
  }
}

/** remark 插件函数签名 */
type RemarkPluginFn = () => (tree: MdastParent) => void

/**
 * 本轮「文件名 → 绝对路径」映射上下文 — 由 AssistantTurnRenderer 提供，作用域为单个 turn。
 * 正文里内联的文件引用往往只有裸文件名（如 `user-profile.md`），无法定位真实文档；
 * 命中本轮实际触及文件的映射时，MarkdownInlineCode 会把裸名补全为绝对路径，
 * 使其与 footer 文件 chip 走同一条可靠的绝对路径解析。未命中则维持原样降级。
 */
const TurnFileMapContext = React.createContext<Map<string, string> | undefined>(undefined)

/** 提供本轮文件名→绝对路径映射给所有内嵌的 MessageResponse */
export function TurnFileMapProvider({ map, children }: { map?: Map<string, string>; children: React.ReactNode }): React.ReactElement {
  return <TurnFileMapContext.Provider value={map}>{children}</TurnFileMapContext.Provider>
}

interface MessageResponseProps {
  /** Markdown 内容 */
  children: string
  className?: string
  /** 基础目录路径，用于解析相对文件路径（如 Agent 会话工作目录） */
  basePath?: string
  /** 额外的基础目录候选（如附加目录），点击 chip 时由主进程依次解析 */
  basePaths?: string[]
  /** 额外的 remark 插件（追加到内置 remarkGfm + remarkMath 之后） */
  remarkPlugins?: RemarkPluginFn[]
  /** 是否仍在流式输出；为 true 时按块增量渲染，尾块保持稳定 key */
  isStreaming?: boolean
}

/** 稳定引用的插件数组，避免 react-markdown 每帧重建插件管线 */
const REMARK_PLUGINS = [remarkGfm, remarkMath, remarkGuardInlineMath, remarkHeadingIds, remarkHtmlBreaks]
const REHYPE_PLUGINS = [rehypeKatex]

/** 消息是否仍在流式输出：供 Markdown 自定义组件避免在流式期间做重计算 */
const MarkdownStreamingContext = React.createContext(false)

/** 允许 mention:// 和本地绝对路径通过 URL 清洗 */
function mentionUrlTransform(url: string): string {
  if (url.startsWith('mention://') || isAbsoluteFilePath(safeDecode(url))) return url
  return defaultUrlTransform(url)
}

// ===== Memo'd Markdown 子组件（稳定引用，避免 react-markdown 每帧重建组件映射） =====

/** mention:// URL 匹配 */
const MENTION_URL_RE = /^mention:\/\/(file|skill|mcp|session|todo|calendar_event|quote)\/(.+)$/

/** 外部链接 / mention chip 渲染器 */
const MarkdownLink = React.memo(function MarkdownLink({
  node: _node,
  href,
  children: linkChildren,
  ...linkProps
}: React.AnchorHTMLAttributes<HTMLAnchorElement> & { node?: unknown }): React.ReactElement {
  void _node
  const agentBrowserLink = useAgentBrowserLink()
  const pathResolutionContext = React.useContext(BasePathsContext)
  const contextBasePaths = pathResolutionContext?.basePaths
  // mention:// 协议 → 渲染为 MentionChip
  if (href) {
    const mentionMatch = MENTION_URL_RE.exec(href)
    if (mentionMatch) {
      return <MentionChip type={mentionMatch[1] as MentionType} value={mentionMatch[2] ?? ''} />
    }

    const filePath = safeDecode(href)
    if (isLocalFileReference(filePath)) {
      return (
        <ResolvableFilePathChip
          filePath={filePath}
          basePaths={contextBasePaths}
          sessionId={pathResolutionContext?.sessionId}
          fallback={<span>{linkChildren}</span>}
        />
      )
    }
  }

  return (
    <a
      {...linkProps}
      href={href}
      onClick={(e) => {
        e.preventDefault()
        if (!href) return
        if (href.startsWith('#')) {
          // 页内锚点：限定在当前消息内查找，避免多条消息同名标题串位。
          let id = href.slice(1)
          try {
            id = decodeURIComponent(id)
          } catch {
            // 保留原始片段
          }
          const container = e.currentTarget.closest('.message-item')
          const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id
          const target = container?.querySelector(`#${escaped}`)
            ?? e.currentTarget.ownerDocument.getElementById(id)
          target?.scrollIntoView({ behavior: 'smooth', block: 'start' })
          return
        }
        if (/^https?:\/\//i.test(href)) {
          if (agentBrowserLink) agentBrowserLink.openLink(href)
          else void window.electronAPI.openExternal(href)
          return
        }
        if (/^(?:mailto|tel):/i.test(href)) {
          void window.electronAPI.openExternal(href)
        }
      }}
      title={href}
    >
      {linkChildren}
    </a>
  )
})

/**
 * 将 Agent Markdown 中的本地图片路径转换为经主进程授权的 proma-file URL。
 *
 * 浏览器无法直接加载 `~`、绝对本地路径或 Agent cwd 下的相对路径；必须先通过
 * file:resolve-path 解析，避免把本地路径暴露给 renderer，也保留会话授权边界。
 */
const MarkdownImage = React.memo(function MarkdownImage({
  node: _node,
  src,
  alt = '',
  ...imageProps
}: React.ImgHTMLAttributes<HTMLImageElement> & { node?: unknown }): React.ReactElement | null {
  void _node
  const pathResolutionContext = React.useContext(BasePathsContext)
  const contextBasePaths = pathResolutionContext?.basePaths
  const [resolvedSrc, setResolvedSrc] = React.useState<string | null>(null)
  const [failed, setFailed] = React.useState(false)
  const decodedSrc = src ? safeDecode(src) : ''
  const isLocalSource = isLocalFileReference(decodedSrc)

  React.useEffect(() => {
    if (!isLocalSource) {
      setResolvedSrc(null)
      setFailed(false)
      return
    }

    let cancelled = false
    setResolvedSrc(null)
    setFailed(false)
    void window.electronAPI.resolveFilePath(decodedSrc, {
      sessionId: pathResolutionContext?.sessionId,
      candidateBasePaths: contextBasePaths?.length ? contextBasePaths : undefined,
    }).then((result) => {
      if (cancelled) return
      if (!result) {
        setFailed(true)
        return
      }
      setResolvedSrc(result.url)
    }).catch(() => {
      if (!cancelled) setFailed(true)
    })

    return () => { cancelled = true }
  }, [contextBasePaths, decodedSrc, isLocalSource, pathResolutionContext?.sessionId])

  if (!src) return null
  if (!isLocalSource) return <img src={src} alt={alt} {...imageProps} />
  if (!resolvedSrc) {
    return (
      <span className="inline-flex max-w-full rounded bg-muted px-2 py-1 text-xs text-muted-foreground" role="img" aria-label={alt || decodedSrc}>
        {failed ? `图片无法读取：${alt || decodedSrc}` : '正在加载图片…'}
      </span>
    )
  }
  return <img src={resolvedSrc} alt={alt} {...imageProps} onError={() => { setResolvedSrc(null); setFailed(true) }} />
})

/** 递归提取纯文本（children 可能是字符串数组） */
function extractText(node: React.ReactNode): string {
  if (typeof node === 'string') return node
  if (typeof node === 'number') return String(node)
  if (!node) return ''
  if (Array.isArray(node)) return node.map(extractText).join('')
  if (React.isValidElement(node)) {
    return extractText((node.props as { children?: React.ReactNode }).children)
  }
  return ''
}

/** 代码块 / Mermaid 渲染器 */
const MarkdownPre = React.memo(function MarkdownPre({
  children: preChildren,
}: { children?: React.ReactNode }): React.ReactElement {
  const isStreaming = React.useContext(MarkdownStreamingContext)
  // react-markdown v10 把 <code> 替换成自定义组件后，type 不再是字符串 'code'，
  // 但 pre 的 code child 要么是原生 'code'（v9 及之前），要么是自定义函数/对象组件（v10+）。
  // 通过 type 形态过滤掉意外混入的其他原生 HTML 元素（如 span/div），降低未来 react-markdown
  // 行为变化导致静默误识别的风险
  const codeChild = React.Children.toArray(preChildren).find(
    (child): child is React.ReactElement => {
      if (!React.isValidElement(child)) return false
      const t = (child as React.ReactElement).type
      return t === 'code' || typeof t === 'function' || typeof t === 'object'
    }
  ) as React.ReactElement | undefined
  const codeProps = codeChild?.props as { className?: string; children?: React.ReactNode } | undefined
  const className = codeProps?.className ?? ''
  const hasExplicitLang = /\blanguage-\S+/.test(className)
  const rawCodeForDetection = !codeChild || hasExplicitLang || isStreaming
    ? ''
    : extractText(codeProps?.children).replace(/\n$/, '')

  // 未标注语言的代码块：highlight.js 自动检测开销较大且结果会随文本增长变化。
  // 流式期间先不做检测（避免每帧重算与标题/配色跳变），围栏定型后再补上。
  const detectedLanguage = React.useMemo(() => {
    if (!rawCodeForDetection) return 'text'
    return detectLanguage(rawCodeForDetection)
  }, [rawCodeForDetection])

  if (codeChild) {
    // 先用共享 mermaid 识别（覆盖 language-mermaid/mmd 以及未标语言但内容像 Mermaid 的情况）
    if (shouldInspectMermaidCodeBlock(className)) {
      // normalize Windows/legacy-Mac line endings before feeding to Mermaid parser
      const mermaidCode = extractText(codeProps?.children).replace(/\r\n?/g, '\n').replace(/\n$/, '')
      if (shouldRenderMermaidCodeBlock(className, mermaidCode)) {
        return <MermaidBlock code={mermaidCode} onCopy={copyTextToClipboard} />
      }
    }

    if (!hasExplicitLang && detectedLanguage !== 'text') {
      const patchedCode = React.cloneElement(codeChild, {
        className: `${className} language-${detectedLanguage}`.trim(),
      } as Partial<React.HTMLAttributes<HTMLElement>>)
      return <CodeBlock onCopy={copyTextToClipboard}>{patchedCode}</CodeBlock>
    }
  }

  return <CodeBlock onCopy={copyTextToClipboard}>{preChildren}</CodeBlock>
})

/** Markdown 表格：外包横向滚动容器，避免宽表被消息列的 overflow-hidden 裁切 */
const MarkdownTable = React.memo(function MarkdownTable({
  node: _node,
  children,
  ...tableProps
}: React.TableHTMLAttributes<HTMLTableElement> & { node?: unknown }): React.ReactElement {
  void _node
  return (
    <div className="max-w-full overflow-x-auto">
      <table {...tableProps}>{children}</table>
    </div>
  )
})

/** 行内代码 / 文件路径渲染器 */
const MarkdownInlineCode = React.memo(function MarkdownInlineCode({
  node: _node,
  children: codeChildren,
  className: codeClassName,
  basePath,
  basePaths,
  ...codeProps
}: React.HTMLAttributes<HTMLElement> & { basePath?: string; basePaths?: string[]; node?: unknown }): React.ReactElement {
  void _node
  // 兜底：从 context 读附加 basePaths（避免穿透 SDKMessageRenderer / ContentBlock 等中间层）
  const pathResolutionContext = React.useContext(BasePathsContext)
  const ctxBasePaths = pathResolutionContext?.basePaths
  // 本轮「文件名 → 绝对路径」映射：命中时把内联裸文件名补全为绝对路径
  const turnFileMap = React.useContext(TurnFileMapContext)
  if (codeClassName) {
    return <code className={codeClassName} {...codeProps}>{codeChildren}</code>
  }

  const text = typeof codeChildren === 'string' ? codeChildren : ''
  const fallbackCode = (
    <code
      className="rounded bg-foreground/10 px-[0.35em] py-[0.15em] text-[0.875em] font-mono font-medium"
      {...codeProps}
    >
      {codeChildren}
    </code>
  )

  if (text) {
    // 合并 basePath（主 cwd）+ basePaths（props 或 context 提供的附加目录）作为候选
    const merged: string[] = []
    if (basePath) merged.push(basePath)
    const allExtra = basePaths || ctxBasePaths
    if (allExtra) {
      for (const p of allExtra) {
        if (p && !merged.includes(p)) merged.push(p)
      }
    }
    if (isAbsoluteFilePath(text)) {
      return (
        <ResolvableFilePathChip
          filePath={text.trim()}
          basePaths={merged.length > 0 ? merged : undefined}
          sessionId={pathResolutionContext?.sessionId}
          fallback={fallbackCode}
        />
      )
    }
    if (merged.length > 0 && isRelativeFilePath(text)) {
      // 命中本轮实际触及文件的映射时，用绝对路径替换裸文件名（保留行号后缀），
      // 使内联引用与 footer chip 走同一条可靠解析；未命中则维持原样降级。
      const trimmed = text.trim()
      if (turnFileMap && turnFileMap.size > 0) {
        const lineColMatch = trimmed.match(/^(.+?)(:\d+(?::\d+)?)$/)
        const hasLineCol = !!lineColMatch && !lineColMatch[1]!.endsWith(':')
        const pathPart = hasLineCol ? lineColMatch![1]! : trimmed
        const suffix = hasLineCol ? lineColMatch![2]! : ''
        const baseName = pathPart.split(/[\\/]/).pop() || pathPart
        const abs = turnFileMap.get(baseName)
        if (abs) {
          // 本轮实际成功读写过的文件具有工具调用证据，直接渲染 Chip，避免正文完成后再闪烁升级。
          return <FilePathChip filePath={abs + suffix} basePaths={merged} sessionId={pathResolutionContext?.sessionId} />
        }
      }
      return (
        <ResolvableFilePathChip
          filePath={trimmed}
          basePaths={merged}
          sessionId={pathResolutionContext?.sessionId}
          fallback={fallbackCode}
        />
      )
    }
  }

  return fallbackCode
})

/** 使用 react-markdown 渲染 assistant 消息内容，代码块使用 Shiki 语法高亮 */
export const MessageResponse = React.memo(
  function MessageResponse({ children, className, basePath, basePaths, remarkPlugins, isStreaming }: MessageResponseProps): React.ReactElement {
    // 合并内置 + 外部 remark 插件（保持引用稳定）
    const mergedRemarkPlugins = React.useMemo(
      () => remarkPlugins ? [...REMARK_PLUGINS, ...remarkPlugins] : REMARK_PLUGINS,
      [remarkPlugins]
    )

    // 稳定引用的 components 对象，避免 react-markdown 每帧重建组件映射
    const components = React.useMemo(() => ({
      a: MarkdownLink,
      img: MarkdownImage,
      pre: MarkdownPre,
      table: MarkdownTable,
      code: (props: React.HTMLAttributes<HTMLElement>) => (
        <MarkdownInlineCode {...props} basePath={basePath} basePaths={basePaths} />
      ),
    }), [basePath, basePaths])

    const renderedMarkdown = React.useMemo(() => (
      remarkPlugins?.includes(remarkMentions)
        ? normalizeNamedReferenceDelimiters(children)
        : children
    ).replace(/<!--PROMA_AUTOMATION:[\s\S]*?-->/g, ''), [children, remarkPlugins])

    return (
      <div
        className={cn(
          'prose dark:prose-invert max-w-none text-[length:var(--md-preview-font-size,15px)]',
          'prose-p:my-1.5 prose-p:leading-[1.68] prose-li:leading-[1.68] prose-pre:my-0',
          'prose-headings:my-2.5 prose-headings:font-semibold prose-hr:my-3.5 prose-hr:border-border/50',
          'prose-blockquote:border-l-primary/35 prose-blockquote:text-muted-foreground',
          '[&_.code-block-wrapper+.code-block-wrapper]:mt-4',
          '[&>*:first-child]:mt-0 [&>*:last-child]:mb-0',
          className
        )}
      >
        <MarkdownStreamingContext.Provider value={isStreaming === true}>
          <MessageMarkdown
            source={renderedMarkdown}
            remarkPlugins={mergedRemarkPlugins}
            rehypePlugins={REHYPE_PLUGINS}
            urlTransform={mentionUrlTransform}
            components={components}
            isStreaming={isStreaming}
          />
        </MarkdownStreamingContext.Provider>
      </div>
    )
  },
  (prevProps, nextProps) =>
    prevProps.children === nextProps.children &&
    prevProps.basePath === nextProps.basePath &&
    prevProps.basePaths === nextProps.basePaths &&
    prevProps.remarkPlugins === nextProps.remarkPlugins &&
    prevProps.isStreaming === nextProps.isStreaming
)

// ===== UserMessageContent 可折叠用户消息 =====

/** 折叠行数阈值 */
const COLLAPSE_LINE_THRESHOLD = 4

/** 用户消息专用 remark 插件（mention chip + 保留换行） */
const USER_REMARK_PLUGINS: RemarkPluginFn[] = [remarkMentions, remarkPreserveBreaks]

interface UserMessageContentProps extends HTMLAttributes<HTMLDivElement> {
  children: string
  onAgentHistoryQuoteClick?: (quote: QuotedSelection) => void
}

/**
 * 用户消息内容组件
 * - 超过 4 行时默认折叠
 * - 点击展开/收起，底部使用低对比度文字提示
 */
export const UserMessageContent = React.memo(
  function UserMessageContent({ children, onAgentHistoryQuoteClick, className, ...props }: UserMessageContentProps): React.ReactElement {
    const [isExpanded, setIsExpanded] = React.useState(false)
    const [shouldCollapse, setShouldCollapse] = React.useState(false)
    const contentRef = React.useRef<HTMLDivElement>(null)

    // 观察内部自然高度而非带 max-height 的外壳，避免折叠动画触发测量反馈。
    // 名称异步更新与容器宽度变化都可能改变换行；不需要订阅全局名称 Context。
    React.useEffect(() => {
      const element = contentRef.current
      const content = element?.firstElementChild
      if (!element || !content) return

      const measure = (): void => {
        const lineHeight = parseFloat(getComputedStyle(element).lineHeight)
        const maxHeight = lineHeight * COLLAPSE_LINE_THRESHOLD
        setShouldCollapse(element.scrollHeight > maxHeight + 10)
      }
      measure()
      const observer = new ResizeObserver(measure)
      observer.observe(content)
      return () => observer.disconnect()
    }, [children])

    const toggleExpand = React.useCallback(() => {
      setIsExpanded((prev) => !prev)
    }, [])

    return (
      <div className={cn('relative inline-block max-w-full rounded-2xl rounded-tr-md border border-primary/12 bg-primary/[0.08] dark:bg-primary/[0.13] px-3.5 py-2.5', className)} {...props}>
        <div
          ref={contentRef}
          className={cn(
            'overflow-hidden transition-[max-height] duration-200',
            '[&>*:first-child]:mt-0 [&>*:last-child]:mb-0',
            shouldCollapse && !isExpanded && 'max-h-[6.5em] mask-fade-bottom'
          )}
        >
          <AgentHistoryQuoteClickContext.Provider value={onAgentHistoryQuoteClick}>
            <MessageResponse className="prose-p:my-0.5 prose-headings:my-1.5" remarkPlugins={USER_REMARK_PLUGINS}>{children}</MessageResponse>
          </AgentHistoryQuoteClickContext.Provider>
        </div>
        {shouldCollapse && (
          <button
            type="button"
            onClick={toggleExpand}
            className={cn(
              'mt-2 flex items-center gap-1 text-xs text-foreground/35 transition-colors',
              'hover:text-foreground/55'
            )}
          >
            {isExpanded ? (
              <>
                <ChevronUp className="size-3" />
                <span>收起</span>
              </>
            ) : (
              <>
                <ChevronDown className="size-3" />
                <span>展开全部</span>
              </>
            )}
          </button>
        )}
      </div>
    )
  },
  (prevProps, nextProps) =>
    prevProps.children === nextProps.children
      && prevProps.onAgentHistoryQuoteClick === nextProps.onAgentHistoryQuoteClick
)
