/**
 * SDKMessageRenderer — 渲染 SDKMessage 对象
 *
 * 支持 Turn 分组渲染：AssistantTurnRenderer（用于持久化消息，一个 turn 一个 header）
 *
 * 单条消息的逐条渲染组件（原 SDKMessageRenderer）已退役，实时流与历史统一走 MessageGroupRenderer。
 *
 * Turn 分组规则：
 * - 用户消息后到下一条用户消息之间的所有 assistant 消息组成一个 turn
 * - user(tool_result) 消息属于当前 turn（不中断分组）
 * - system 消息独立渲染
 */

import * as React from 'react'
import { Bot, AlertTriangle, FileText, FileImage, Download, Split, Undo2, RotateCw, RotateCcw, Plus, Minimize2, Wrench, Settings, Cpu, ExternalLink, Quote, Clock, FolderInput, FolderPlus, ListTodo } from 'lucide-react'
import { useAtomValue, useSetAtom, useStore } from 'jotai'
import { cn } from '@/lib/utils'
import { ImageLightbox, type LightboxImage } from '@/components/ui/image-lightbox'
import { ContentBlock } from './ContentBlock'
import { TurnFileChangesSummary, buildTurnFileNameMap } from './TurnFileChangesSummary'
import { TurnSkillUsageSummary } from './TurnSkillUsageSummary'
import { ProcessBlockGroup, buildAssistantTurnRenderItems, filterVisibleTopLevelBlocks } from './ProcessBlockGroup'
import { locateSpineCutEvents, SpineCutProcessRow } from './SpineCutNotice'
import { normalizeThinkTagsInContentBlocks } from './thinking-tag-parser'
// 会话转录的纯逻辑(Turn 分组 / 快照去重 / 预览)已下沉到 @proma/session-core 作为唯一真源。
// 这里 import 供本文件内部使用，并 re-export 以保持既有 `from './SDKMessageRenderer'` 导入方零改动。
import {
  extractUserText,
  extractMeta,
  findRetryAnchorUuid,
  stripScheduledRunMarker,
  type MessageGroup,
  type AssistantTurn,
} from '@proma/session-core'
export { getGroupPreview, extractUserText } from '@proma/session-core'
export type { MessageGroup, AssistantTurn } from '@proma/session-core'
import { DurationBadge } from './AgentMessages'
import { StewardWorkerMessageBubble } from './StewardWorkerMessageBubble'
import {
  Message,
  MessageHeader,
  MessageContent,
  MessageActions,
  MessageAction,
  MessageResponse,
  UserMessageContent,
  TurnFileMapProvider,
  useBasePathsSessionId,
} from '@/components/ai-elements/message'
import { UserAvatar } from '@/components/ui/user-avatar'
import { CopyButton } from '@/components/ui/copy-button'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { formatMessageTime } from '@/lib/format-message-time'
import { getModelLogo, resolveModelDisplayName, resolveModelProvider } from '@/lib/model-logo'
import { userProfileAtom } from '@/atoms/user-profile'
import { channelsAtom, modelSelectorOpenAtom } from '@/atoms/channel-atoms'
import { agentSessionPendingFilesAtom, agentSessionMetaAtomFamily, agentWorkspacesAtom, liveCompactShowEventsAtom } from '@/atoms/agent-atoms'
import { activeSessionIdAtom } from '@/atoms/tab-atoms'
import { automationsAtom, automationFormAtom, automationToDraft } from '@/atoms/automation-atoms'
import { openWorkspaceComponentAtom } from '@/atoms/agent-atoms'
import { environmentCheckDialogOpenAtom } from '@/atoms/environment'
import { settingsOpenAtom, settingsTabAtom } from '@/atoms/settings-tab'
import { useOpenPreview } from '@/components/diff/preview-opener'
import { getFileParentPath } from '@/lib/file-utils'
import { parseQuotedSelectionRefs, replaceAgentHistoryQuoteMentionsWithLabels } from '@/lib/quoted-selection'
import type { QuotedSelection } from '@/atoms/preview-atoms'
import type { ParsedQuotedSelectionRef } from '@/lib/quoted-selection'
import type {
  SDKMessage,
  SDKAssistantMessage,
  SDKUserMessage,
  SDKSystemMessage,
  SDKContentBlock,
  SDKResultMessage,
  AgentEventUsage,
  RecoveryAction,
  StewardWorkerMessagePayload,
} from '@proma/shared'
import type { AgentPendingFile } from '@proma/shared'
import {
  getSDKCompactStatus,
  inferContextWindow,
  THINKING_SIGNATURE_ERROR_CODE,
  THINKING_SIGNATURE_ERROR_TITLE,
  THINKING_SIGNATURE_ERROR_MESSAGE,
  isThinkingSignatureError,
} from '@proma/shared'

// ===== system 消息：上下文压缩分割线 =====

function CompactBoundaryDivider(): React.ReactElement {
  return (
    <div className="flex items-center gap-3 my-4 px-1">
      <div className="flex-1 h-px bg-border/40" />
      <span className="shrink-0 text-[11px] text-muted-foreground/60 px-2 py-0.5 rounded-full border border-border/30 bg-muted/20">
        上下文已压缩
      </span>
      <div className="flex-1 h-px bg-border/40" />
    </div>
  )
}

function formatSystemToolName(toolName: string): string {
  const parts = toolName.split('__')
  if (parts[0] === 'mcp' && parts.length >= 3) {
    return `${parts[1]} / ${parts.slice(2).join('__')}`
  }
  return toolName
}

function PermissionDeniedNotice({ message }: { message: SDKSystemMessage }): React.ReactElement {
  const toolName = typeof message.tool_name === 'string' ? formatSystemToolName(message.tool_name) : undefined
  const denialMessage = typeof message.message === 'string' ? message.message : undefined
  const reason = typeof message.decision_reason === 'string' ? message.decision_reason : undefined

  return (
    <div className="my-3 pl-[46px] pr-1">
      <div className="flex items-start gap-2.5 rounded-md border border-amber-500/20 bg-amber-500/5 px-3 py-2.5 text-xs text-foreground/80">
        <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-amber-500" />
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-foreground">权限检查已拒绝操作</span>
            {toolName && (
              <span className="rounded bg-background/60 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                {toolName}
              </span>
            )}
          </div>
          {denialMessage && (
            <p className="break-words text-muted-foreground">{denialMessage}</p>
          )}
          {reason && reason !== denialMessage && (
            <p className="break-words text-muted-foreground/70">{reason}</p>
          )}
        </div>
      </div>
    </div>
  )
}

// ===== system 消息：压缩历史状态 =====

