/**
 * AgentView — Agent 模式主视图容器
 *
 * 职责：
 * - 加载当前 Agent 会话消息
 * - 发送/停止/压缩 Agent 消息
 * - 附件上传处理
 * - AgentHeader 支持标题编辑 + 文件浏览器切换
 *
 * 注意：IPC 流式事件监听已提升到全局 useGlobalAgentListeners，
 * 本组件为纯展示 + 交互组件。
 *
 * 布局：AgentHeader | AgentMessages | AgentInput + 可选 FileBrowser 侧面板
 */

import * as React from 'react'
import { unstable_batchedUpdates } from 'react-dom'
import { useAtom, useAtomValue, useSetAtom, useStore } from 'jotai'
import { toast } from 'sonner'
import { CornerDownLeft, Square, Settings, X, Sparkles, ListTodo, Paperclip } from 'lucide-react'
import { AgentMessages, type AgentHistoryQuoteNavigationRequest } from './AgentMessages'
import { AgentHeader } from './AgentHeader'
import { AgentMessageQueue } from './AgentMessageQueue'
import { SkillMentionNamesProvider } from './SkillMentionNamesProvider'
import { ContextUsageBadge } from './ContextUsageBadge'
import { AskUserBanner } from './AskUserBanner'
import { CollaborationBoardBar } from './CollaborationBoardBar'
import { StewardRunningRelaysBar } from './StewardRunningRelaysBar'
import { ModelSelector } from '@/components/models/ModelSelector'
import {
  AdvancedModeToggle,
  EXECUTION_MODE_META,
  ExecutionModePanel,
  ModelThinkingFooter,
  ModelTriggerMetaPills,
  THINKING_LEVEL_LABELS,
} from '@/components/agent/AgentDelegationPanel'
import { ChannelPlanQuotaBadge } from '@/components/models/ChannelPlanQuotaBadge'
import { AttachmentPreviewItem } from '@/components/ai-elements/AttachmentPreviewItem'
import { QuotedSelectionChip } from '@/components/diff/QuotedSelectionChip'
import { RichTextInput, type RichTextInputHandle } from '@/components/ai-elements/rich-text-input'
import { SpeechButton } from '@/components/ai-elements/speech-button'
import { InputToolbarOverflow, type ToolbarItem } from '@/components/ai-elements/InputToolbarOverflow'
import { AgentPersonaPopover } from './AgentPersonaPopover'
import {
  inputToolbarButtonClass,
  inputToolbarDangerButtonClass,
  inputToolbarDisabledButtonClass,
  inputToolbarSendButtonClass,
} from '@/components/ai-elements/input-toolbar-styles'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { cn } from '@/lib/utils'
import { getActiveAccelerator, getAcceleratorDisplay } from '@/lib/shortcut-registry'
import { registerShortcut } from '@/lib/shortcut-registry'
import {
  clearStopGenerationTarget,
  getStopGenerationTarget,
  rememberStopGenerationTarget,
} from '@/lib/stop-generation-target'
import { previewFileMapAtom, previewPanelOpenMapAtom, quotedSelectionMapAtom } from '@/atoms/preview-atoms'
import type { QuotedSelection } from '@/atoms/preview-atoms'
import {
  agentStreamingStatesAtom,
  agentSessionStreamingStateAtomFamily,
  agentSessionInputStreamStateAtomFamily,
  agentChannelIdAtom,
  agentModelIdAtom,
  agentSessionChannelMapAtom,
  agentSessionModelMapAtom,
  currentAgentWorkspaceIdAtom,
  currentAgentSessionIdAtom,
  agentPendingPromptAtom,
  agentPendingFilesAtomFamily,
  agentSessionPendingFilesAtom,
  agentMessageQueueAtomFamily,
  agentWorkspacesAtom,
  agentStreamErrorsAtom,
  agentSessionDraftsAtom,
  agentSessionDraftSyncVersionsAtom,
  agentSessionDraftSyncVersionAtomFamily,
  agentSessionDraftAtomFamily,
  agentSessionDraftHtmlAtom,
  agentSessionDraftHtmlAtomFamily,
  agentPromptSuggestionsAtom,
  agentMessageRefreshVersionAtomFamily,
  agentSDKMessagesCacheAtom,
  setSessionMessagesCache,
  agentDiffRefreshVersionAtom,
  agentSessionsAtom,
  agentSessionMetaAtomFamily,
  agentAttachedDirectoriesMapAtom,
  agentAttachedFilesMapAtom,
  workspaceAttachedDirectoriesMapAtom,
  workspaceAttachedFilesMapAtom,
  agentLiveMessagesAtomFamily,
  agentThinkingAtom,
  liveCompactGlobalEnabledAtom,
  agentEffortAtom,
  stoppedByUserSessionsAtom,
  agentSessionPathMapAtom,
  allPendingAskUserRequestsAtom,
  agentDiffPanelTabAtom,
  agentSidePanelOpenAtomFamily,
  agentSideTemporaryAgentMapAtom,
  getExplorationSidePanelTab,
} from '@/atoms/agent-atoms'
import { getAgentMessagesState, setAgentMessagesState } from '@/atoms/agent-messages-revision'
import { applyAgentSdkMessagesResponse } from '@/lib/agent-sdk-messages-delta'
import { registerEmbeddedAgentStreamVisibility } from '@/lib/embedded-agent-stream-visibility'
import { settingsOpenAtom } from '@/atoms/settings-tab'
import { longTextPasteAsAttachmentEnabledAtom } from '@/atoms/ui-preferences'
import { channelsAtom, modelSelectorAdvancedOpenAtom, modelSelectorOpenAtom } from '@/atoms/channel-atoms'
import { todoPlanningGroupsAtom } from '@/atoms/planning-atoms'
import { useOpenSession } from '@/hooks/useOpenSession'
import { draftSessionIdsAtom } from '@/atoms/draft-session-atoms'
import { sendWithCmdEnterAtom } from '@/atoms/shortcut-atoms'
import { useOpenPreview } from '@/components/diff/preview-opener'
import type { AgentDeferredQueueMessageInput, AgentDelegationPolicy, AgentSdkMessagesResponse, AgentSendInput, AgentPendingFile, AgentThinkingLevel, FileDialogLargeFile, FileDialogResult, ModelOption, ReasoningCapability, SDKMessage, SDKUserMessage, StewardWorkerMessagePayload } from '@proma/shared'
import { inferContextWindow, inferReasoningTransport, isCodexFastModeSupportedModel, MAX_ATTACHMENT_SIZE, normalizeDelegationPolicy, normalizeReasoningCapabilityLevel, normalizeReasoningLevel, resolveAgentExecutionMode, resolveReasoningCapability, resolveReasoningProfile } from '@proma/shared'
import { fileToBase64, formatFileNames, getFileParentPath } from '@/lib/file-utils'
import { getFilePanelDragData, getMediaTypeFromFilename, INSERT_FILE_MENTION_EVENT, type FilePanelDragItem } from '@/lib/file-panel-drag'
import {
  canReferenceDraggedSession,
  clearSessionReferenceDragState,
  getActiveSessionReferenceDragId,
  getSessionReferenceDragData,
  INSERT_SESSION_REFERENCE_MENTION_EVENT,
  isSessionReferenceDrag,
  type InsertSessionReferenceMentionDetail,
} from '@/lib/session-reference-drag'
import { buildQuotedSelectionBlock, expandAgentHistoryQuoteMentions } from '@/lib/quoted-selection'
import { INSERT_AGENT_INPUT_QUOTE_EVENT, type InsertAgentInputQuoteDetail } from '@/lib/agent-input-quote'
import { createClipboardPendingFile, createClipboardTextDraft, makeUniqueAttachmentName } from '@/lib/clipboard-text-attachment'
import {
  buildQueuedMessageSendPayload,
  createAgentQueuedMessage,
  moveQueuedMessage,
  parseQueuedMessageMentions,
  queuedTextToParagraphHtml,
  removeQueuedMessage,
  restoreQueuedMessageToFront,
} from '@/lib/agent-message-queue'
import type { AgentQueuedAttachment, AgentQueuedMessage, QueueDropPlacement } from '@/lib/agent-message-queue'
import { resolveLiveCompactButtonState } from './live-compact-button'
import type { RetryInBranchSource } from './SDKMessageRenderer'

function buildRewindPrefillCarriedNote(carriedFileCount: number, hasQuotedSelection: boolean): string | undefined {
  const hasFiles = carriedFileCount > 0
  if (hasFiles && hasQuotedSelection) return '原提问和附件已回填到输入框，引用片段不会带入'
  if (hasFiles) return '原提问和附件已回填到输入框'
  if (hasQuotedSelection) return '原提问已回填到输入框，引用片段不会带入，需要时请重新选择'
  return '原提问已回填到输入框'
}

interface PendingRewindTarget {
  /** 截断锚点 assistant UUID；undefined 表示回退到首条用户消息之前（清空对话） */
  assistantMessageUuid?: string
  /** 来自用户消息的回退：回退成功后将原提问及附件回填到输入框 */
  prefill?: {
    questionText: string
    source: RetryInBranchSource
  }
}

/** 稳定的空 string 数组引用，避免无附件会话的 memo 链每次渲染失效。 */
const EMPTY_STRING_ARRAY: string[] = []
const LONG_TEXT_ATTACHMENT_THRESHOLD = 2000

function endOfToday(): number {
  const date = new Date()
  date.setHours(23, 59, 59, 999)
  return date.getTime()
}

interface OptimisticSDKUserMessage extends SDKUserMessage {
  _createdAt: number
}

interface PreparedAgentAttachment {
  referenceBlock: string
  attachments: AgentQueuedAttachment[]
  additionalDirectories: string[]
}

type AgentScopedRichTextInputProps = Omit<
  React.ComponentProps<typeof RichTextInput>,
  'value' | 'onChange' | 'draftScopeKey' | 'draftSyncVersion' | 'htmlValue' | 'onHtmlChange' | 'sessionId'
> & {
  sessionId: string
}

/**
 * 将高频草稿订阅限制在编辑器边界内。
 *
 * TipTap 停顿同步 Markdown/HTML 时只重渲染这个轻量包装器，避免 3000 行 AgentView
 * 连同消息历史和输入工具栏一起重新执行。外部清空/队列回填仍通过版本号强制覆盖编辑器。
 */
const AgentScopedRichTextInput = React.forwardRef<RichTextInputHandle, AgentScopedRichTextInputProps>(
  function AgentScopedRichTextInput({ sessionId, ...props }, ref): React.ReactElement {
    const value = useAtomValue(agentSessionDraftAtomFamily(sessionId))
    const htmlValue = useAtomValue(agentSessionDraftHtmlAtomFamily(sessionId))
    const draftSyncVersion = useAtomValue(agentSessionDraftSyncVersionAtomFamily(sessionId))
    const setDraftsMap = useSetAtom(agentSessionDraftsAtom)
    const setDraftHtmlMap = useSetAtom(agentSessionDraftHtmlAtom)

    const handleChange = React.useCallback((nextValue: string): void => {
      setDraftsMap((previous) => {
        const currentValue = previous.get(sessionId) ?? ''
        const normalizedValue = nextValue.trim() === '' ? '' : nextValue
        if (currentValue === normalizedValue) return previous
        const next = new Map(previous)
        if (normalizedValue === '') next.delete(sessionId)
        else next.set(sessionId, normalizedValue)
        return next
      })
    }, [sessionId, setDraftsMap])

    const handleHtmlChange = React.useCallback((nextHtml: string): void => {
      setDraftHtmlMap((previous) => {
        const normalizedHtml = !nextHtml || nextHtml === '<p></p>' ? '' : nextHtml
        const currentHtml = previous.get(sessionId) ?? ''
        if (currentHtml === normalizedHtml) return previous
        const next = new Map(previous)
        if (normalizedHtml === '') next.delete(sessionId)
        else next.set(sessionId, normalizedHtml)
        return next
      })
    }, [sessionId, setDraftHtmlMap])

    return (
      <RichTextInput
        {...props}
        ref={ref}
        value={value}
        onChange={handleChange}
        draftScopeKey={sessionId}
        draftSyncVersion={draftSyncVersion}
        htmlValue={htmlValue}
        onHtmlChange={handleHtmlChange}
        sessionId={sessionId}
      />
    )
  },
)

function createUserSDKMessage(text: string, uuid?: string, createdAt = Date.now()): SDKMessage {
  const message: OptimisticSDKUserMessage = {
    type: 'user',
    uuid,
    message: {
      content: [{ type: 'text', text }],
    },
    parent_tool_use_id: null,
    _createdAt: createdAt,
  }
  return message
}

function resolveRunContextWindow(
  modelId: string | undefined,
  previous: number | undefined,
): number | undefined {
  return inferContextWindow(modelId) ?? previous
}

