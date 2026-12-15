/**
 * ContentBlock — 单个 SDKAssistantMessage 内容块渲染
 *
 * 支持三种内容块类型：
 * - text: 通过 MessageResponse 渲染 Markdown
 * - tool_use: 语义化短语行（如 "读取 foo.ts 第 10-60 行"），展开显示结构化结果
 * - thinking: 默认折叠，左上角 "Thinking" 标签 + 虚线边框内容区
 */

import * as React from 'react'
import { useAtomValue } from 'jotai'
import {
  ChevronRight,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  XCircle,
  Loader2,
  Brain,
  MessageSquareText,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { MessageResponse } from '@/components/ai-elements/message'
import { getToolIcon, extractFilePath } from './tool-utils'
import { getToolPhrase, getToolResultSummary, shouldShowToolKindLabel } from './tool-phrase'
import { ToolResultRenderer } from './tool-result-renderers'
import { ToolRunningInvocationPanel } from './tool-result-renderers/running-invocation'
import { agentToolLiveOutputAtomFamily } from '@/atoms/agent-atoms'
import { readBashFullOutputError, shouldShowShellFullOutputError } from './tool-result-renderers/bash-full-output'
import { PreviewOpenButton } from './tool-result-renderers/preview-open-button'
import { formatDuration } from './AgentMessages'
import { useSmoothStream } from '@proma/ui'
import type {
  SDKContentBlock,
  SDKMessage,
  SDKTextBlock,
  SDKToolUseBlock,
  SDKThinkingBlock,
  SDKUserMessage,
  SDKToolResultBlock,
  SDKSystemMessage,
} from '@proma/shared'

// ===== O(1) 工具结果与子代理元数据索引 =====

export interface ToolResultData {
  result?: string
  isError?: boolean
  /** 输出截断且完整输出未能落盘时的原因；仅当该消息只携带一个 tool_result 时才归属于它 */
  fullOutputError?: string
}

export interface SubAgentMeta {
  durationMs: number
  totalTokens: number
  toolUses: number
}

export interface ToolLookupMaps {
  toolResults: ReadonlyMap<string, ToolResultData>
  subAgentMetas: ReadonlyMap<string, SubAgentMeta>
}

const EMPTY_MESSAGES: SDKMessage[] = []

function extractToolResultText(content: SDKToolResultBlock['content']): string | undefined {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return (content as Array<{ type: string; text?: string }>)
      .filter((c) => c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('\n')
  }
  return undefined
}

interface MessageToolLookupContribution {
  /** 本条消息携带的 tool_result（保留原始顺序，由应用阶段执行 first-wins 去重） */
  toolResults: Array<{ toolUseId: string; data: ToolResultData }>
  /** 本条消息携带的 task_notification（同一 tool_use_id 由应用阶段执行 first-wins 去重） */
  notifications: Array<{ toolUseId: string; meta?: SubAgentMeta }>
}

/** 单条消息的派生结果只算一次；消息对象不变时复用同一份 ToolResultData/SubAgentMeta 对象。 */
const messageToolLookupContributions = new WeakMap<object, MessageToolLookupContribution>()

function buildMessageToolLookupContribution(msg: SDKMessage): MessageToolLookupContribution {
  const contribution: MessageToolLookupContribution = { toolResults: [], notifications: [] }

  if (msg.type === 'user') {
    const userMsg = msg as SDKUserMessage
    const contentBlocks = userMsg.message?.content
    if (!Array.isArray(contentBlocks)) return contribution

    const toolResultBlocks = contentBlocks.filter((block) => block.type === 'tool_result')
    // 一条消息里带多个 tool_result 时，tool_use_result 无法确定属于哪一个，宁可不猜。
    const fullOutputError = toolResultBlocks.length === 1
      ? readBashFullOutputError(userMsg.tool_use_result)
      : undefined
    for (const block of toolResultBlocks) {
      const resultBlock = block as SDKToolResultBlock
      if (!resultBlock.tool_use_id) continue
      contribution.toolResults.push({
        toolUseId: resultBlock.tool_use_id,
        data: {
          result: extractToolResultText(resultBlock.content),
          isError: resultBlock.is_error,
          fullOutputError,
        },
      })
    }
    return contribution
  }

  if (msg.type === 'system') {
    const sysMsg = msg as SDKSystemMessage
    if (sysMsg.subtype !== 'task_notification' || !sysMsg.tool_use_id) return contribution
    const usage = sysMsg.usage
    contribution.notifications.push({
      toolUseId: sysMsg.tool_use_id,
      meta: usage
        ? {
            durationMs: usage.duration_ms ?? 0,
            totalTokens: usage.total_tokens ?? 0,
            toolUses: usage.tool_uses ?? 0,
          }
        : undefined,
    })
  }
  return contribution
}

function getMessageToolLookupContribution(msg: SDKMessage): MessageToolLookupContribution {
  const cached = messageToolLookupContributions.get(msg as unknown as object)
  if (cached) return cached
  const contribution = buildMessageToolLookupContribution(msg)
  messageToolLookupContributions.set(msg as unknown as object, contribution)
  return contribution
}

/** 一次性扫描消息列表构建 O(1) 工具结果与子代理统计索引，避免每个 ToolUseBlock O(N) 重扫。 */
export function buildToolLookupMaps(allMessages: SDKMessage[]): ToolLookupMaps {
  const toolResults = new Map<string, ToolResultData>()
  const subAgentMetas = new Map<string, SubAgentMeta>()
  const seenSubAgentNotifications = new Set<string>()

  for (const msg of allMessages) {
    const contribution = getMessageToolLookupContribution(msg)
    for (const entry of contribution.toolResults) {
      if (toolResults.has(entry.toolUseId)) continue
      toolResults.set(entry.toolUseId, entry.data)
    }
    for (const notification of contribution.notifications) {
      if (seenSubAgentNotifications.has(notification.toolUseId)) continue
      seenSubAgentNotifications.add(notification.toolUseId)
      if (!notification.meta) continue
      subAgentMetas.set(notification.toolUseId, notification.meta)
    }
  }

  return { toolResults, subAgentMetas }
}

interface AppliedToolLookupContribution {
  toolUseIds: string[]
  notificationIds: string[]
}

interface ToolLookupChainEntry {
  contribution: MessageToolLookupContribution
  applied: AppliedToolLookupContribution
}

interface ToolLookupMapsCacheState {
  messages: SDKMessage[] | null
  entries: ToolLookupChainEntry[]
  toolResults: Map<string, ToolResultData>
  subAgentMetas: Map<string, SubAgentMeta>
  seenNotificationIds: Set<string>
  result: ToolLookupMaps
}

export interface ToolLookupMapsCache {
  /** 按消息列表公共前缀增量更新索引；派生结果未变化时返回同一个 ToolLookupMaps 引用。 */
  update: (allMessages: SDKMessage[]) => ToolLookupMaps
}

/**
 * 增量工具查找索引：流式 delta 每帧只改动尾部一条消息，公共前缀的消息不作任何处理；
 * 未变化消息的 ToolResultData 对象引用保持稳定，让 ToolUseBlock memo 不会因每帧重建 Map 而全部失效。
 */
export function createToolLookupMapsCache(): ToolLookupMapsCache {
  const state: ToolLookupMapsCacheState = {
    messages: null,
    entries: [],
    toolResults: new Map(),
    subAgentMetas: new Map(),
    seenNotificationIds: new Set(),
    result: { toolResults: new Map(), subAgentMetas: new Map() },
  }

  return {
    update(allMessages: SDKMessage[]): ToolLookupMaps {
      const previous = state.messages ?? []
      const prefixLimit = Math.min(previous.length, allMessages.length, state.entries.length)
      let commonPrefix = 0
      while (commonPrefix < prefixLimit && previous[commonPrefix] === allMessages[commonPrefix]) {
        commonPrefix += 1
      }
      if (state.messages !== null && commonPrefix === previous.length && commonPrefix === allMessages.length) {
        return state.result
      }

      let changed = false
      for (let index = state.entries.length - 1; index >= commonPrefix; index--) {
        const applied = state.entries[index]!.applied
        for (const toolUseId of applied.toolUseIds) {
          if (state.toolResults.delete(toolUseId)) changed = true
        }
        for (const toolUseId of applied.notificationIds) {
          if (state.subAgentMetas.delete(toolUseId)) changed = true
          if (state.seenNotificationIds.delete(toolUseId)) changed = true
        }
      }
      state.entries.length = commonPrefix

      for (let index = commonPrefix; index < allMessages.length; index++) {
        const contribution = getMessageToolLookupContribution(allMessages[index]!)
        const applied: AppliedToolLookupContribution = { toolUseIds: [], notificationIds: [] }
        for (const entry of contribution.toolResults) {
          if (state.toolResults.has(entry.toolUseId)) continue
          state.toolResults.set(entry.toolUseId, entry.data)
          applied.toolUseIds.push(entry.toolUseId)
          changed = true
        }
        for (const notification of contribution.notifications) {
          if (state.seenNotificationIds.has(notification.toolUseId)) continue
          state.seenNotificationIds.add(notification.toolUseId)
          applied.notificationIds.push(notification.toolUseId)
          changed = true
          if (notification.meta) state.subAgentMetas.set(notification.toolUseId, notification.meta)
        }
        state.entries.push({ contribution, applied })
      }

      state.messages = allMessages
      if (changed) {
        // 包装对象换新引用以通知 Context 消费者；内部 Map 持续复用，只有新增/回退的条目会影响结果。
        state.result = { toolResults: state.toolResults, subAgentMetas: state.subAgentMetas }
      }
      return state.result
    },
  }
}

const ToolLookupContext = React.createContext<ToolLookupMaps | null>(null)

export function ToolLookupProvider({
  value,
  children,
}: {
  value: ToolLookupMaps
  children: React.ReactNode
}): React.ReactElement {
  return <ToolLookupContext.Provider value={value}>{children}</ToolLookupContext.Provider>
}

/** 独立测试或无 Provider 时的 O(N) 兜底查找 */
function findToolResultLinear(toolUseId: string, allMessages: SDKMessage[]): ToolResultData | null {
  for (const msg of allMessages) {
    if (msg.type !== 'user') continue
    const userMsg = msg as SDKUserMessage
    const contentBlocks = userMsg.message?.content
    if (!Array.isArray(contentBlocks)) continue

    const toolResultBlocks = contentBlocks.filter((block) => block.type === 'tool_result')
    for (const block of toolResultBlocks) {
      const resultBlock = block as SDKToolResultBlock
      if (resultBlock.tool_use_id === toolUseId) {
        const fullOutputError = toolResultBlocks.length === 1
          ? readBashFullOutputError(userMsg.tool_use_result)
          : undefined
        return {
          result: extractToolResultText(resultBlock.content),
          isError: resultBlock.is_error,
          fullOutputError,
        }
      }
    }
  }
  return null
}

/** 独立测试或无 Provider 时的 O(N) 兜底查找 */
function findSubAgentMetaLinear(toolUseId: string, allMessages: SDKMessage[]): SubAgentMeta | null {
  for (const msg of allMessages) {
    if (msg.type !== 'system') continue
    const sysMsg = msg as SDKSystemMessage
    if (sysMsg.subtype !== 'task_notification') continue
    if (sysMsg.tool_use_id !== toolUseId) continue
    const usage = sysMsg.usage
    if (!usage) return null
    return {
      durationMs: usage.duration_ms ?? 0,
      totalTokens: usage.total_tokens ?? 0,
      toolUses: usage.tool_uses ?? 0,
    }
  }
  return null
}

// ===== SubAgent 结果文本解析 =====

interface ParsedAgentResult {
  /** 清理后的输出文本（去除元数据） */
  text: string
  /** 从 <usage> 标签解析的用量数据（作为 task_notification 的备用） */
  usage?: SubAgentMeta
}

/** 从 Agent tool_result 文本中分离内容与元数据（agentId 行 + <usage> 标签） */
function parseAgentResultText(raw: string): ParsedAgentResult {
  let text = raw

  // 提取 <usage> 标签中的用量数据
  let usage: SubAgentMeta | undefined
  const usageMatch = text.match(/<usage>([\s\S]*?)<\/usage>/)
  if (usageMatch) {
    const body = usageMatch[1]!
    const totalTokens = Number(body.match(/total_tokens:\s*(\d+)/)?.[1]) || 0
    const toolUses = Number(body.match(/tool_uses:\s*(\d+)/)?.[1]) || 0
    const durationMs = Number(body.match(/duration_ms:\s*(\d+)/)?.[1]) || 0
    if (totalTokens > 0 || toolUses > 0 || durationMs > 0) {
      usage = { durationMs, totalTokens, toolUses }
    }
    text = text.replace(/<usage>[\s\S]*?<\/usage>/, '')
  }

  // 移除 agentId 行
  text = text.replace(/agentId:.*\n?/g, '')

  // 移除 <output> 标签包裹
  text = text.replace(/<\/?output>/g, '')

  return { text: text.trim(), usage }
}

// ===== SubAgent 完成信息尾部 =====

function SubAgentFooter({
  meta,
  resultText,
}: {
  meta: SubAgentMeta | null
  resultText?: string
}): React.ReactElement | null {
  // 解析结果文本，分离内容与元数据
  const parsed = React.useMemo(
    () => resultText ? parseAgentResultText(resultText) : null,
    [resultText],
  )

  // 优先使用 task_notification 的用量数据，备用从 result 文本中解析
  const effectiveMeta = meta ?? parsed?.usage ?? null
  const cleanText = parsed?.text || ''

  // 没有任何信息时不渲染
  if (!effectiveMeta && !cleanText) return null

  return (
    <div className="mt-2 pt-2 border-t border-border/20 space-y-1.5">
      {/* 最终输出文本（Markdown 渲染） */}
      {cleanText && (
        <div className="text-muted-foreground/70">
          <MessageResponse>{cleanText}</MessageResponse>
        </div>
      )}

      {/* 用量统计行（最底部） */}
      {effectiveMeta && (
        <div className="flex items-center gap-3 text-[12px] text-muted-foreground/60 tabular-nums">
          {effectiveMeta.durationMs > 0 && (
            <span>{formatDuration(effectiveMeta.durationMs)}</span>
          )}
          {effectiveMeta.totalTokens > 0 && (
            <span>{effectiveMeta.totalTokens.toLocaleString()} tokens</span>
          )}
          {effectiveMeta.toolUses > 0 && (
            <span>{effectiveMeta.toolUses} 次工具调用</span>
          )}
        </div>
      )}
    </div>
  )
}

// ===== ContentBlock Props =====

interface ContentBlockProps {
  /** 内容块数据 */
  block: SDKContentBlock
  /** 所有消息（用于查找工具结果） */
  allMessages: SDKMessage[]
  /** 相对路径解析基准（文件链接用） */
  basePath?: string
  /** 多个可解析相对路径的基准目录 */
  basePaths?: string[]
  /** 是否启用入场动画 */
  animate?: boolean
  /** 在父级中的索引（用于动画延迟） */
  index?: number
  /** 当 turn 中已有主要内容（text）时，非主要块（tool/thinking）颜色变淡 */
  dimmed?: boolean
  /** 子代理的内容块（Agent/Task 工具调用的嵌套子块） */
  childBlocks?: SDKContentBlock[]
  /** 是否正在流式输出中（仅流式中的未完成工具调用才显示 spinner） */
  isStreaming?: boolean
}

// ===== 提示词折叠行 =====

function PromptRow({ prompt, dimmed = false }: { prompt: string; dimmed?: boolean }): React.ReactElement {
  const [expanded, setExpanded] = React.useState(false)
  const preview = prompt.length > 60 ? prompt.slice(0, 60) + '…' : prompt

  return (
    <div>
      <button
        type="button"
        className="flex items-center gap-2 py-0.5 text-left hover:opacity-70 transition-opacity group"
        onClick={() => setExpanded(!expanded)}
      >
        <MessageSquareText className={cn('size-3.5 shrink-0', dimmed ? 'text-muted-foreground/70' : 'text-muted-foreground')} />

        <span className={cn(
          'shrink-0 text-[14px]',
          dimmed ? 'text-muted-foreground/70' : 'text-muted-foreground',
        )}>提示词</span>

        <span className={cn(
          'truncate text-[14px]',
          dimmed ? 'text-muted-foreground/50' : 'text-muted-foreground/60',
        )}>
          {preview}
        </span>

        <ChevronRight
          className={cn(
            'shrink-0 size-3 text-muted-foreground/40 opacity-0 group-hover:opacity-100 transition-all duration-150',
            expanded && 'rotate-90 opacity-100',
          )}
        />
      </button>

      {expanded && (
        <div className="ml-5.5 mt-1 mb-2 pl-3 border-l-2 border-border/30 animate-in fade-in slide-in-from-top-1 duration-150">
          <p className="text-[13px] text-foreground/70 leading-relaxed whitespace-pre-wrap break-words">
            {prompt}
          </p>
        </div>
      )}
    </div>
  )
}

// ===== 工具短语 diff 着色 =====

// ===== 工具调用块 =====

interface ToolUseBlockProps {
  block: SDKToolUseBlock
  allMessages: SDKMessage[]
  toolResult: ToolResultData | null
  subAgentMeta: SubAgentMeta | null
  animate?: boolean
  index?: number
  dimmed?: boolean
  childBlocks?: SDKContentBlock[]
  basePath?: string
  /** 是否正在流式输出中 */
  isStreaming?: boolean
}

function areSDKContentBlockArraysEquivalent(
  previous: SDKContentBlock[] | undefined,
  next: SDKContentBlock[] | undefined,
): boolean {
  if (previous === next) return true
  if (!previous || !next) return false
  if (previous.length !== next.length) return false
  for (let index = 0; index < next.length; index++) {
    if (previous[index] !== next[index]) return false
  }
  return true
}

/**
 * 工具块只在意会影响展示的 props：
 * - subagent childBlocks 数组每次重渲染都会新建，逐项比较块引用，避免未变化的子代理块失效；
 * - allMessages 仅在没有 ToolLookupContext 的兜底查找中使用，有 Context 时工具结果通过 toolResult 稳定对象传递。
 */
function areToolUseBlockPropsEqual(previous: ToolUseBlockProps, next: ToolUseBlockProps): boolean {
  return previous.block === next.block
    && previous.toolResult === next.toolResult
    && previous.subAgentMeta === next.subAgentMeta
    && previous.animate === next.animate
    && previous.index === next.index
    && previous.dimmed === next.dimmed
    && previous.basePath === next.basePath
    && previous.isStreaming === next.isStreaming
    && areSDKContentBlockArraysEquivalent(previous.childBlocks, next.childBlocks)
}

const ToolUseBlock = React.memo(function ToolUseBlock({
  block,
  allMessages,
  toolResult,
  subAgentMeta,
  animate = false,
  index = 0,
  dimmed = false,
  childBlocks,
  basePath,
  isStreaming,
}: ToolUseBlockProps): React.ReactElement {
  const [expanded, setExpanded] = React.useState(false)
  const [resultFullyExpanded, setResultFullyExpanded] = React.useState(false)
  // 运行中的增量输出（按 tool_use_id 独立订阅，避免其他工具块跟着重渲染）
  const liveOutput = useAtomValue(agentToolLiveOutputAtomFamily(block.id))
  const resultText = toolResult?.result
  const isError = toolResult?.isError === true
  const shouldShowResult = !!resultText
  const showFullOutputError = (block.name === 'Bash' || block.name === 'PowerShell')
    && shouldShowShellFullOutputError(resultText, toolResult?.fullOutputError, expanded, resultFullyExpanded)
  const isAgentTool = block.name === 'Agent' || block.name === 'Task'
  const hasChildren = isAgentTool && childBlocks && childBlocks.length > 0

  // Agent/Task 子代理内容默认折叠
  const [childrenExpanded, setChildrenExpanded] = React.useState(false)

  const phrase = getToolPhrase(block.name, block.input)
  const ToolIcon = getToolIcon(block.name)
  const toolKindLabel = block.name.startsWith('mcp__') ? block.name.split('__').slice(1).join(' / ') : block.name
  const showToolKindLabel = shouldShowToolKindLabel(block.name, block.input, toolKindLabel, phrase.label)

  const isCompleted = toolResult !== null
  const resultSummary = getToolResultSummary(block.name, resultText, isError)

  // 运行中显示进行时短语，完成或非流式（已终止）显示完成态短语
  const displayLabel = (isCompleted || !isStreaming) ? phrase.label : phrase.loadingLabel
  const filePath = extractFilePath(block.input)
  const isPreviewable = (
    (block.name === 'Read' || block.name === 'Edit' || block.name === 'Write') &&
    isCompleted &&
    filePath
  )

  const delay = animate && index < 10 ? `${index * 30}ms` : '0ms'

  // Agent/Task: 提取 prompt 用于气泡展示
  const agentPrompt = isAgentTool
    ? (typeof block.input.prompt === 'string' ? block.input.prompt : undefined)
    : undefined

  // 子代理工具调用统计
  const childToolCount = childBlocks?.filter((b) => b.type === 'tool_use').length ?? 0

  // ===== Agent/Task 工具：特殊渲染 =====
  if (isAgentTool) {
    return (
      <div
        className={cn(
          animate && 'animate-in fade-in duration-150 fill-mode-both',
        )}
        style={animate ? { animationDelay: delay } : undefined}
      >
        <button
          type="button"
          className="group flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 -mx-1.5 py-1 text-left transition-[background-color,opacity] hover:bg-muted/40 hover:opacity-90"
          onClick={() => setChildrenExpanded(!childrenExpanded)}
        >
          <ChevronRight
            className={cn(
              'size-3 shrink-0 text-muted-foreground/45 transition-transform duration-150',
              childrenExpanded && 'rotate-90',
            )}
          />

          {/* 状态指示：仅流式中的未完成工具才显示 spinner */}
          {!isCompleted && isStreaming ? (
            <Loader2 className="size-3.5 shrink-0 animate-spin text-primary/60" />
          ) : isError ? (
            <XCircle className="size-3.5 shrink-0 text-destructive/70" />
          ) : null}

          <ToolIcon className="size-3.5 shrink-0 text-muted-foreground" />
          {showToolKindLabel && (
            <>
              <span className="min-w-0 truncate text-[14px] font-medium text-muted-foreground/65">{toolKindLabel}</span>
              <span className="shrink-0 text-muted-foreground/30">·</span>
            </>
          )}
          <span className="min-w-0 flex-1 truncate text-[14px] text-muted-foreground">{displayLabel}</span>
          {childToolCount > 0 && !childrenExpanded && (
            <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground/55">
              {childToolCount} 项工具
            </span>
          )}
        </button>

        {/* 展开内容 */}
        {childrenExpanded && (
          <div className={cn(
            'pl-5 mt-1.5 space-y-2 border-l-2 border-primary/20 ml-[5px]',
            animate && 'animate-in fade-in slide-in-from-top-1 duration-150',
          )}>
            {/* 提示词：可折叠行 */}
            {agentPrompt && <PromptRow prompt={agentPrompt} dimmed={dimmed} />}

            {/* 子代理工具调用 */}
            {hasChildren && childBlocks.map((childBlock, ci) => (
              <ContentBlock
                key={ci}
                block={childBlock}
                allMessages={allMessages}
                basePath={basePath}
                animate={animate}
                index={ci}
                dimmed
                isStreaming={isStreaming}
              />
            ))}

            {/* SubAgent 完成信息 */}
            {isCompleted && (
              <SubAgentFooter
                meta={subAgentMeta}
                resultText={toolResult?.result}
              />
            )}

            {/* 底部收起按钮 */}
            <button
              type="button"
              onClick={() => setChildrenExpanded(false)}
              className="flex items-center gap-1 text-xs text-foreground/40 hover:text-foreground/70 transition-colors"
            >
              <ChevronUp className="size-3" />
              <span>收起</span>
            </button>
          </div>
        )}
      </div>
    )
  }

  // ===== 普通工具：语义化短语 + 结构化结果 =====
  return (
    <div
      className={cn(
        animate && 'animate-in fade-in duration-150 fill-mode-both',
      )}
      style={animate ? { animationDelay: delay } : undefined}
    >
        <button
          type="button"
          className="group flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 -mx-1.5 py-1 text-left transition-[background-color,opacity] hover:bg-muted/40 hover:opacity-90"
          onClick={() => {
            setResultFullyExpanded(false)
            setExpanded(!expanded)
          }}
        >
          {!isCompleted && isStreaming ? (
            <Loader2 className="size-3.5 shrink-0 animate-spin text-primary/60" />
          ) : isError ? (
            <XCircle className="size-3.5 shrink-0 text-destructive/70" />
          ) : null}

          <ToolIcon className="size-3.5 shrink-0 text-muted-foreground" />
          {showToolKindLabel && (
            <>
              <span className="min-w-0 truncate text-[14px] font-medium text-muted-foreground/65">{toolKindLabel}</span>
              <span className="shrink-0 text-muted-foreground/30">·</span>
            </>
          )}
          <span className={cn(
            'min-w-0 flex-1 truncate text-[14px]',
            dimmed ? 'text-muted-foreground/70' : 'text-muted-foreground',
          )}>{displayLabel}</span>

          {resultSummary && (
            <span className={cn(
              'shrink-0 text-[11px] tabular-nums',
              isError ? 'text-destructive/70' : 'text-muted-foreground/55',
            )}>
              {resultSummary}
            </span>
          )}

          {phrase.diffStats && (isCompleted || !isStreaming) && (
            <span className="shrink-0 font-mono text-[12px] tabular-nums">
              {phrase.diffStats.additions > 0 && (
                <span className="text-emerald-600 dark:text-emerald-400">+{phrase.diffStats.additions}</span>
              )}
              {phrase.diffStats.additions > 0 && phrase.diffStats.deletions > 0 && ' '}
              {phrase.diffStats.deletions > 0 && (
                <span className="text-red-600 dark:text-red-400">-{phrase.diffStats.deletions}</span>
              )}
            </span>
          )}

          <ChevronRight
            className={cn(
              'size-3 shrink-0 text-muted-foreground/40 transition-transform duration-150',
              expanded && 'rotate-90',
            )}
          />

          {isPreviewable && (
            <PreviewOpenButton filePath={filePath} />
          )}
        </button>

      {showFullOutputError && (
        <div className="mt-1.5 flex items-start gap-1.5 text-[11px] leading-relaxed text-amber-700 dark:text-amber-300">
          <AlertTriangle className="mt-0.5 size-3 shrink-0" />
          <span className="min-w-0 break-words">
            输出已被截断，完整输出未能保存：{toolResult?.fullOutputError}
          </span>
        </div>
      )}

      {expanded && (
        <div className={cn(
          'ml-5.5 mt-1 mb-2 pl-3 border-l-2 border-border/30',
          animate && 'animate-in fade-in slide-in-from-top-1 duration-150',
        )}>
          {shouldShowResult && resultText ? (
            <ToolResultRenderer
              toolName={block.name}
              input={block.input}
              result={resultText}
              isError={isError}
              basePath={basePath}
              onExpandedChange={setResultFullyExpanded}
            />
          ) : (
            // 执行中或尚无结果：展示输入与实时输出，而不是空白面板
            <ToolRunningInvocationPanel
              toolName={block.name}
              input={block.input}
              partialOutput={liveOutput}
              basePath={basePath}
            />
          )}
        </div>
      )}
    </div>
  )
}, areToolUseBlockPropsEqual)

// ===== 思考块（默认折叠，Thinking 标签 + 虚线边框） =====

interface ThinkingBlockProps {
  block: SDKThinkingBlock
  dimmed?: boolean
  isStreaming?: boolean
}

/** 思考块折叠行数阈值 */
const THINKING_COLLAPSE_LINE_THRESHOLD = 4

/** 折叠时可见行数；其余行由 mask-fade-bottom 渐隐覆盖 */
const THINKING_COLLAPSE_VISIBLE_LINES = 3.5

/**
 * 读取正文真实行高：优先取 MessageResponse 内第一个文本块（p / li / 标题 / 表格等），
 * 缺失时回退容器自身 computed line-height。
 * 容器不再自带 prose 排版（统一由 MessageResponse 配置），直接读容器只会拿到继承值，
 * 会把折叠行数判错。
 */
function measureThinkingLineHeight(el: HTMLElement): number {
  const target = el.querySelector('p, li, h1, h2, h3, h4, h5, h6, td, pre, blockquote') ?? el
  const lineHeight = parseFloat(getComputedStyle(target).lineHeight)
  return Number.isFinite(lineHeight) && lineHeight > 0 ? lineHeight : 0
}

const ThinkingBlock = React.memo(function ThinkingBlock({ block, dimmed = false, isStreaming = false }: ThinkingBlockProps): React.ReactElement {
  const [isExpanded, setIsExpanded] = React.useState(false)
  const [shouldCollapse, setShouldCollapse] = React.useState(false)
  const [collapseLineHeight, setCollapseLineHeight] = React.useState(0)
  const contentRef = React.useRef<HTMLDivElement>(null)
  const { displayedContent } = useSmoothStream({
    content: block.thinking,
    isStreaming,
  })

  // 流式期间避免对每批思考文本同步读取 scrollHeight；这会强制布局且与 Markdown 重渲染叠加。
  // 输出完成后再测量，保留历史态的默认折叠行为。
  // 同时用 ResizeObserver 跟随内容尺寸与宽度变化（面板拖拽、窗口缩放）：重新换行也会改变是否需要折叠。
  React.useLayoutEffect(() => {
    const el = contentRef.current
    if (!el) return
    const measure = (): void => {
      const lineHeight = measureThinkingLineHeight(el)
      if (lineHeight > 0) {
        setCollapseLineHeight((prev) => (Math.abs(prev - lineHeight) > 0.5 ? lineHeight : prev))
      }
      if (isStreaming) return
      if (lineHeight > 0) {
        setShouldCollapse(el.scrollHeight > lineHeight * THINKING_COLLAPSE_LINE_THRESHOLD + 10)
      }
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el.firstElementChild ?? el)
    return () => observer.disconnect()
  }, [isStreaming])

  const toggleExpand = React.useCallback(() => {
    setIsExpanded((prev) => !prev)
  }, [])

  return (
    <div className="relative mb-3">
      <div className="flex items-center gap-1.5 mb-1.5">
        <Brain className={cn('size-3.5', dimmed ? 'text-muted-foreground/70' : 'text-muted-foreground')} />
        <span className={cn('text-[14px] uppercase tracking-wider', dimmed ? 'text-muted-foreground/70' : 'text-muted-foreground')}>
          Thinking
        </span>
      </div>
      <div
        className={cn(
          'relative rounded-lg border border-dashed px-3.5 py-2.5',
          dimmed ? 'border-border/45 bg-muted/25' : 'border-border/65 bg-muted/40 dark:bg-muted/30',
        )}
      >
        <div
          ref={contentRef}
          data-agent-history-selection-excluded={shouldCollapse && !isExpanded ? 'true' : undefined}
          className={cn(
            // 排版单轨：字号 / 行高 / prose 配置全部交给内层 MessageResponse；
            // 这里只把 --md-preview-font-size 局部压到 14px，保持思考块的小字号设计。
            'overflow-hidden transition-[max-height] duration-200 [--md-preview-font-size:14px]',
            shouldCollapse && !isExpanded && 'mask-fade-bottom',
          )}
          style={
            shouldCollapse && !isExpanded && collapseLineHeight > 0
              ? { maxHeight: collapseLineHeight * THINKING_COLLAPSE_VISIBLE_LINES }
              : undefined
          }
        >
          <MessageResponse
            className={cn(
              'font-normal prose-strong:font-normal [&_strong]:font-normal [&_b]:font-normal',
              // 颜色放在 MessageResponse 根上：utilities 层才能盖过 .prose 的 --tw-prose-body。
              dimmed ? 'text-muted-foreground' : 'text-foreground/90',
            )}
            isStreaming={isStreaming}
          >
            {displayedContent}
          </MessageResponse>
        </div>
        {shouldCollapse && (
          <button
            type="button"
            onClick={toggleExpand}
            className={cn(
              'mt-2 flex items-center gap-1 text-xs text-foreground/45 transition-colors',
              'hover:text-foreground/70'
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
                <span>展开思考</span>
              </>
            )}
          </button>
        )}
      </div>
    </div>
  )
})

const StreamingTextBlock = React.memo(function StreamingTextBlock({
  text,
  isStreaming,
  basePath,
  basePaths,
}: {
  text: string
  isStreaming?: boolean
  basePath?: string
  basePaths?: string[]
}): React.ReactElement {
  const { displayedContent } = useSmoothStream({
    content: text,
    isStreaming: isStreaming ?? false,
  })

  return <MessageResponse basePath={basePath} basePaths={basePaths} isStreaming={isStreaming}>{displayedContent}</MessageResponse>
})

// ===== ContentBlock 主组件 =====

interface ToolUseBlockWithLookupProps {
  block: SDKToolUseBlock
  allMessages: SDKMessage[]
  animate?: boolean
  index?: number
  dimmed?: boolean
  childBlocks?: SDKContentBlock[]
  basePath?: string
  isStreaming?: boolean
}

/**
 * 只有工具块订阅 ToolLookupContext：
 * 流式期间每次 tool_result 更新只需重算工具块的查找结果，文本/思考块不会跟着重渲染。
 */
function ToolUseBlockWithLookup({
  block,
  allMessages,
  animate,
  index,
  dimmed,
  childBlocks,
  basePath,
  isStreaming,
}: ToolUseBlockWithLookupProps): React.ReactElement {
  const lookup = React.useContext(ToolLookupContext)
  const isAgentTool = block.name === 'Agent' || block.name === 'Task'
  const toolResult = lookup
    ? (lookup.toolResults.get(block.id) ?? null)
    : findToolResultLinear(block.id, allMessages)
  const subAgentMeta = isAgentTool
    ? (lookup
      ? (lookup.subAgentMetas.get(block.id) ?? null)
      : findSubAgentMetaLinear(block.id, allMessages))
    : null
  return (
    <ToolUseBlock
      block={block}
      allMessages={isAgentTool ? allMessages : EMPTY_MESSAGES}
      toolResult={toolResult}
      subAgentMeta={subAgentMeta}
      animate={animate}
      index={index}
      dimmed={dimmed}
      childBlocks={childBlocks}
      basePath={basePath}
      isStreaming={isStreaming}
    />
  )
}

export function ContentBlock({ block, allMessages, basePath, basePaths, animate = false, index = 0, dimmed = false, childBlocks, isStreaming }: ContentBlockProps): React.ReactElement | null {
  // text 块 — 主要内容，不受 dimmed 影响
  if (block.type === 'text') {
    const textBlock = block as SDKTextBlock
    if (!textBlock.text) return null
    return (
      <StreamingTextBlock
        text={textBlock.text}
        isStreaming={isStreaming}
        basePath={basePath}
        basePaths={basePaths}
      />
    )
  }

  // tool_use 块：交给只订阅 ToolLookupContext 的工具块容器，优先 O(1) 命中，无 Provider 时退回线性查找
  if (block.type === 'tool_use') {
    return (
      <ToolUseBlockWithLookup
        block={block as SDKToolUseBlock}
        allMessages={allMessages}
        animate={animate}
        index={index}
        dimmed={dimmed}
        childBlocks={childBlocks}
        basePath={basePath}
        isStreaming={isStreaming}
      />
    )
  }

  // thinking 块
  if (block.type === 'thinking') {
    const thinkingBlock = block as SDKThinkingBlock
    if (!thinkingBlock.thinking) return null
    return <ThinkingBlock block={thinkingBlock} dimmed={dimmed} isStreaming={isStreaming} />
  }

  return null
}