function CompactStatusNotice({ message }: { message: SDKSystemMessage }): React.ReactElement | null {
  const compactStatus = getSDKCompactStatus(message)
  if (compactStatus === 'success') return <CompactBoundaryDivider />
  if (compactStatus === 'compacting') {
    return (
      <div className="flex items-center gap-3 my-4 px-1">
        <div className="flex-1 h-px bg-border/40" />
        <span className="shrink-0 text-[11px] text-muted-foreground/60 px-2 py-0.5 rounded-full border border-border/30 bg-muted/20">
          开始压缩上下文
        </span>
        <div className="flex-1 h-px bg-border/40" />
      </div>
    )
  }
  if (compactStatus === 'noop') {
    return (
      <div className="flex items-center gap-3 my-4 px-1">
        <div className="flex-1 h-px bg-border/40" />
        <span className="shrink-0 text-[11px] text-muted-foreground/60 px-2 py-0.5 rounded-full border border-border/30 bg-muted/20">
          {message.message ?? '当前上下文无需压缩'}
        </span>
        <div className="flex-1 h-px bg-border/40" />
      </div>
    )
  }
  if (compactStatus === 'failed') {
    const error = typeof message.compact_error === 'string' ? message.compact_error : undefined
    return (
      <div className="my-3 pl-[46px] pr-1">
        <div className="flex items-start gap-2.5 rounded-md border border-destructive/25 bg-destructive/5 px-3 py-2.5 text-xs text-foreground/80">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-destructive" />
          <div className="min-w-0 space-y-1">
            <div className="font-medium text-foreground">上下文压缩失败</div>
            {error && <p className="break-words text-muted-foreground">{error}</p>}
          </div>
        </div>
      </div>
    )
  }
  return null
}

// extractMeta / MessageMeta 已迁移至 @proma/session-core

/** 从 turn 消息列表中提取 result 消息的耗时和用量数据 */
function extractTurnUsage(turnMessages: SDKMessage[]): { durationMs?: number; usage?: AgentEventUsage } {
  for (const msg of turnMessages) {
    if (msg.type !== 'result') continue
    const resultMsg = msg as SDKResultMessage
    const raw = msg as Record<string, unknown>
    const durationMs = typeof raw._durationMs === 'number' ? raw._durationMs : undefined
    const u = resultMsg.usage
    if (!u) return { durationMs }
    // 多 entry 场景（Task 子 Agent 等）：取最大 contextWindow
    let contextWindow: number | undefined
    if (resultMsg.modelUsage) {
      for (const [modelId, info] of Object.entries(resultMsg.modelUsage)) {
        const fallbackModelId = resultMsg._channelModelId ?? modelId
        const fallbackWindow = inferContextWindow(fallbackModelId)
        const candidate = Math.max(info?.contextWindow ?? 0, fallbackWindow ?? 0) || undefined
        if (candidate && (contextWindow === undefined || candidate > contextWindow)) {
          contextWindow = candidate
        }
      }
    } else {
      contextWindow = inferContextWindow(resultMsg._channelModelId)
    }
    return {
      durationMs,
      usage: {
        inputTokens: u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
        outputTokens: u.output_tokens,
        cacheReadTokens: u.cache_read_input_tokens,
        cacheCreationTokens: u.cache_creation_input_tokens,
        costUsd: resultMsg.total_cost_usd,
        contextWindow,
      },
    }
  }
  return {}
}

// extractUserText 已迁移至 @proma/session-core

// isUserInputMessage 已迁移至 @proma/session-core

// ===== 助手头像 =====

export const AssistantLogo = React.memo(function AssistantLogo({ model }: { model?: string }): React.ReactElement {
  const channels = useAtomValue(channelsAtom)
  if (model) {
    return (
      <img
        src={getModelLogo(model, resolveModelProvider(model, channels))}
        alt={model}
        className="size-[35px] rounded-[25%] object-cover"
      />
    )
  }
  return (
    <div className="size-[35px] rounded-[25%] bg-primary/10 flex items-center justify-center">
      <Bot size={18} className="text-primary" />
    </div>
  )
})

// AssistantTurn / MessageGroup 类型已迁移至 @proma/session-core

// groupIntoTurns / mergeAdjacentSameModelTurns 已迁移至 @proma/session-core

interface AssistantTurnRendererProps {
  turn: AssistantTurn
  /** 所有消息（全局，供工具结果查找跨 turn 的结果） */
  allMessages: SDKMessage[]
  basePath?: string
  /** 分叉回调（传入最后一条 assistant 消息的 uuid） */
  onFork?: (upToMessageUuid: string) => void
  /** 回退回调（传入 assistant message uuid） */
  onRewind?: (assistantMessageUuid: string) => void
  /** 将本轮回复标记为 Todo */
  onCreateTodo?: (text: string) => void
  /** 错误重试回调（传入本轮开始前应删除的错误 UUID） */
  onRetry?: (errorUuid?: string) => void
  /** 在新会话中重试回调（仅当 turn 含错误消息时使用） */
  onRetryInNewSession?: () => void
  /** 压缩上下文回调（仅 prompt_too_long 错误使用） */
  onCompact?: () => void
  onRelinkProjectRoot?: () => void
  onRestoreProjectRoot?: () => void
  /** 是否正在流式输出中（隐藏操作栏） */
  isStreaming?: boolean
  /** 是否被用户中断 */
  stoppedByUser?: boolean
  /** 用户在前端选择的模型 ID（优先用于显示名称） */
  sessionModelId?: string
}