interface SDKMessageRecord {
  type?: string
  uuid?: string
  parent_tool_use_id?: string | null
  isSynthetic?: boolean
  error?: unknown
  message?: {
    content?: unknown
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function getUserTextFromSDKMessage(message: SDKMessage): string | null {
  const sdkMessage = message as unknown as SDKMessageRecord
  if (sdkMessage.type !== 'user' || sdkMessage.parent_tool_use_id || sdkMessage.isSynthetic) {
    return null
  }

  const content = sdkMessage.message?.content
  if (!Array.isArray(content)) return null
  if (content.some((block) => isRecord(block) && block.type === 'tool_result')) return null

  const texts = content
    .filter((block) => isRecord(block) && block.type === 'text' && typeof block.text === 'string')
    .map((block) => (block as { text: string }).text)

  return texts.length > 0 ? texts.join('\n') : null
}

function removeRetriedErrorSDKMessage(messages: SDKMessage[], errorUuid: string | undefined): SDKMessage[] {
  if (!errorUuid) return messages
  const next = messages.filter((message) => {
    const record = message as unknown as SDKMessageRecord
    return !(record.type === 'assistant' && record.uuid === errorUuid && record.error !== undefined && record.error !== null)
  })
  return next.length === messages.length ? messages : next
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// ===== 思考强度档位常量 =====

const OPENAI_THINKING_LEVELS = ['off', 'low', 'medium', 'high', 'xhigh', 'max'] as const satisfies readonly AgentThinkingLevel[]
const OPENAI_STANDARD_THINKING_LEVELS = OPENAI_THINKING_LEVELS.slice(0, -1)

interface AgentViewProps {
  sessionId: string
  /** 右侧临时 Agent Tab：保留完整对话与输入能力，但不重复渲染全局会话标题栏。 */
  embedded?: boolean
  /**
   * 主内容区保活语义：false 表示该实例被隐藏保留在后台（非当前会话）。
   * 默认 true，兼容不传该属性的现有调用方；隐藏实例不得响应全局快捷键/窗口事件或抢焦点。
   */
  active?: boolean
}

export function AgentView({ sessionId, embedded = false, active = true }: AgentViewProps): React.ReactElement {
  const store = useStore()
  // 全局监听在事件发生时读取最新 active，隐藏实例一律 no-op；渲染期赋值确保切换当帧即生效。
  const activeRef = React.useRef(active)
  activeRef.current = active
  const stopShortcutTarget = React.useMemo(() => ({ kind: 'agent' as const, sessionId }), [sessionId])
  const markStopShortcutTarget = React.useCallback(() => {
    rememberStopGenerationTarget(stopShortcutTarget)
  }, [stopShortcutTarget])

  React.useEffect(() => {
    return () => clearStopGenerationTarget(stopShortcutTarget)
  }, [stopShortcutTarget])

  // 被隐藏为非激活保活槽位时，同样清掉本实例记住的停止目标（与卸载时一致），
  // 否则全局停止快捷键仍可能指向后台会话而不是当前激活会话。
  React.useEffect(() => {
    if (active) return
    clearStopGenerationTarget(stopShortcutTarget)
  }, [active, stopShortcutTarget])

  // 右侧工作区内嵌视图按 sessionId 引用计数上报可见性，卸载/切换时自动清理。
  React.useEffect(() => {
    if (!embedded) return undefined
    return registerEmbeddedAgentStreamVisibility(sessionId)
  }, [embedded, sessionId])

  const initialCachedMessages = store.get(agentSDKMessagesCacheAtom).get(sessionId)
  const [persistedSDKMessages, setPersistedSDKMessages] = React.useState<SDKMessage[]>(
    () => initialCachedMessages ?? [],
  )
  const persistedSDKMessagesRef = React.useRef<SDKMessage[]>([])
  persistedSDKMessagesRef.current = persistedSDKMessages
  const messagesRequestIdRef = React.useRef(0)
  const messagesMutationVersionRef = React.useRef(0)
  const setStreamingStates = useSetAtom(agentStreamingStatesAtom)
  // 只订阅输入区/工具栏需要的低频流状态。
  const streamViewState = useAtomValue(agentSessionInputStreamStateAtomFamily(sessionId))
  const streaming = streamViewState.running
  // 软空闲态：本轮主体已结束、UI 可输入，但 SDK 通道仍开着等后台任务唤醒。
  // 此时服务端 activeSessions 仍保留，新消息须走注入通道而非新建 run。
  const backgroundWaiting = streamViewState.backgroundWaiting ?? false
  const stoppedByUserSessions = useAtomValue(stoppedByUserSessionsAtom)
  // 点击停止后，底层 Pi query 仍需一个很短的收尾窗口。该窗口内不可发起/排队新消息，
  // 否则旧 run 与新 run 会交错，导致同一用户消息被重复展示或持久化。
  const [isStopping, setIsStopping] = React.useState(false)
  const sendWithCmdEnter = useAtomValue(sendWithCmdEnterAtom)
  const longTextPasteAsAttachmentEnabled = useAtomValue(longTextPasteAsAttachmentEnabledAtom)
  const stoppedByUser = stoppedByUserSessions.has(sessionId)
  // Per-session 渠道/模型配置（优先读 session map，回退到全局默认值）
  const sessionChannelMap = useAtomValue(agentSessionChannelMapAtom)
  const sessionModelMap = useAtomValue(agentSessionModelMapAtom)
  const setSessionChannelMap = useSetAtom(agentSessionChannelMapAtom)
  const setSessionModelMap = useSetAtom(agentSessionModelMapAtom)
  const [defaultChannelId, setDefaultChannelId] = useAtom(agentChannelIdAtom)
  const [defaultModelId, setDefaultModelId] = useAtom(agentModelIdAtom)
  const sessionMeta = useAtomValue(agentSessionMetaAtomFamily(sessionId))
  const planningGroups = useAtomValue(todoPlanningGroupsAtom)
  const [todoDialogOpen, setTodoDialogOpen] = React.useState(false)
  const [todoDraftTitle, setTodoDraftTitle] = React.useState('')
  const [todoSourceText, setTodoSourceText] = React.useState('')
  const [todoGroupId, setTodoGroupId] = React.useState('__none__')
  const [creatingTodo, setCreatingTodo] = React.useState(false)
  React.useEffect(() => {
    // 隐藏保活实例不订阅操作通知，避免为后台会话重复弹 toast。
    if (!active) return undefined
    return window.electronAPI.onPlanningAgentOperation((operation) => {
      if (!activeRef.current || operation.sessionId !== sessionId) return
      const target = operation.target === 'todo' ? 'Todo' : '日程'
      const action = operation.action === 'created' ? '创建' : operation.action === 'updated' ? '更新' : '删除'
      toast.success(`已${action}${target}`, { description: `「${operation.title}」` })
    })
  }, [active, sessionId])
  const sessionMetaChannelId = sessionMeta?.channelId
  const sessionMetaModelId = sessionMeta?.modelId
  // 委派策略：历史数据可能带脏字段，统一经 normalize 规范化；null = 默认模式。
  const [advancedModeOpen, setAdvancedModeOpen] = useAtom(modelSelectorAdvancedOpenAtom)
  const delegationPolicy = React.useMemo(
    () => normalizeDelegationPolicy(sessionMeta?.delegationPolicy) ?? null,
    [sessionMeta?.delegationPolicy],
  )
  const isDelegationChildSession = (sessionMeta?.delegationDepth ?? 0) > 0
  const hasSessionMeta = Boolean(sessionMeta)
  const isLegacyTranscript = sessionMeta?.legacyTranscript?.continuationRequired === true
  const agentChannelId = sessionMetaChannelId ?? sessionChannelMap.get(sessionId) ?? defaultChannelId
  const agentModelId = sessionMetaModelId ?? sessionModelMap.get(sessionId) ?? defaultModelId
  const [agentThinking, setAgentThinking] = useAtom(agentThinkingAtom)
  // Live Compact 全局主闸：启动时由 AgentSettingsInitializer 写入，设置页保存后同步更新。
  const liveCompactGlobalEnabled = useAtomValue(liveCompactGlobalEnabledAtom)
  const [liveCompactSaving, setLiveCompactSaving] = React.useState(false)
  const agentEffort = useAtomValue(agentEffortAtom)
  const setSettingsOpen = useSetAtom(settingsOpenAtom)
  const setModelSelectorOpen = useSetAtom(modelSelectorOpenAtom)
  const setDraftSessionIds = useSetAtom(draftSessionIdsAtom)
  const globalWorkspaceId = useAtomValue(currentAgentWorkspaceIdAtom)
  // 会话已归属工作区时始终以其自身为准；缺少 workspaceId 的旧会话则回退当前项目。
  // 否则 AgentView 会把 workspaceSlug 传成 null，导致 # MCP（以及 / Skill、@ 文件）在
  // 已选中的工作区中仍拿不到能力摘要。
  const currentWorkspaceId = React.useMemo(() => {
    return sessionMeta?.workspaceId ?? globalWorkspaceId
  }, [sessionMeta?.workspaceId, globalWorkspaceId])
  const [pendingPrompt, setPendingPrompt] = useAtom(agentPendingPromptAtom)
  const [pendingFiles, setPendingFiles] = useAtom(agentPendingFilesAtomFamily(sessionId))
  const [queuedMessages, setQueuedMessages] = useAtom(agentMessageQueueAtomFamily(sessionId))
  const workspaces = useAtomValue(agentWorkspacesAtom)
  const setWorkspaces = useSetAtom(agentWorkspacesAtom)
  const [restoreProjectRootDialogOpen, setRestoreProjectRootDialogOpen] = React.useState(false)
  const [restoringProjectRoot, setRestoringProjectRoot] = React.useState(false)
  // 保持 channelId 稳定：初始化前使用上次有效值，避免工具栏抖动
  const stableChannelIdRef = React.useRef(agentChannelId)
  if (agentChannelId) stableChannelIdRef.current = agentChannelId
  const stableChannelId = agentChannelId ?? stableChannelIdRef.current

  // 已有会话首次打开时，从会话元数据初始化 per-session map。
  // setter 内的 `prev.has(sessionId)` 守卫保证幂等，外层不再订阅 Map atom，
  // 避免 setter 写入 → atom 引用变化 → effect 重跑的自循环（React #185）。
  // 只有会话元数据尚未加载时，才允许使用全局默认值初始化新会话。
  React.useEffect(() => {
    if (!sessionId) return
    const initialChannelId = sessionMetaChannelId ?? (!hasSessionMeta ? defaultChannelId : undefined)
    const initialModelId = sessionMetaModelId ?? (!hasSessionMeta ? defaultModelId : undefined)
    if (initialChannelId) {
      setSessionChannelMap((prev) => {
        if (prev.has(sessionId)) return prev
        const map = new Map(prev)
        map.set(sessionId, initialChannelId)
        return map
      })
    }
    if (initialModelId) {
      setSessionModelMap((prev) => {
        if (prev.has(sessionId)) return prev
        const map = new Map(prev)
        map.set(sessionId, initialModelId)
        return map
      })
    }
  }, [sessionId, sessionMetaChannelId, sessionMetaModelId, hasSessionMeta, defaultChannelId, defaultModelId, setSessionChannelMap, setSessionModelMap])

  const setAgentStreamErrors = useSetAtom(agentStreamErrorsAtom)
  const quotedSelections = useAtomValue(quotedSelectionMapAtom)
  const currentQuotedSelection = quotedSelections.get(sessionId) ?? null
  const setQuotedSelectionMap = useSetAtom(quotedSelectionMapAtom)
  const openPreview = useOpenPreview()

  /** 移除当前引用选中文本 */
  const handleRemoveQuotedSelection = React.useCallback(() => {
    setQuotedSelectionMap((prev) => {
      const m = new Map(prev)
      m.delete(sessionId)
      return m
    })
  }, [sessionId, setQuotedSelectionMap])

  /** 消费当前引用选区，用于把引用快照固定到本次发送/队列消息中 */
  const consumeQuotedSelection = React.useCallback((): QuotedSelection | null => {
    const quotedSelection = store.get(quotedSelectionMapAtom).get(sessionId) ?? null
    if (!quotedSelection) return null

    const capturedAt = quotedSelection.capturedAt
    store.set(quotedSelectionMapAtom, (prev) => {
      const m = new Map(prev)
      const current = m.get(sessionId)
      if (current && current.capturedAt === capturedAt) m.delete(sessionId)
      return m
    })
    return quotedSelection
  }, [sessionId, store])

  const suggestionsMap = useAtomValue(agentPromptSuggestionsAtom)
  const suggestion = suggestionsMap.get(sessionId) ?? null
  const setPromptSuggestions = useSetAtom(agentPromptSuggestionsAtom)
  const setAgentSessions = useSetAtom(agentSessionsAtom)
  const setSidePanelTabMap = useSetAtom(agentDiffPanelTabAtom)
  const setSidePanelOpen = useSetAtom(agentSidePanelOpenAtomFamily(sessionId))
  const setSideTemporaryAgentMap = useSetAtom(agentSideTemporaryAgentMapAtom)
  const openSession = useOpenSession()
  const setAttachedDirsMap = useSetAtom(agentAttachedDirectoriesMapAtom)
  const attachedDirsMap = useAtomValue(agentAttachedDirectoriesMapAtom)
  const attachedDirs = attachedDirsMap.get(sessionId) ?? EMPTY_STRING_ARRAY
  const setAttachedFilesMap = useSetAtom(agentAttachedFilesMapAtom)
  const attachedFilesMap = useAtomValue(agentAttachedFilesMapAtom)
  const attachedFiles = attachedFilesMap.get(sessionId) ?? EMPTY_STRING_ARRAY
  const wsAttachedDirsMap = useAtomValue(workspaceAttachedDirectoriesMapAtom)
  const wsAttachedDirs = currentWorkspaceId
    ? (wsAttachedDirsMap.get(currentWorkspaceId) ?? EMPTY_STRING_ARRAY)
    : EMPTY_STRING_ARRAY
  const setWsAttachedFilesMap = useSetAtom(workspaceAttachedFilesMapAtom)
  const wsAttachedFilesMap = useAtomValue(workspaceAttachedFilesMapAtom)
  const wsAttachedFiles = currentWorkspaceId
    ? (wsAttachedFilesMap.get(currentWorkspaceId) ?? EMPTY_STRING_ARRAY)
    : EMPTY_STRING_ARRAY

  // AgentView 只保留低频外部草稿写入；编辑器本地同步由 AgentScopedRichTextInput 订阅，
  // 避免每次停顿保存草稿时重渲染整个 Agent 页面。
  const setDraftsMap = useSetAtom(agentSessionDraftsAtom)
  const setDraftSyncVersions = useSetAtom(agentSessionDraftSyncVersionsAtom)
  const setDraftHtmlMap = useSetAtom(agentSessionDraftHtmlAtom)
  const setInputContent = React.useCallback((value: string) => {
    setDraftSyncVersions((previous) => {
      const next = new Map(previous)
      next.set(sessionId, (next.get(sessionId) ?? 0) + 1)
      return next
    })
    setDraftsMap((previous) => {
      const currentValue = previous.get(sessionId) ?? ''
      const normalizedValue = value.trim() === '' ? '' : value
      if (currentValue === normalizedValue) return previous
      const next = new Map(previous)
      if (normalizedValue === '') next.delete(sessionId)
      else next.set(sessionId, normalizedValue)
      return next
    })
  }, [sessionId, setDraftSyncVersions, setDraftsMap])
  const setInputHtmlContent = React.useCallback((html: string) => {
    setDraftHtmlMap((previous) => {
      const normalizedHtml = !html || html === '<p></p>' ? '' : html
      const currentHtml = previous.get(sessionId) ?? ''
      if (currentHtml === normalizedHtml) return previous
      const next = new Map(previous)
      if (normalizedHtml === '') next.delete(sessionId)
      else next.set(sessionId, normalizedHtml)
      return next
    })
  }, [sessionId, setDraftHtmlMap])

  const createTodoForCurrentSession = React.useCallback(async (title: string, groupId: string, sourceText?: string): Promise<boolean> => {
    const normalizedTitle = title.trim()
    if (!normalizedTitle) {
      toast.error('Todo 标题不能为空')
      return false
    }
    if (normalizedTitle.length > 500) {
      toast.error('Todo 标题不能超过 500 字')
      return false
    }

    try {
      await window.electronAPI.createTodo({
        title: normalizedTitle,
        notes: sourceText?.trim() && sourceText.trim() !== normalizedTitle ? sourceText.trim() : undefined,
        dueAt: endOfToday(),
        groupId: groupId === '__none__' ? undefined : groupId,
        sessionId,
        workspaceId: currentWorkspaceId ?? undefined,
      })
      toast.success('已添加 Todo', { description: '已关联当前 Agent 会话' })
      return true
    } catch (error) {
      console.error('[AgentView] 创建 Todo 失败:', error)
      toast.error('创建 Todo 失败', { description: String(error) })
      return false
    }
  }, [currentWorkspaceId, sessionId])

  const handleOpenReplyTodoDialog = React.useCallback((text: string): void => {
    const sourceText = text.trim()
    const firstLine = sourceText.split('\n').map((line) => line.trim()).find(Boolean) ?? sourceText
    setTodoSourceText(sourceText)
    setTodoDraftTitle(firstLine.replace(/^#{1,6}\s+/, '').slice(0, 500))
    setTodoGroupId('__none__')
    setTodoDialogOpen(true)
  }, [])
  const handleOpenRestoreProjectRootDialog = React.useCallback(() => {
    setRestoreProjectRootDialogOpen(true)
  }, [])

  const handleCreateReplyTodo = React.useCallback(async (): Promise<void> => {
    setCreatingTodo(true)
    try {
      if (await createTodoForCurrentSession(todoDraftTitle, todoGroupId, todoSourceText)) {
        setTodoDialogOpen(false)
      }
    } finally {
      setCreatingTodo(false)
    }
  }, [createTodoForCurrentSession, todoDraftTitle, todoGroupId, todoSourceText])

  const sessionPathMap = useAtomValue(agentSessionPathMapAtom)
  const setSessionPathMap = useSetAtom(agentSessionPathMapAtom)
  const sessionPath = sessionPathMap.get(sessionId) ?? null
  const [workspaceFilesPath, setWorkspaceFilesPath] = React.useState<string | null>(null)
  const [isDragOver, setIsDragOver] = React.useState(false)

  // pendingFiles ref（供 addFilesAsAttachments 读取最新列表，避免闭包旧值）
  const pendingFilesRef = React.useRef(pendingFiles)
  // 直接写全局待发送附件 Map：用于回退后恢复原消息附件到当前会话输入框。
  const setSessionPendingFiles = useSetAtom(agentSessionPendingFilesAtom)
  // RichTextInput 命令接口 ref（右侧文件面板拖入时插入 @file 引用）
  const richTextInputRef = React.useRef<RichTextInputHandle>(null)
  const inputContainerRef = React.useRef<HTMLDivElement>(null)
  const historyQuoteNavigationRequestIdRef = React.useRef(0)
  const [historyQuoteNavigation, setHistoryQuoteNavigation] = React.useState<AgentHistoryQuoteNavigationRequest | null>(null)
  const handleAddHistoryQuote = React.useCallback((quote: QuotedSelection): boolean => {
    return richTextInputRef.current?.insertAgentHistoryQuoteMention(quote) ?? false
  }, [])
  // 从隐藏保活状态恢复为当前会话时，延续“切回会话自动聚焦输入框”的原有行为（原先靠重建挂载触发）；
  // 只有页面当前没有可编辑焦点时才聚焦，避免抢占用户正在别处输入的内容。
  const wasActiveRef = React.useRef(active)
  React.useEffect(() => {
    const wasActive = wasActiveRef.current
    wasActiveRef.current = active
    if (!active || wasActive) return undefined
    const timer = setTimeout(() => {
      if (!activeRef.current) return
      const activeElement = document.activeElement as HTMLElement | null
      if (activeElement?.matches('input, textarea, [contenteditable="true"]')) return
      inputContainerRef.current?.querySelector<HTMLElement>('.ProseMirror')?.focus()
    }, 100)
    return () => clearTimeout(timer)
  }, [active])
  React.useEffect(() => {
    const handleInsertQuote = (event: Event): void => {
      if (!activeRef.current) return
      const detail = (event as CustomEvent<InsertAgentInputQuoteDetail>).detail
      if (!detail || detail.sessionId !== sessionId) return
      detail.inserted = richTextInputRef.current?.insertQuotedSelectionMention(detail.quote) ?? false
    }
    window.addEventListener(INSERT_AGENT_INPUT_QUOTE_EVENT, handleInsertQuote)
    return () => window.removeEventListener(INSERT_AGENT_INPUT_QUOTE_EVENT, handleInsertQuote)
  }, [sessionId])
  React.useEffect(() => {
    const handleInsertSessionReference = (event: Event): void => {
      if (!activeRef.current) return
      const detail = (event as CustomEvent<InsertSessionReferenceMentionDetail>).detail
      if (!detail || detail.targetSessionId !== sessionId) return
      if (!canReferenceDraggedSession(detail.item, sessionId)) return
      detail.inserted = richTextInputRef.current?.insertSessionMention(detail.item) ?? false
    }
    window.addEventListener(INSERT_SESSION_REFERENCE_MENTION_EVENT, handleInsertSessionReference)
    return () => window.removeEventListener(INSERT_SESSION_REFERENCE_MENTION_EVENT, handleInsertSessionReference)
  }, [sessionId])
  const handleAgentHistoryQuoteClick = React.useCallback((quote: QuotedSelection): void => {
    if (
      quote.sourceType !== 'agent-history'
      || !quote.messageId
      || quote.selectionStart == null
      || quote.selectionEnd == null
      || quote.selectionEnd <= quote.selectionStart
    ) {
      return
    }
    historyQuoteNavigationRequestIdRef.current += 1
    setHistoryQuoteNavigation({
      sessionId,
      quote,
      requestId: historyQuoteNavigationRequestIdRef.current,
    })
  }, [sessionId])
  React.useEffect(() => {
    setHistoryQuoteNavigation(null)
  }, [sessionId])
  // 父组件同步生成的 ID，同时提供给 RichTextInput 与 SpeechButton，避免工具栏 memo 捕获空值。
  const agentVoiceInputId = React.useId()
  React.useEffect(() => {
    pendingFilesRef.current = pendingFiles
  }, [pendingFiles])

  // 渠道已选但模型未选时，自动选择第一个可用模型
  const globalChannels = useAtomValue(channelsAtom)
  const stableChannel = React.useMemo(
    () => stableChannelId ? globalChannels.find((channel) => channel.id === stableChannelId) : undefined,
    [globalChannels, stableChannelId],
  )
  const agentChannelProvider = React.useMemo(
    () => globalChannels.find((c) => c.id === agentChannelId)?.provider,
    [globalChannels, agentChannelId],
  )
  const isCodexFastModeAvailable = hasSessionMeta
    && agentChannelProvider === 'openai-codex'
    && isCodexFastModeSupportedModel(agentModelId ?? undefined)
  const codexFastModeEnabled = isCodexFastModeAvailable && sessionMeta?.codexFastMode === true
  // 会话工具栏的 Live Compact 胶囊与控制面板状态：
  // 生效语义与主进程 resolveLiveCompactEnabled 保持一致（global && !disabled && !frozen）。
  const liveCompactButtonState = React.useMemo(
    () => resolveLiveCompactButtonState({
      globalEnabled: liveCompactGlobalEnabled,
      sessionLiveCompact: sessionMeta?.liveCompact,
      sessionFrozen: sessionMeta?.liveCompactFrozen === true,
      telemetry: sessionMeta?.liveCompactState?.penro?.telemetry,
      pending: liveCompactSaving,
    }),
    [
      liveCompactGlobalEnabled,
      sessionMeta?.liveCompact,
      sessionMeta?.liveCompactFrozen,
      sessionMeta?.liveCompactState?.penro?.telemetry,
      liveCompactSaving,
    ],
  )
  const reasoningProfile = hasSessionMeta
    ? resolveReasoningProfile({
      modelId: agentModelId ?? undefined,
      transport: inferReasoningTransport(agentChannelProvider),
    })
    : undefined
  const reasoningCapabilityKey = `${agentChannelId ?? ''}:${agentModelId ?? ''}`
  const [piReasoningCapability, setPiReasoningCapability] = React.useState<{
    key: string
    capability: ReasoningCapability | undefined
  }>({ key: '', capability: undefined })
  React.useEffect(() => {
    if (!hasSessionMeta || !agentChannelId || !agentModelId) {
      setPiReasoningCapability({ key: reasoningCapabilityKey, capability: undefined })
      return
    }

    let cancelled = false
    void window.electronAPI.getPiReasoningCapability(agentChannelId, agentModelId)
      .then((capability) => {
        if (!cancelled) setPiReasoningCapability({ key: reasoningCapabilityKey, capability })
      })
      .catch((error) => {
        if (!cancelled) {
          console.warn('[AgentView] 读取 Pi reasoning capability 失败:', error)
          setPiReasoningCapability({ key: reasoningCapabilityKey, capability: undefined })
        }
      })
    return () => { cancelled = true }
  }, [agentChannelId, agentModelId, hasSessionMeta, reasoningCapabilityKey])

  const effectiveReasoningCapability = piReasoningCapability.key === reasoningCapabilityKey
    ? piReasoningCapability.capability ?? resolveReasoningCapability({ profile: reasoningProfile })
    : resolveReasoningCapability({ profile: reasoningProfile })
  const isSessionThinkingAvailable = Boolean(effectiveReasoningCapability)
  const openAIThinkingLevels = effectiveReasoningCapability?.levels ?? OPENAI_STANDARD_THINKING_LEVELS
  const fallbackOpenAIThinkingLevel: AgentThinkingLevel = agentEffort === 'max'
    ? 'xhigh'
    : agentEffort ?? (agentThinking?.type === 'adaptive' ? 'high' : 'off')
  const persistedReasoningLevel = sessionMeta?.reasoningLevel ?? sessionMeta?.openAIThinkingLevel
  const normalizedReasoningLevel = reasoningProfile
    ? normalizeReasoningLevel(reasoningProfile, persistedReasoningLevel ?? fallbackOpenAIThinkingLevel)
    : normalizeReasoningCapabilityLevel(effectiveReasoningCapability, persistedReasoningLevel ?? fallbackOpenAIThinkingLevel)
  const openAIThinkingLevel = normalizedReasoningLevel ?? (persistedReasoningLevel ?? fallbackOpenAIThinkingLevel)

  // Pi runtime supports all protocols, so any enabled channel with an enabled model is available.
  const hasAvailableModel = React.useMemo(
    () => globalChannels.some((channel) => channel.enabled && channel.models.some((model) => model.enabled)),
    [globalChannels],
  )
  const isComposerDisabled = isLegacyTranscript || !agentChannelId || !hasAvailableModel
  React.useEffect(() => {
    if (!agentChannelId || agentModelId) return

    const channel = globalChannels.find((c) => c.id === agentChannelId && c.enabled)
    if (!channel) return

    const firstModel = channel.models.find((m) => m.enabled)
    if (!firstModel) return

    // 更新 per-session map（带幂等守卫，避免无意义写入导致 effect 自循环）
    setSessionModelMap((prev) => {
      if (prev.get(sessionId) === firstModel.id) return prev
      const map = new Map(prev)
      map.set(sessionId, firstModel.id)
      return map
    })
    // 全局默认值 + 持久化 IPC 也加幂等：firstModel 与当前 defaultModelId 相同时跳过，
    // 避免每次 agentChannelId / globalChannels 变化都重复写盘和触发 agentModelIdAtom 更新。
    if (defaultModelId !== firstModel.id) {
      setDefaultModelId(firstModel.id)
      window.electronAPI.updateSettings({
        agentChannelId,
        agentModelId: firstModel.id,
      }).catch(console.error)
    }
  }, [agentChannelId, agentModelId, globalChannels, sessionId, setSessionModelMap, setDefaultModelId])

  // 获取当前 session 的工作路径（文件浏览器需要）
  React.useEffect(() => {
    let disposed = false

    if (!currentWorkspaceId) {
      setSessionPathMap((prev) => {
        if (!prev.has(sessionId)) return prev
        const map = new Map(prev)
        map.delete(sessionId)
        return map
      })
      return () => { disposed = true }
    }

    // IPC 请求不可取消，用 effect 生命周期阻止旧工作区请求覆盖当前路径。
    // 不在请求开始时清空已有路径，避免正常挂载时文件面板出现空窗。
    window.electronAPI
      .getAgentSessionPath(currentWorkspaceId, sessionId)
      .then((path) => {
        if (disposed) return
        setSessionPathMap((prev) => {
          const map = new Map(prev)
          if (path) map.set(sessionId, path)
          else map.delete(sessionId)
          return map
        })
      })
      .catch(() => {
        if (disposed) return
        setSessionPathMap((prev) => {
          if (!prev.has(sessionId)) return prev
          const map = new Map(prev)
          map.delete(sessionId)
          return map
        })
      })

    return () => { disposed = true }
  }, [sessionId, currentWorkspaceId, setSessionPathMap])

  // 获取工作区共享文件目录路径（@ 引用时需要搜索）
  const currentWorkspace = workspaces.find((workspace) => workspace.id === currentWorkspaceId)
  const isStewardWorkspace = currentWorkspace?.kind === 'steward'
  const workspaceSlug = currentWorkspace?.slug ?? null
  const projectRootPath = currentWorkspace?.projectRootPath ?? null
  React.useEffect(() => {
    let disposed = false

    // 同一项目重新关联本地根时 slug 保持不变，必须立即废弃旧路径与旧请求结果。
    setWorkspaceFilesPath(null)
    if (!workspaceSlug) return

    window.electronAPI
      .getWorkspaceFilesPath(workspaceSlug)
      .then((path) => {
        if (!disposed) setWorkspaceFilesPath(path)
      })
      .catch(() => {
        if (!disposed) setWorkspaceFilesPath(null)
      })

    return () => {
      disposed = true
    }
  }, [workspaceSlug, projectRootPath])

  // 获取工作区级附加文件（@ 引用和路径解析都需要）
  React.useEffect(() => {
    if (!workspaceSlug || !currentWorkspaceId) return
    window.electronAPI
      .getWorkspaceAttachedFiles(workspaceSlug)
      .then((files) => {
        setWsAttachedFilesMap((prev) => {
          const map = new Map(prev)
          map.set(currentWorkspaceId, files)
          return map
        })
      })
      .catch(console.error)
  }, [workspaceSlug, currentWorkspaceId, setWsAttachedFilesMap])

  // 工作区级目录（workspace shared files + 工作区级附加目录），@ 引用标记为工作区文件
  const workspaceDirs = React.useMemo(() => {
    const dirs: string[] = []
    if (workspaceFilesPath) dirs.push(workspaceFilesPath)
    for (const d of wsAttachedDirs) {
      if (!dirs.includes(d)) dirs.push(d)
    }
    return dirs
  }, [workspaceFilesPath, wsAttachedDirs])

  const attachedFileDirectories = React.useMemo(() => {
    const dirs: string[] = []
    for (const filePath of [...attachedFiles, ...wsAttachedFiles]) {
      const parent = getFileParentPath(filePath)
      if (parent && !dirs.includes(parent)) dirs.push(parent)
    }
    return dirs
  }, [attachedFiles, wsAttachedFiles])

  const workspaceMentionPaths = React.useMemo(() => {
    const paths = [...workspaceDirs]
    for (const filePath of wsAttachedFiles) {
      if (!paths.includes(filePath)) paths.push(filePath)
    }
    return paths
  }, [workspaceDirs, wsAttachedFiles])

  const sessionMentionPaths = React.useMemo(() => {
    const paths = [...attachedDirs]
    for (const filePath of attachedFiles) {
      if (!paths.includes(filePath)) paths.push(filePath)
    }
    return paths
  }, [attachedDirs, attachedFiles])

  // 合并会话级 + 工作区级附加目录，供消息区文件路径解析使用
  const allAttachedDirs = React.useMemo(() => {
    const dirs = [...attachedDirs]
    for (const d of workspaceDirs) {
      if (d && !dirs.includes(d)) dirs.push(d)
    }
    for (const filePath of [...attachedFiles, ...wsAttachedFiles]) {
      if (filePath && !dirs.includes(filePath)) dirs.push(filePath)
      const parent = getFileParentPath(filePath)
      if (parent && !dirs.includes(parent)) dirs.push(parent)
    }
    return dirs
  }, [attachedDirs, workspaceDirs, attachedFiles, wsAttachedFiles])

  const createBaseAdditionalDirectories = React.useCallback((): Set<string> => {
    const dirs = new Set(attachedDirs)
    for (const dir of attachedFileDirectories) {
      dirs.add(dir)
    }
    return dirs
  }, [attachedDirs, attachedFileDirectories])

  // 监听当前会话的消息刷新版本号（其他会话刷新不会唤醒当前视图）
  const refreshVersion = useAtomValue(agentMessageRefreshVersionAtomFamily(sessionId))

  // 持久化消息缓存 setter — 仅写入，读取时用 store.get 同步取值避免订阅触发重渲染
  const setMessagesCache = useSetAtom(agentSDKMessagesCacheAtom)
  const appendOptimisticPersistedMessage = React.useCallback((message: SDKMessage) => {
    // 切会话时优先命中内存缓存，因此乐观插入的用户消息也要同步写入缓存，
    // 否则“发送后立刻切走再切回”会短暂回退到旧消息数组。
    // 本地乐观消息优先于正在进行中的旧 IPC 快照。
    // 注意：不要更新 agent-messages-revision 的服务器快照状态：保留旧 revision 与
    // messageCount，渲染端 delta 合并才能识别并裁剪这条本地乐观后缀。
    messagesMutationVersionRef.current += 1
    const next = [...persistedSDKMessagesRef.current, message]
    persistedSDKMessagesRef.current = next
    setPersistedSDKMessages(next)
    setMessagesCache((prev) => setSessionMessagesCache(prev, sessionId, next))
  }, [sessionId, setMessagesCache])

  const appendLiveUserMessage = React.useCallback((message: SDKMessage) => {
    store.set(agentLiveMessagesAtomFamily(sessionId), (current) => [...current, message])
  }, [sessionId, store])

  const clearStoppedByUser = React.useCallback(() => {
    store.set(stoppedByUserSessionsAtom, (prev: Set<string>) => {
      if (!prev.has(sessionId)) return prev
      const next = new Set(prev)
      next.delete(sessionId)
      return next
    })
  }, [sessionId, store])

  const sendPlainTextAgentMessage = React.useCallback(async (
    message: AgentQueuedMessage,
  ): Promise<void> => {
    const quotedSelectionBlock = message.quotedSelection
      ? buildQuotedSelectionBlock(message.quotedSelection)
      : ''
    const payload = buildQueuedMessageSendPayload(message, quotedSelectionBlock)
    if (!payload.rawText || !agentChannelId || !hasAvailableModel) return

    clearStoppedByUser()
    setAgentStreamErrors((prev) => {
      if (!prev.has(sessionId)) return prev
      const map = new Map(prev)
      map.delete(sessionId)
      return map
    })

    // “立即发送”与后台续轮都由主进程用实时状态路由：活跃通道可用则注入，
    // 否则保留到 deferred queue。这里的 streaming 只表达用户是否要求打断，不决定路由。
    const result = await window.electronAPI.submitOrEnqueueAgentMessage({
      queueMessageId: message.id,
      sessionId,
      userMessage: payload.sdkText,
      rawUserMessage: payload.rawText,
      channelId: agentChannelId,
      modelId: agentModelId || undefined,
      workspaceId: currentWorkspaceId || undefined,
      additionalDirectories: message.additionalDirectories,
      dispatch: 'now',
      interrupt: streaming,
      mentionedSkills: payload.mentions.mentionedSkills,
      mentionedMcpServers: payload.mentions.mentionedMcpServers,
      mentionedSessionIds: payload.mentions.mentionedSessionIds,
      mentionedTodoIds: payload.mentions.mentionedTodoIds,
      mentionedCalendarEventIds: payload.mentions.mentionedCalendarEventIds,
    })
    if (result.disposition === 'injected') {
      appendLiveUserMessage(createUserSDKMessage(payload.rawText, message.id, Date.now()))
      setQueuedMessages((prev) => removeQueuedMessage(prev, message.id))
      return
    }

    if (result.disposition === 'started') {
      // 主进程在 IPC 返回前已发出 started 事件时，监听器可能已移除投影；
      // 这里再幂等移除，避免反向时序下把已发送消息重新留在队列。
      setQueuedMessages((prev) => removeQueuedMessage(prev, message.id))
      return
    }

    // 主进程已接管消息但仍在等待；恢复/保留队列投影，等待 started 事件消费。
    setQueuedMessages((prev) => prev.some((item) => item.id === message.id) ? prev : [...prev, message])
  }, [
    agentChannelId,
    agentModelId,
    appendLiveUserMessage,
    clearStoppedByUser,
    currentWorkspaceId,
    hasAvailableModel,
    sessionId,
    setAgentStreamErrors,
    setQueuedMessages,
    streaming,
  ])

  // 消息首次加载状态直接由同步缓存决定；缓存命中时首个 render 就显示历史，IPC 只做后台校准。
  const [messagesLoaded, setMessagesLoaded] = React.useState(initialCachedMessages !== undefined)
  const [messagesRefreshing, setMessagesRefreshing] = React.useState(false)
  const messagesRefreshingRef = React.useRef(false)
  const loadingSessionIdRef = React.useRef<string | null>(null)

  // 加载当前会话消息
  React.useEffect(() => {
    // 只有切换会话时才进入 loading 态；同一会话在流式完成后的刷新要保留当前
    // persisted/live 消息，避免“助手气泡先消失、持久化消息再恢复”的空窗跳动。
    const isSessionSwitch = loadingSessionIdRef.current !== sessionId
    if (isSessionSwitch) {
      loadingSessionIdRef.current = sessionId
      // 命中缓存则立即填充，消除「先清空 → 等 IPC 全量读盘」的可见空窗；
      // IPC 返回后仍会以最新数据覆盖。未命中才回退到清空 + loading 态。
      // 注意：refreshVersion bump（流结束/出错/rewind）不是会话切换，
      // 走 else 分支保留当前消息，并在下方 IPC 覆盖时获得最新数据。
      const cached = store.get(agentSDKMessagesCacheAtom).get(sessionId)
      if (cached) {
        setPersistedSDKMessages(cached)
        setMessagesLoaded(true)
      } else {
        setPersistedSDKMessages([])
        setMessagesLoaded(false)
      }
    }
    messagesRefreshingRef.current = true
    setMessagesRefreshing(true)
    const requestId = ++messagesRequestIdRef.current
    const requestMutationVersion = messagesMutationVersionRef.current
    // 仅在 renderer 已有该会话消息缓存且记录了服务器快照状态时附带基线；
    // 主进程据此跳过整份数组传输（notModified）或只返回基线之后的追加尾部（delta）。
    const hasCachedMessages = store.get(agentSDKMessagesCacheAtom).has(sessionId)
    const knownState = hasCachedMessages ? getAgentMessagesState(sessionId) : undefined
    let cancelled = false

    /**
     * 消息读取完成后的收尾：结束加载态并清除已结束运行态的实时展示数据。
     * notModified 与全量刷新都要执行，保持流式结束后的清理语义一致。
     */
    const finishLoadedState = (): void => {
      setMessagesLoaded(true)
      messagesRefreshingRef.current = false
      setMessagesRefreshing(false)

      // 同步清除流式展示状态和实时消息，
      // 确保 React 在一次渲染中同时显示持久化消息并移除流式气泡/实时消息，
      // 避免「实时消息已清 → 持久化消息未到」的空档闪烁
      // 注意：保留 inputTokens/contextWindow 以维持上下文用量圆环显示
      setStreamingStates((prev) => {
        const state = prev.get(sessionId)
        // 仍在运行中：不清除
        if (!state || state.running) return prev
        const map = new Map(prev)
        // 软空闲态（后台任务等待）：必须保留 backgroundWaiting 标志（否则 handleSend 误走新建 run）。
        // 实时文本只在 liveMessages 中，完成消息刷新时随其统一清理。
        if (state.inputTokens !== undefined) {
          // 保留 usage 数据，仅清除本轮工具活动展示状态。
          map.set(sessionId, {
            running: false,
            backgroundWaiting: state.backgroundWaiting,
            inputTokens: state.inputTokens,
            outputTokens: state.outputTokens,
            cacheReadTokens: state.cacheReadTokens,
            cacheCreationTokens: state.cacheCreationTokens,
            contextWindow: state.contextWindow,
            contextWindowSource: state.contextWindowSource,
            contextUsageIsEstimated: state.contextUsageIsEstimated,
            model: state.model,
            contextCompaction: state.contextCompaction,
          })
        } else if (state.backgroundWaiting || state.contextCompaction) {
          // 无 usage 数据但处于软空闲或有待展示的压缩终态时，保留必要状态。
          map.set(sessionId, {
            running: false,
            backgroundWaiting: state.backgroundWaiting,
            contextCompaction: state.contextCompaction,
          })
        } else {
          map.delete(sessionId)
        }
        return map
      })
      store.set(agentLiveMessagesAtomFamily(sessionId), (current) => {
        if (current.length === 0) return current
        // 仍在运行中，不清除实时消息（与 streamingStates 保护逻辑一致）
        const streamingState = store.get(agentSessionStreamingStateAtomFamily(sessionId))
        if (streamingState?.running) return current
        return []
      })
    }

    /** 结束刷新态并保留当前内存消息（请求被丢弃/本地有更新的变更时使用）。 */
    const stopRefreshing = (): void => {
      setMessagesLoaded(true)
      messagesRefreshingRef.current = false
      setMessagesRefreshing(false)
    }

    /**
     * 将响应写回本地：unchanged 只更新快照状态；replace 同时写缓存与本地数组；
     * reload-full 降级请求一次完整快照（不带基线，不会再触发 delta）。
     */
    const applyResult = (result: AgentSdkMessagesResponse): void => {
      const applied = applyAgentSdkMessagesResponse(
        { messages: persistedSDKMessagesRef.current, state: getAgentMessagesState(sessionId) },
        result,
      )
      if (applied.kind === 'reload-full') {
        // 本地基线与主进程世代不一致（乐观追加/清理/历史被淘汰等）：兜底完整快照。
        window.electronAPI.getAgentSessionSDKMessagesState({ sessionId })
          .then((snapshot) => {
            if (cancelled || requestId !== messagesRequestIdRef.current) return
            if (requestMutationVersion !== messagesMutationVersionRef.current) {
              // 请求期间已有本地消息变更，旧 IPC 快照不能覆盖当前内存消息。
              stopRefreshing()
              return
            }
            const fallback = applyAgentSdkMessagesResponse(
              { messages: persistedSDKMessagesRef.current, state: getAgentMessagesState(sessionId) },
              snapshot,
            )
            if (fallback.kind !== 'replace') {
              // 完整快照请求理论上总是 replace；防御性收尾，不覆盖本地消息。
              stopRefreshing()
              return
            }
            setAgentMessagesState(sessionId, { revision: fallback.revision, messageCount: fallback.messageCount })
            setMessagesCache((prev) => setSessionMessagesCache(prev, sessionId, fallback.messages))
            unstable_batchedUpdates(() => {
              persistedSDKMessagesRef.current = fallback.messages
              setPersistedSDKMessages(fallback.messages)
              finishLoadedState()
            })
          })
          .catch((error) => {
            if (cancelled) return
            console.error(error)
            stopRefreshing()
          })
        return
      }
      setAgentMessagesState(sessionId, { revision: applied.revision, messageCount: applied.messageCount })
      if (applied.kind === 'unchanged') {
        // 磁盘文件未变化：保留内存中的持久化消息（可能含本地乐观追加），只做加载态与流状态收尾。
        unstable_batchedUpdates(() => {
          finishLoadedState()
        })
        return
      }
      // delta 与完整快照都在这里写入合并后的完整数组：缓存读者（侧栏/切会话）始终看到完整消息。
      setMessagesCache((prev) => setSessionMessagesCache(prev, sessionId, applied.messages))
      unstable_batchedUpdates(() => {
        persistedSDKMessagesRef.current = applied.messages
        setPersistedSDKMessages(applied.messages)
        finishLoadedState()
      })
    }

    window.electronAPI.getAgentSessionSDKMessagesState({
      sessionId,
      knownRevision: knownState?.revision,
      knownMessageCount: knownState?.messageCount,
      acceptDelta: true,
    })
      .then((result) => {
        if (cancelled || requestId !== messagesRequestIdRef.current) return
        if (requestMutationVersion !== messagesMutationVersionRef.current) {
          // 请求期间已有本地消息变更，旧 IPC 快照不能覆盖当前内存消息。
          stopRefreshing()
          return
        }
        applyResult(result)
      })
      .catch((error) => {
        if (cancelled) return
        console.error(error)
        stopRefreshing()
      })
    return () => { cancelled = true }
  }, [sessionId, refreshVersion, setStreamingStates, setMessagesCache, store])

  const metaAttachedDirectories = sessionMeta?.attachedDirectories
  const metaAttachedFiles = sessionMeta?.attachedFiles

  // 从会话元数据初始化附加目录（仅冷启动水合，后续由 handleAttachContent/handleDetachDirectory 实时写入）
  React.useEffect(() => {
    const dirs = metaAttachedDirectories ?? []
    setAttachedDirsMap((prev) => {
      const existing = prev.get(sessionId)
      if (existing != null) return prev
      const map = new Map(prev)
      if (dirs.length > 0) {
        map.set(sessionId, dirs)
      }
      return map
    })
  }, [sessionId, metaAttachedDirectories, setAttachedDirsMap])

  // 从会话元数据初始化附加文件（仅冷启动水合，后续由 attachFile/detachFile 实时写入）
  React.useEffect(() => {
    const files = metaAttachedFiles ?? []
    setAttachedFilesMap((prev) => {
      const existing = prev.get(sessionId)
      if (existing != null) return prev
      const map = new Map(prev)
      if (files.length > 0) {
        map.set(sessionId, files)
      }
      return map
    })
  }, [sessionId, metaAttachedFiles, setAttachedFilesMap])

  // 外部入口创建的新会话只预填提示词；用户确认后再自行发送。
  // 等待 messagesLoaded，避免会话水合时覆盖刚写入的输入草稿。
  React.useEffect(() => {
    if (!messagesLoaded || !pendingPrompt || pendingPrompt.sessionId !== sessionId) return

    setInputContent(pendingPrompt.message)
    setInputHtmlContent('')
    setPendingPrompt(null)
  }, [messagesLoaded, pendingPrompt, sessionId, setInputContent, setInputHtmlContent, setPendingPrompt])

  // ===== 附件处理 =====

  /** 为文件生成唯一文件名（避免粘贴多张图片时文件名重复导致覆盖） */
  const makeUniqueFilename = React.useCallback((originalName: string, existingNames: string[]): string => {
    return makeUniqueAttachmentName(originalName, existingNames)
  }, [])

  const attachSessionFile = React.useCallback(async (filePath: string): Promise<void> => {
    const updated = await window.electronAPI.attachFile({ sessionId, filePath })
    setAttachedFilesMap((prev) => {
      const map = new Map(prev)
      map.set(sessionId, updated)
      return map
    })
  }, [sessionId, setAttachedFilesMap])

  const preparePendingFilesForSend = React.useCallback(async (
    files: AgentPendingFile[],
    additionalDirectoriesForRun: Set<string>,
  ): Promise<PreparedAgentAttachment | null> => {
    if (files.length === 0) {
      return { referenceBlock: '', attachments: [], additionalDirectories: [] }
    }

    const workspace = workspaces.find((w) => w.id === currentWorkspaceId)
    if (!workspace) {
      toast.warning('暂时无法发送附件', {
        description: '当前 Agent 会话没有绑定有效项目。请在顶部选择项目，或新建 Agent 会话后重新上传。',
      })
      return null
    }

    // 区分三类：
    // - 剪贴板临时草稿（isClipboardDraft）：sourcePath 指向 os.tmpdir，可能被系统清理，
    //   需读取最新内容（含预览面板 autosave 的编辑）拷贝进 session 目录持久化
    // - 侧面板真实文件（仅 sourcePath）：原地引用，不复制
    // - 新上传文件（无 sourcePath）：从内存数据保存到 session 目录
    const existingFiles = files.filter((f) => f.sourcePath && !f.isClipboardDraft)
    const clipboardDrafts = files.filter((f) => f.sourcePath && f.isClipboardDraft)
    const newFiles = files.filter((f) => !f.sourcePath)

    const allRefs: Array<{ filename: string; targetPath: string; sourceFile: AgentPendingFile }> = []
    const queuedAdditionalDirectories = new Set<string>()

    // 已有路径的文件直接引用
    for (const f of existingFiles) {
      const sourcePath = f.sourcePath!
      allRefs.push({ filename: f.filename, targetPath: sourcePath, sourceFile: f })
      const parentPath = getFileParentPath(sourcePath)
      if (parentPath) {
        additionalDirectoriesForRun.add(parentPath)
        queuedAdditionalDirectories.add(parentPath)
      }
    }

    // 剪贴板草稿：读取临时文件最新内容，转为待保存数据
    const draftFilesToSave: Array<{ sourceFile: AgentPendingFile; filename: string; data: string }> = []
    const staleDraftFiles: string[] = []
    for (const f of clipboardDrafts) {
      const sourcePath = f.sourcePath!
      const parentPath = getFileParentPath(sourcePath)
      try {
        const data = await window.electronAPI.readBinaryBase64(sourcePath, {
          sessionId,
          candidateBasePaths: parentPath ? [parentPath] : undefined,
        }, MAX_ATTACHMENT_SIZE)
        if (!data) {
          staleDraftFiles.push(f.filename)
          continue
        }
        draftFilesToSave.push({ sourceFile: f, filename: f.filename, data })
      } catch (error) {
        console.error('[AgentView] 读取剪贴板草稿失败:', error)
        staleDraftFiles.push(f.filename)
      }
    }
    if (staleDraftFiles.length > 0) {
      toast.error('附件数据已失效', {
        description: `请移除后重新粘贴：${staleDraftFiles.join('、')}`,
      })
      return null
    }

    // 新上传的文件 + 剪贴板草稿一并保存到 session 目录
    const inMemoryFilesToSave = newFiles.map((f) => ({
      sourceFile: f,
      filename: f.filename,
      data: window.__pendingAgentFileData?.get(f.id) || '',
    }))
    const missingDataFiles = inMemoryFilesToSave.filter((f) => !f.data).map((f) => f.filename)
    if (missingDataFiles.length > 0) {
      toast.error('附件数据已失效', {
        description: `请移除后重新添加文件：${missingDataFiles.join('、')}`,
      })
      return null
    }

    const filesToSave = [...inMemoryFilesToSave, ...draftFilesToSave]
    if (filesToSave.length > 0) {
      try {
        const saved = await window.electronAPI.saveFilesToAgentSession({
          workspaceSlug: workspace.slug,
          sessionId,
          files: filesToSave.map(({ filename, data }) => ({ filename, data })),
        })
        saved.forEach((savedFile, index) => {
          const sourceFile = filesToSave[index]?.sourceFile
          if (!sourceFile) return
          allRefs.push({ ...savedFile, sourceFile })
        })
      } catch (error) {
        console.error('[AgentView] 保存附件到 session 失败:', error)
        toast.error('附件保存失败', {
          description: '请确认当前项目可用，或新建 Agent 会话后重新上传。',
        })
        return null
      }
    }

    if (allRefs.length === 0) {
      toast.error('附件没有成功加入消息', {
        description: '请重新上传文件，或切换到有效项目后再试。',
      })
      return null
    }

    const refs = allRefs.map((f) => `- ${f.filename}: ${f.targetPath}`).join('\n')

    for (const f of files) {
      if (f.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(f.previewUrl)
      window.__pendingAgentFileData?.delete(f.id)
    }
    setPendingFiles([])

    return {
      referenceBlock: `<attached_files>\n${refs}\n</attached_files>\n\n`,
      attachments: allRefs.map((ref) => ({
        filename: ref.filename,
        mediaType: ref.sourceFile.mediaType,
        size: ref.sourceFile.size,
        targetPath: ref.targetPath,
      })),
      additionalDirectories: Array.from(queuedAdditionalDirectories),
    }
  }, [currentWorkspaceId, sessionId, setPendingFiles, workspaces])

  const restoreQueuedAttachmentsToPending = React.useCallback((attachments?: AgentQueuedAttachment[]): void => {
    if (!attachments || attachments.length === 0) return
    setPendingFiles((prev) => [
      ...prev,
      ...attachments.map((attachment) => ({
        id: `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        filename: attachment.filename,
        mediaType: attachment.mediaType,
        size: attachment.size,
        sourcePath: attachment.targetPath,
      })),
    ])
  }, [setPendingFiles])

  /** 将 File 对象列表添加为待发送附件 */
  const addFilesAsAttachments = React.useCallback(async (files: File[], sourcePaths?: Map<File, string>): Promise<void> => {
    // 收集已有的 pending 文件名，用于去重
    const usedNames: string[] = pendingFilesRef.current.map((f) => f.filename)

    const pathBackedFiles: string[] = []
    const rejectedLargeFiles: string[] = []

    for (const file of files) {
      try {
        if (file.size > MAX_ATTACHMENT_SIZE) {
          const sourcePath = sourcePaths?.get(file)
          if (!sourcePath) {
            rejectedLargeFiles.push(file.name)
            continue
          }
          await attachSessionFile(sourcePath)

          const previewUrl = file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined
          const uniqueFilename = makeUniqueFilename(file.name, usedNames)
          usedNames.push(uniqueFilename)

          const pending: AgentPendingFile = {
            id: `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`,
            filename: uniqueFilename,
            mediaType: file.type || 'application/octet-stream',
            size: file.size,
            previewUrl,
            sourcePath,
          }

          setPendingFiles((prev) => [...prev, pending])
          pathBackedFiles.push(uniqueFilename)
          continue
        }

        const base64 = await fileToBase64(file)
        const previewUrl = file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined
        const uniqueFilename = makeUniqueFilename(file.name, usedNames)
        usedNames.push(uniqueFilename)

        const pending: AgentPendingFile = {
          id: `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          filename: uniqueFilename,
          mediaType: file.type || 'application/octet-stream',
          size: file.size,
          previewUrl,
        }

        if (!window.__pendingAgentFileData) {
          window.__pendingAgentFileData = new Map<string, string>()
        }
        window.__pendingAgentFileData.set(pending.id, base64)

        setPendingFiles((prev) => [...prev, pending])
      } catch (error) {
        console.error('[AgentView] 添加附件失败:', error)
      }
    }

    if (pathBackedFiles.length > 0) {
      toast.success(`已将大文件作为附加文件引用：${formatFileNames(pathBackedFiles)}`)
    }
    if (rejectedLargeFiles.length > 0) {
      toast.error(`以下文件超过 100MB 且无法取得本地路径，已跳过：${formatFileNames(rejectedLargeFiles)}`)
    }
  }, [attachSessionFile, makeUniqueFilename, setPendingFiles])

  const addLargeDialogFilesAsReferences = React.useCallback(async (files: FileDialogLargeFile[]): Promise<void> => {
    if (files.length === 0) return
    const usedNames: string[] = pendingFilesRef.current.map((f) => f.filename)
    const added: string[] = []
    const rejected: string[] = []

    for (const file of files) {
      try {
        await attachSessionFile(file.path)
        const uniqueFilename = makeUniqueFilename(file.filename, usedNames)
        usedNames.push(uniqueFilename)

        const pending: AgentPendingFile = {
          id: `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          filename: uniqueFilename,
          mediaType: file.mediaType,
          size: file.size,
          sourcePath: file.path,
        }

        setPendingFiles((prev) => [...prev, pending])
        added.push(uniqueFilename)
      } catch (error) {
        console.error('[AgentView] 附加大文件失败:', error)
        rejected.push(file.filename)
      }
    }

    if (added.length > 0) {
      toast.success(`已将大文件作为附加文件引用：${formatFileNames(added)}`)
    }
    if (rejected.length > 0) {
      toast.error(`以下文件附加失败，已跳过：${formatFileNames(rejected)}`)
    }
  }, [attachSessionFile, makeUniqueFilename, setPendingFiles])

  /** 将已选文件加入待发送附件，目录由外层走会话授权路径。 */
  const addDialogFilesAsAttachments = React.useCallback(async (result: FileDialogResult): Promise<void> => {
    const largeFiles = result.largeFiles ?? []
    const skippedFiles = result.skippedFiles ?? []
    const oversized: string[] = []

    for (const fileInfo of result.files) {
      if (fileInfo.size > MAX_ATTACHMENT_SIZE) {
        oversized.push(fileInfo.filename)
        continue
      }
      const previewUrl = fileInfo.mediaType.startsWith('image/')
        ? `data:${fileInfo.mediaType};base64,${fileInfo.data}`
        : undefined

      const pending: AgentPendingFile = {
        id: `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        filename: fileInfo.filename,
        mediaType: fileInfo.mediaType,
        size: fileInfo.size,
        previewUrl,
      }

      if (!window.__pendingAgentFileData) {
        window.__pendingAgentFileData = new Map<string, string>()
      }
      window.__pendingAgentFileData.set(pending.id, fileInfo.data)

      setPendingFiles((prev) => [...prev, pending])
    }

    if (oversized.length > 0) {
      toast.error(`以下文件超过 100MB 且无法取得本地路径，已跳过：${formatFileNames(oversized)}`)
    }
    await addLargeDialogFilesAsReferences(largeFiles)
    if (skippedFiles.length > 0) {
      toast.warning(`以下文件无法读取，已跳过：${formatFileNames(skippedFiles.map((file) => file.filename))}`)
    }
  }, [addLargeDialogFilesAsReferences, setPendingFiles])

  /** 打开混合选择器：文件作为附件，文件夹仅授权给当前会话。 */
  const handleAttachContent = React.useCallback(async (): Promise<void> => {
    try {
      const result = await window.electronAPI.openFileOrFolderDialog()
      const largeFiles = result.largeFiles ?? []
      const skippedFiles = result.skippedFiles ?? []
      if (result.files.length === 0 && largeFiles.length === 0 && skippedFiles.length === 0 && result.directories.length === 0) return

      await addDialogFilesAsAttachments(result)

      const attachedDirectoryNames: string[] = []
      const failedDirectoryNames: string[] = []
      for (const directory of result.directories) {
        try {
          const updated = await window.electronAPI.attachDirectory({
            sessionId,
            directoryPath: directory.path,
          })
          setAttachedDirsMap((prev) => {
            const map = new Map(prev)
            map.set(sessionId, updated)
            return map
          })
          attachedDirectoryNames.push(directory.name)
        } catch (error) {
          console.error('[AgentView] 附加文件夹失败:', error)
          failedDirectoryNames.push(directory.name)
        }
      }

      if (attachedDirectoryNames.length > 0) {
        toast.success(`已附加目录: ${formatFileNames(attachedDirectoryNames)}`)
      }
      if (failedDirectoryNames.length > 0) {
        toast.error(`以下文件夹附加失败：${formatFileNames(failedDirectoryNames)}`)
      }
    } catch (error) {
      console.error('[AgentView] 附加内容选择失败:', error)
      toast.error('附加文件或文件夹失败')
    }
  }, [addDialogFilesAsAttachments, sessionId, setAttachedDirsMap])

  /** 移除待发送文件 */
  const handleRemoveFile = React.useCallback((id: string): void => {
    setPendingFiles((prev) => {
      const file = prev.find((f) => f.id === id)
      if (file?.previewUrl?.startsWith('blob:')) {
        URL.revokeObjectURL(file.previewUrl)
      }
      window.__pendingAgentFileData?.delete(id)
      return prev.filter((f) => f.id !== id)
    })
  }, [setPendingFiles])

  /** 图片附件编辑完成：用编辑后的图替换该附件（统一转为内存图片走 __pendingAgentFileData） */
  const handleAttachmentEditComplete = React.useCallback((fileId: string, editedDataUrl: string): void => {
    const base64 = editedDataUrl.split(',')[1]
    if (!base64) return
    if (!window.__pendingAgentFileData) {
      window.__pendingAgentFileData = new Map<string, string>()
    }
    window.__pendingAgentFileData.set(fileId, base64)
    setPendingFiles((prev) => prev.map((f) => {
      if (f.id !== fileId) return f
      if (f.previewUrl?.startsWith('blob:')) {
        URL.revokeObjectURL(f.previewUrl)
      }
      return {
        ...f,
        previewUrl: editedDataUrl,
        filename: f.filename.replace(/(\.[^.]+)?$/, '') + '_edited.png',
        mediaType: 'image/png',
        size: Math.round(base64.length * 0.75),
        // 编辑后统一当作内存图片：清除文件引用，发送时从 __pendingAgentFileData 读取最新数据
        sourcePath: undefined,
        isClipboardDraft: undefined,
      }
    }))
  }, [setPendingFiles])

  const openClipboardPreviewFile = React.useCallback((filePath: string): void => {
    const parentPath = getFileParentPath(filePath)
    openPreview(sessionId, {
      filePath,
      previewOnly: true,
      readOnly: false,
      basePaths: parentPath ? [parentPath] : undefined,
    })
  }, [sessionId, openPreview])

  /** 点击 clipboard 附件时，在当前会话的临时预览标签页中显示内容 */
  const handleClipboardPreview = React.useCallback(async (file: AgentPendingFile) => {
    if (file.sourcePath) {
      openClipboardPreviewFile(file.sourcePath)
      return
    }

    const base64 = window.__pendingAgentFileData?.get(file.id)
    if (!base64) return

    try {
      // atob 解码得到二进制字符串，需用 TextDecoder 正确还原 UTF-8 文本
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
      const text = new TextDecoder('utf-8').decode(bytes)
      const tmpPath = await window.electronAPI.writeClipboardPreview(file.filename, text)
      setPendingFiles((prev) => prev.map((item) => (
        item.id === file.id ? { ...item, sourcePath: tmpPath, isClipboardDraft: true } : item
      )))
      window.__pendingAgentFileData?.delete(file.id)
      openClipboardPreviewFile(tmpPath)
    } catch (error) {
      console.error('[AgentView] clipboard 预览写入失败:', error)
    }
  }, [openClipboardPreviewFile, setPendingFiles])

  const addClipboardTextDraft = React.useCallback(async (text: string): Promise<AgentPendingFile> => {
    const draft = createClipboardTextDraft(text, pendingFilesRef.current.map((f) => f.filename))
    const tmpPath = await window.electronAPI.writeClipboardPreview(draft.filename, text)
    const pending = createClipboardPendingFile(
      draft,
      tmpPath,
      `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    )
    setPendingFiles((prev) => {
      const next = [...prev, pending]
      pendingFilesRef.current = next
      return next
    })
    return pending
  }, [setPendingFiles])

  /** 粘贴文件处理 */
  const handlePasteFiles = React.useCallback((files: File[]): void => {
    addFilesAsAttachments(files)
  }, [addFilesAsAttachments])

  /** 粘贴超长文本时转为待发送附件，避免把大段内容直接塞进输入框 */
  const handlePasteLongText = React.useCallback((text: string): void => {
    addClipboardTextDraft(text)
      .then((file) => {
        toast.success('已将超长文本转为附件', {
          description: `${file.filename}，点击附件可预览编辑。`,
        })
      })
      .catch((error) => {
        console.error('[AgentView] 超长文本转附件失败:', error)
        toast.error('超长文本转附件失败')
      })
  }, [addClipboardTextDraft])

  /** 将右侧文件面板拖入的目录附加到会话（保持 Agent 可访问）。返回是否成功。 */
  const addPanelDirectory = React.useCallback(async (dirPath: string): Promise<boolean> => {
    try {
      const updated = await window.electronAPI.attachDirectory({
        sessionId,
        directoryPath: dirPath,
      })
      setAttachedDirsMap((prev) => {
        const map = new Map(prev)
        map.set(sessionId, updated)
        return map
      })
      return true
    } catch (error) {
      console.error('[AgentView] 面板拖拽附加目录失败:', error)
      return false
    }
  }, [sessionId, setAttachedDirsMap])

  /** 拖放处理 */
  const handleDragOver = React.useCallback((e: React.DragEvent): void => {
    e.preventDefault()
    e.stopPropagation()
    const sessionReferenceDrag = isSessionReferenceDrag(e.dataTransfer)
    const draggedSessionId = getActiveSessionReferenceDragId(e.dataTransfer)
    if (
      sessionReferenceDrag
      && (draggedSessionId === sessionId || isComposerDisabled)
    ) {
      e.dataTransfer.dropEffect = 'none'
      setIsDragOver(false)
      return
    }
    e.dataTransfer.dropEffect = 'copy'
    setIsDragOver(true)
  }, [isComposerDisabled, sessionId])

  const handleDragLeave = React.useCallback((e: React.DragEvent): void => {
    e.preventDefault()
    e.stopPropagation()
    setIsDragOver(false)
  }, [])

  const handleDrop = React.useCallback(async (e: React.DragEvent): Promise<void> => {
    e.preventDefault()
    e.stopPropagation()
    setIsDragOver(false)
    clearSessionReferenceDragState()

    // 左侧 Agent 会话行拖入：复用键盘 & 菜单生成的 session mention chip。
    const draggedSession = getSessionReferenceDragData(e.dataTransfer)
    if (draggedSession) {
      if (isComposerDisabled) return
      if (!canReferenceDraggedSession(draggedSession, sessionId)) {
        toast.warning('不能引用当前会话')
        return
      }
      richTextInputRef.current?.insertSessionMention(draggedSession)
      return
    }

    // 优先识别右侧文件面板的自定义拖拽载荷（会话文件 / 项目文件引用）
    // 文件直接插入引用；文件夹先附加到会话（Agent 可访问），附加成功后才插入引用，
    // 避免失败时留下 Agent 无法访问的无效引用。
    const panelItems = getFilePanelDragData(e.dataTransfer)
    if (panelItems && panelItems.length > 0) {
      const files = panelItems.filter((item) => !item.isDirectory)
      const dirs = panelItems.filter((item) => item.isDirectory)
      if (files.length > 0) {
        richTextInputRef.current?.insertFileMentions(files)
      }
      for (const dir of dirs) {
        const ok = await addPanelDirectory(dir.path)
        if (ok) {
          richTextInputRef.current?.insertFileMentions([dir])
        }
      }
      return
    }

    const droppedFiles = Array.from(e.dataTransfer.files)
    if (droppedFiles.length === 0) return

    // 通过 preload 的 webUtils.getPathForFile 获取真实路径
    const pathMap = new Map<string, File>()
    const paths: string[] = []
    for (const f of droppedFiles) {
      try {
        const p = window.electronAPI.getPathForFile(f)
        if (p) {
          paths.push(p)
          pathMap.set(p, f)
        }
      } catch { /* 无法获取路径时忽略 */ }
    }

    if (paths.length > 0) {
      try {
        // 通过主进程检测目录 vs 文件
        const { directories, files: filePaths } = await window.electronAPI.checkPathsType(paths)

        // 拖拽的文件夹：附加到会话 + 插入可见的文件夹引用（与右侧面板拖拽体验一致）
        for (const dirPath of directories) {
          try {
            const updated = await window.electronAPI.attachDirectory({
              sessionId,
              directoryPath: dirPath,
            })
            setAttachedDirsMap((prev) => {
              const map = new Map(prev)
              map.set(sessionId, updated)
              return map
            })
            const dirName = dirPath.split(/[\\/]/).pop() || dirPath
            // 在输入框插入文件夹引用 chip（Agent 通过附加目录可访问）
            richTextInputRef.current?.insertFileMentions([{
              path: dirPath,
              name: dirName,
              isDirectory: true,
              scope: 'project',
            }])
            toast.success(`已附加目录: ${dirName}`)
          } catch (error) {
            console.error('[AgentView] 拖拽附加文件夹失败:', error)
          }
        }

        // 普通文件：复制到会话私有目录后插入 @ 引用（方案 B）
        // 引用指向会话私有工作目录内的副本路径，Agent 通过会话私有目录即可访问，
        // 与右侧面板拖拽/键盘 @ 引用保持一致；超大文件或无项目时回退附件逻辑。
        const regularFiles = filePaths.map((p) => pathMap.get(p)!).filter(Boolean)
        if (regularFiles.length > 0) {
          const sourcePaths = new Map<File, string>()
          for (const path of filePaths) {
            const file = pathMap.get(path)
            if (file) sourcePaths.set(file, path)
          }

          const workspace = workspaces.find((w) => w.id === currentWorkspaceId)
          const canSave = Boolean(workspace?.slug)
          const savedRefs: Array<{ path: string; name: string }> = []
          const fallbackFiles: File[] = []

          for (const file of regularFiles) {
            if (!canSave || file.size > MAX_ATTACHMENT_SIZE) {
              fallbackFiles.push(file)
              continue
            }
            try {
              const data = await fileToBase64(file)
              const saved = await window.electronAPI.saveFilesToAgentSession({
                workspaceSlug: workspace!.slug,
                sessionId,
                files: [{ filename: file.name, data }],
              })
              if (saved && saved.length > 0) {
                const [savedFile] = saved
                if (savedFile) {
                  savedRefs.push({ path: savedFile.targetPath, name: savedFile.filename })
                } else {
                  fallbackFiles.push(file)
                }
              } else {
                fallbackFiles.push(file)
              }
            } catch (error) {
              console.error('[AgentView] 外部文件复制到会话目录失败:', error)
              fallbackFiles.push(file)
            }
          }

          if (savedRefs.length > 0) {
            richTextInputRef.current?.insertFileMentions(savedRefs.map((r) => ({
              path: r.path,
              name: r.name,
              isDirectory: false,
              scope: 'session',
            })))
            toast.success(`已引用 ${savedRefs.length} 个文件`)
          }
          if (fallbackFiles.length > 0) {
            addFilesAsAttachments(fallbackFiles, sourcePaths)
          }
        }
      } catch (error) {
        console.error('[AgentView] 路径检测失败，回退处理:', error)
        addFilesAsAttachments(droppedFiles)
      }
    } else {
      // 无路径信息：回退，所有项按普通文件处理
      addFilesAsAttachments(droppedFiles)
    }
  }, [sessionId, addFilesAsAttachments, addPanelDirectory, setAttachedDirsMap, workspaces, currentWorkspaceId, isComposerDisabled])

  /** ModelSelector 选择回调 */
  const handleModelSelect = React.useCallback((option: ModelOption): void => {
    // 运行中的 Agent query 会继续使用启动时的模型；这里只更新会话配置，供本轮结束后的下一轮使用。
    const modelSwitchDeferred = streaming || backgroundWaiting

    // 更新当前会话的 per-session 配置
    setSessionChannelMap((prev) => {
      const map = new Map(prev)
      map.set(sessionId, option.channelId)
      return map
    })
    setSessionModelMap((prev) => {
      const map = new Map(prev)
      map.set(sessionId, option.modelId)
      return map
    })
    setAgentSessions((prev) => prev.map((session) => (
      session.id === sessionId
        ? { ...session, channelId: option.channelId, modelId: option.modelId }
        : session
    )))

    // 空闲切换时清除旧的 contextWindow，让下一轮 result 重新提供真实值。
    // 运行中不能清除：当前轮仍在使用旧模型，旧模型的用量显示应保持稳定。
    if (!modelSwitchDeferred) {
      setStreamingStates((prev) => {
        const state = prev.get(sessionId)
        if (!state) return prev
        const map = new Map(prev)
        map.set(sessionId, { ...state, contextWindow: undefined, contextWindowSource: undefined })
        return map
      })
    }

    // 同时更新全局默认值（新会话继承）
    setDefaultChannelId(option.channelId)
    setDefaultModelId(option.modelId)

    // 持久化到设置
    window.electronAPI.updateSettings({
      agentChannelId: option.channelId,
      agentModelId: option.modelId,
    }).catch(console.error)

    window.electronAPI.updateAgentSessionModel(sessionId, option.channelId, option.modelId)
      .then((updated) => {
        setAgentSessions((prev) => prev.map((session) => (
          session.id === updated.id ? updated : session
        )))
      })
      .catch(console.error)

    if (modelSwitchDeferred) {
      toast.info('模型已切换，本轮结束后生效')
    }
  }, [sessionId, streaming, backgroundWaiting, setSessionChannelMap, setSessionModelMap, setDefaultChannelId, setDefaultModelId, setAgentSessions])

  /** 人设选择回调：持久化到会话 meta，下一轮生效（系统提示词每轮重建，无需重建会话） */
  const handlePersonaSelect = React.useCallback((personaId: string): void => {
    const previousSessionMeta = sessionMeta
    setAgentSessions((prev) => prev.map((item) => (
      item.id === sessionId ? { ...item, personaId, updatedAt: Date.now() } : item
    )))
    window.electronAPI.updateAgentSessionPersona(sessionId, personaId)
      .then((updated) => {
        setAgentSessions((prev) => prev.map((item) => item.id === sessionId ? updated : item))
      })
      .catch((error) => {
        console.error('[AgentView] 更新人设失败:', error)
        if (previousSessionMeta) {
          setAgentSessions((prev) => prev.map((item) => item.id === sessionId ? previousSessionMeta : item))
        }
        toast.error('人设切换失败')
      })
  }, [sessionId, sessionMeta, setAgentSessions])

  /** 协作策略变更请求序号：防止连续快速操作时旧响应覆盖新乐观状态 */
  const delegationPolicySeqRef = React.useRef(0)

  /** 协作策略变更：乐观写入会话列表，主进程持久化成功后用返回 meta 覆盖，失败回滚 */
  const handleDelegationPolicyChange = React.useCallback((policy: AgentDelegationPolicy | null): void => {
    const seq = ++delegationPolicySeqRef.current
    const previousSessionMeta = sessionMeta
    setAgentSessions((prev) => prev.map((item) => (
      item.id === sessionId
        ? { ...item, delegationPolicy: policy ?? undefined, updatedAt: Date.now() }
        : item
    )))
    window.electronAPI.updateAgentSessionDelegationPolicy(sessionId, policy)
      .then((updated) => {
        if (delegationPolicySeqRef.current !== seq) return
        setAgentSessions((prev) => prev.map((item) => item.id === sessionId ? updated : item))
      })
      .catch((error) => {
        console.error('[AgentView] 更新协作策略失败:', error)
        if (delegationPolicySeqRef.current !== seq) return
        if (previousSessionMeta) {
          setAgentSessions((prev) => prev.map((item) => item.id === sessionId ? previousSessionMeta : item))
        }
        toast.error('协作设置更新失败')
      })
  }, [sessionId, sessionMeta, setAgentSessions])

  const handleCodexFastModeChange = React.useCallback(async (): Promise<void> => {
    if (!isCodexFastModeAvailable || streaming || backgroundWaiting || !sessionMeta) return

    const previousSessionMeta = sessionMeta
    const nextEnabled = !codexFastModeEnabled
    setAgentSessions((prev) => prev.map((item) => (
      item.id === sessionId ? { ...item, codexFastMode: nextEnabled, updatedAt: Date.now() } : item
    )))

    try {
      const updated = await window.electronAPI.updateSessionCodexFastMode(sessionId, nextEnabled)
      setAgentSessions((prev) => prev.map((item) => item.id === sessionId ? updated : item))
    } catch (error) {
      console.error('[AgentView] 切换 Codex Fast Mode 失败:', error)
      setAgentSessions((prev) => prev.map((item) => item.id === sessionId ? previousSessionMeta : item))
      toast.error('快速模式切换失败', { description: getErrorMessage(error) })
    }
  }, [backgroundWaiting, codexFastModeEnabled, isCodexFastModeAvailable, sessionId, sessionMeta, setAgentSessions, streaming])

  /**
   * 更新本会话的 Live Compact 控制态（enabled / frozen / preset）。
   * 乐观更新后若 IPC 失败则回滚并弹错误提示。
   */
  const handleLiveCompactControl = React.useCallback(async (patch: {
    enabled?: boolean
    frozen?: boolean
    preset?: 'latest' | 'paper-v1' | 'experimental' | null
  }): Promise<void> => {
    if (!sessionMeta || liveCompactButtonState.status === 'globalOff') return
    const previousSessionMeta = sessionMeta
    setLiveCompactSaving(true)
    setAgentSessions((prev) => prev.map((item) => (
      item.id === sessionId
        ? {
            ...item,
            ...(patch.enabled !== undefined ? { liveCompact: patch.enabled } : {}),
            ...(patch.frozen !== undefined ? { liveCompactFrozen: patch.frozen } : {}),
            ...(patch.preset === null
              ? { liveCompactPreset: undefined }
              : patch.preset !== undefined
                ? { liveCompactPreset: patch.preset }
                : {}),
            updatedAt: Date.now(),
          }
        : item
    )))
    try {
      const updated = await window.electronAPI.updateSessionLiveCompactControl({
        sessionId,
        ...patch,
      })
      setAgentSessions((prev) => prev.map((item) => item.id === sessionId ? updated : item))
      if (patch.enabled === true && (streaming || backgroundWaiting)) {
        toast.info('Live Compact 已开启，下一轮消息起生效', { id: `agent-live-compact-deferred-${sessionId}` })
      } else if (patch.frozen === true) {
        toast.success('已暂停本会话动态压缩（仍可回读原文）')
      } else if (patch.frozen === false) {
        toast.success('已恢复本会话动态压缩')
      }
    } catch (error) {
      console.error('[AgentView] 更新 Live Compact 控制态失败:', error)
      setAgentSessions((prev) => prev.map((item) => item.id === sessionId ? previousSessionMeta : item))
      toast.error('Live Compact 更新失败', { description: getErrorMessage(error) })
    } finally {
      setLiveCompactSaving(false)
    }
  }, [backgroundWaiting, liveCompactButtonState.status, sessionId, sessionMeta, setAgentSessions, streaming])

  const updateReasoningLevel = React.useCallback(async (thinkingLevel: AgentThinkingLevel): Promise<void> => {
    if (!isSessionThinkingAvailable || !sessionMeta) return

    const reasoningLevelSwitchDeferred = streaming || backgroundWaiting
    const previousSessionMeta = sessionMeta
    setAgentSessions((prev) => prev.map((item) => (
      item.id === sessionId ? { ...item, reasoningLevel: thinkingLevel, updatedAt: Date.now() } : item
    )))

    try {
      const updated = await window.electronAPI.updateSessionReasoningLevel(sessionId, thinkingLevel)
      setAgentSessions((prev) => prev.map((item) => item.id === sessionId ? updated : item))

      try {
        await window.electronAPI.updateSettings({ defaultOpenAIThinkingLevel: thinkingLevel })
      } catch (error) {
        console.error('[AgentView] 保存 OpenAI 默认思考深度失败:', error)
        toast.error('默认思考深度保存失败', { description: getErrorMessage(error) })
      }
      if (reasoningLevelSwitchDeferred) {
        toast.info('思考强度已切换，本轮结束后生效', { id: `agent-reasoning-level-deferred-${sessionId}` })
      }
    } catch (error) {
      console.error('[AgentView] 更新 OpenAI 思考深度失败:', error)
      setAgentSessions((prev) => prev.map((item) => item.id === sessionId ? previousSessionMeta : item))
      toast.error('思考深度切换失败', { description: getErrorMessage(error) })
    }
  }, [backgroundWaiting, isSessionThinkingAvailable, sessionId, sessionMeta, setAgentSessions, streaming])

  /** 构建 externalSelectedModel 给 ModelSelector */
  const computedSelectedModel = React.useMemo(() => {
    if (!agentChannelId || !agentModelId) return null
    return { channelId: agentChannelId, modelId: agentModelId }
  }, [agentChannelId, agentModelId])

  // 防止瞬态 null 传递给 ModelSelector（防御 overflow remount 时 stableModelInfoRef 丢失）
  const stableSelectedModelRef = React.useRef(computedSelectedModel)
  if (computedSelectedModel) stableSelectedModelRef.current = computedSelectedModel
  const externalSelectedModel = computedSelectedModel ?? stableSelectedModelRef.current

  /** 当前主模型信息（含显示名），供委派面板继承模式下拉框禁用回显 */
  const delegationCurrentModel = React.useMemo(() => {
    if (!externalSelectedModel) return undefined
    const channel = globalChannels.find((item) => item.id === externalSelectedModel.channelId)
    const model = channel?.models.find((item) => item.id === externalSelectedModel.modelId)
    return {
      channelId: externalSelectedModel.channelId,
      modelId: externalSelectedModel.modelId,
      modelName: model?.name ?? externalSelectedModel.modelId,
    }
  }, [externalSelectedModel, globalChannels])

  /** 发送消息 */
  const handleSend = React.useCallback(async (overrideText?: string, fromEditor = false): Promise<void> => {
    const currentDraft = store.get(agentSessionDraftsAtom).get(sessionId) ?? ''
    const text = (overrideText ?? currentDraft).trim()
    // 如果输入为空但有建议，使用建议内容
    const effectiveText = text || suggestion || ''
    const pendingFilesSnapshot = pendingFilesRef.current
    if (!messagesLoaded || (!effectiveText && pendingFilesSnapshot.length === 0) || !agentChannelId || !hasAvailableModel) return
    if (isStopping) {
      toast.info('正在停止上一轮 Agent', { description: '请等待停止完成后再发送消息。' })
      return
    }
    if (isLegacyTranscript) {
      toast.info('这是只读历史会话，请新建 Pi 会话继续')
      return
    }
    if (!streaming && messagesRefreshingRef.current) {
      toast.info('上一轮消息正在同步', {
        description: '请稍等片刻再发送；队列会在同步完成后继续。',
      })
      return
    }
    const additionalDirectoriesForRun = createBaseAdditionalDirectories()

    if (streaming) {
      // Agent 正在输出时，用户消息默认进入 Proma 托管队列，不打断当前 turn。
      const attachmentContext = pendingFilesSnapshot.length > 0
        ? await preparePendingFilesForSend(pendingFilesSnapshot, additionalDirectoriesForRun)
        : null
      if (pendingFilesSnapshot.length > 0 && !attachmentContext) return

      const quotedSelection = consumeQuotedSelection()
      const message = createAgentQueuedMessage(effectiveText, crypto.randomUUID(), Date.now(), quotedSelection, attachmentContext
        ? {
            fileReferenceBlock: attachmentContext.referenceBlock,
            attachments: attachmentContext.attachments,
            additionalDirectories: attachmentContext.additionalDirectories,
          }
        : undefined)
      const quotedSelectionBlock = quotedSelection
        ? buildQuotedSelectionBlock(quotedSelection)
        : ''
      const payload = buildQueuedMessageSendPayload(message, quotedSelectionBlock)
      const queuedInput: AgentDeferredQueueMessageInput & { dispatch: 'after_current' } = {
        queueMessageId: message.id,
        sessionId,
        userMessage: payload.sdkText,
        rawUserMessage: payload.rawText,
        channelId: agentChannelId,
        modelId: agentModelId || undefined,
        workspaceId: currentWorkspaceId || undefined,
        additionalDirectories: message.additionalDirectories,
        dispatch: 'after_current',
        mentionedSkills: payload.mentions.mentionedSkills,
        mentionedMcpServers: payload.mentions.mentionedMcpServers,
        mentionedSessionIds: payload.mentions.mentionedSessionIds,
        mentionedTodoIds: payload.mentions.mentionedTodoIds,
        mentionedCalendarEventIds: payload.mentions.mentionedCalendarEventIds,
      }
      setQueuedMessages((prev) => [...prev, message])
      void window.electronAPI.submitOrEnqueueAgentMessage(queuedInput)
        .then((result) => {
          if (result.disposition === 'started') {
            // 主进程可在 IPC 返回前已发送 started；无论两者先后都幂等清除本地投影。
            setQueuedMessages((prev) => removeQueuedMessage(prev, message.id))
          }
        })
        .catch((error) => {
          console.error('[AgentView] 主进程消息提交失败:', error)
          setQueuedMessages((prev) => removeQueuedMessage(prev, message.id))
          restoreQueuedAttachmentsToPending(message.attachments)
          if (quotedSelection) {
            setQuotedSelectionMap((prev) => {
              const map = new Map(prev)
              map.set(sessionId, quotedSelection)
              return map
            })
          }
          toast.error('消息加入队列失败', { description: String(error) })
        })
      // 入队后消息会出现在队列 UI 中，用户可见；不再弹 toast 打扰。
      if (overrideText === undefined || fromEditor) {
        setInputContent('')
        setInputHtmlContent('')
      }
      setPromptSuggestions((prev) => {
        if (!prev.has(sessionId)) return prev
        const map = new Map(prev)
        map.delete(sessionId)
        return map
      })

      return
    }

    if (backgroundWaiting) {
      // 软空闲态没有活跃输出，直接注入，无需中断。
      const attachmentContext = pendingFilesSnapshot.length > 0
        ? await preparePendingFilesForSend(pendingFilesSnapshot, additionalDirectoriesForRun)
        : null
      if (pendingFilesSnapshot.length > 0 && !attachmentContext) return

      const quotedSelection = consumeQuotedSelection()
      const message = createAgentQueuedMessage(effectiveText, crypto.randomUUID(), Date.now(), quotedSelection, attachmentContext
        ? {
            fileReferenceBlock: attachmentContext.referenceBlock,
            attachments: attachmentContext.attachments,
            additionalDirectories: attachmentContext.additionalDirectories,
          }
        : undefined)
      if (overrideText === undefined || fromEditor) {
        setInputContent('')
        setInputHtmlContent('')
      }
      setPromptSuggestions((prev) => {
        if (!prev.has(sessionId)) return prev
        const map = new Map(prev)
        map.delete(sessionId)
        return map
      })
      sendPlainTextAgentMessage(message).catch((error) => {
        console.error('[AgentView] 追加消息失败:', error)
        toast.error('追加消息失败', { description: String(error) })
        // 回滚：恢复输入框内容和建议，避免用户输入丢失
        setInputContent(effectiveText)
        setInputHtmlContent('')
        setPromptSuggestions((prev) => {
          const map = new Map(prev)
          if (suggestion) {
            map.set(sessionId, suggestion)
          } else {
            map.delete(sessionId)
          }
          return map
        })
        const failedQuotedSelection = message.quotedSelection
        if (failedQuotedSelection) {
          setQuotedSelectionMap((prev) => {
            const map = new Map(prev)
            map.set(sessionId, failedQuotedSelection)
            return map
          })
        }
        restoreQueuedAttachmentsToPending(message.attachments)
      })
      return
    }

    // 清除当前会话的错误消息
    setAgentStreamErrors((prev) => {
      if (!prev.has(sessionId)) return prev
      const map = new Map(prev)
      map.delete(sessionId)
      return map
    })

    // 清除当前会话的提示建议
    setPromptSuggestions((prev) => {
      if (!prev.has(sessionId)) return prev
      const map = new Map(prev)
      map.delete(sessionId)
      return map
    })

    // 1. 如果有 pending 文件，先保存到 session 目录
    const attachmentContext = pendingFilesSnapshot.length > 0
      ? await preparePendingFilesForSend(pendingFilesSnapshot, additionalDirectoriesForRun)
      : null
    if (pendingFilesSnapshot.length > 0 && !attachmentContext) return
    let fileReferences = attachmentContext?.referenceBlock ?? ''

    // 构建引用选中文本：内联 XML 拼入 prompt，对话框不展示（parseAttachedFiles 剥离）
    const quotedSelection = consumeQuotedSelection()
    if (quotedSelection) {
      fileReferences = fileReferences + buildQuotedSelectionBlock(quotedSelection)
    }

    // 2. 构建最终消息
    const finalMessage = fileReferences + expandAgentHistoryQuoteMentions(effectiveText)
    const mentions = parseQueuedMessageMentions(effectiveText)
    // Agent 侧使用解码后的 SDK 文本（@file 路径还原为真实路径，Agent 可读取）；
    // 历史 quote marker 仅在此刻展开为精确上下文，草稿本身始终保持可编辑 chip。
    const sdkMessage = fileReferences + expandAgentHistoryQuoteMentions(mentions.cleanedText)

    // 清除打断状态（上一轮的打断标记不再显示）
    store.set(stoppedByUserSessionsAtom, (prev: Set<string>) => {
      if (!prev.has(sessionId)) return prev
      const next = new Set(prev)
      next.delete(sessionId)
      return next
    })

    // 取消 draft 标记，让会话出现在侧边栏。主进程会在实际启动时持久化清除
    // isDraft；这里先乐观更新，避免 IPC 往返期间仍被侧栏过滤。
    setDraftSessionIds((prev: Set<string>) => {
      if (!prev.has(sessionId)) return prev
      const next = new Set(prev)
      next.delete(sessionId)
      return next
    })
    setAgentSessions((prev) => prev.map((session) => (
      session.id === sessionId && session.isDraft ? { ...session, isDraft: false } : session
    )))

    // 初始化流式状态（startedAt 由渲染进程生成，传递给主进程原样回传，确保竞态保护使用同一个值）
    const streamStartedAt = Date.now()
    setStreamingStates((prev) => {
      const map = new Map(prev)
      const existing = prev.get(sessionId)
      map.set(sessionId, {
        running: true,
        model: agentModelId || undefined,
        startedAt: streamStartedAt,
        inputTokens: existing?.inputTokens,
        contextWindow: resolveRunContextWindow(agentModelId || undefined, existing?.contextWindow),
      })
      return map
    })

    // 乐观更新：SDKMessage 格式的用户消息（Phase 4）
    const tempUserSDKMsg: SDKMessage = {
      type: 'user',
      message: {
        content: [{ type: 'text', text: finalMessage }],
      },
      parent_tool_use_id: null,
      _createdAt: Date.now(),
    } as unknown as SDKMessage
    appendOptimisticPersistedMessage(tempUserSDKMsg)

    const input: AgentSendInput = {
      sessionId,
      userMessage: sdkMessage,
      rawUserMessage: finalMessage,
      channelId: agentChannelId,
      modelId: agentModelId || undefined,
      workspaceId: currentWorkspaceId || undefined,
      startedAt: streamStartedAt,
      ...(additionalDirectoriesForRun.size > 0 && { additionalDirectories: Array.from(additionalDirectoriesForRun) }),
      ...(mentions.mentionedSkills.length > 0 && { mentionedSkills: mentions.mentionedSkills }),
      ...(mentions.mentionedMcpServers.length > 0 && { mentionedMcpServers: mentions.mentionedMcpServers }),
      ...(mentions.mentionedSessionIds.length > 0 && { mentionedSessionIds: mentions.mentionedSessionIds }),
      ...(mentions.mentionedTodoIds.length > 0 && { mentionedTodoIds: mentions.mentionedTodoIds }),
      ...(mentions.mentionedCalendarEventIds.length > 0 && { mentionedCalendarEventIds: mentions.mentionedCalendarEventIds }),
    }

    // 清空输入框（仅当发送的是用户自己输入的内容，而非推荐建议时）。
    // Enter 路径会显式传入已刷新的编辑器内容，因此也应清空。
    if (overrideText === undefined || fromEditor) {
      setInputContent('')
      setInputHtmlContent('')
    }

    window.electronAPI.sendAgentMessage(input).catch((error) => {
      console.error('[AgentView] 发送消息失败:', error)
      setStreamingStates((prev) => {
        const current = prev.get(sessionId)
        if (!current) return prev
        const map = new Map(prev)
        map.set(sessionId, { ...current, running: false })
        return map
      })
    })
  }, [createBaseAdditionalDirectories, preparePendingFilesForSend, restoreQueuedAttachmentsToPending, sessionId, agentChannelId, agentModelId, agentChannelProvider, currentWorkspaceId, streaming, backgroundWaiting, suggestion, hasAvailableModel, store, consumeQuotedSelection, setStreamingStates, setAgentStreamErrors, setPromptSuggestions, setInputContent, setDraftSessionIds, setAgentSessions, messagesLoaded, setQueuedMessages, setQuotedSelectionMap, sendPlainTextAgentMessage, isLegacyTranscript, isStopping])

  /** 停止生成。异常流未发出终态时，允许再次下发幂等的 abort 请求。 */
  const handleStop = React.useCallback((): void => {
    if (!isStopping) {
      setIsStopping(true)
      store.set(stoppedByUserSessionsAtom, (prev: Set<string>) => {
        const next = new Set(prev)
        next.add(sessionId)
        return next
      })
    }

    // 保持 running 到 STREAM_COMPLETE 到达。提前把它切成 false 会让输入框误以为
    // 已经可以开启新 run，而底层 query 尚未退出，形成重复保存的竞态。
    window.electronAPI.stopAgent(sessionId).catch((error) => {
      console.error(error)
      setIsStopping(false)
    })
  }, [isStopping, sessionId, store])

  React.useEffect(() => {
    if (!streaming) setIsStopping(false)
  }, [streaming])

  /** 手动发送 /compact 命令 */
  const handleCompact = React.useCallback((): void => {
    const isRunning = store.get(agentSessionStreamingStateAtomFamily(sessionId))?.running ?? false
    if (!agentChannelId || isRunning) return

    const streamStartedAt = Date.now()
    const localUuid = crypto.randomUUID()

    // 1. 立即注入合成用户消息（/compact 气泡立刻可见，与普通发送路径一致）
    const syntheticMsg: import('@proma/shared').SDKMessage = {
      type: 'user',
      uuid: localUuid,
      message: {
        content: [{ type: 'text', text: '/compact' }],
      },
      parent_tool_use_id: null,
      _createdAt: streamStartedAt,
    } as unknown as import('@proma/shared').SDKMessage

    store.set(agentLiveMessagesAtomFamily(sessionId), (current) => [...current, syntheticMsg])

    // 2. 初始化流式状态 + 乐观设 isCompacting=true（SDK compacting 事件之前就显示"正在压缩..."分隔符）
    setStreamingStates((prev) => {
      const map = new Map(prev)
      const current = prev.get(sessionId) ?? {
        running: true,
        model: agentModelId || undefined,
        startedAt: streamStartedAt,
      }
      map.set(sessionId, {
        ...current,
        running: true,
        startedAt: streamStartedAt,
        isCompacting: true,
        compactInFlight: true,
        contextCompaction: { status: 'running' },
      })
      return map
    })

    window.electronAPI.sendAgentMessage({
      sessionId,
      userMessage: '/compact',
      channelId: agentChannelId,
      modelId: agentModelId || undefined,
      workspaceId: currentWorkspaceId || undefined,
      startedAt: streamStartedAt,
    }).catch((error) => {
      console.error('[AgentView] /compact 发送失败:', error)
      // 回滚：移除合成用户消息 + 清除 isCompacting flag
      store.set(agentLiveMessagesAtomFamily(sessionId), (current) => {
        const next = current.filter((m) => (m as unknown as { uuid?: string }).uuid !== localUuid)
        return next.length === current.length ? current : next
      })
      setStreamingStates((prev) => {
        const map = new Map(prev)
        const current = prev.get(sessionId)
        if (!current) return prev
        map.set(sessionId, { ...current, isCompacting: false, compactInFlight: false })
        return map
      })
    })
  }, [sessionId, agentChannelId, agentModelId, currentWorkspaceId, setStreamingStates, store])

  const handleRelinkProjectRoot = React.useCallback(async (): Promise<void> => {
    if (!currentWorkspaceId) return
    try {
      const folder = await window.electronAPI.openFolderDialog()
      if (!folder) return
      const updated = await window.electronAPI.relinkAgentWorkspaceProjectRoot(currentWorkspaceId, folder.path)
      setWorkspaces((prev) => prev.map((workspace) => (workspace.id === updated.id ? updated : workspace)))
      toast.success('本地项目根已重新关联', { description: folder.path })
    } catch (error) {
      console.error('[AgentView] 重新关联本地项目根失败:', error)
      toast.error(error instanceof Error ? error.message : '重新关联项目文件夹失败')
    }
  }, [currentWorkspaceId, setWorkspaces])

  const handleRestoreProjectRoot = React.useCallback(async (): Promise<void> => {
    if (!currentWorkspaceId) return
    try {
      setRestoringProjectRoot(true)
      const updated = await window.electronAPI.restoreAgentWorkspaceProjectRoot(currentWorkspaceId)
      setWorkspaces((prev) => prev.map((workspace) => (workspace.id === updated.id ? updated : workspace)))
      toast.success('已在原路径新建空项目文件夹', { description: updated.projectRootPath })
      setRestoreProjectRootDialogOpen(false)
    } catch (error) {
      console.error('[AgentView] 恢复本地项目根失败:', error)
      toast.error(error instanceof Error ? error.message : '恢复项目文件夹失败')
    } finally {
      setRestoringProjectRoot(false)
    }
  }, [currentWorkspaceId, setWorkspaces])

  /** 重试：在当前会话中重新发送最后一条用户消息 */
  const handleRetry = React.useCallback((retryOfErrorUuid?: string): void => {
    const isRunning = store.get(agentSessionStreamingStateAtomFamily(sessionId))?.running ?? false
    if (!agentChannelId || isRunning) return

    const currentPersistedMessages = persistedSDKMessagesRef.current
    // 找到最后一条用户消息
    const lastUserRawMessage = [...currentPersistedMessages]
      .reverse()
      .map(getUserTextFromSDKMessage)
      .find((text): text is string => text !== null)
    if (!lastUserRawMessage) return
    // 重试重发给 Agent 的消息：@file 路径还原为真实路径（持久化存的是编码原文）
    const lastUserMessage = parseQueuedMessageMentions(lastUserRawMessage).cleanedText

    // 与主进程按 UUID 的原子删除同步更新当前 React 状态和 LRU cache，避免旧错误
    // 在下一轮回复开始前仍被页面渲染。旧会话没有 UUID 时保留历史，由主进程幂等处理。
    // 注意：不更新 agent-messages-revision 的服务器快照状态；本地数组因此可能短于基线条数，
    // 渲染端合并会判定无法应用 delta 并回退一次完整快照。
    const messagesAfterCleanup = removeRetriedErrorSDKMessage(currentPersistedMessages, retryOfErrorUuid)
    if (messagesAfterCleanup !== currentPersistedMessages) {
      messagesMutationVersionRef.current += 1
      persistedSDKMessagesRef.current = messagesAfterCleanup
      setPersistedSDKMessages(messagesAfterCleanup)
      setMessagesCache((prev) => setSessionMessagesCache(prev, sessionId, messagesAfterCleanup))
    }

    // 清除错误状态
    setAgentStreamErrors((prev) => {
      if (!prev.has(sessionId)) return prev
      const map = new Map(prev)
      map.delete(sessionId)
      return map
    })

    // 初始化流式状态（startedAt 由渲染进程生成，传递给主进程原样回传）
    const streamStartedAt = Date.now()
    setStreamingStates((prev) => {
      const map = new Map(prev)
      const existing = prev.get(sessionId)
      map.set(sessionId, {
        running: true,
        model: agentModelId || undefined,
        startedAt: streamStartedAt,
        inputTokens: existing?.inputTokens,
        contextWindow: resolveRunContextWindow(agentModelId || undefined, existing?.contextWindow),
      })
      return map
    })

    window.electronAPI.sendAgentMessage({
      sessionId,
      // Agent 侧使用解码后的文本（@file 真实路径）；持久化/展示保留编码原文，避免新历史记录被 \S+ 截断
      userMessage: lastUserMessage,
      rawUserMessage: lastUserRawMessage,
      channelId: agentChannelId,
      modelId: agentModelId || undefined,
      workspaceId: currentWorkspaceId || undefined,
      startedAt: streamStartedAt,
      ...(retryOfErrorUuid && { retryOfErrorUuid }),
    }).catch(console.error)
  }, [sessionId, agentChannelId, agentModelId, agentChannelProvider, currentWorkspaceId, setAgentStreamErrors, setStreamingStates, setMessagesCache, store])

  /** 在新对话继续：创建新会话 + 切换 tab + 使用 &session 引用旧会话 */
  const handleRetryInNewSession = React.useCallback(async (): Promise<void> => {
    if (!agentChannelId) return

    try {
      const meta = await window.electronAPI.createAgentSession(
        undefined, agentChannelId, currentWorkspaceId || undefined, agentModelId || undefined,
      )
      setAgentSessions((prev) => [meta, ...prev])

      // 切换到新会话 tab
      openSession('agent', meta.id, meta.title)

      // 发送引用旧会话的默认提示词，并通过 mentionedSessionIds 触发结构化会话引用注入
      const prompt = `请读取 &session:${sessionId} 的历史，然后从上个会话停止的位置继续。`
      const streamStartedAt = Date.now()

      // 初始化新会话流式状态
      setStreamingStates((prev) => {
        const map = new Map(prev)
        map.set(meta.id, {
          running: true,
          model: agentModelId || undefined,
          startedAt: streamStartedAt,
        })
        return map
      })

      window.electronAPI.sendAgentMessage({
        sessionId: meta.id,
        userMessage: prompt,
        channelId: agentChannelId,
        modelId: agentModelId || undefined,
        workspaceId: currentWorkspaceId || undefined,
        mentionedSessionIds: [sessionId],
        startedAt: streamStartedAt,
      }).catch(console.error)
    } catch (error) {
      console.error('[AgentView] 在新会话中重试失败:', error)
    }
  }, [sessionId, agentChannelId, agentModelId, currentWorkspaceId, openSession, setAgentSessions, setStreamingStates])

  /** 从回复节点创建 Pi `/tree` 探索分支，并在当前主线的右侧工作区继续。 */
  const handleFork = React.useCallback(async (upToMessageUuid: string): Promise<void> => {
    try {
      // 不传 modelId：探索必须继承分叉点的渠道与模型，不受当前全局选择器影响。
      const meta = await window.electronAPI.forkAgentSession({
        sessionId,
        upToMessageUuid,
        explorationSourceLabel: '这条 Agent 回复',
      })
      setAgentSessions((prev) => prev.some((item) => item.id === meta.id) ? prev : [meta, ...prev])
      setSideTemporaryAgentMap((prev) => {
        const openBranches = prev.get(sessionId) ?? []
        const next = new Map(prev)
        next.set(sessionId, openBranches.some((item) => item.sessionId === meta.id)
          ? openBranches
          : [...openBranches, {
              sessionId: meta.id,
              sourceMessageId: upToMessageUuid,
              sourceLabel: '这条 Agent 回复',
            }])
        return next
      })
      setSidePanelOpen(true)
      setSidePanelTabMap((prev) => new Map(prev).set(sessionId, getExplorationSidePanelTab(meta.id)))
      toast.success('已创建探索分支', {
        description: '分支继承此处之前的完整上下文；结论可带回主线。',
      })
    } catch (error) {
      console.error('[AgentView] 创建探索分支失败:', error)
      const rawMsg = error instanceof Error ? error.message : '未知错误'
      const friendlyDesc = /not found in session/i.test(rawMsg)
        ? '该消息无法作为探索起点（可能属于子代理执行过程或已被清理）。请选择主对话中的其他回复再试。'
        : rawMsg
      toast.error('创建探索分支失败', { description: friendlyDesc })
    }
  }, [sessionId, setAgentSessions, setSidePanelOpen, setSidePanelTabMap, setSideTemporaryAgentMap])

  /** 快照回退：同一会话内回退到指定消息点，截断后续对话；若来自用户消息则回填原提问与附件 */
  const [pendingRewind, setPendingRewind] = React.useState<PendingRewindTarget | null>(null)

  // 隐藏保活时收起本实例自己的模态框，避免 Radix portal 悬挂在 body 上遮挡当前会话；恢复可见后不自动弹回。
  React.useEffect(() => {
    if (active) return
    setTodoDialogOpen(false)
    setPendingRewind(null)
    setRestoreProjectRootDialogOpen(false)
  }, [active])

  const handleRewindRequest = React.useCallback((assistantMessageUuid: string): void => {
    setPendingRewind({ assistantMessageUuid })
  }, [])

  const handleUserRewindRequest = React.useCallback((
    anchorUuid: string | undefined,
    questionText: string,
    source: RetryInBranchSource,
  ): void => {
    setPendingRewind({
      assistantMessageUuid: anchorUuid,
      prefill: { questionText, source },
    })
  }, [])

  const handleReplyStewardWorker = React.useCallback((worker: StewardWorkerMessagePayload): void => {
    const prefix = `@${worker.workspaceName}（assignmentId=${worker.assignmentId}） `
    const currentDraft = store.get(agentSessionDraftsAtom).get(sessionId) ?? ''
    const nextDraft = currentDraft.trim().length > 0
      ? (currentDraft.startsWith(prefix) ? currentDraft : `${prefix}${currentDraft}`)
      : prefix
    setInputContent(nextDraft)
    setInputHtmlContent('')
    requestAnimationFrame(() => {
      inputContainerRef.current?.querySelector<HTMLElement>('.ProseMirror')?.focus()
    })
  }, [sessionId, setInputContent, setInputHtmlContent, store])

  const handleRewindConfirm = React.useCallback(async (): Promise<void> => {
    if (!pendingRewind) return
    const target = pendingRewind
    setPendingRewind(null)

    try {
      const result = await window.electronAPI.rewindSession({
        sessionId,
        assistantMessageUuid: target.assistantMessageUuid,
      })

      // 刷新消息列表
      store.set(agentMessageRefreshVersionAtomFamily(sessionId), (version) => version + 1)

      // 对话已截断，刷新基于会话消息展示的 diff；当前回退不修改文件。
      store.set(agentDiffRefreshVersionAtom, (prev) => {
        const m = new Map(prev); m.set(sessionId, (prev.get(sessionId) ?? 0) + 1); return m
      })

      let carriedNote: string | undefined
      if (target.prefill) {
        setInputContent(target.prefill.questionText)
        setInputHtmlContent('')
        const carriedFiles: AgentPendingFile[] = target.prefill.source.attachedFiles.map((file) => ({
          id: `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          filename: file.filename,
          mediaType: getMediaTypeFromFilename(file.filename),
          size: 0,
          sourcePath: file.path,
        }))
        // 无论是否带回附件都以本次回填结果为准，避免旧草稿残留的待发送附件跟随原提问发出。
        setSessionPendingFiles((prev) => {
          const next = new Map(prev)
          if (carriedFiles.length > 0) next.set(sessionId, carriedFiles)
          else next.delete(sessionId)
          return next
        })
        carriedNote = buildRewindPrefillCarriedNote(carriedFiles.length, target.prefill.source.hasQuotedSelection)
        requestAnimationFrame(() => {
          inputContainerRef.current?.querySelector<HTMLElement>('.ProseMirror')?.focus()
        })
      }

      if (result.fileRewind?.canRewind) {
        const fileCount = result.fileRewind.filesChanged?.length ?? 0
        toast.success('已回退到此处', {
          description: fileCount > 0 ? `${fileCount} 个文件已恢复` : '文件无变化',
        })
      } else if (result.fileRewind?.error) {
        toast.warning('已回退对话', {
          description: `文件恢复不可用：${result.fileRewind.error}`,
        })
      } else if (carriedNote) {
        toast.success('已回退到此处', { description: carriedNote })
      } else {
        toast.success('已回退到此处')
      }
    } catch (error) {
      console.error('[AgentView] 回退失败:', error)
      toast.error('回退失败', {
        description: error instanceof Error ? error.message : '未知错误',
      })
    }
  }, [pendingRewind, sessionId, setInputContent, setInputHtmlContent, setSessionPendingFiles, store])

  // 仅处理全局快捷键明确指向本会话的停止事件；父/子会话可同时挂载。
  // 隐藏保活实例不响应，避免后台实例误触发停止/抢占当前会话。
  React.useEffect(() => {
    const handler = (event: Event): void => {
      if (!activeRef.current) return
      const target = getStopGenerationTarget(event)
      if (target?.kind === 'agent' && target.sessionId === sessionId && streaming) handleStop()
    }
    window.addEventListener('proma:stop-generation', handler)
    return () => window.removeEventListener('proma:stop-generation', handler)
  }, [sessionId, streaming, handleStop])

  // 主会话与右侧嵌入会话可同时挂载；只响应目标 session 的聚焦请求。
  React.useEffect(() => {
    const handler = (event: Event): void => {
      if (!activeRef.current) return
      const targetSessionId = (event as CustomEvent<{ sessionId?: string }>).detail?.sessionId
      if (targetSessionId ? targetSessionId !== sessionId : store.get(currentAgentSessionIdAtom) !== sessionId) return
      const proseMirror = inputContainerRef.current?.querySelector<HTMLElement>('.ProseMirror')
      proseMirror?.focus()
    }
    window.addEventListener('proma:focus-input', handler)
    return () => window.removeEventListener('proma:focus-input', handler)
  }, [sessionId, store])

  // 监听文件面板三点菜单「引用到 Agent」事件：在输入框插入 @file 引用
  React.useEffect(() => {
    const handler = (event: Event): void => {
      if (!activeRef.current) return
      const items = (event as CustomEvent<FilePanelDragItem[]>).detail
      if (!items || items.length === 0) return
      richTextInputRef.current?.insertFileMentions(items)
    }
    window.addEventListener(INSERT_FILE_MENTION_EVENT, handler)
    return () => window.removeEventListener(INSERT_FILE_MENTION_EVENT, handler)
  }, [])

  const allAskUserRequests = useAtomValue(allPendingAskUserRequestsAtom)
  // 权限模式与计划模式已下线：只剩 AskUserQuestion 需要横幅占据输入区。
  const hasBannerOverlay = (allAskUserRequests.get(sessionId)?.length ?? 0) > 0
  const hasBlockingRequests = hasBannerOverlay
  const canSendQueuedNow = messagesLoaded && (streaming || !messagesRefreshing) && !!agentChannelId && hasAvailableModel && !hasBlockingRequests && !isStopping
  const queuedSendInFlightRef = React.useRef(false)
  const sendingQueuedMessageIdsRef = React.useRef<Set<string>>(new Set())

  const handleSendQueuedNow = React.useCallback((messageId: string): void => {
    if (!canSendQueuedNow) return
    if (!streaming && messagesRefreshingRef.current) return
    if (queuedSendInFlightRef.current || sendingQueuedMessageIdsRef.current.has(messageId)) return
    const message = queuedMessages.find((item) => item.id === messageId)
    if (!message) return

    queuedSendInFlightRef.current = true
    sendingQueuedMessageIdsRef.current.add(messageId)
    void window.electronAPI.cancelAgentQueuedMessage({ sessionId, messageId })
      .then((cancelled) => {
        if (!cancelled) {
          toast.info('消息已开始发送，无法再立即发送')
          return
        }
        setQueuedMessages((prev) => removeQueuedMessage(prev, messageId))
        return sendPlainTextAgentMessage(message).catch((error) => {
          console.error('[AgentView] 队列消息发送失败:', error)
          toast.error('队列消息发送失败', { description: String(error) })
          setQueuedMessages((prev) => restoreQueuedMessageToFront(prev, message))
        })
      })
      .catch((error) => {
        console.error('[AgentView] 取消主进程队列失败:', error)
        toast.error('队列消息操作失败', { description: String(error) })
      })
      .finally(() => {
        sendingQueuedMessageIdsRef.current.delete(messageId)
        queuedSendInFlightRef.current = false
      })
  }, [canSendQueuedNow, queuedMessages, sendPlainTextAgentMessage, setQueuedMessages, streaming])

  const handleRecallQueuedMessage = React.useCallback((messageId: string): void => {
    const message = queuedMessages.find((item) => item.id === messageId)
    if (!message) return

    void window.electronAPI.cancelAgentQueuedMessage({ sessionId, messageId })
      .then((cancelled) => {
        if (!cancelled) {
          toast.info('消息已开始发送，无法撤回')
          return
        }
        setQueuedMessages((prev) => removeQueuedMessage(prev, messageId))
        const recalledQuotedSelection = message.quotedSelection
        if (recalledQuotedSelection) {
          setQuotedSelectionMap((prev) => {
            const map = new Map(prev)
            map.set(sessionId, recalledQuotedSelection)
            return map
          })
        }
        restoreQueuedAttachmentsToPending(message.attachments)

        const currentDraft = store.get(agentSessionDraftsAtom).get(sessionId) ?? ''
        const currentDraftHtml = store.get(agentSessionDraftHtmlAtom).get(sessionId) ?? ''
        const hasDraft = currentDraft.trim().length > 0
        const nextDraft = hasDraft
          ? `${currentDraft.trimEnd()}\n\n${message.text}`
          : message.text
        setInputContent(nextDraft)

        // 已有草稿时，用「原草稿 HTML + 队列文本段落 HTML」合并，保留原草稿的 mention 等富文本节点；
        // 空草稿时留空 HTML，交给编辑器按纯文本重建（与正常输入渲染一致）。
        if (hasDraft) {
          const draftHtml = currentDraftHtml.trim().length > 0
            ? currentDraftHtml
            : queuedTextToParagraphHtml(currentDraft)
          setInputHtmlContent(`${draftHtml}${queuedTextToParagraphHtml(message.text)}`)
        } else {
          setInputHtmlContent('')
        }
      })
      .catch((error) => {
        console.warn('[AgentView] 撤回主进程队列消息失败:', error)
      })
  }, [queuedMessages, restoreQueuedAttachmentsToPending, sessionId, setInputContent, setInputHtmlContent, setQueuedMessages, setQuotedSelectionMap, store])

  const handleRemoveQueuedMessage = React.useCallback((messageId: string): void => {
    void window.electronAPI.cancelAgentQueuedMessage({ sessionId, messageId })
      .then((cancelled) => {
        if (cancelled) {
          setQueuedMessages((prev) => removeQueuedMessage(prev, messageId))
          return
        }
        toast.info('消息已开始发送，无法删除')
      })
      .catch((error) => {
        console.warn('[AgentView] 取消主进程队列失败:', error)
        toast.error('删除队列消息失败', { description: String(error) })
      })
  }, [sessionId, setQueuedMessages])

  const handleMoveQueuedMessage = React.useCallback((
    sourceId: string,
    targetId: string,
    placement: QueueDropPlacement,
  ): void => {
    void window.electronAPI.moveAgentQueuedMessage({ sessionId, sourceId, targetId, placement }).catch((error) => {
      console.warn('[AgentView] 调整主进程队列顺序失败:', error)
    })
    setQueuedMessages((prev) => moveQueuedMessage(prev, sourceId, targetId, placement))
  }, [sessionId, setQueuedMessages])

  // ===== 预览 Tab 快捷键 =====
  const setPreviewOpenMap = useSetAtom(previewPanelOpenMapAtom)

  const togglePreviewPanel = React.useCallback(() => {
    if (!activeRef.current) return
    const nextOpen = !(store.get(previewPanelOpenMapAtom).get(sessionId) ?? false)
    const currentPreviewFile = store.get(previewFileMapAtom).get(sessionId) ?? null
    if (nextOpen && currentPreviewFile) {
      // 统一交给 opener：会复用/激活对应的动态预览 Tab，而非写入旧的 `preview` 状态。
      openPreview(sessionId, currentPreviewFile)
      return
    }
    setPreviewOpenMap((previous) => {
      const next = new Map(previous)
      next.set(sessionId, false)
      return next
    })
    setSidePanelTabMap((tabs) => {
      const nextTabs = new Map(tabs)
      nextTabs.set(sessionId, 'files')
      return nextTabs
    })
  }, [openPreview, sessionId, setPreviewOpenMap, setSidePanelTabMap, store])

  // 仅当前可见实例注册全局快捷键；隐藏保活实例不得抢占切换预览面板。
  React.useEffect(() => {
    if (!active) return undefined
    return registerShortcut('toggle-preview-panel', togglePreviewPanel)
  }, [active, togglePreviewPanel])

  const [inputHasContent, setInputHasContent] = React.useState(
    () => (store.get(agentSessionDraftsAtom).get(sessionId) ?? '').trim().length > 0,
  )
  const inputHasContentRef = React.useRef(inputHasContent)
  inputHasContentRef.current = inputHasContent
  const handleInputActivity = React.useCallback((hasContent: boolean): void => {
    if (inputHasContentRef.current === hasContent) return
    inputHasContentRef.current = hasContent
    setInputHasContent(hasContent)
  }, [])
  const hasTextInput = inputHasContent
  const canSend = !isStopping && messagesLoaded && (streaming || !messagesRefreshing) && (hasTextInput || pendingFiles.length > 0 || !!suggestion) && agentChannelId !== null && hasAvailableModel && (!streaming || hasTextInput)

  const inputToolbarItems = React.useMemo<ToolbarItem[]>(() => [
    ...(isCodexFastModeAvailable ? [{
      key: 'codex-fast-mode',
      node: (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              className="h-8 min-w-10 rounded-md px-2 text-xs font-medium text-foreground/60 transition-transform hover:bg-muted/50 hover:text-foreground active:scale-[0.96]"
              onClick={handleCodexFastModeChange}
              disabled={streaming || backgroundWaiting}
              aria-pressed={codexFastModeEnabled}
            >
              {codexFastModeEnabled ? '快速' : '标准'}
            </Button>
          </TooltipTrigger>
          <TooltipContent side="top">
            <p>{codexFastModeEnabled ? '已启用快速模式：优先响应，消耗更多额度' : '开启快速模式：优先响应，消耗更多额度'}</p>
          </TooltipContent>
        </Tooltip>
      ),
    }] : []),
    {
      key: 'persona',
      node: (
        <AgentPersonaPopover
          personaId={sessionMeta?.personaId}
          onSelect={handlePersonaSelect}
        />
      ),
    },
    { key: 'speech', node: <SpeechButton className={inputToolbarButtonClass} voiceInputId={agentVoiceInputId} /> },
    {
      key: 'attach-content',
      node: (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className={inputToolbarButtonClass}
              onClick={() => void handleAttachContent()}
              aria-label="附加文件或文件夹"
            >
              <Paperclip className="size-[17px]" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="top"><p>附加文件或文件夹</p></TooltipContent>
        </Tooltip>
      ),
    },
    {
      key: 'context-usage',
      node: (
        <ContextUsageBadge
          isProcessing={streaming}
          sessionId={sessionId}
          onCompact={handleCompact}
          liveCompact={{
            buttonState: liveCompactButtonState,
            sessionLiveCompact: sessionMeta?.liveCompact,
            sessionFrozen: sessionMeta?.liveCompactFrozen === true,
            sessionPreset: sessionMeta?.liveCompactPreset,
            telemetry: sessionMeta?.liveCompactState?.penro?.telemetry,
            saving: liveCompactSaving,
            onControlChange: handleLiveCompactControl,
          }}
        />
      ),
    },
    ...(stableChannel ? [{
      key: 'channel-plan-quota',
      node: <ChannelPlanQuotaBadge channel={stableChannel} variant="toolbar" />,
    }] : []),
  ], [
    stableChannel,
    isCodexFastModeAvailable,
    codexFastModeEnabled,
    handleCodexFastModeChange,
    backgroundWaiting,
    sessionId,
    sessionMeta?.personaId,
    handlePersonaSelect,
    streaming,
    handleAttachContent,
    handleCompact,
    agentVoiceInputId,
    liveCompactButtonState,
    sessionMeta?.liveCompact,
    sessionMeta?.liveCompactFrozen,
    sessionMeta?.liveCompactPreset,
    sessionMeta?.liveCompactState?.penro?.telemetry,
    liveCompactSaving,
    handleLiveCompactControl,
  ])

  const stopControl = (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={inputToolbarDangerButtonClass}
          onClick={handleStop}
          aria-label={isStopping ? '再次停止 Agent' : '停止 Agent'}
        >
          <Square className="size-[16px]" fill="currentColor" strokeWidth={0} />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">
        <p>{isStopping ? '停止未确认，再次发送中断请求' : `停止 Agent (${getAcceleratorDisplay(getActiveAccelerator('stop-generation'))})`}</p>
      </TooltipContent>
    </Tooltip>
  )

  const sendButton = (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className={cn(
        canSend ? inputToolbarSendButtonClass : inputToolbarDisabledButtonClass
      )}
      onClick={() => {
        const latestContent = richTextInputRef.current?.getMarkdown()
        void handleSend(latestContent, true)
      }}
      disabled={!canSend}
    >
      <CornerDownLeft className="size-[22px]" />
    </Button>
  )

  const sendControl = streaming ? (
    <>
      {hasTextInput && sendButton}
      {stopControl}
    </>
  ) : sendButton

  const currentExecutionMode = resolveAgentExecutionMode(delegationPolicy)
  const executionModeLabel = EXECUTION_MODE_META[currentExecutionMode].label
  const modelTooltipExtra = isStewardWorkspace
    ? `${isSessionThinkingAvailable ? `思考：${THINKING_LEVEL_LABELS[openAIThinkingLevel]}` : (agentThinking?.type === 'adaptive' ? '思考：开启' : '思考：关闭')} · 派出执行模式：${executionModeLabel}模式（本会话：标准）`
    : `${isSessionThinkingAvailable ? `思考：${THINKING_LEVEL_LABELS[openAIThinkingLevel]}` : (agentThinking?.type === 'adaptive' ? '思考：开启' : '思考：关闭')} · ${executionModeLabel}模式`

  const inputTrailingNode = (
    <>
      <div className="flex min-w-0 items-center gap-1 [&_.model-selector-trigger>span]:max-w-[min(18rem,42vw)]">
        <ModelSelector
          externalSelectedModel={externalSelectedModel}
          onModelSelect={handleModelSelect}
          showChannelInTrigger
          // 全局打开状态只供主会话的“选择模型”引导使用；右侧嵌入会话必须保持独立，
          // 否则任一触发器打开时会同时挂载两侧的 Popover，遮挡并阻断模型切换。
          useSharedOpenState={!embedded && active}
          searchRowEnd={
            <AdvancedModeToggle
              checked={advancedModeOpen}
              onCheckedChange={setAdvancedModeOpen}
              activeExecutionMode={currentExecutionMode}
            />
          }
          footer={
            <ModelThinkingFooter
              agentThinking={agentThinking}
              onAdaptiveToggle={() => {
                const next = agentThinking?.type === 'adaptive'
                  ? { type: 'disabled' as const }
                  : { type: 'adaptive' as const }
                setAgentThinking(next)
                window.electronAPI.updateSettings({ agentThinking: next })
              }}
              leveledConfig={isSessionThinkingAvailable ? {
                thinkingLevel: openAIThinkingLevel,
                levels: openAIThinkingLevels,
                onThinkingLevelChange: (level) => { void updateReasoningLevel(level) },
              } : undefined}
            />
          }
          sidePanel={
            advancedModeOpen ? (
              <ExecutionModePanel
                policy={delegationPolicy}
                onChange={handleDelegationPolicyChange}
                currentModel={delegationCurrentModel}
                disabled={isDelegationChildSession}
                disabledReason="协作子会话不能再切换执行模式或继续委派"
                targetScope={isStewardWorkspace ? 'dispatched' : 'self'}
              />
            ) : undefined
          }
          triggerSuffix={
            <ModelTriggerMetaPills
              supportsLeveledThinking={isSessionThinkingAvailable}
              thinkingLevel={openAIThinkingLevel}
              adaptiveThinkingEnabled={agentThinking?.type === 'adaptive'}
              executionMode={currentExecutionMode}
              targetScope={isStewardWorkspace ? 'dispatched' : 'self'}
            />
          }
          tooltipExtra={modelTooltipExtra}
        />
      </div>
      {sendControl}
    </>
  )

  // 同批图片附件 — 用于大图预览时左右翻页（提取到 useMemo 避免每次渲染重建）
  const pendingImageFiles = React.useMemo(
    () => pendingFiles.filter((f) => f.mediaType.startsWith('image/') && !!f.previewUrl),
    [pendingFiles]
  )
  const imageSiblingsForPending = React.useMemo(
    () => pendingImageFiles.map((f) => ({
      previewUrl: f.previewUrl as string,
      filename: f.filename,
      onEditComplete: (editedDataUrl: string) => handleAttachmentEditComplete(f.id, editedDataUrl),
    })),
    [pendingImageFiles, handleAttachmentEditComplete]
  )

  return (
    <SkillMentionNamesProvider workspaceSlug={workspaceSlug}>
      <div
        className="flex h-full min-h-0 flex-1 min-w-0 flex-col overflow-hidden"
        onFocusCapture={markStopShortcutTarget}
        onPointerDownCapture={markStopShortcutTarget}
      >
        {/* 临时 Agent 已由右侧 Tab 表明归属，避免在窄面板重复渲染全局标题栏。 */}
        {!embedded && <AgentHeader sessionId={sessionId} />}

        <div className={cn(
          'flex min-h-0 flex-1 w-full flex-col overflow-hidden',
          embedded ? 'max-w-none' : 'max-w-[min(72rem,100%)] mx-auto',
        )}>
        {/* 消息区域 */}
        <AgentMessages
          sessionId={sessionId}
          active={active}
          sessionModelId={agentModelId || undefined}
          messagesLoaded={messagesLoaded}
          persistedSDKMessages={persistedSDKMessages}
          sessionPath={sessionPath}
          attachedDirs={allAttachedDirs}
          stoppedByUser={stoppedByUser}
          onRetry={handleRetry}
          onRetryInNewSession={handleRetryInNewSession}
          onRelinkProjectRoot={handleRelinkProjectRoot}
          onRestoreProjectRoot={handleOpenRestoreProjectRootDialog}
          onFork={embedded || isLegacyTranscript ? undefined : handleFork}
          onRetryInBranch={embedded || isLegacyTranscript ? undefined : handleUserRewindRequest}
          onRewind={isLegacyTranscript ? undefined : handleRewindRequest}
          onCreateTodo={handleOpenReplyTodoDialog}
          onCompact={handleCompact}
          onAddHistoryQuote={handleAddHistoryQuote}
          explorationEnabled={!embedded}
          onAgentHistoryQuoteClick={handleAgentHistoryQuoteClick}
          historyQuoteNavigation={historyQuoteNavigation}
          onReplyStewardWorker={handleReplyStewardWorker}
        />

        {/* AskUserQuestion 交互式问答横幅 */}
        <AskUserBanner sessionId={sessionId} />

        {/* 协作模式共享实时看板（有任务时自动出现，支持折叠） */}
        <CollaborationBoardBar sessionId={sessionId} />

        {/* 智能会话后台运行中的派发状态条（仅智能会话且有运行中任务时显示） */}
        <StewardRunningRelaysBar sessionId={sessionId} enabled={isStewardWorkspace} />

        {/* 输入区域 — 交互横幅显示时隐藏，由横幅替代 */}
        {!hasBannerOverlay && (
        <div ref={inputContainerRef} className="px-2.5 pb-2.5 md:px-[18px] md:pb-[18px]" data-input-mode="agent" data-agent-session-id={sessionId}>
          <div
            className={cn(
              'rounded-[17px] border-[0.5px] border-border bg-background/70 backdrop-blur-sm transition-all duration-200',
              isDragOver && 'border-[2px] border-dashed border-primary bg-primary/[0.03]'
            )}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
          >
            {isLegacyTranscript && (
              <div className="flex items-center justify-between gap-3 px-4 py-2 text-sm text-amber-700 dark:text-amber-300">
                <span>这是已退役 Claude runtime 的只读历史会话；原对话可查看，但不能继续、分叉或回退。</span>
                <Button size="sm" variant="outline" onClick={() => void handleRetryInNewSession()} disabled={!agentChannelId}>
                  以 Pi 新会话继续
                </Button>
              </div>
            )}

            {/* 尚未选择模型或暂无可用模型时的引导 */}
            {(!agentChannelId || !hasAvailableModel) && (
              <div className="flex items-center gap-2 px-4 py-2 text-sm text-amber-600 dark:text-amber-400">
                <Settings size={14} />
                <span>{!hasAvailableModel ? '暂无可用模型，请在设置中添加或启用渠道和模型' : '请选择模型以开始 Agent 对话'}</span>
                <button
                  type="button"
                  className="text-xs underline underline-offset-2 hover:text-foreground transition-colors"
                  onClick={() => !hasAvailableModel ? setSettingsOpen(true) : setModelSelectorOpen(true)}
                >
                  {!hasAvailableModel ? '前往设置' : '选择模型'}
                </button>
              </div>
            )}

            {/* 附件 + 引用选中文本 Chip（同排并排） */}
            {(pendingFiles.length > 0 || currentQuotedSelection) && (
              <div className="flex flex-wrap gap-2 px-3 pt-2.5 pb-1.5">
                {pendingFiles.map((file) => (
                    <AttachmentPreviewItem
                      key={file.id}
                      filename={file.filename}
                      mediaType={file.mediaType}
                      previewUrl={file.previewUrl}
                      onRemove={() => handleRemoveFile(file.id)}
                      onClick={file.filename.startsWith('clipboard-') ? () => handleClipboardPreview(file) : undefined}
                      onEditComplete={(editedDataUrl) => handleAttachmentEditComplete(file.id, editedDataUrl)}
                      imageSiblings={imageSiblingsForPending}
                      siblingIndex={pendingImageFiles.findIndex((f) => f.id === file.id)}
                    />
                  ))}
                {currentQuotedSelection && (
                  <QuotedSelectionChip
                    text={currentQuotedSelection.text}
                    filePath={currentQuotedSelection.filePath}
                    sourceLabel={currentQuotedSelection.sourceLabel}
                    onRemove={handleRemoveQuotedSelection}
                  />
                )}
              </div>
            )}

            <AgentMessageQueue
              items={queuedMessages}
              canSendNow={canSendQueuedNow}
              interruptsCurrentTurn={streaming}
              onSendNow={handleSendQueuedNow}
              onRecall={handleRecallQueuedMessage}
              onRemove={handleRemoveQueuedMessage}
              onMove={handleMoveQueuedMessage}
            />

            {/* Agent 建议提示 */}
            {suggestion && !streaming && (
              <div className="px-3 pt-2.5 pb-1.5">
                <button
                  type="button"
                  className="group flex items-start gap-2 w-full rounded-lg border border-dashed border-primary/30 bg-primary/[0.03] px-3 py-2.5 text-left text-sm transition-colors hover:border-primary/50 hover:bg-primary/[0.06]"
                  onClick={() => handleSend(suggestion)}
                >
                  <Sparkles className="size-4 shrink-0 mt-0.5 text-primary/60 group-hover:text-primary/80" />
                  <span className="flex-1 min-w-0 text-foreground/80 group-hover:text-foreground line-clamp-3">{suggestion}</span>
                  <X
                    className="size-3.5 shrink-0 mt-0.5 text-muted-foreground/40 hover:text-foreground transition-colors"
                    onClick={(e) => {
                      e.stopPropagation()
                      setPromptSuggestions((prev) => {
                        if (!prev.has(sessionId)) return prev
                        const map = new Map(prev)
                        map.delete(sessionId)
                        return map
                      })
                    }}
                  />
                </button>
              </div>
            )}

            <AgentScopedRichTextInput
              ref={richTextInputRef}
              sessionId={sessionId}
              onInputActivity={handleInputActivity}
              draftSyncDelayMs={300}
              onSubmit={handleSend}
              onPasteFiles={handlePasteFiles}
              onPasteLongText={handlePasteLongText}
              voiceInputId={agentVoiceInputId}
              longTextPasteThreshold={longTextPasteAsAttachmentEnabled ? LONG_TEXT_ATTACHMENT_THRESHOLD : undefined}
              placeholder={
                agentChannelId && hasAvailableModel
                  ? sendWithCmdEnter
                    ? '输入消息...（@ 引用文件，/ 调用 Skill，# 使用 MCP，& 引用会话，～ 引用待办/日程；⌘/Ctrl+Enter 发送）'
                    : '输入消息...（@ 引用文件，/ 调用 Skill，# 使用 MCP，& 引用会话，～ 引用待办/日程；Enter 发送）'
                  : !agentChannelId
                    ? '请先选择模型'
                    : '暂无可用模型，请先在设置中启用渠道'
              }
              disabled={isComposerDisabled}
              autoFocusTrigger={sessionId}
              collapsible
              enableMentions
              workspacePath={sessionPath}
              workspaceSlug={workspaceSlug}
              attachedDirs={workspaceMentionPaths}
              sessionAttachedDirs={sessionMentionPaths}
              sendWithCmdEnter={sendWithCmdEnter}
              onAgentHistoryQuoteClick={handleAgentHistoryQuoteClick}
            />

            {/* Footer 工具栏 — 容器变窄时尾部按钮自动折叠进「更多」Popover */}
            <InputToolbarOverflow items={inputToolbarItems} trailing={inputTrailingNode} />
          </div>
        </div>
        )}
        </div>
      </div>

    <Dialog open={active && todoDialogOpen} onOpenChange={setTodoDialogOpen}>
      <DialogContent className="max-w-lg">
        <DialogHeader><DialogTitle>标记为 Todo</DialogTitle></DialogHeader>
        <div className="space-y-4">
          <label className="grid gap-2 text-sm font-medium">任务标题
            <textarea value={todoDraftTitle} onChange={(event) => setTodoDraftTitle(event.target.value)} rows={3} className="min-h-20 w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/30" />
          </label>
          <label className="grid gap-2 text-sm font-medium">Todo 分组
            <Select value={todoGroupId} onValueChange={setTodoGroupId}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="__none__">不分组</SelectItem>{planningGroups.map((group) => <SelectItem key={group.id} value={group.id}>{group.name}</SelectItem>)}</SelectContent></Select>
          </label>
        </div>
        <DialogFooter><Button type="button" variant="ghost" onClick={() => setTodoDialogOpen(false)}>取消</Button><Button type="button" onClick={() => void handleCreateReplyTodo()} disabled={creatingTodo || !todoDraftTitle.trim()}><ListTodo size={15} />添加 Todo</Button></DialogFooter>
      </DialogContent>
    </Dialog>

    {/* 回退确认弹窗 */}
    <AlertDialog
      open={active && pendingRewind !== null}
      onOpenChange={(v) => { if (!v) setPendingRewind(null) }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>确认回退</AlertDialogTitle>
          <AlertDialogDescription>
            {pendingRewind?.prefill
              ? '回退将截断该提问及之后的所有对话，并将原提问回填到输入框（输入框现有草稿将被替换）。此操作不可撤销，确定要回退吗？'
              : '回退将截断该消息之后的所有对话。此操作不可撤销，确定要回退吗？'}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>取消</AlertDialogCancel>
          <AlertDialogAction
            onClick={handleRewindConfirm}
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
          >
            回退
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>

    <AlertDialog open={active && restoreProjectRootDialogOpen} onOpenChange={setRestoreProjectRootDialogOpen}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>在原路径新建空文件夹？</AlertDialogTitle>
          <AlertDialogDescription>
            将在该本地项目原路径创建空文件夹。此操作不会恢复被删除的文件。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={restoringProjectRoot}>取消</AlertDialogCancel>
          <AlertDialogAction disabled={restoringProjectRoot} onClick={() => void handleRestoreProjectRoot()}>
            {restoringProjectRoot ? '创建中...' : '新建空文件夹'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    </SkillMentionNamesProvider>
  )
}