function AssistantTurnRenderer({ turn, allMessages, basePath, onFork, onRewind, onCreateTodo, onRetry, onRetryInNewSession, onCompact, onRelinkProjectRoot, onRestoreProjectRoot, isStreaming, stoppedByUser }: AssistantTurnRendererProps): React.ReactElement | null {
  const channels = useAtomValue(channelsAtom)
  // 收集并归类所有 assistant 消息的内容块：memoize 后保证流式同帧内引用稳定，
  // 让下游 spineCutEvents / renderItems 的 useMemo 真正命中缓存。
  interface EnrichedBlock {
    block: SDKContentBlock
    parentToolUseId?: string | null
    /** 该块来自第几条 assistant 消息，用于把切割事件定位到顶层块锚点 */
    assistantIndex: number
  }

  const {
    enrichedBlocks,
    hasError,
    errorContent,
    childBlocksMap,
    topLevelBlocks,
    topLevelBlockCountsByAssistant,
    hasTextContent,
  } = React.useMemo(() => {
    const collected: EnrichedBlock[] = []
    let foundError = false
    let foundErrorContent: SDKAssistantMessage | null = null

    for (const [assistantIndex, aMsg] of turn.assistantMessages.entries()) {
      const msgAny = aMsg as unknown as Record<string, unknown>
      // 区分两种错误消息：
      // 1. Orchestrator 造的纯错误消息（带 _errorCode）：content 里的 text 就是错误摘要，不当正文渲染
      // 2. Pi 混合消息（只带 error、无 _errorCode）：provider 已吐完正文后收尾报错，content 是真正的 assistant 正文
      const isPureErrorSummary = typeof msgAny._errorCode === 'string'
      if (aMsg.error) {
        foundError = true
        foundErrorContent = aMsg
        if (isPureErrorSummary) continue
      }
      const blocks = aMsg.message?.content
      if (Array.isArray(blocks)) {
        for (const block of blocks) {
          for (const normalizedBlock of normalizeThinkTagsInContentBlocks([block])) {
            collected.push({
              block: normalizedBlock,
              parentToolUseId: aMsg.parent_tool_use_id,
              assistantIndex,
            })
          }
        }
      }
    }

    const agentIds = new Set<string>()
    for (const eb of collected) {
      if (eb.block.type === 'tool_use') {
        const tu = eb.block as { name: string; id: string }
        if (tu.name === 'Agent' || tu.name === 'Task') {
          agentIds.add(tu.id)
        }
      }
    }

    const childMap = new Map<string, SDKContentBlock[]>()
    const topLevel: SDKContentBlock[] = []
    const topLevelCounts: number[] = []

    for (const eb of collected) {
      while (topLevelCounts.length <= eb.assistantIndex) {
        topLevelCounts.push(0)
      }
      if (eb.parentToolUseId && agentIds.has(eb.parentToolUseId)) {
        const children = childMap.get(eb.parentToolUseId) ?? []
        children.push(eb.block)
        childMap.set(eb.parentToolUseId, children)
      } else {
        topLevel.push(eb.block)
        topLevelCounts[eb.assistantIndex] = (topLevelCounts[eb.assistantIndex] ?? 0) + 1
      }
    }
    while (topLevelCounts.length < turn.assistantMessages.length) {
      topLevelCounts.push(0)
    }

    const hasText = topLevel.some(
      (b) => b.type === 'text' && 'text' in b && !!(b as { text: string }).text
    )

    return {
      enrichedBlocks: collected,
      hasError: foundError,
      errorContent: foundErrorContent,
      childBlocksMap: childMap,
      topLevelBlocks: topLevel,
      topLevelBlockCountsByAssistant: topLevelCounts,
      hasTextContent: hasText,
    }
  }, [turn.assistantMessages])

  // 从 turnMessages 中提取 result 消息的耗时和用量
  const { durationMs, usage } = React.useMemo(
    () => extractTurnUsage(turn.turnMessages),
    [turn.turnMessages],
  )

  // 只在用户点击停止时显示中断徽章。
  // aborted_streaming / aborted_tools 是流式追加消息时的软中断，语义是继续补充信息。
  const showStoppedBadge = !!stoppedByUser

  // 中断与失败的轮次保持过程展开，并在过程摘要上标注状态，便于回看停下前发生了什么。
  const turnStatusLabel = showStoppedBadge ? '已停止' : hasError ? '运行失败' : undefined

  // 「显示压缩事件」关闭时，从顶层块里排除 spine_recall（原文召回）工具行，与切割通知一并隐藏；
  // 在选段渲染前过滤，保证单独块与过程组聚合一致。
  const showEvents = useAtomValue(liveCompactShowEventsAtom)
  // 切割事件带锚点：渲染时插回它实际发生的工具行之间，而不是堆在过程流末尾。
  const spineCutEvents = React.useMemo(
    () => locateSpineCutEvents(turn.turnMessages, topLevelBlockCountsByAssistant, showEvents),
    [turn.turnMessages, topLevelBlockCountsByAssistant, showEvents],
  )
  const renderItems = React.useMemo(() => {
    return buildAssistantTurnRenderItems(filterVisibleTopLevelBlocks(topLevelBlocks, showEvents), {
      isStreaming,
      events: spineCutEvents,
    })
  }, [topLevelBlocks, showEvents, isStreaming, spineCutEvents])

  // 本轮「文件名 → 绝对路径」映射：与 footer chips 同源，供正文内联文件引用补全裸文件名
  const turnFileMap = React.useMemo(
    () => buildTurnFileNameMap(turn.turnMessages),
    [turn.turnMessages]
  )

  // 如果只有错误消息
  if (enrichedBlocks.length === 0 && hasError && errorContent) {
    return (
      <ErrorMessage
        message={errorContent}
        onRetry={onRetry}
        onRetryInNewSession={onRetryInNewSession}
        onCompact={onCompact}
        onRelinkProjectRoot={onRelinkProjectRoot}
        onRestoreProjectRoot={onRestoreProjectRoot}
      />
    )
  }

  // 如果没有任何内容（切割事件是唯一可见痕迹时仍需渲染过程行）
  if (enrichedBlocks.length === 0 && spineCutEvents.length === 0 && !hasError) return null

  const renderTopLevelBlock = (block: SDKContentBlock, i: number): React.ReactNode => {
    const isAgentTool = block.type === 'tool_use'
      && ((block as { name: string }).name === 'Agent' || (block as { name: string }).name === 'Task')
    const childBlocks = isAgentTool
      ? childBlocksMap.get((block as { id: string }).id)
      : undefined

    return (
      <ContentBlock
        key={i}
        block={block}
        allMessages={allMessages}
        basePath={basePath}
        animate={!!isStreaming}
        index={i}
        dimmed={hasTextContent && block.type !== 'text'}
        childBlocks={childBlocks}
        isStreaming={isStreaming}
      />
    )
  }

  const renderProcessGroupBlock = (block: SDKContentBlock, i: number): React.ReactNode => {
    return renderTopLevelBlock(block, i)
  }

  return (
    <Message from="assistant">
      <MessageHeader
        model={turn.model ? resolveModelDisplayName(turn.model, channels) : undefined}
        time={turn.createdAt ? formatMessageTime(turn.createdAt) : undefined}
        logo={<AssistantLogo model={turn.model} />}
      />
      <MessageContent>
        <TurnFileMapProvider map={turnFileMap}>
        <div className={cn('space-y-2')}>
          {renderItems.map((item, itemIndex) => {
            if (item.type === 'block') {
              return renderTopLevelBlock(item.item.block, item.item.index)
            }

            const groupBlocks = item.entries.flatMap((entry) => (entry.kind === 'block' ? [entry.item.block] : []))
            return (
              <ProcessBlockGroup
                key={item.groupKey}
                blocks={groupBlocks}
                events={item.events}
                isStreaming={isStreaming}
                renderChildren={() => item.entries.map((entry, entryIndex) => (
                  entry.kind === 'spine_cut'
                    ? (
                      <React.Fragment key={`spine-cut-${entry.event.blockIndex}-${entryIndex}`}>
                        <SpineCutProcessRow message={entry.event.message} />
                      </React.Fragment>
                    )
                    : (
                      <React.Fragment key={entry.item.index}>
                        {renderProcessGroupBlock(entry.item.block, entry.item.index)}
                      </React.Fragment>
                    )
                ))}
                isMessageTail={itemIndex === renderItems.length - 1}
                statusLabel={turnStatusLabel}
                isTurnTerminal={!isStreaming}
              />
            )
          })}
        </div>
        {/* 如果有错误但也有内容块，在末尾以 tail 形式挂错误横幅附错误提示 + 重试按钮，保留正文本身的 markdown 排版 */}
        {hasError && errorContent && topLevelBlocks.length > 0 && (
          <AssistantErrorTail
            message={errorContent}
            onRetry={onRetry}
            onRetryInNewSession={onRetryInNewSession}
            onCompact={onCompact}
            onRelinkProjectRoot={onRelinkProjectRoot}
            onRestoreProjectRoot={onRestoreProjectRoot}
          />
        )}
        </TurnFileMapProvider>
      </MessageContent>
      {/* 完成态汇总：Skill 使用记录与文件改动 chip */}
      {!isStreaming && (
        <>
          <TurnSkillUsageSummary
            inputMessage={turn.inputMessage}
            turnMessages={turn.turnMessages}
          />
          <TurnFileChangesSummary turnMessages={turn.turnMessages} basePath={basePath} />
        </>
      )}
      {/* 操作栏：流式输出完成后显示操作按钮 */}
      {!isStreaming && (() => {
        const textContent = topLevelBlocks
          .filter((b) => b.type === 'text' && 'text' in b)
          .map((b) => (b as { text: string }).text)
          .join('\n\n')
        // 仅取主线 assistant 消息的 uuid 作为 fork/rewind 截断点。
        // SDK forkSession 内部会过滤掉 sidechain（parent_tool_use_id 非空的子代理消息），
        // 若把子代理 uuid 传过去会触发 "Message <uuid> not found in session" 错误。
        const mainlineAssistants = turn.assistantMessages.filter((m) => !m.parent_tool_use_id)
        const lastUuid = mainlineAssistants.length > 0
          ? mainlineAssistants[mainlineAssistants.length - 1]?.uuid
          : undefined
        const hasActions = !!(textContent || (onFork && lastUuid) || (onRewind && lastUuid))
        const hasDuration = durationMs != null
        if (!hasDuration && !hasActions && !showStoppedBadge) return null
        return (
          <MessageActions className="pl-[46px] mt-0.5 min-h-[28px] justify-start">
            {hasDuration && <DurationBadge durationMs={durationMs!} usage={usage} />}
            {textContent && <CopyButton content={textContent} />}
            {textContent && onCreateTodo && (
              <MessageAction tooltip="标记为 Todo" onClick={() => onCreateTodo(textContent)}>
                <ListTodo className="size-3.5" />
              </MessageAction>
            )}
            {onFork && lastUuid && (
              <MessageAction tooltip="从此处探索（保留主线，结论可带回）" onClick={() => onFork(lastUuid)}>
                <Split className="size-3.5" />
              </MessageAction>
            )}
            {onRewind && lastUuid && (
              <MessageAction tooltip="回退到此处" onClick={() => onRewind(lastUuid)}>
                <Undo2 className="size-3.5" />
              </MessageAction>
            )}
            {turnStatusLabel && (
              <Badge variant="outline" className="text-xs text-muted-foreground/70 border-muted-foreground/30 shrink-0">
                {turnStatusLabel}
              </Badge>
            )}
          </MessageActions>
        )
      })()}
    </Message>
  )
}

// ===== 附件解析 =====

/** 解析的附件引用 */
interface AttachedFileRef {
  filename: string
  path: string
}

/**
 * 「从此处重新问」需要从源消息带出的附加信息。
 *
 * 分叉只截断到锚点，源 user 消息本身不在新会话里，因此附件与引用片段必须显式回填：
 * 附件按路径重新挂回待发送列表（内容在发送时读取），引用片段无法安全重建，只能提示用户。
 */
export interface RetryInBranchSource {
  /** 原消息的附件（已从 `<attached_files>` 文本块解析为路径） */
  attachedFiles: readonly AttachedFileRef[]
  /** 原消息是否带引用片段（引用正文无法带入分支） */
  hasQuotedSelection: boolean
}

/** 解析的引用文件 */
type QuotedFileRef = ParsedQuotedSelectionRef

/** 解析消息中的 <attached_files>、<quoted_file> 和 <quoted_context> 块，返回文件列表、引用列表和剩余文本 */
function parseAttachedFiles(
  content: string,
  options: { inlineAgentHistoryQuotes?: boolean } = {},
): { files: AttachedFileRef[]; quotes: QuotedFileRef[]; text: string } {
  const parsedQuotes = parseQuotedSelectionRefs(content, options)
  const quotes: QuotedFileRef[] = parsedQuotes.quotes

  const regex = /<attached_files>\n?([\s\S]*?)\n?<\/attached_files>\n*/
  const match = content.match(regex)
  if (!match) {
    return { files: [], quotes, text: parsedQuotes.text }
  }

  const files: AttachedFileRef[] = []
  const lines = match[1]!.split('\n')
  for (const line of lines) {
    const lineMatch = line.match(/^-\s+(.+?):\s+(.+)$/)
    if (lineMatch) {
      files.push({ filename: lineMatch[1]!.trim(), path: lineMatch[2]!.trim() })
    }
  }

  const text = parsedQuotes.text.replace(regex, '').trim()
  return { files, quotes, text }
}

/** 判断文件是否为图片类型 */
function isImageFile(filename: string): boolean {
  return /\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i.test(filename)
}

/** 图片附件缩略图，点击可预览大图 */
function AttachedImageThumb({ file, index, onOpen, onLoaded }: {
  file: AttachedFileRef
  /** 该图在同批图片中的索引 */
  index: number
  /** 点击缩略图打开大图预览（第 index 张） */
  onOpen: (index: number) => void
  /** 图片 src 加载完成上报父组件（供共享 lightbox 翻页使用） */
  onLoaded: (path: string, src: string) => void
}): React.ReactElement {
  const [imageSrc, setImageSrc] = React.useState<string | null>(null)

  React.useEffect(() => {
    const ext = file.filename.split('.').pop()?.toLowerCase() ?? 'png'
    const mimeMap: Record<string, string> = {
      png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
      gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp',
    }
    const mediaType = mimeMap[ext] ?? 'image/png'

    window.electronAPI
      .readAttachment(file.path)
      .then((base64) => {
        const src = `data:${mediaType};base64,${base64}`
        setImageSrc(src)
        onLoaded(file.path, src)
      })
      .catch((err) => console.error('[AttachedImageThumb] 读取附件失败:', err))
  }, [file.path, file.filename, onLoaded])

  const handleSave = React.useCallback((): void => {
    window.electronAPI.saveImageAs(file.path, file.filename)
  }, [file.path, file.filename])

  if (!imageSrc) {
    return <div className="w-[200px] max-w-full h-[140px] rounded-lg bg-muted/30 animate-pulse shrink-0" />
  }

  return (
    <div className="relative group inline-block min-w-0 max-w-[min(300px,100%)]">
      <img
        src={imageSrc}
        alt={file.filename}
        className="max-w-full max-h-[200px] rounded-lg object-contain cursor-pointer"
        onClick={() => onOpen(index)}
      />
      <button
        type="button"
        onClick={handleSave}
        className="absolute bottom-2 right-2 p-1.5 rounded-md bg-black/50 text-white opacity-0 group-hover:opacity-100 transition-opacity hover:bg-black/70"
        title="保存图片"
      >
        <Download className="size-4" />
      </button>
    </div>
  )
}

/** 文件附件芯片 */
function AttachedFileChip({ file }: { file: AttachedFileRef }): React.ReactElement {
  const isImg = isImageFile(file.filename)
  const Icon = isImg ? FileImage : FileText
  const activeSessionId = useAtomValue(activeSessionIdAtom)
  const openPreview = useOpenPreview()

  const handleOpenPreview = React.useCallback((): void => {
    if (!activeSessionId) return
    const parentPath = getFileParentPath(file.path)
    openPreview(activeSessionId, {
      filePath: file.path,
      previewOnly: true,
      readOnly: true,
      basePaths: parentPath ? [parentPath] : undefined,
    })
  }, [activeSessionId, file.path, openPreview])

  return (
    <button
      type="button"
      onClick={handleOpenPreview}
      disabled={!activeSessionId}
      className={cn(
        'inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md bg-muted/60 px-2.5 py-1 text-[12px] text-muted-foreground',
        'transition-colors hover:bg-muted hover:text-foreground disabled:cursor-default disabled:hover:bg-muted/60 disabled:hover:text-muted-foreground'
      )}
      title={file.path}
    >
      <Icon className="size-3.5 shrink-0" />
      <span className="truncate max-w-[200px]">{file.filename}</span>
    </button>
  )
}


/** 引用文件 Chip（显示在用户消息中，表示该消息引用了某个文件的选中内容） */
function QuoteChip({ quote }: { quote: QuotedFileRef }): React.ReactElement {
  const label = quote.label ?? quote.filename
  return (
    <div className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md bg-primary/8 border border-primary/20 px-2.5 py-1 text-[12px] text-muted-foreground">
      <Quote className="size-3.5 shrink-0 text-primary/60" />
      <span className="truncate max-w-[200px]">{label}</span>
    </div>
  )
}

// ===== 用户输入消息渲染 =====


const SCHEDULED_RUN_MARKER = '<!--PROMA_SCHEDULED_RUN-->'

// stripScheduledRunMarker 已迁移至 @proma/session-core（本文件从该包 import 使用）

function ScheduledRunBadge(): React.ReactElement {
  const activeSessionId = useAtomValue(activeSessionIdAtom)
  const automations = useAtomValue(automationsAtom)
  const setForm = useSetAtom(automationFormAtom)
  const openWorkspaceComponent = useSetAtom(openWorkspaceComponentAtom)

  const session = useAtomValue(agentSessionMetaAtomFamily(activeSessionId ?? ''))
  const automation = session?.sourceAutomationId && !session.sourceDelegationId
    ? automations.find((a) => a.id === session.sourceAutomationId)
    : undefined

  const handleClick = (): void => {
    if (!automation) return
    openWorkspaceComponent('automations')
    setForm({
      open: true,
      draft: automationToDraft(automation),
    })
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      className="inline-flex items-center gap-1 text-[10px] text-primary/70 hover:text-primary transition-colors"
      title="来自 Proma 定时任务，点击查看设置"
    >
      <Clock className="size-3" />
      <span>来自 Proma 定时任务</span>
    </button>
  )
}

interface UserInputMessageProps {
  message: SDKUserMessage
  onAgentHistoryQuoteClick?: (quote: QuotedSelection) => void
  /** 该消息之前最后一条主线 assistant 的 uuid；首条 user 消息没有锚点，为 undefined */
  retryAnchorUuid?: string
  /** 「回退到此处」：原地截断该用户消息及之后对话，并将原提问回填到输入框 */
  onRetryInBranch?: (anchorUuid: string | undefined, questionText: string, source: RetryInBranchSource) => void
}

function UserInputMessage({ message, onAgentHistoryQuoteClick, retryAnchorUuid, onRetryInBranch }: UserInputMessageProps): React.ReactElement {
  const userProfile = useAtomValue(userProfileAtom)
  const rawText = extractUserText(message) ?? ''
  const isScheduledRun = rawText.includes(SCHEDULED_RUN_MARKER)
  const { files: attachedFiles, quotes, text } = parseAttachedFiles(
    stripScheduledRunMarker(rawText),
    { inlineAgentHistoryQuotes: true },
  )
  const imageFiles = attachedFiles.filter((f) => isImageFile(f.filename))
  const contextSessionId = useBasePathsSessionId()
  const store = useStore()
  const setSessionPendingFiles = useSetAtom(agentSessionPendingFilesAtom)
  const nonImageFiles = attachedFiles.filter((f) => !isImageFile(f.filename))
  const meta = extractMeta(message as unknown as SDKMessage)

  const handleImageEditComplete = React.useCallback((editedDataUrl: string): void => {
    const base64 = editedDataUrl.split(',')[1]
    const targetSessionId = contextSessionId ?? store.get(activeSessionIdAtom)
    if (!base64 || !targetSessionId) return

    const id = `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const pending: AgentPendingFile = {
      id,
      filename: `edited_image_${Date.now()}.png`,
      mediaType: 'image/png',
      size: Math.round(base64.length * 0.75),
      previewUrl: editedDataUrl,
    }

    if (!window.__pendingAgentFileData) {
      window.__pendingAgentFileData = new Map()
    }
    window.__pendingAgentFileData.set(id, base64)

    setSessionPendingFiles((prev) => {
      const sessionFiles = prev.get(targetSessionId) ?? []
      const map = new Map(prev)
      map.set(targetSessionId, [...sessionFiles, pending])
      return map
    })
  }, [contextSessionId, setSessionPendingFiles, store])

  // 共享大图预览状态（多图可左右翻页）
  const [lightboxOpen, setLightboxOpen] = React.useState(false)
  const [lightboxIndex, setLightboxIndex] = React.useState(0)
  // 各图加载好的 src（key = file.path）——缩略图渲染时已加载，翻页复用不再触发 IO
  const [loadedSrcs, setLoadedSrcs] = React.useState<Record<string, string>>({})

  const handleImageLoaded = React.useCallback((path: string, src: string): void => {
    setLoadedSrcs((prev) => (prev[path] ? prev : { ...prev, [path]: src }))
  }, [])

  const openLightbox = React.useCallback((index: number): void => {
    setLightboxIndex(index)
    setLightboxOpen(true)
  }, [])

  // lightbox 图片列表（索引与 imageFiles 对齐，每张带自己的保存回调）
  const lightboxImages = React.useMemo<LightboxImage[]>(
    () => imageFiles.map((file) => ({
      src: loadedSrcs[file.path] ?? '',
      alt: file.filename,
      onSave: () => window.electronAPI.saveImageAs(file.path, file.filename),
      onEditComplete: handleImageEditComplete,
    })),
    [imageFiles, loadedSrcs, handleImageEditComplete]
  )

  return (
    <Message from="user">
      {/* user 靠右：头像贴右边缘，名称与时间排在头像左侧并右对齐 */}
      <div className="flex flex-row-reverse items-start gap-2.5 mb-2.5">
        <UserAvatar avatar={userProfile.avatar} size={35} />
        <div className="flex h-[35px] flex-col items-end justify-between text-right">
          <span className="text-sm font-semibold text-foreground/60 leading-none">{userProfile.userName}</span>
          {(meta.createdAt || isScheduledRun) && (
            <span className="flex items-center gap-2 leading-none">
              {meta.createdAt && (
                <span className="message-time text-[10px] text-foreground/[0.38]">{formatMessageTime(meta.createdAt)}</span>
              )}
              {isScheduledRun && (
                <ScheduledRunBadge />
              )}
            </span>
          )}
        </div>
      </div>
      <MessageContent>
        {/* 引用文件 Chip */}
        {quotes.filter((quote) => quote.sourceType !== 'agent-history').length > 0 && (
          <div className="flex flex-wrap gap-1.5 mb-2">
            {quotes
              .filter((quote) => quote.sourceType !== 'agent-history')
              .map((q, i) => (
                <QuoteChip key={`${q.path}:${i}`} quote={q} />
              ))}
          </div>
        )}
        {/* 图片缩略图 */}
        {imageFiles.length > 0 && (
          <div className="flex flex-wrap justify-end gap-2.5 mb-2">
            {imageFiles.map((file, index) => (
              <AttachedImageThumb
                key={file.path}
                file={file}
                index={index}
                onOpen={openLightbox}
                onLoaded={handleImageLoaded}
              />
            ))}
          </div>
        )}
        {/* 非图片文件芯片 */}
        {nonImageFiles.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mb-2">
            {nonImageFiles.map((file) => (
              <AttachedFileChip key={file.path} file={file} />
            ))}
          </div>
        )}
        {text && (
          <UserMessageContent onAgentHistoryQuoteClick={onAgentHistoryQuoteClick}>
            {text}
          </UserMessageContent>
        )}
      </MessageContent>
      {/* 共享大图预览 — 单图时无翻页，行为同以前 */}
      {imageFiles.length > 0 && (
        <ImageLightbox
          open={lightboxOpen}
          onOpenChange={setLightboxOpen}
          images={lightboxImages}
          index={lightboxIndex}
          onIndexChange={setLightboxIndex}
        />
      )}
      {text && (
        <MessageActions className="pr-[46px] mt-0.5">
          <CopyButton content={replaceAgentHistoryQuoteMentionsWithLabels(text)} />
          {onRetryInBranch && (
            <MessageAction
              tooltip="回退到此处"
              onClick={() => onRetryInBranch(retryAnchorUuid, text, {
                attachedFiles,
                hasQuotedSelection: quotes.length > 0,
              })}
            >
              <RotateCcw className="size-3.5" />
            </MessageAction>
          )}
        </MessageActions>
      )}
    </Message>
  )
}

// ===== 错误消息渲染 =====

function shouldOfferProjectRootRestore(projectRootStatus: string | undefined): boolean {
  return projectRootStatus === 'missing'
}

interface ErrorMessageProps {
  message: SDKAssistantMessage
  /** 重试回调（在当前会话内重试） */
  onRetry?: (errorUuid?: string) => void
  /** 在新会话中重试回调（创建新会话并引用当前会话继续） */
  onRetryInNewSession?: () => void
  /** 压缩上下文回调（仅 prompt_too_long 错误使用） */
  onCompact?: () => void
  onRelinkProjectRoot?: () => void
  onRestoreProjectRoot?: () => void
}

interface AssistantErrorTailProps {
  message: SDKAssistantMessage
  /** 重试回调（在当前会话内重试） */
  onRetry?: (errorUuid?: string) => void
  /** 在新会话中重试回调（创建新会话并引用当前会话继续） */
  onRetryInNewSession?: () => void
  /** 压缩上下文回调（仅 prompt_too_long 错误使用） */
  onCompact?: () => void
  onRelinkProjectRoot?: () => void
  onRestoreProjectRoot?: () => void
  /**
   * 以「独立错误消息」形式渲染：正文用红色 MessageResponse 展示（用于 ErrorMessage 主体）。
   *
   * 以 tail 形式（默认 false）渲染时：正文本身已在上层用普通 MessageResponse 展示，这里只输出
   * 错误标题 + 简短描述 + 诊断详情 + recovery 按钮，附一条分隔线。
   */
  standalone?: boolean
}

/**
 * 助手消息的错误尾部（诊断详情 + recovery 按钮 + 简短错误描述）。
 *
 * 抽出这个组件是为了让「Pi runtime 已经吐了正文，但收尾时上游报错」这种混合消息
 * 也能保留正文的 markdown 排版，同时把错误提示以尾部 banner 形式挂在最下面。
 *
 * standalone=true 时兼容旧 ErrorMessage 的行为：把 error.message / content 里的所有 text
 * 一并作为红色 MessageResponse 渲染出来，用于「没有正文，只有错误」的场景。
 */
function AssistantErrorTail({
  message,
  onRetry,
  onRetryInNewSession,
  onCompact,
  onRelinkProjectRoot,
  onRestoreProjectRoot,
  standalone = false,
}: AssistantErrorTailProps): React.ReactElement | null {
  const errorText = message.error?.message ?? '未知错误'

  const msgAny = message as unknown as Record<string, unknown>
  const errorTitle = typeof msgAny._errorTitle === 'string' ? msgAny._errorTitle : undefined
  const errorCode = typeof msgAny._errorCode === 'string' ? msgAny._errorCode : undefined
  const errorDetails = Array.isArray(msgAny._errorDetails)
    ? (msgAny._errorDetails as string[])
    : undefined
  const errorActions = Array.isArray(msgAny._errorActions)
    ? (msgAny._errorActions as RecoveryAction[])
    : undefined
  const isPromptTooLong = errorCode === 'prompt_too_long'
  const isLocalProjectRootUnavailable = errorCode === 'local_project_root_unavailable'
  const activeSessionId = useAtomValue(activeSessionIdAtom)
  const activeSessionMeta = useAtomValue(agentSessionMetaAtomFamily(activeSessionId ?? ''))
  const workspaces = useAtomValue(agentWorkspacesAtom)
  const activeWorkspaceId = activeSessionMeta?.workspaceId
  const projectRootStatus = workspaces.find((workspace) => workspace.id === activeWorkspaceId)?.projectRootStatus
  const canRestoreProjectRoot = shouldOfferProjectRootRestore(projectRootStatus)

  const setEnvDialogOpen = useSetAtom(environmentCheckDialogOpenAtom)
  const setSettingsOpen = useSetAtom(settingsOpenAtom)
  const setSettingsTab = useSetAtom(settingsTabAtom)
  const setModelSelectorOpen = useSetAtom(modelSelectorOpenAtom)
  const [detailsOpen, setDetailsOpen] = React.useState(false)

  // Error presentation always uses error.message. Assistant content is not error detail:
  // Pi may have generated it before a stream failure.
  const bodyText = errorText
  const isThinkingSignature = errorCode === THINKING_SIGNATURE_ERROR_CODE ||
    isThinkingSignatureError(bodyText, errorText)
  const displayTitle = errorTitle ?? (isThinkingSignature ? THINKING_SIGNATURE_ERROR_TITLE : undefined)
  const displayContentText = isThinkingSignature ? THINKING_SIGNATURE_ERROR_MESSAGE : bodyText
  const displayedErrorActions = (errorActions ?? []).filter((action) => {
    if (action.action === 'retry' && !onRetry) return false
    if (action.action === 'compact' && !onCompact) return false
    if (action.action === 'retry_in_new_session' && !onRetryInNewSession) return false
    return true
  })

  const handleRecoveryAction = (action: RecoveryAction) => {
    switch (action.action) {
      case 'open_environment_check':
        setEnvDialogOpen(true)
        break
      case 'open_channel_settings':
        setSettingsTab('channels')
        setSettingsOpen(true)
        break
      case 'settings':
        setSettingsOpen(true)
        break
      case 'select_model':
        setModelSelectorOpen(true)
        break
      case 'open_external':
        if (action.payload) {
          window.electronAPI.openExternal(action.payload)
        }
        break
      case 'retry':
        onRetry?.(typeof message.uuid === 'string' ? message.uuid : undefined)
        break
      case 'compact':
        onCompact?.()
        break
      case 'retry_in_new_session':
        onRetryInNewSession?.()
        break
      default:
        console.warn('[ErrorMessage] 未处理的 recovery action:', action)
    }
  }

  const iconForAction = (action: RecoveryAction['action']) => {
    switch (action) {
      case 'open_environment_check':
        return <Wrench className="size-3.5 mr-1.5" />
      case 'open_channel_settings':
      case 'settings':
        return <Settings className="size-3.5 mr-1.5" />
      case 'select_model':
        return <Cpu className="size-3.5 mr-1.5" />
      case 'open_external':
        return <ExternalLink className="size-3.5 mr-1.5" />
      case 'retry':
        return <RotateCw className="size-3.5 mr-1.5" />
      case 'compact':
        return <Minimize2 className="size-3.5 mr-1.5" />
      case 'retry_in_new_session':
        return <Plus className="size-3.5 mr-1.5" />
      default:
        return null
    }
  }

  const hasStructuredActions = displayedErrorActions.length > 0
  const hasLegacyActions = !!(onRetry || onRetryInNewSession || (isPromptTooLong && onCompact))
  const hasProjectRootActions = isLocalProjectRootUnavailable && !!(
    onRelinkProjectRoot || (canRestoreProjectRoot && onRestoreProjectRoot)
  )
  const hasActions = hasStructuredActions || hasLegacyActions || hasProjectRootActions

  // tail 模式：给出上边距 + 顶部细边分隔线，让它视觉上是「正文之后的一段警告」而不是「消息本身」
  const rootClass = standalone
    ? undefined
    : 'mt-3 pt-3 border-t border-destructive/20'

  return (
    <div className={rootClass}>
      {displayTitle && (
        <div className="text-sm font-medium text-destructive mb-1 flex items-center gap-1.5">
          {!standalone && <AlertTriangle size={14} className="shrink-0" />}
          {displayTitle}
        </div>
      )}
      {standalone ? (
        <div className="text-destructive">
          <MessageResponse>{displayContentText}</MessageResponse>
        </div>
      ) : (
        displayContentText && (
          <div className="text-sm text-destructive/90 whitespace-pre-wrap break-words">
            {displayContentText}
          </div>
        )
      )}
      {errorDetails && errorDetails.length > 0 && (
        <div className="mt-2 text-[11px] text-muted-foreground">
          <button
            type="button"
            onClick={() => setDetailsOpen((v) => !v)}
            className="underline-offset-2 hover:underline"
          >
            {detailsOpen ? '收起诊断详情' : '查看诊断详情'}
          </button>
          {detailsOpen && (
            <ul className="mt-1.5 space-y-0.5 list-disc list-inside">
              {errorDetails.map((d, i) => (
                <li key={i}>{d}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      {hasActions && (
        <div className="flex items-center flex-wrap gap-2 mt-3">
          {hasProjectRootActions && (
            <>
              {onRelinkProjectRoot && (
                <Button size="sm" onClick={onRelinkProjectRoot}>
                  <FolderInput className="size-3.5 mr-1.5" />
                  重新选择文件夹
                </Button>
              )}
              {canRestoreProjectRoot && onRestoreProjectRoot && (
                <Button size="sm" variant="outline" onClick={onRestoreProjectRoot}>
                  <FolderPlus className="size-3.5 mr-1.5" />
                  在原路径新建空文件夹
                </Button>
              )}
            </>
          )}
          {hasStructuredActions &&
            displayedErrorActions.map((a, i) => (
              <Button
                key={`${a.action}-${i}`}
                size="sm"
                variant={i === 0 ? 'default' : 'outline'}
                onClick={() => handleRecoveryAction(a)}
              >
                {iconForAction(a.action)}
                {a.label}
              </Button>
            ))}
          {!hasStructuredActions && isPromptTooLong && onCompact && (
            <Button size="sm" onClick={onCompact}>
              <Minimize2 className="size-3.5 mr-1.5" />
              压缩上下文
            </Button>
          )}
          {!hasStructuredActions && isThinkingSignature && onRetryInNewSession && (
            <Button
              size="sm"
              onClick={onRetryInNewSession}
              title="新建对话并引用当前会话继续"
            >
              <Plus className="size-3.5 mr-1.5" />
              在新对话继续
            </Button>
          )}
          {!hasStructuredActions && onRetry && (
            <Button size="sm" variant={isPromptTooLong || isThinkingSignature ? 'outline' : 'default'} onClick={() => onRetry(typeof message.uuid === 'string' ? message.uuid : undefined)}>
              <RotateCw className="size-3.5 mr-1.5" />
              重试
            </Button>
          )}
          {!hasStructuredActions && !isThinkingSignature && onRetryInNewSession && (
            <Button
              size="sm"
              variant="outline"
              onClick={onRetryInNewSession}
              title="如遇到未知错误，可点此按钮在新会话中尝试解决"
            >
              <Plus className="size-3.5 mr-1.5" />
              在新会话中重试
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

function ErrorMessage({ message, onRetry, onRetryInNewSession, onCompact, onRelinkProjectRoot, onRestoreProjectRoot }: ErrorMessageProps): React.ReactElement {
  const meta = extractMeta(message as unknown as SDKMessage)

  // Do not copy assistant content carried by an error record.
  const copyText = message.error?.message ?? 'Unknown error'

  return (
    <Message from="assistant">
      <MessageHeader
        model={undefined}
        time={meta.createdAt ? formatMessageTime(meta.createdAt) : undefined}
        logo={
          <div className="size-[35px] rounded-[25%] bg-destructive/10 flex items-center justify-center">
            <AlertTriangle size={18} className="text-destructive" />
          </div>
        }
      />
      <MessageContent>
        <AssistantErrorTail
          message={message}
          onRetry={onRetry}
          onRetryInNewSession={onRetryInNewSession}
          onCompact={onCompact}
          onRelinkProjectRoot={onRelinkProjectRoot}
          onRestoreProjectRoot={onRestoreProjectRoot}
          standalone
        />
      </MessageContent>
      <MessageActions className="pl-[46px] mt-0.5">
        <CopyButton content={copyText} />
      </MessageActions>
    </Message>
  )
}

// ===== MessageGroup 渲染器（统一入口，同时支持 turn 和单条消息） =====

interface MessageGroupRendererProps {
  group: MessageGroup
  allMessages: SDKMessage[]
  /** 仅跨 turn 工具元数据变化时更新历史 assistant；普通 live 数组新引用不触发重渲染。 */
  externalMetadataSignature?: string
  basePath?: string
  onFork?: (upToMessageUuid: string) => void
  onRewind?: (assistantMessageUuid: string) => void
  /** 已发送的 Agent 历史引用 chip 请求定位时的精确范围。 */
  onAgentHistoryQuoteClick?: (quote: QuotedSelection) => void
  /** 将 assistant 回复标记为 Todo */
  onCreateTodo?: (text: string) => void
  /** 错误重试回调（传入本轮开始前应删除的错误 UUID） */
  onRetry?: (errorUuid?: string) => void
  /** 在新会话中重试回调（仅当 turn 含错误消息时使用） */
  onRetryInNewSession?: () => void
  /** 从此处重新问：以该 user 消息之前的上下文新建分支会话（锚点为 undefined 时新建空会话）。 */
  onRetryInBranch?: (anchorUuid: string | undefined, questionText: string, source: RetryInBranchSource) => void
  /** 压缩上下文回调（仅 prompt_too_long 错误使用） */
  onCompact?: () => void
  onRelinkProjectRoot?: () => void
  onRestoreProjectRoot?: () => void
  /** 当前历史轮次；直接写入消息 DOM，避免划选时回扫整段历史。 */
  historyTurn?: number
  /** 是否正在流式输出中（隐藏操作栏） */
  isStreaming?: boolean
  /** 是否被用户中断 */
  stoppedByUser?: boolean
  /** 用户在前端选择的模型 ID（优先用于显示名称） */
  sessionModelId?: string
  /** 智能会话群聊中回复某条 Worker 消息对应的派出会话 */
  onReplyStewardWorker?: (worker: StewardWorkerMessagePayload) => void
}

/**
 * WeakMap 缓存：为没有 uuid 的消息生成稳定的 fallback ID
 * 使用 message 对象（而非 group 对象）作为 key，因为 group 在 useMemo 重算时会
 * 被重建为新对象，而 group.message 引用的底层 SDK message 对象是稳定的。
 */
const messageIdCache = new WeakMap<object, string>()
let fallbackIdCounter = 0

/**
 * 从 MessageGroup 中提取稳定的 ID，用于 data-message-id 和迷你地图
 */
export function getGroupId(group: MessageGroup): string {
  if (group.type === 'user') {
    if (group.message.uuid) return group.message.uuid
    const stableKey = (group.message as unknown as Record<string, unknown>)._promaStableKey
    if (typeof stableKey === 'string') return stableKey
    // 没有 uuid：使用基于 message 对象引用的缓存 ID（message 引用在重渲染间稳定）
    if (!messageIdCache.has(group.message)) {
      messageIdCache.set(group.message, `user-${++fallbackIdCounter}`)
    }
    return messageIdCache.get(group.message)!
  }
  if (group.type === 'system') {
    if (!messageIdCache.has(group.identityMessage)) {
      messageIdCache.set(group.identityMessage, `system-${group.identityMessage.subtype ?? 'unknown'}-${++fallbackIdCounter}`)
    }
    return messageIdCache.get(group.identityMessage)!
  }
  // assistant-turn：取首条 assistant 消息的 uuid
  const first = group.assistantMessages[0]
  if (first?.uuid) return first.uuid
  const stableKey = first ? (first as unknown as Record<string, unknown>)._promaStableKey : undefined
  if (typeof stableKey === 'string') return stableKey
  // 没有 uuid：使用基于首条 assistant message 对象引用的缓存 ID
  if (first) {
    if (!messageIdCache.has(first)) {
      messageIdCache.set(first, `turn-${++fallbackIdCounter}`)
    }
    return messageIdCache.get(first)!
  }
  // 极端情况：空 turn
  return `turn-empty-${++fallbackIdCounter}`
}

// getGroupPreview 已迁移至 @proma/session-core（本文件从该包 import 并 re-export）

export const MessageGroupRenderer = React.memo(function MessageGroupRenderer({ group, allMessages, basePath, onFork, onRewind, onAgentHistoryQuoteClick, onCreateTodo, onRetry, onRetryInNewSession, onRetryInBranch, onCompact, onRelinkProjectRoot, onRestoreProjectRoot, historyTurn, isStreaming, stoppedByUser, sessionModelId, onReplyStewardWorker }: MessageGroupRendererProps): React.ReactElement | null {
  const groupId = getGroupId(group)

  if (group.type === 'user') {
    // 「从此处重新问」的截断点是这条 user 消息之前最后一条主线 assistant。
    const retryAnchorUuid = findRetryAnchorUuid(allMessages, group.message)
    return (
      <div data-message-id={groupId} data-message-role="user" data-message-turn={historyTurn}>
        <UserInputMessage
          message={group.message}
          onAgentHistoryQuoteClick={onAgentHistoryQuoteClick}
          retryAnchorUuid={retryAnchorUuid}
          onRetryInBranch={onRetryInBranch}
        />
      </div>
    )
  }

  if (group.type === 'system') {
    const subtype = group.message.subtype
    // system 消息同样需要稳定 DOM 锚点，保留既有历史引用与精确回跳能力。
    const historySelectionAttributes = {
      'data-message-id': groupId,
      'data-message-role': 'system',
      'data-message-turn': historyTurn,
    }
    if (getSDKCompactStatus(group.message)) return <div {...historySelectionAttributes}><CompactStatusNotice message={group.message} /></div>
    if (subtype === 'permission_denied') return <div {...historySelectionAttributes}><PermissionDeniedNotice message={group.message} /></div>
    if (subtype === 'steward_worker_message') {
      return (
        <div {...historySelectionAttributes}>
          <StewardWorkerMessageBubble message={group.message} onReply={onReplyStewardWorker} />
        </div>
      )
    }
    // 正常路径下 Live Compact 切割事件随所属 assistant turn 渲染在工具行之间
    // （见 buildAssistantTurnRenderItems 的 events 参数）。只有跨轮补发、找不到所属 turn 的
    // 事件才会被 groupIntoTurns 独立成组，这里兜底一行，保证压缩痕迹不会静默消失。
    if (subtype === 'spine_cut') {
      return <div {...historySelectionAttributes} className="pl-[56px]"><SpineCutProcessRow message={group.message} /></div>
    }
    // 其余未知 system 消息不渲染
    return null
  }

  // assistant-turn
  return (
    <div
      data-message-id={groupId}
      data-message-role="assistant"
      data-message-turn={historyTurn}
      data-agent-live={isStreaming ? 'true' : undefined}
    >
      <AssistantTurnRenderer
        turn={group}
        allMessages={allMessages}
        basePath={basePath}
        onFork={onFork}
        onRewind={onRewind}
        onCreateTodo={onCreateTodo}
        onRetry={onRetry}
        onRetryInNewSession={onRetryInNewSession}
        onCompact={onCompact}
        onRelinkProjectRoot={onRelinkProjectRoot}
        onRestoreProjectRoot={onRestoreProjectRoot}
        isStreaming={isStreaming}
        stoppedByUser={stoppedByUser}
        sessionModelId={sessionModelId}
      />
    </div>
  )
}, (previous, next) => (
  previous.group === next.group
  && previous.basePath === next.basePath
  && previous.onFork === next.onFork
  && previous.onRewind === next.onRewind
  && previous.onAgentHistoryQuoteClick === next.onAgentHistoryQuoteClick
  && previous.onCreateTodo === next.onCreateTodo
  && previous.onRetry === next.onRetry
  && previous.onRetryInNewSession === next.onRetryInNewSession
  && previous.onRetryInBranch === next.onRetryInBranch
  && previous.onCompact === next.onCompact
  && previous.onRelinkProjectRoot === next.onRelinkProjectRoot
  && previous.onRestoreProjectRoot === next.onRestoreProjectRoot
  && previous.historyTurn === next.historyTurn
  && previous.isStreaming === next.isStreaming
  && previous.stoppedByUser === next.stoppedByUser
  && previous.sessionModelId === next.sessionModelId
  && previous.onReplyStewardWorker === next.onReplyStewardWorker
  && previous.externalMetadataSignature === next.externalMetadataSignature
))
