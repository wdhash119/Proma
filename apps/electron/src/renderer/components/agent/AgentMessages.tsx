/**
 * AgentMessages — Agent 消息列表
 *
 * 复用 ai-elements 的 Conversation/Message 原语组件，
 * 流式输出通过 SDK 渲染路径（MessageGroupRenderer）展示工具活动。
 */

import * as React from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import { RotateCw, AlertTriangle, CheckCircle2, Ban, ChevronDown, ChevronRight } from 'lucide-react'
import { WelcomeEmptyState } from '@/components/welcome/WelcomeEmptyState'
import {
  BasePathsProvider,
  Message,
  MessageContent,
  MessageHeader,
} from '@/components/ai-elements/message'
import {
  Conversation,
  ConversationContent,
} from '@/components/ai-elements/conversation'
import { ConversationFollowButton, ConversationFollowProvider } from '@/components/ai-elements/conversation-follow'
import { ScrollMinimap } from '@/components/ai-elements/scroll-minimap'
import type { MinimapItem } from '@/components/ai-elements/scroll-minimap'
import { useStickToBottomContext } from 'use-stick-to-bottom'
import { useAgentRunStats } from '@/hooks/use-agent-run-stats'
import type { RunStatMessage } from '@/lib/agent-run-stats'
import { formatMessageTime } from '@/lib/format-message-time'
import { resolveModelDisplayName } from '@/lib/model-logo'
import { userProfileAtom } from '@/atoms/user-profile'
import { tabMinimapCacheAtom } from '@/atoms/tab-atoms'
import { channelsAtom } from '@/atoms/channel-atoms'
import { ScrollPositionManager } from '@/hooks/useScrollPositionMemory'
import { cn } from '@/lib/utils'
import {
  createLocalSearchRecords,
  searchLocalSessionMessages,
  type LocalSearchRecord,
  type SessionMessageSearch,
} from '@/lib/session-message-search'
import { toTranscript } from '@proma/session-core'
import { Spinner } from '@/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { AssistantLogo, MessageGroupRenderer, getGroupId, getGroupPreview, extractUserText, type MessageGroup, type RetryInBranchSource } from './SDKMessageRenderer'
import { createToolLookupMapsCache, ToolLookupProvider, type ToolLookupMapsCache } from './ContentBlock'
import { createSessionScopedRenderCacheStore } from './session-scoped-render-cache'
import { buildLiveGroupSet } from './live-group-set'
import { AgentBrowserLinkProvider } from '@/components/browser/AgentBrowserLinkProvider'
import { AgentHistorySelectionLayer } from './AgentHistorySelectionLayer'
import { CompactionNotice, type ContextCompactionProgress } from './CompactionNotice'
import { AgentArtifactsBar } from './AgentArtifactsBar'
import { createMessageGroupRenderCache, filterVisibleMessageGroups, groupMessagesForRendering } from './message-group-rendering'
import type { AgentEventUsage, RetryAttempt, SDKAssistantMessage, SDKMessage, SDKSystemMessage, SDKTextBlock, SDKThinkingBlock, StewardWorkerMessagePayload } from '@proma/shared'
import { getSDKCompactStatus } from '@proma/shared'
import { agentLiveMessagesAtomFamily, agentSessionMessagesStreamStateAtomFamily, liveCompactShowEventsAtom, type AgentStreamState } from '@/atoms/agent-atoms'
import type { QuotedSelection } from '@/atoms/preview-atoms'
import { pendingScrollToMessageAtom } from '@/atoms/search-atoms'
import {
  EARLIER_HISTORY_PRELOAD_MARGIN,
  createMessageGroupWindowState,
  findMessageGroupIndexByMessageId,
  formatShowEarlierMessagesLabel,
  reconcileMessageGroupWindowSession,
  resolveDefaultWindowStart,
  resolveExpandedWindowStart,
  resolveMessageGroupWindow,
  resolveWindowStartForGroupIndex,
  type MessageGroupWindowState,
} from '@/lib/agent-message-window'
import {
  JUMP_HIGHLIGHT_CLASS,
  JUMP_HIGHLIGHT_DURATION_MS,
  JUMP_TARGET_MAX_RETRY_FRAMES,
  clearPendingScrollToMessageIfCurrent,
  findMessageElement,
  shouldConsumePendingScrollToMessage,
} from '@/lib/search-jump-target'

function stableStringify(value: unknown): string {
  if (value == null || typeof value !== 'object') return JSON.stringify(value) ?? String(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`
}

/** 消息对象引用 → 稳定 key 缓存，避免内容相同的消息产生重复 key */
const stableKeyCache = new WeakMap<object, string>()
let stableKeyFallbackCounter = 0

function getSDKMessageStableKey(message: SDKMessage): string {
  const record = message as Record<string, unknown>
  if (typeof record.uuid === 'string' && record.uuid.length > 0) {
    return `${message.type}:uuid:${record.uuid}`
  }

  // 已缓存的消息对象直接返回，保证跨渲染稳定
  if (stableKeyCache.has(message)) {
    return stableKeyCache.get(message)!
  }

  const parentToolUseId = typeof record.parent_tool_use_id === 'string'
    ? record.parent_tool_use_id
    : ''
  const sessionId = typeof record.session_id === 'string' ? record.session_id : ''

  let key: string

  if (message.type === 'result') {
    const result = record as { subtype?: unknown; terminal_reason?: unknown; result?: unknown }
    key = `result:${sessionId}:${String(result.subtype ?? '')}:${String(result.terminal_reason ?? '')}:${String(result.result ?? '')}:${++stableKeyFallbackCounter}`
  } else if (message.type === 'system') {
    const sys = record as { subtype?: unknown; task_id?: unknown; tool_use_id?: unknown }
    key = `system:${sessionId}:${String(sys.subtype ?? '')}:${String(sys.task_id ?? '')}:${String(sys.tool_use_id ?? '')}:${stableStringify(record)}:${++stableKeyFallbackCounter}`
  } else if ('message' in record) {
    const inner = record.message as { content?: unknown } | undefined
    key = `${message.type}:${sessionId}:${parentToolUseId}:${stableStringify(inner?.content)}:${++stableKeyFallbackCounter}`
  } else {
    key = `${message.type}:${sessionId}:${parentToolUseId}:${stableStringify(record)}:${++stableKeyFallbackCounter}`
  }

  stableKeyCache.set(message, key)
  return key
}

const EMPTY_SDK_MESSAGES: SDKMessage[] = []

type LiveMessageApplyRecord =
  | { kind: 'appended'; key: string | null }
  | { kind: 'replaced'; key: string; index: number; previous: SDKMessage }

/** 持久化 + live 消息合并缓存：流式 delta 只重算公共前缀之后的尾部消息。 */
interface SDKMessagesMergeCache {
  persistedInput: SDKMessage[] | null
  liveInput: SDKMessage[] | null
  working: SDKMessage[]
  workingIndexByKey: Map<string, number>
  liveRollback: LiveMessageApplyRecord[]
  snapshot: SDKMessage[]
}

export function createSDKMessagesMergeCache(): SDKMessagesMergeCache {
  return {
    persistedInput: null,
    liveInput: null,
    working: [],
    workingIndexByKey: new Map(),
    liveRollback: [],
    snapshot: [],
  }
}

function stampSDKMessageStableKey(message: SDKMessage): SDKMessage {
  const key = getSDKMessageStableKey(message)
  const record = message as Record<string, unknown>
  // 已标记且未变化时不重写：对老世代消息对象的属性写入会触发 GC 写屏障，
  // 在数百条历史 × 高频 partial 下形成持续开销。
  if (record._promaStableKey !== key) record._promaStableKey = key
  return message
}

/**
 * 合并持久化 + 实时 SDKMessage：同一 UUID 的 live 消息替换历史快照，避免
 * 历史会话快速续跑时 live atom 尚未清空而把同一 assistant 渲染两次。
 *
 * 增量策略：persisted 引用未变时保留已压标的历史段，仅回退 live 变更下标之后的应用记录再重新应用；
 * 每次变化返回新的快照数组，旧快照不被后续回退改动。
 */
export function mergePersistedAndLiveSDKMessages(
  persistedInput: SDKMessage[] | undefined,
  liveInput: SDKMessage[] | undefined,
  cache: SDKMessagesMergeCache,
): SDKMessage[] {
  // 空数组统一归一到同一常量：调用方每次传入新的 [] 时也不会触发无意义的缓存失效。
  const persisted = persistedInput && persistedInput.length > 0 ? persistedInput : EMPTY_SDK_MESSAGES
  const live = liveInput && liveInput.length > 0 ? liveInput : EMPTY_SDK_MESSAGES
  if (cache.persistedInput === persisted && cache.liveInput === live) {
    return cache.snapshot
  }

  if (cache.persistedInput !== persisted) {
    const stamped: SDKMessage[] = []
    const indexes = new Map<string, number>()
    for (const source of persisted) {
      const message = stampSDKMessageStableKey(source)
      const record = message as Record<string, unknown>
      const uuid = record.uuid
      if (typeof uuid === 'string' && uuid.length > 0) {
        const key = record._promaStableKey as string
        const existingIndex = indexes.get(key)
        if (existingIndex != null) {
          stamped[existingIndex] = message
          continue
        }
        indexes.set(key, stamped.length)
      }
      stamped.push(message)
    }
    cache.working = stamped
    cache.workingIndexByKey = indexes
    cache.liveRollback = []
    cache.liveInput = null
  }

  const previousLive = cache.liveInput
  let commonPrefix = 0
  if (previousLive) {
    const limit = Math.min(previousLive.length, live.length, cache.liveRollback.length)
    while (commonPrefix < limit && previousLive[commonPrefix] === live[commonPrefix]) {
      commonPrefix += 1
    }
  }

  for (let index = cache.liveRollback.length - 1; index >= commonPrefix; index--) {
    const record = cache.liveRollback[index]!
    if (record.kind === 'appended') {
      const lastIndex = cache.working.length - 1
      cache.working.pop()
      if (record.key !== null && cache.workingIndexByKey.get(record.key) === lastIndex) {
        cache.workingIndexByKey.delete(record.key)
      }
      continue
    }
    cache.working[record.index] = record.previous
    cache.workingIndexByKey.set(record.key, record.index)
  }
  cache.liveRollback.length = commonPrefix

  for (let index = commonPrefix; index < live.length; index++) {
    const message = stampSDKMessageStableKey(live[index]!)
    const record = message as Record<string, unknown>
    const uuid = record.uuid
    if (typeof uuid === 'string' && uuid.length > 0) {
      const key = record._promaStableKey as string
      const existingIndex = cache.workingIndexByKey.get(key)
      if (existingIndex != null) {
        cache.liveRollback.push({ kind: 'replaced', key, index: existingIndex, previous: cache.working[existingIndex]! })
        cache.working[existingIndex] = message
        continue
      }
      cache.liveRollback.push({ kind: 'appended', key })
      cache.workingIndexByKey.set(key, cache.working.length)
      cache.working.push(message)
      continue
    }
    cache.liveRollback.push({ kind: 'appended', key: null })
    cache.working.push(message)
  }

  cache.persistedInput = persisted
  cache.liveInput = live
  cache.snapshot = cache.working.slice()
  return cache.snapshot
}

/** 跨 turn task_notification 稳定签名缓存：流式 delta 只扫描消息末尾变化段。 */
interface TaskNotificationSignatureCache {
  messages: SDKMessage[] | null
  /** 每个消息下标处理完后累计的 notification key 数量，用于回退时 O(1) 截断 keys */
  cumulativeKeyCounts: number[]
  keys: string[]
  signature: string
}

export function createTaskNotificationSignatureCache(): TaskNotificationSignatureCache {
  return { messages: null, cumulativeKeyCounts: [], keys: [], signature: '' }
}

export function computeTaskNotificationSignature(
  messages: SDKMessage[],
  cache: TaskNotificationSignatureCache,
): string {
  if (messages.length === 0) {
    if (cache.messages !== EMPTY_SDK_MESSAGES) {
      cache.messages = EMPTY_SDK_MESSAGES
      cache.cumulativeKeyCounts.length = 0
      cache.keys.length = 0
      cache.signature = ''
    }
    return cache.signature
  }
  if (cache.messages === messages) return cache.signature
  const previous = cache.messages ?? EMPTY_SDK_MESSAGES
  const limit = Math.min(previous.length, messages.length, cache.cumulativeKeyCounts.length)
  let commonPrefix = 0
  while (commonPrefix < limit && previous[commonPrefix] === messages[commonPrefix]) {
    commonPrefix += 1
  }

  const previousKeyCount = cache.keys.length
  const prefixKeyCount = commonPrefix === 0 ? 0 : (cache.cumulativeKeyCounts[commonPrefix - 1] ?? 0)
  const previousSuffixKeyCount = previousKeyCount - prefixKeyCount
  cache.keys.length = prefixKeyCount
  cache.cumulativeKeyCounts.length = commonPrefix

  let keyCount = prefixKeyCount
  for (let index = commonPrefix; index < messages.length; index++) {
    const message = messages[index]!
    if (message.type === 'system' && message.subtype === 'task_notification') {
      cache.keys.push(getSDKMessageStableKey(message))
      keyCount = cache.keys.length
    }
    cache.cumulativeKeyCounts.push(keyCount)
  }

  const addedKeyCount = keyCount - prefixKeyCount
  if (previousSuffixKeyCount > 0 || addedKeyCount > 0) {
    cache.signature = cache.keys.join('\u0000')
  }
  cache.messages = messages
  return cache.signature
}

type MessageGroupRenderCacheValue = ReturnType<typeof createMessageGroupRenderCache>

interface SessionGroupingInput {
  messages: SDKMessage[]
  sessionModelId: string | undefined
  streaming: boolean
}

/**
 * 结构派生缓存的输入身份：结构快照（数组长度与全部元素引用）+ 用户头像 + 事件显隐。
 * 任一输入变化都必须重算，只有全部一致时才复用上次派生结果。
 */
interface SessionStructureDerivedInput {
  readonly groups: readonly MessageGroup[]
  readonly avatar: string | undefined
  readonly showEvents: boolean
}

/**
 * 由结构快照派生的会话级结果：本地搜索记录（toTranscript + 规范化）、迷你地图条目
 * （getGroupPreview）与 turn 编号表。三者只依赖结构快照，与流式 token 无关，
 * 因此可以随会话缓存跨挂载复用，切回历史会话不必重新解析整段历史全文。
 */
export interface SessionStructureDerived {
  readonly localSearchRecords: LocalSearchRecord[]
  readonly minimapItems: MinimapItem[]
  readonly groupHistoryTurns: Map<string, number>
}

/**
 * 单个会话在 AgentMessages 中复用的派生缓存集合。
 *
 * 四项缓存（消息合并、task_notification 签名、工具查找索引、消息分组）都只依赖
 * 「消息数组引用/内容 + sessionModelId + streaming」确定结果，内部通过数组与元素引用前缀校验
 * 发现变化并回退重算；因此按 sessionId 跨挂载保留不会返回陈旧结果。
 */
interface AgentMessagesSessionCache {
  readonly sessionId: string
  readonly mergeCache: SDKMessagesMergeCache
  readonly notificationSignatureCache: TaskNotificationSignatureCache
  readonly toolLookupMapsCache: ToolLookupMapsCache
  messageGroupCache: MessageGroupRenderCacheValue
  groupingInput: SessionGroupingInput | null
  groupingResult: MessageGroup[]
  structureInput: SessionStructureDerivedInput | null
  structureDerived: SessionStructureDerived | null
}

/** 渲染缓存保留的会话数量上限：超出后淘汰最久未访问的会话。 */
export const AGENT_MESSAGES_SESSION_CACHE_LIMIT = 16

const agentMessagesSessionCacheStore = createSessionScopedRenderCacheStore<AgentMessagesSessionCache>(
  AGENT_MESSAGES_SESSION_CACHE_LIMIT,
)

/**
 * 取得会话的渲染缓存集合并刷新 LRU 热度。
 *
 * 会话切走再切回（AgentMessages 卸载后重新挂载）时直接复用上次的合并/签名/工具索引/分组缓存，
 * 不必重新标记历史消息稳定 key、重建工具索引；组件实例复用但 sessionId 变化时按 key 切换条目。
 */
export function getAgentMessagesSessionCache(sessionId: string): AgentMessagesSessionCache {
  return agentMessagesSessionCacheStore.get(sessionId, (id) => ({
    sessionId: id,
    mergeCache: createSDKMessagesMergeCache(),
    notificationSignatureCache: createTaskNotificationSignatureCache(),
    toolLookupMapsCache: createToolLookupMapsCache(),
    messageGroupCache: createMessageGroupRenderCache(),
    groupingInput: null,
    groupingResult: [],
    structureInput: null,
    structureDerived: null,
  }))
}

/** 只读查看会话缓存（不刷新 LRU 热度）。 */
export function peekAgentMessagesSessionCache(sessionId: string): AgentMessagesSessionCache | undefined {
  return agentMessagesSessionCacheStore.peek(sessionId)
}

/** 清除单个会话的渲染缓存；用于会话删除后的清理（不调用也不影响正确性，仅延迟释放内存）。 */
export function removeAgentMessagesSessionCache(sessionId: string): boolean {
  return agentMessagesSessionCacheStore.remove(sessionId)
}

/** 清空全部会话的渲染缓存（测试与重置场景）。 */
export function clearAgentMessagesSessionCaches(): void {
  agentMessagesSessionCacheStore.clear()
}

/** 当前保留的会话渲染缓存数量。 */
export function getAgentMessagesSessionCacheSize(): number {
  return agentMessagesSessionCacheStore.size()
}

/**
 * 会话级消息分组：输入引用（合并结果数组、模型、流式态）未变化时直接复用上次分组结果，
 * 切回历史会话不必重跑完整 groupIntoTurns；输入变化时交由 groupMessagesForRendering
 * 的公共前缀增量路径处理。
 */
export function resolveSessionMessageGroups(
  sessionCache: AgentMessagesSessionCache,
  messages: SDKMessage[],
  sessionModelId: string | undefined,
  streaming: boolean,
): MessageGroup[] {
  const previous = sessionCache.groupingInput
  if (
    previous !== null
    && previous.messages === messages
    && previous.sessionModelId === sessionModelId
    && previous.streaming === streaming
  ) {
    return sessionCache.groupingResult
  }

  const result = groupMessagesForRendering(messages, sessionModelId, streaming, sessionCache.messageGroupCache)
  sessionCache.messageGroupCache = result.cache
  sessionCache.groupingInput = { messages, sessionModelId, streaming }
  sessionCache.groupingResult = result.groups
  return result.groups
}

/** 结构派生缓存键比对：长度、全部元素引用、头像与事件显隐都必须一致。 */
function haveSameStructureInput(
  previous: SessionStructureDerivedInput,
  groups: readonly MessageGroup[],
  avatar: string | undefined,
  showEvents: boolean,
): boolean {
  if (previous.avatar !== avatar || previous.showEvents !== showEvents) return false
  if (previous.groups.length !== groups.length) return false
  for (let index = 0; index < groups.length; index++) {
    if (previous.groups[index] !== groups[index]) return false
  }
  return true
}

function buildStructureDerived(
  groups: MessageGroup[],
  avatar: string | undefined,
): SessionStructureDerived {
  const transcript = toTranscript(groups)
  const localSearchRecords = createLocalSearchRecords(transcript.map((turn, index) => ({
    messageId: getGroupId(groups[index]!),
    role: turn.role,
    text: turn.text,
  })))
  const minimapItems: MinimapItem[] = groups.map((group) => ({
    id: getGroupId(group),
    role: group.type === 'user' ? 'user' as const
      : group.type === 'system' ? 'status' as const
      : 'assistant' as const,
    preview: getGroupPreview(group),
    avatar: group.type === 'user' ? avatar : undefined,
    model: group.type === 'assistant-turn' ? group.model : undefined,
  }))
  // turn 在消息渲染时一次性标注到 DOM；历史划选只需读取锚点属性，绝不回扫全部消息。
  const groupHistoryTurns = new Map<string, number>()
  let turn = 0
  for (const group of groups) {
    if (group.type === 'user') turn += 1
    groupHistoryTurns.set(getGroupId(group), Math.max(turn, 1))
  }
  return { localSearchRecords, minimapItems, groupHistoryTurns }
}

/**
 * 会话级结构派生：输入身份未变化时直接复用上次结果，结构快照、头像或事件显隐变化时重算。
 * 与 resolveSessionMessageGroups 同样按会话缓存跨挂载保留，且不返回陈旧结果。
 */
export function resolveSessionStructureDerived(
  sessionCache: AgentMessagesSessionCache,
  structuralGroups: MessageGroup[],
  avatar: string | undefined,
  showEvents: boolean,
): SessionStructureDerived {
  const previousInput = sessionCache.structureInput
  const previousDerived = sessionCache.structureDerived
  if (
    previousInput !== null
    && previousDerived !== null
    && haveSameStructureInput(previousInput, structuralGroups, avatar, showEvents)
  ) {
    return previousDerived
  }

  const derived = buildStructureDerived(structuralGroups, avatar)
  sessionCache.structureInput = { groups: structuralGroups, avatar, showEvents }
  sessionCache.structureDerived = derived
  return derived
}

export function isCompactionControlHistoryGroup(group: MessageGroup): boolean {
  if (group.type === 'system') return getSDKCompactStatus(group.message) != null
  return group.type === 'user' && (extractUserText(group.message) ?? '').trim() === '/compact'
}

function hasRenderableAssistantMessage(message: SDKAssistantMessage): boolean {
  if (message.error != null) return true

  return message.message.content.some((block) => {
    if (block.type === 'text') return Boolean((block as SDKTextBlock).text)
    if (block.type === 'thinking') return Boolean((block as SDKThinkingBlock).thinking)
    return true
  })
}

export function hasRenderableAssistantTurnContent(group: MessageGroup): boolean {
  return group.type === 'assistant-turn' && group.assistantMessages.some(hasRenderableAssistantMessage)
}

export function shouldRenderLiveAssistantTurn(group: MessageGroup, isLive: boolean): boolean {
  return !isLive || group.type !== 'assistant-turn' || hasRenderableAssistantTurnContent(group)
}

export function getContextCompactionProgress(
  messages: SDKMessage[],
  isCompacting: boolean | undefined,
  streamCompaction: AgentStreamState['contextCompaction'] | undefined,
): ContextCompactionProgress | undefined {
  const latestStatusIndex = messages.findLastIndex((message) =>
    message.type === 'system' && getSDKCompactStatus(message as SDKSystemMessage) != null,
  )
  const latestStatus = latestStatusIndex >= 0
    ? messages[latestStatusIndex] as SDKSystemMessage
    : undefined
  const status = latestStatus ? getSDKCompactStatus(latestStatus) : undefined
  // Pi 会在同一个 stream 内续跑压缩前的任务。压缩边界后的 assistant、user 或普通系统消息都属于新工作，
  // 终态状态（无论来自 atom 还是 liveMessages）都不能继续抢占新的正常进度。
  const hasResumedWork = latestStatusIndex >= 0
    && messages.slice(latestStatusIndex + 1).some((message) => {
      if (message.type === 'assistant' || message.type === 'user') return true
      return message.type === 'system' && getSDKCompactStatus(message as SDKSystemMessage) == null
    })

  if (streamCompaction?.status === 'running') {
    return {
      status: 'running',
      label: '正在整理上下文',
      detail: '正在生成会话摘要，完成后可继续当前任务。',
    }
  }
  if (streamCompaction?.status === 'success' && !hasResumedWork) {
    return {
      status: 'success',
      label: '上下文已压缩',
      detail: '会话已整理，可以继续当前任务。',
      summary: streamCompaction.summary,
    }
  }
  if (streamCompaction?.status === 'noop' && !hasResumedWork) {
    return {
      status: 'noop',
      label: '当前上下文无需压缩',
      detail: streamCompaction.message ?? '当前上下文仍可用，可以继续当前任务。',
    }
  }
  if (streamCompaction?.status === 'failed') {
    return {
      status: 'failed',
      label: '上下文压缩失败',
      detail: streamCompaction.message ?? '请检查模型连接后重试。',
    }
  }
  if (hasResumedWork) return undefined

  if (status === 'success' && latestStatus) {
    return {
      status: 'success',
      label: '上下文已压缩',
      detail: '会话已整理，可以继续当前任务。',
      summary: latestStatus.summary,
    }
  }
  if (status === 'noop' && latestStatus) {
    return {
      status: 'noop',
      label: '当前上下文无需压缩',
      detail: latestStatus.message ?? '当前上下文仍可用，可以继续当前任务。',
    }
  }
  if (status === 'failed' && latestStatus) {
    return {
      status: 'failed',
      label: '上下文压缩失败',
      detail: latestStatus.compact_error ?? latestStatus.message ?? '请检查模型连接后重试。',
    }
  }
  if (status === 'compacting' || isCompacting) {
    return {
      status: 'running',
      label: '正在整理上下文',
      detail: '正在生成会话摘要，完成后可继续当前任务。',
    }
  }
  return undefined
}

export interface AgentHistoryQuoteNavigationRequest {
  sessionId: string
  quote: QuotedSelection
  requestId: number
}

/**
 * 就绪态对应的会话：消息未加载完成时为空（隐藏）；加载完成后归属当前 sessionId。
 * 初始 state 直接由它初始化，因此首次提交就能落到最终就绪态，不再先以 opacity-0 提交一帧。
 */
export function resolveReadySessionId(
  sessionId: string,
  messagesLoaded: boolean | undefined,
): string | null {
  return messagesLoaded === false ? null : sessionId
}

/**
 * 是否已就绪：要求消息已加载完成，且就绪态归属当前会话。
 * 切换会话的首个提交里 readySessionId 仍指向上一个会话，因此该帧保持隐藏，
 * 避免短暂显示上一会话的消息；ScrollPositionManager 也在 ready 翻后才恢复位置。
 */
export function isAgentMessagesReady(
  readySessionId: string | null,
  sessionId: string,
  messagesLoaded: boolean | undefined,
): boolean {
  return messagesLoaded !== false && readySessionId === sessionId
}

/** AgentMessages 属性接口 */
interface AgentMessagesProps {
  sessionId: string
  /** 主内容区保活激活态；false 时跳过全局 document 监听，避免后台实例响应全局点击。 */
  active?: boolean
  /** 用户在前端选择的模型 ID（用于显示渠道配置的 Model Name） */
  sessionModelId?: string
  /** 消息是否已完成首次加载 */
  messagesLoaded?: boolean
  /** Phase 4: 持久化的 SDKMessage（新格式） */
  persistedSDKMessages?: SDKMessage[]
  /** 当前会话工作目录，用于解析相对文件路径 */
  sessionPath?: string | null
  /** 附加目录列表（与 sessionPath 一并用作相对路径解析候选） */
  attachedDirs?: string[]
  /** 最后一轮是否被用户中断 */
  stoppedByUser?: boolean
  onRetry?: () => void
  onRetryInNewSession?: () => void
  /** 从此处重新问：以该条 user 消息之前的上下文新建分支会话并预填原问题 */
  onRetryInBranch?: (anchorUuid: string | undefined, questionText: string, source: RetryInBranchSource) => void
  onRelinkProjectRoot?: () => void
  onRestoreProjectRoot?: () => void
  onFork?: (upToMessageUuid: string) => void
  onRewind?: (assistantMessageUuid: string) => void
  onCreateTodo?: (text: string) => void
  onCompact?: () => void
  /** 将单条 Agent 历史选区写为当前 RichTextInput 的内联 mention。 */
  onAddHistoryQuote?: (quote: QuotedSelection) => boolean
  /** 嵌入在右侧探索分支时关闭嵌套探索入口，避免没有容器的二级分叉。 */
  explorationEnabled?: boolean
  /** 已发送的 Agent 历史引用 chip 点击后请求定位与高亮。 */
  onAgentHistoryQuoteClick?: (quote: QuotedSelection) => void
  /** 输入框 quote chip 请求定位时的精确范围。 */
  historyQuoteNavigation?: AgentHistoryQuoteNavigationRequest | null
  /** 智能会话群聊中回复某条 Worker 消息对应的派出会话 */
  onReplyStewardWorker?: (worker: StewardWorkerMessagePayload) => void
}

const AGENT_HISTORY_QUOTE_HIGHLIGHT_NAME = 'proma-agent-history-quote'

interface TextPosition {
  node: Node
  offset: number
}

interface CustomHighlightRegistry {
  set: (name: string, highlight: unknown) => void
  delete: (name: string) => boolean
}

type HighlightConstructor = new (...ranges: Range[]) => unknown

function getMessageTextPosition(messageElement: HTMLElement, offset: number): TextPosition | null {
  if (!Number.isInteger(offset) || offset < 0) return null

  const walker = document.createTreeWalker(messageElement, NodeFilter.SHOW_TEXT)
  let consumed = 0
  let lastTextNode: Node | null = null
  let node = walker.nextNode()
  while (node) {
    const length = node.textContent?.length ?? 0
    if (offset <= consumed + length) {
      return { node, offset: offset - consumed }
    }
    consumed += length
    lastTextNode = node
    node = walker.nextNode()
  }

  if (offset === consumed && lastTextNode) {
    return { node: lastTextNode, offset: lastTextNode.textContent?.length ?? 0 }
  }
  return null
}

function getAgentHistoryQuoteRange(messageElement: HTMLElement, quote: QuotedSelection): Range | null {
  if (
    quote.sourceType !== 'agent-history'
    || quote.selectionStart == null
    || quote.selectionEnd == null
    || quote.selectionEnd <= quote.selectionStart
  ) {
    return null
  }

  const start = getMessageTextPosition(messageElement, quote.selectionStart)
  const end = getMessageTextPosition(messageElement, quote.selectionEnd)
  if (!start || !end) return null

  const range = document.createRange()
  range.setStart(start.node, start.offset)
  range.setEnd(end.node, end.offset)
  return range
}

function getCustomHighlightRegistry(): CustomHighlightRegistry | undefined {
  return (globalThis.CSS as unknown as { highlights?: CustomHighlightRegistry }).highlights
}

function applyAgentHistoryQuoteHighlight(range: Range): boolean {
  const registry = getCustomHighlightRegistry()
  const Highlight = (globalThis as unknown as { Highlight?: HighlightConstructor }).Highlight
  if (registry && Highlight) {
    registry.set(AGENT_HISTORY_QUOTE_HIGHLIGHT_NAME, new Highlight(range))
    return false
  }

  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
  return true
}

/** 空状态引导 — 使用 WelcomeEmptyState */
function EmptyState(): React.ReactElement {
  return <WelcomeEmptyState />
}

/** 重试提示组件 - 折叠式 */
function RetryingNotice({ retrying }: { retrying: NonNullable<AgentStreamState['retrying']> }): React.ReactElement {
  const [expanded, setExpanded] = React.useState(false)
  const [countdown, setCountdown] = React.useState(0)

  // 仅 scheduled 阶段显示倒计时：此时 Pi 仍在 backoff，尚未重新发起模型请求。
  React.useEffect(() => {
    if (retrying.phase !== 'scheduled' || retrying.scheduledAt == null || retrying.delaySeconds == null) {
      setCountdown(0)
      return
    }

    const updateCountdown = (): void => {
      const elapsed = (Date.now() - retrying.scheduledAt!) / 1_000
      setCountdown(Math.ceil(Math.max(0, retrying.delaySeconds! - elapsed)))
    }

    updateCountdown()
    const timer = setInterval(updateCountdown, 100)
    return () => clearInterval(timer)
  }, [retrying.delaySeconds, retrying.phase, retrying.scheduledAt])

  const statusText = (() => {
    const suffix = `第 ${retrying.currentAttempt}/${retrying.maxAttempts} 次继续当前回答`
    switch (retrying.phase) {
      case 'scheduled':
        return countdown > 0 ? `网络暂时中断，${countdown} 秒后开始${suffix}` : `网络暂时中断，正在尝试${suffix}`
      case 'running':
        return `正在${suffix}…`
      case 'succeeded':
        return `已在${suffix}时恢复`
      case 'exhausted':
        return retrying.totalAttempt != null && retrying.maxTotalAttempts != null
          ? `本轮自动恢复已耗尽（${retrying.totalAttempt}/${retrying.maxTotalAttempts}）`
          : `自动恢复已耗尽（${retrying.currentAttempt}/${retrying.maxAttempts}）`
      case 'cancelled':
        return '自动恢复已取消'
    }
  })()

  const isTerminal = retrying.phase === 'exhausted' || retrying.phase === 'cancelled'

  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50/50 dark:border-amber-800 dark:bg-amber-950/20 p-3 mb-3">
      <button
        type="button"
        className="flex items-center gap-2 w-full text-left hover:opacity-80 transition-opacity"
        onClick={() => setExpanded(!expanded)}
      >
        {retrying.phase === 'succeeded' ? (
          <CheckCircle2 className="size-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
        ) : isTerminal ? (
          retrying.phase === 'cancelled'
            ? <Ban className="size-4 text-amber-600 dark:text-amber-400 shrink-0" />
            : <AlertTriangle className="size-4 text-amber-600 dark:text-amber-400 shrink-0" />
        ) : (
          <RotateCw className="size-4 animate-spin text-amber-600 dark:text-amber-400 shrink-0" />
        )}
        <span className="text-sm text-amber-900 dark:text-amber-100 flex-1 tabular-nums">
          {statusText}
          {retrying.reason && ` · ${retrying.reason}`}
        </span>
        {expanded ? (
          <ChevronDown className="size-4 text-amber-600 dark:text-amber-400 shrink-0" />
        ) : (
          <ChevronRight className="size-4 text-amber-600 dark:text-amber-400 shrink-0" />
        )}
      </button>

      {expanded && (
        <div className="mt-3 space-y-3 border-t border-amber-200 dark:border-amber-800 pt-3">
          {retrying.maxTotalAttempts != null && (
            <div className="text-xs text-amber-700 dark:text-amber-300 tabular-nums">
              本轮已安排 {retrying.totalAttempt ?? 0}/{retrying.maxTotalAttempts} 次自动恢复
            </div>
          )}
          {retrying.history.length > 0 && (
            <>
              <div className="text-xs font-medium text-amber-900 dark:text-amber-100">
                已执行的恢复记录：
              </div>
              {retrying.history.map((attempt, index) => (
                <RetryAttemptItem
                  key={attempt.attempt}
                  attempt={attempt}
                  isLatest={index === retrying.history.length - 1}
                />
              ))}
            </>
          )}
          {retrying.phase === 'scheduled' && (
            <div className="flex items-center gap-2 text-xs text-amber-700 dark:text-amber-300 pl-6 tabular-nums">
              <RotateCw className="size-3 animate-spin" />
              <span>{countdown > 0 ? `等待 ${countdown} 秒后开始第 ${retrying.currentAttempt} 次继续当前回答` : `正在尝试第 ${retrying.currentAttempt} 次继续当前回答`}</span>
            </div>
          )}
          {retrying.phase === 'running' && (
            <div className="flex items-center gap-2 text-xs text-amber-700 dark:text-amber-300 pl-6 tabular-nums">
              <RotateCw className="size-3 animate-spin" />
              <span>正在执行第 {retrying.currentAttempt} 次继续当前回答…</span>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/** 单条重试尝试记录 */
function RetryAttemptItem({
  attempt,
  isLatest,
}: {
  attempt: RetryAttempt
  isLatest: boolean
}): React.ReactElement {
  const [showStderr, setShowStderr] = React.useState(false)
  const [showStack, setShowStack] = React.useState(false)

  const time = new Date(attempt.timestamp).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })

  return (
    <div className={cn('pl-6 space-y-2', isLatest && 'font-medium')}>
      {/* 尝试头部 */}
      <div className="flex items-start gap-2">
        <span className="text-destructive shrink-0">❌</span>
        <div className="flex-1 min-w-0 space-y-1">
          <div className="text-xs text-amber-900 dark:text-amber-100 tabular-nums">
            第 {attempt.attempt} 次恢复前的错误（{time}）- {attempt.reason}
          </div>
          <div className="text-xs text-amber-700 dark:text-amber-300 font-mono break-words">
            {attempt.errorMessage}
          </div>

          {/* 环境信息 */}
          {attempt.environment && (
            <div className="text-[11px] text-amber-600 dark:text-amber-400 space-y-0.5">
              <div>运行时: {attempt.environment.runtime}</div>
              <div>平台: {attempt.environment.platform}</div>
              <div>模型: {attempt.environment.model}</div>
              {attempt.environment.workspace && <div>项目: {attempt.environment.workspace}</div>}
            </div>
          )}

          {/* 可展开的 stderr */}
          {attempt.stderr && (
            <div className="mt-2">
              <button
                type="button"
                className="text-[11px] text-amber-700 dark:text-amber-300 hover:underline flex items-center gap-1"
                onClick={() => setShowStderr(!showStderr)}
              >
                {showStderr ? (
                  <ChevronDown className="size-3" />
                ) : (
                  <ChevronRight className="size-3" />
                )}
                显示 stderr 输出
              </button>
              {showStderr && (
                <pre className="mt-1 text-[10px] text-amber-800 dark:text-amber-200 bg-amber-100 dark:bg-amber-900/30 p-2 rounded overflow-x-auto max-h-[200px] overflow-y-auto">
                  {attempt.stderr}
                </pre>
              )}
            </div>
          )}

          {/* 可展开的堆栈跟踪 */}
          {attempt.stack && (
            <div className="mt-2">
              <button
                type="button"
                className="text-[11px] text-amber-700 dark:text-amber-300 hover:underline flex items-center gap-1"
                onClick={() => setShowStack(!showStack)}
              >
                {showStack ? (
                  <ChevronDown className="size-3" />
                ) : (
                  <ChevronRight className="size-3" />
                )}
                显示堆栈跟踪
              </button>
              {showStack && (
                <pre className="mt-1 text-[10px] text-amber-800 dark:text-amber-200 bg-amber-100 dark:bg-amber-900/30 p-2 rounded overflow-x-auto max-h-[200px] overflow-y-auto">
                  {attempt.stack}
                </pre>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

/** 格式化耗时（毫秒 → 可读字符串） */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  const seconds = ms / 1000
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  const m = Math.floor(seconds / 60)
  const s = seconds % 60
  return `${m}m ${s.toFixed(0)}s`
}

/** 构建 usage tooltip 多行文本 */
function buildUsageTooltip(durationMs: number, usage?: AgentEventUsage): string {
  const lines: string[] = []
  lines.push(`耗时: ${formatDuration(durationMs)}`)

  if (usage) {
    const pureInput = (usage.inputTokens ?? 0) - (usage.cacheReadTokens ?? 0) - (usage.cacheCreationTokens ?? 0)
    if (pureInput > 0) lines.push(`输入: ${pureInput.toLocaleString()}`)
    if (usage.outputTokens) lines.push(`输出: ${usage.outputTokens.toLocaleString()}`)
    if (usage.cacheCreationTokens) lines.push(`缓存写入: ${usage.cacheCreationTokens.toLocaleString()}`)
    if (usage.cacheReadTokens) lines.push(`缓存读取: ${usage.cacheReadTokens.toLocaleString()}`)
  }

  return lines.join('\n')
}

/** 耗时徽章 — 悬浮显示 token 用量明细 */
export function DurationBadge({ durationMs, usage }: { durationMs: number; usage?: AgentEventUsage }): React.ReactElement {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="text-[15px] tabular-nums font-light cursor-default">
          {formatDuration(durationMs)}
        </span>
      </TooltipTrigger>
      <TooltipContent side="top">
        <p className="whitespace-pre-line text-left">{buildUsageTooltip(durationMs, usage)}</p>
      </TooltipContent>
    </Tooltip>
  )
}

/**
 * Agent 运行指示器 — Spinner + 当前事项、耗时、缓存命中率、输出速率。
 *
 * 未知项直接省略而不是显示 0%：OpenAI 兼容渠道缺 prompt_tokens_details 时缓存字段是 0，
 * 与「真的没命中」数值上无法区分；速率也要等窗口跨满 1s 才有意义。
 */
function AgentRunningIndicator({
  startedAt,
  messages,
}: {
  startedAt?: number
  messages: RunStatMessage[]
}): React.ReactElement {
  const stats = useAgentRunStats(messages, startedAt)
  const label = [
    `运行中${stats.activity ? ` [${stats.activity}]` : ''}`,
    stats.elapsedText,
    stats.cacheHitRateText ? `缓存命中率 ${stats.cacheHitRateText}` : null,
    stats.tokenRateText ? `输出 ${stats.tokenRateText}` : null,
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <div className="inline-flex items-center gap-2 min-h-[28px] rounded-full bg-muted/40 px-2.5 py-0.5 border border-border/40">
      <Spinner size="sm" className="text-primary/80" />
      <span className="text-[12.5px] font-medium text-muted-foreground tabular-nums">{label}</span>
    </div>
  )
}

interface AgentTranscriptHistoryHandle {
  scrollToMessage: (messageId: string, onMounted?: (target: HTMLElement) => void) => void
}

interface AgentTranscriptHistoryProps {
  groups: MessageGroup[]
  liveGroupSet: ReadonlySet<MessageGroup>
  allMessages: SDKMessage[]
  taskNotificationSignature: string
  sessionPath?: string | null
  sessionModelId?: string
  groupHistoryTurns: Map<string, number>
  streaming: boolean
  stoppedByUser?: boolean
  onFork?: (upToMessageUuid: string) => void
  onRewind?: (assistantMessageUuid: string) => void
  onAgentHistoryQuoteClick?: (quote: QuotedSelection) => void
  onCreateTodo?: (text: string) => void
  onRetry?: () => void
  onRetryInNewSession?: () => void
  /** 从此处重新问：以该条 user 消息之前的上下文新建分支会话并预填原问题 */
  onRetryInBranch?: (anchorUuid: string | undefined, questionText: string, source: RetryInBranchSource) => void
  onRelinkProjectRoot?: () => void
  onRestoreProjectRoot?: () => void
  onCompact?: () => void
  /** 智能会话群聊中回复某条 Worker 消息对应的派出会话 */
  onReplyStewardWorker?: (worker: StewardWorkerMessagePayload) => void
  /** 被窗口裁剪的更早可见组数量；> 0 时在顶部渲染展开按钮与顶部哨兵 */
  hiddenEarlierCount?: number
  /** 向前展开更早历史（按钮点击或滚动接近顶部时触发） */
  onLoadEarlier?: () => void
}

const EMPTY_LIVE_GROUP_SET: ReadonlySet<MessageGroup> = new Set()
const EMPTY_MESSAGE_GROUPS: MessageGroup[] = []

/**
 * 比较两批 group 的“结构身份”是否一致。
 *
 * 流式期间只有活跃 turn 的 group 是新引用，历史前缀由 stabilizeMessageGroups 保持原引用。
 * 因此这里以引用比较为主路径，只对确实变化的位置回退到 type/id 比较，避免每帧构造签名字符串。
 */
function haveSameGroupIdentities(previous: MessageGroup[], next: MessageGroup[]): boolean {
  if (previous.length !== next.length) return false
  for (let index = 0; index < previous.length; index++) {
    const previousGroup = previous[index]
    const nextGroup = next[index]
    if (previousGroup === nextGroup) continue
    if (!previousGroup || !nextGroup) return false
    if (previousGroup.type !== nextGroup.type) return false
    if (getGroupId(previousGroup) !== getGroupId(nextGroup)) return false
  }
  return true
}

function areTranscriptRowsEqual(
  previous: AgentTranscriptHistoryProps,
  next: AgentTranscriptHistoryProps,
): boolean {
  if (
    previous.groups.length !== next.groups.length
    || previous.liveGroupSet !== next.liveGroupSet
    || previous.taskNotificationSignature !== next.taskNotificationSignature
    || previous.sessionPath !== next.sessionPath
    || previous.sessionModelId !== next.sessionModelId
    || previous.streaming !== next.streaming
    || previous.stoppedByUser !== next.stoppedByUser
    || previous.onFork !== next.onFork
    || previous.onRewind !== next.onRewind
    || previous.onAgentHistoryQuoteClick !== next.onAgentHistoryQuoteClick
    || previous.onCreateTodo !== next.onCreateTodo
    || previous.onRetry !== next.onRetry
    || previous.onRetryInNewSession !== next.onRetryInNewSession
    || previous.onRetryInBranch !== next.onRetryInBranch
    || previous.onRelinkProjectRoot !== next.onRelinkProjectRoot
    || previous.onRestoreProjectRoot !== next.onRestoreProjectRoot
    || previous.onCompact !== next.onCompact
    || previous.onReplyStewardWorker !== next.onReplyStewardWorker
  ) {
    return false
  }
  return previous.groups.every((group, index) => group === next.groups[index])
}

const AgentTranscriptRows = React.memo(function AgentTranscriptRows({
  groups,
  liveGroupSet,
  allMessages,
  taskNotificationSignature,
  sessionPath,
  sessionModelId,
  groupHistoryTurns,
  streaming,
  stoppedByUser,
  onFork,
  onRewind,
  onAgentHistoryQuoteClick,
  onCreateTodo,
  onRetry,
  onRetryInNewSession,
  onRetryInBranch,
  onRelinkProjectRoot,
  onRestoreProjectRoot,
  onCompact,
  onReplyStewardWorker,
}: AgentTranscriptHistoryProps): React.ReactElement {
  const lastAssistantTurnIndex = React.useMemo(
    () => groups.findLastIndex((group) => group.type === 'assistant-turn'),
    [groups],
  )

  return (
    <>
      {groups.map((group, index) => {
        const isLive = liveGroupSet.has(group)
        const isErrorGroup = group.type === 'assistant-turn'
          && group.assistantMessages.some((message) => !!message.error)
        const shouldDisableActions = isLive && !isErrorGroup
        const isLastAssistantTurn = !streaming && stoppedByUser
          && group.type === 'assistant-turn'
          && index === lastAssistantTurnIndex
        const groupId = getGroupId(group)

        return (
          <div key={groupId} className="w-full pb-2">
            <MessageGroupRenderer
              group={group}
              allMessages={allMessages}
              externalMetadataSignature={group.type === 'assistant-turn' ? taskNotificationSignature : ''}
              basePath={sessionPath || undefined}
              onFork={shouldDisableActions ? undefined : onFork}
              onRewind={shouldDisableActions ? undefined : onRewind}
              onAgentHistoryQuoteClick={onAgentHistoryQuoteClick}
              onCreateTodo={shouldDisableActions ? undefined : onCreateTodo}
              onRetry={shouldDisableActions ? undefined : onRetry}
              onRetryInNewSession={shouldDisableActions ? undefined : onRetryInNewSession}
              onRetryInBranch={shouldDisableActions ? undefined : onRetryInBranch}
              onRelinkProjectRoot={shouldDisableActions ? undefined : onRelinkProjectRoot}
              onRestoreProjectRoot={shouldDisableActions ? undefined : onRestoreProjectRoot}
              onCompact={shouldDisableActions ? undefined : onCompact}
              onReplyStewardWorker={onReplyStewardWorker}
              historyTurn={groupHistoryTurns.get(groupId)}
              isStreaming={isLive || undefined}
              stoppedByUser={isLastAssistantTurn || undefined}
              sessionModelId={sessionModelId}
            />
          </div>
        )
      })}
    </>
  )
}, areTranscriptRowsEqual)

/**
 * Agent 历史消息使用普通 DOM 列表，避免滚动期间反复挂载和测量重型消息组件。
 * 稳定历史前缀与实时 tail 分开 memo，token 更新时不重新协调整个历史 DOM。
 */
const AgentTranscriptHistory = React.forwardRef<AgentTranscriptHistoryHandle, AgentTranscriptHistoryProps>(function AgentTranscriptHistory({
  groups,
  liveGroupSet,
  allMessages,
  taskNotificationSignature,
  sessionPath,
  sessionModelId,
  groupHistoryTurns,
  streaming,
  stoppedByUser,
  onFork,
  onRewind,
  onAgentHistoryQuoteClick,
  onCreateTodo,
  onRetry,
  onRetryInNewSession,
  onRetryInBranch,
  onRelinkProjectRoot,
  onRestoreProjectRoot,
  onCompact,
  onReplyStewardWorker,
  hiddenEarlierCount = 0,
  onLoadEarlier,
}, ref): React.ReactElement {
  const { scrollRef, isAtBottom, stopScroll } = useStickToBottomContext()
  const earlierSentinelRef = React.useRef<HTMLDivElement | null>(null)
  const loadEarlierRef = React.useRef(onLoadEarlier)
  loadEarlierRef.current = onLoadEarlier

  // 顶部哨兵：滚动接近窗口顶部时自动增量展开更早历史。
  // 依赖 hiddenEarlierCount 重建观察器：展开后若哨兵仍在视口附近（内容不足一屏）可继续补齐；
  // 正常锚定后哨兵已移出视口，不会重复触发。
  React.useEffect(() => {
    if (hiddenEarlierCount <= 0) return
    const sentinel = earlierSentinelRef.current
    const root = scrollRef.current
    if (!sentinel || !root || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) loadEarlierRef.current?.()
    }, { root, rootMargin: `${EARLIER_HISTORY_PRELOAD_MARGIN}px 0px 0px 0px`, threshold: 0 })
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [hiddenEarlierCount, scrollRef])
  const previousLayoutRef = React.useRef<{
    count: number
    firstGroupId: string | undefined
    scrollHeight: number
    isAtBottom: boolean
  } | null>(null)

  const firstGroupId = groups[0] ? getGroupId(groups[0]) : undefined
  const groupCount = groups.length

  React.useLayoutEffect(() => {
    const element = scrollRef.current
    if (!element) return

    const previous = previousLayoutRef.current
    if (
      previous
      && previous.firstGroupId !== undefined
      && groupCount > previous.count
      && firstGroupId !== previous.firstGroupId
      && !previous.isAtBottom
    ) {
      const heightDelta = element.scrollHeight - previous.scrollHeight
      if (heightDelta > 0) element.scrollTop += heightDelta
    }

    previousLayoutRef.current = {
      count: groupCount,
      firstGroupId,
      scrollHeight: element.scrollHeight,
      isAtBottom,
    }
  }, [firstGroupId, groupCount, isAtBottom, scrollRef])

  const firstLiveIndex = groups.findIndex((group) => liveGroupSet.has(group))
  const historyEnd = firstLiveIndex >= 0 ? firstLiveIndex : groups.length
  const stableHistoryGroupsRef = React.useRef<MessageGroup[]>([])
  const historyGroups = React.useMemo(() => {
    const previous = stableHistoryGroupsRef.current
    if (
      previous.length === historyEnd
      && previous.every((group, index) => group === groups[index])
    ) {
      return previous
    }
    const next = groups.slice(0, historyEnd)
    stableHistoryGroupsRef.current = next
    return next
  }, [groups, historyEnd])
  const liveGroups = historyEnd < groups.length ? groups.slice(historyEnd) : EMPTY_MESSAGE_GROUPS

  React.useImperativeHandle(ref, () => ({
    scrollToMessage: (messageId, onMounted) => {
      const target = Array.from(scrollRef.current?.querySelectorAll<HTMLElement>('[data-message-id]') ?? [])
        .find((element) => element.dataset.messageId === messageId)
      if (!target) return

      stopScroll()
      if (onMounted) {
        onMounted(target)
        return
      }
      target.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' })
    },
  }), [scrollRef, stopScroll])

  return (
    <div className="w-full shrink-0">
      {/* 窗口化：被裁剪的更早历史入口，同时作为滚动触发自动展开的哨兵 */}
      {hiddenEarlierCount > 0 && (
        <div ref={earlierSentinelRef} className="flex w-full justify-center pb-2">
          <button
            type="button"
            className="rounded-full border border-border/60 bg-muted/30 px-3 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            onClick={() => loadEarlierRef.current?.()}
          >
            {formatShowEarlierMessagesLabel(hiddenEarlierCount)}
          </button>
        </div>
      )}
      <AgentTranscriptRows
        groups={historyGroups}
        liveGroupSet={EMPTY_LIVE_GROUP_SET}
        allMessages={allMessages}
        taskNotificationSignature={taskNotificationSignature}
        sessionPath={sessionPath}
        sessionModelId={sessionModelId}
        groupHistoryTurns={groupHistoryTurns}
        streaming={false}
        stoppedByUser={liveGroups.length === 0 ? stoppedByUser : undefined}
        onFork={onFork}
        onRewind={onRewind}
        onAgentHistoryQuoteClick={onAgentHistoryQuoteClick}
        onCreateTodo={onCreateTodo}
        onRetry={onRetry}
        onRetryInNewSession={onRetryInNewSession}
        onRetryInBranch={onRetryInBranch}
        onRelinkProjectRoot={onRelinkProjectRoot}
        onRestoreProjectRoot={onRestoreProjectRoot}
        onCompact={onCompact}
        onReplyStewardWorker={onReplyStewardWorker}
      />
      {liveGroups.length > 0 && (
        <AgentTranscriptRows
          groups={liveGroups}
          liveGroupSet={liveGroupSet}
          allMessages={allMessages}
          taskNotificationSignature={taskNotificationSignature}
          sessionPath={sessionPath}
          sessionModelId={sessionModelId}
          groupHistoryTurns={groupHistoryTurns}
          streaming={streaming}
          stoppedByUser={stoppedByUser}
          onFork={onFork}
          onRewind={onRewind}
          onAgentHistoryQuoteClick={onAgentHistoryQuoteClick}
          onCreateTodo={onCreateTodo}
          onRetry={onRetry}
          onRetryInNewSession={onRetryInNewSession}
          onRetryInBranch={onRetryInBranch}
          onRelinkProjectRoot={onRelinkProjectRoot}
          onRestoreProjectRoot={onRestoreProjectRoot}
          onCompact={onCompact}
          onReplyStewardWorker={onReplyStewardWorker}
        />
      )}
    </div>
  )
})

export const AgentMessages = React.memo(function AgentMessages({
  sessionId,
  active = true,
  sessionModelId,
  messagesLoaded,
  persistedSDKMessages,
  sessionPath,
  attachedDirs,
  stoppedByUser,
  onRetry,
  onRetryInNewSession,
  onRetryInBranch,
  onRelinkProjectRoot,
  onRestoreProjectRoot,
  onFork,
  onRewind,
  onCreateTodo,
  onCompact,
  onAddHistoryQuote,
  explorationEnabled = true,
  onAgentHistoryQuoteClick,
  historyQuoteNavigation,
  onReplyStewardWorker,
}: AgentMessagesProps): React.ReactElement {
  // 高频 token/live message 状态在历史区内闭环，避免唤醒 AgentView 输入框和工具栏。
  const streamState = useAtomValue(agentSessionMessagesStreamStateAtomFamily(sessionId))
  const liveMessages = useAtomValue(agentLiveMessagesAtomFamily(sessionId))
  const showEvents = useAtomValue(liveCompactShowEventsAtom)
  const streaming = streamState?.running ?? false
  const userProfile = useAtomValue(userProfileAtom)
  const channels = useAtomValue(channelsAtom)
  const setMinimapCache = useSetAtom(tabMinimapCacheAtom)
  const historySelectionRootRef = React.useRef<HTMLDivElement>(null)
  const historyRef = React.useRef<AgentTranscriptHistoryHandle>(null)
  const pendingScrollToMessage = useAtomValue(pendingScrollToMessageAtom)
  const setPendingScrollToMessage = useSetAtom(pendingScrollToMessageAtom)
  const jumpHighlightElementRef = React.useRef<HTMLElement | null>(null)
  const jumpHighlightTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const clearJumpHighlight = React.useCallback((): void => {
    if (jumpHighlightTimerRef.current) {
      clearTimeout(jumpHighlightTimerRef.current)
      jumpHighlightTimerRef.current = null
    }
    jumpHighlightElementRef.current?.classList.remove(JUMP_HIGHLIGHT_CLASS)
    jumpHighlightElementRef.current = null
  }, [])
  React.useEffect(() => clearJumpHighlight, [clearJumpHighlight])
  const visibleGroupsRef = React.useRef<MessageGroup[]>([])
  // 四个派生缓存改为按 sessionId 索引的有界 LRU（跨挂载复用）：会话切走再切回时直接命中，
  // 组件实例复用但 sessionId 变化时也会取到对应会话的缓存条目。
  const sessionCache = getAgentMessagesSessionCache(sessionId)
  const selectionHighlightUsesBrowserSelectionRef = React.useRef(false)
  const clearHistoryQuoteHighlight = React.useCallback((): void => {
    getCustomHighlightRegistry()?.delete(AGENT_HISTORY_QUOTE_HIGHLIGHT_NAME)
    if (selectionHighlightUsesBrowserSelectionRef.current) {
      window.getSelection()?.removeAllRanges()
      selectionHighlightUsesBrowserSelectionRef.current = false
    }
  }, [])
  // 消息和布局恢复完成后才显示会话。隐藏期间不让用户看到 StickToBottom 初始化时
  // 可能出现的临时底部位置；显示前 ScrollPositionManager 已经直接设置了 scrollTop。
  // 首次提交即落到最终就绪态：直接用初始 messagesLoaded 初始化，不再先隐藏再靠 effect 二次提交。
  // 切换会话时 readySessionId 仍指向上一会话，因此切换帧保持隐藏，由 effect 跟随到新会话；
  // messagesLoaded === false 时保持隐藏，保持与 ScrollPositionManager 的 ready 语义一致。
  const [readySessionId, setReadySessionId] = React.useState<string | null>(
    () => resolveReadySessionId(sessionId, messagesLoaded),
  )
  React.useEffect(() => {
    const nextReadySessionId = resolveReadySessionId(sessionId, messagesLoaded)
    setReadySessionId((previous) => (previous === nextReadySessionId ? previous : nextReadySessionId))
  }, [messagesLoaded, sessionId])
  const ready = isAgentMessagesReady(readySessionId, sessionId, messagesLoaded)

  // ── 长会话窗口化渲染状态：只决定挂载哪些历史组，不影响 turn 编号、迷你地图与本地搜索 ──
  // 状态按 sessionId 归属：切换会话时在渲染阶段同步重置，不额外提交一帧旧窗口。
  const [windowState, setWindowState] = React.useState<MessageGroupWindowState>(
    () => createMessageGroupWindowState(sessionId),
  )
  const activeWindowState = reconcileMessageGroupWindowSession(windowState, sessionId)
  if (activeWindowState !== windowState) setWindowState(activeWindowState)
  const firstLiveGroupIndexRef = React.useRef(-1)

  /** 顶部按钮 / 顶部哨兵：向前展开 M 个更早的可见组 */
  const expandEarlierMessageGroups = React.useCallback((): void => {
    setWindowState((previous) => {
      const state = reconcileMessageGroupWindowSession(previous, sessionId)
      const nextStart = resolveExpandedWindowStart(visibleGroupsRef.current.length, state.windowStart)
      return nextStart === state.windowStart ? state : { ...state, windowStart: nextStart }
    })
  }, [sessionId])

  /**
   * 跳转前把目标消息所属 group 纳入渲染窗口（仅当它被窗口裁剪时）。
   * 返回 false 表示目标不在当前可见组内（消息不可达）；返回 true 时仅触发了窗口状态更新，
   * 调用方需等待下一帧渲染后再定位 DOM。
   */
  const revealMessageGroup = React.useCallback((messageId: string): boolean => {
    const groups = visibleGroupsRef.current
    const targetIndex = findMessageGroupIndexByMessageId(groups, messageId)
    if (targetIndex < 0) return false
    setWindowState((previous) => {
      const state = reconcileMessageGroupWindowSession(previous, sessionId)
      const nextStart = resolveWindowStartForGroupIndex(
        groups.length,
        state.windowStart,
        targetIndex,
        firstLiveGroupIndexRef.current,
      )
      return nextStart === state.windowStart ? state : { ...state, windowStart: nextStart }
    })
    return true
  }, [sessionId])

  // 搜索面板跳转：等目标会话消息加载完成后滚动到命中消息并施加约 2s 高亮脉冲
  React.useEffect(() => {
    if (!shouldConsumePendingScrollToMessage(pendingScrollToMessage, sessionId, ready)) return
    const pending = pendingScrollToMessage!
    const messageId = pending.messageId
    let cancelled = false
    let frame = 0
    let retryFrames = 0

    const tryLocateTarget = (): void => {
      if (cancelled) return
      const root = historySelectionRootRef.current
      const target = findMessageElement(root, messageId)
      if (!target) {
        // 目标位于被窗口裁剪的更早历史时先扩展窗口，后续帧会找到刚挂载的 DOM。
        revealMessageGroup(messageId)
        retryFrames += 1
        if (retryFrames < JUMP_TARGET_MAX_RETRY_FRAMES) {
          frame = window.requestAnimationFrame(tryLocateTarget)
          return
        }
        setPendingScrollToMessage((prev) => clearPendingScrollToMessageIfCurrent(prev, pending.ts))
        return
      }

      const applyHighlight = (element: HTMLElement): void => {
        clearJumpHighlight()
        // 先移除再重排以重新触发 CSS 动画
        element.classList.remove(JUMP_HIGHLIGHT_CLASS)
        void element.offsetWidth
        element.classList.add(JUMP_HIGHLIGHT_CLASS)
        jumpHighlightElementRef.current = element
        element.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' })
        jumpHighlightTimerRef.current = setTimeout(() => {
          element.classList.remove(JUMP_HIGHLIGHT_CLASS)
          if (jumpHighlightElementRef.current === element) jumpHighlightElementRef.current = null
          jumpHighlightTimerRef.current = null
        }, JUMP_HIGHLIGHT_DURATION_MS)
      }

      if (historyRef.current) {
        historyRef.current.scrollToMessage(messageId, applyHighlight)
      } else {
        applyHighlight(target)
      }
      setPendingScrollToMessage((prev) => clearPendingScrollToMessageIfCurrent(prev, pending.ts))
    }

    frame = window.requestAnimationFrame(tryLocateTarget)
    return () => {
      cancelled = true
      window.cancelAnimationFrame(frame)
    }
  }, [pendingScrollToMessage, ready, sessionId, setPendingScrollToMessage, clearJumpHighlight, revealMessageGroup])

  React.useEffect(() => {
    if (!active) {
      clearHistoryQuoteHighlight()
      return
    }
    const root = historySelectionRootRef.current
    if (!root) return
    const clearOnPointerDown = (): void => {
      // 仅清理已存在的高亮；不读取 Selection 或触发历史渲染。
      clearHistoryQuoteHighlight()
    }
    // 保留根外点击的高亮清理；该监听不参与选区捕获热路径，且仅在激活槽位挂载。
    document.addEventListener('pointerdown', clearOnPointerDown, true)
    return () => {
      document.removeEventListener('pointerdown', clearOnPointerDown, true)
      clearHistoryQuoteHighlight()
    }
  }, [active, clearHistoryQuoteHighlight])

  React.useEffect(() => {
    clearHistoryQuoteHighlight()
    if (
      !historyQuoteNavigation
      || historyQuoteNavigation.sessionId !== sessionId
      || historyQuoteNavigation.quote.sourceType !== 'agent-history'
      || !historyQuoteNavigation.quote.messageId
    ) {
      return
    }

    const navigation = historyQuoteNavigation
    const messageId = navigation.quote.messageId
    if (!messageId) return
    let frame = 0
    let retryFrames = 0

    const tryNavigate = (): void => {
      const root = historySelectionRootRef.current
      if (!root) return

      const applyNavigation = (target: HTMLElement): void => {
        const range = getAgentHistoryQuoteRange(target, navigation.quote)
        if (!range) return
        target.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' })
        selectionHighlightUsesBrowserSelectionRef.current = applyAgentHistoryQuoteHighlight(range)
      }

      const targetIndex = findMessageGroupIndexByMessageId(visibleGroupsRef.current, messageId)
      // 目标被窗口裁剪时先展开窗口，等下一帧挂载后再定位并施加选区高亮。
      if (targetIndex >= 0) revealMessageGroup(messageId)

      const target = findMessageElement(root, messageId)
      if (!target) {
        retryFrames += 1
        if (retryFrames < JUMP_TARGET_MAX_RETRY_FRAMES) {
          frame = window.requestAnimationFrame(tryNavigate)
        }
        return
      }

      // 目标属于可见组且历史句柄可用时走句柄路径（兼容原有定位与 stopScroll 语义）
      if (targetIndex >= 0 && historyRef.current) {
        historyRef.current.scrollToMessage(messageId, applyNavigation)
        return
      }
      applyNavigation(target)
    }

    frame = window.requestAnimationFrame(tryNavigate)

    return () => window.cancelAnimationFrame(frame)
  }, [clearHistoryQuoteHighlight, historyQuoteNavigation, revealMessageGroup, sessionId])

  // 实时文本仅从 liveMessages 读取。AgentStreamState 只保留运行/控制状态，
  // 避免每个 sdk_delta 同时更新 transcript 和 legacy content 两条路径。
  const retrying = streamState?.retrying
  const startedAt = streamState?.startedAt
  const optimisticModelId = streamState?.model || sessionModelId
  const optimisticModel = optimisticModelId
    ? resolveModelDisplayName(optimisticModelId, channels)
    : undefined
  const optimisticTime = startedAt ? formatMessageTime(startedAt) : undefined

  // Agent 消息区不使用 StickToBottom 的 smooth resize。切换会话、虚拟列表测量和
  // 历史消息加载都必须立即定位，避免 ResizeObserver 触发滚动 spring 动画。
  // 合并持久化 + 实时 SDKMessage：同一 UUID 的 live 消息替换历史快照，避免
  // 历史会话快速续跑时 live atom 尚未清空而把同一 assistant 渲染两次。
  // 合并、签名与工具索引均通过引用缓存增量更新：delta 只处理尾部变化段，未变化对象保持原引用。
  const allSDKMessages = mergePersistedAndLiveSDKMessages(
    persistedSDKMessages,
    liveMessages,
    sessionCache.mergeCache,
  )
  const toolLookupMaps = sessionCache.toolLookupMapsCache.update(allSDKMessages)
  const hasContent = allSDKMessages.length > 0
  // 跨 turn task_notification 是历史 Task 卡片唯一需要追踪的外部元数据。
  // 普通 token/live snapshot 不改变此签名，MessageGroupRenderer comparator 因而可忽略全消息数组新引用。
  const taskNotificationSignature = computeTaskNotificationSignature(
    allSDKMessages,
    sessionCache.notificationSignatureCache,
  )

  const contextCompaction = React.useMemo(
    () => getContextCompactionProgress(liveMessages ?? [], streamState?.isCompacting, streamState?.contextCompaction),
    [liveMessages, streamState?.isCompacting, streamState?.contextCompaction],
  )
  // 压缩流程进行中（含收尾窗口：compact_boundary 已到但 result 未到）
  // → 抑制 AgentRunningIndicator，避免压缩分隔符切换期间闪烁。
  // Pi 同一 stream 续跑后，getContextCompactionProgress 会清除终态反馈；此时即使旧标记尚未刷新，
  // 也必须恢复正常运行指示器。
  const suppressAgentRunning = streamState?.isCompacting
    || (streamState?.compactInFlight && contextCompaction != null)

  // 分组按会话缓存：输入引用（合并结果、模型、流式态）未变时直接复用上次分组结果，
  // 切回历史会话不重跑完整 groupIntoTurns；输入变化时由 groupMessagesForRendering
  // 按公共前缀复用已完成历史 group，使 memoized renderer 跳过历史 Markdown/代码高亮/工具结果树。
  const allGroups = React.useMemo(
    () => resolveSessionMessageGroups(sessionCache, allSDKMessages, sessionModelId, streaming),
    [sessionCache, allSDKMessages, sessionModelId, streaming],
  )
  // 标记哪些 group 属于实时流式消息（用于 isStreaming / onFork 差异化渲染）。
  // 该集合必须先于 visibleGroups 计算，让空 assistant snapshot 能在真正渲染前被过滤。
  const liveGroupSet = React.useMemo(() => {
    return buildLiveGroupSet({
      allGroups,
      liveMessages,
      streaming,
      activeRunStartedAt: streamState?.startedAt,
    })
  }, [allGroups, liveMessages, streaming, streamState?.startedAt])

  // 压缩过程由底部 Progress Overlay 独立承载，不占用对话历史、迷你地图或用户锚点。
  // Pi 的 text_start/thinking_start 会产生没有可见 DOM 的空内容块；过滤掉对应的 live turn，
  // 直到有实际内容时再交给 transcript 渲染，避免与乐观计时器壳重复显示 assistant header。
  const visibleGroups = React.useMemo(
    () => filterVisibleMessageGroups(allGroups.filter((group) => (
      !isCompactionControlHistoryGroup(group)
      && shouldRenderLiveAssistantTurn(group, liveGroupSet.has(group))
    )), showEvents),
    [allGroups, liveGroupSet, showEvents],
  )
  visibleGroupsRef.current = visibleGroups

  // ── 窗口化渲染：只影响挂载范围（renderedGroups），下方的结构派生仍基于完整 visibleGroups ──
  // 第一个 live 组始终渲染（窗口上沿不会越过它）。
  const firstLiveGroupIndex = React.useMemo(
    () => visibleGroups.findIndex((group) => liveGroupSet.has(group)),
    [visibleGroups, liveGroupSet],
  )
  firstLiveGroupIndexRef.current = firstLiveGroupIndex

  // 首次超出默认窗口时把窗口上沿固定在当前位置：后续追加到尾部的新消息只向下扩展，
  // 不会把顶部已渲染的历史挤掉造成视口跳动。
  React.useLayoutEffect(() => {
    if (activeWindowState.windowStart !== null) return
    const defaultStart = resolveDefaultWindowStart(visibleGroups.length)
    if (defaultStart <= 0) return
    setWindowState((previous) => (
      previous.windowStart !== null || previous.sessionId !== sessionId
        ? previous
        : { ...previous, windowStart: defaultStart }
    ))
  }, [activeWindowState.windowStart, sessionId, visibleGroups.length])

  const messageGroupWindow = resolveMessageGroupWindow(
    visibleGroups.length,
    activeWindowState.windowStart,
    firstLiveGroupIndex,
  )
  // start 为 0（未超出默认窗口）时直接复用原数组，与未窗口化时行为、引用完全一致。
  const renderedGroups = React.useMemo(
    () => (messageGroupWindow.start > 0 ? visibleGroups.slice(messageGroupWindow.start) : visibleGroups),
    [messageGroupWindow.start, visibleGroups],
  )

  // 结构派生（迷你地图、用户锚点、turn 编号、sticky 布局）只关心 group 身份，不关心流式 token。
  // 流式期间活跃 group 每帧都是新引用；若直接依赖 visibleGroups，getGroupPreview 与
  // parseAttachedFiles 的正则会按 partial 帧率重跑整段历史。此处在身份未变时保持旧数组引用，
  // 让这些派生只在真正新增/删除消息时重算。
  const structuralGroupsRef = React.useRef<MessageGroup[]>(visibleGroups)
  const structuralStreamingRef = React.useRef(streaming)
  // 流式开始/结束时必须刷新一次：活跃 group 的 id 不变但正文从空到完整，
  // 否则本轮迷你地图 preview 会永久停留在空值。
  if (
    structuralStreamingRef.current !== streaming
    || !haveSameGroupIdentities(structuralGroupsRef.current, visibleGroups)
  ) {
    structuralStreamingRef.current = streaming
    structuralGroupsRef.current = visibleGroups
  }
  const structuralGroups = structuralGroupsRef.current

  // 搜索记录、迷你地图与 turn 编号都只依赖结构快照：并入会话级缓存后，切回历史会话
  // （或 StrictMode 二次渲染）直接复用上次派生结果，不再重跑 toTranscript / 全文规范化 /
  // getGroupPreview 正则；结构快照、头像或事件显隐变化时缓存键不命中而重算。
  const { localSearchRecords, minimapItems, groupHistoryTurns } = resolveSessionStructureDerived(
    sessionCache,
    structuralGroups,
    userProfile.avatar,
    showEvents,
  )
  const searchMessages = React.useCallback<SessionMessageSearch>(
    async (query) => searchLocalSessionMessages(localSearchRecords, query),
    [localSearchRecords],
  )

  // 同步 minimap 缓存到 Tab 级别（供 Tab hover 预览使用）。
  // 流式期间不写：本轮结束后统一同步一次，避免高频写入全局 atom 唤醒其他订阅者。
  React.useEffect(() => {
    if (streaming || minimapItems.length === 0) return
    setMinimapCache((prev) => {
      const next = new Map(prev)
      next.set(sessionId, minimapItems)
      return next
    })
  }, [sessionId, minimapItems, streaming, setMinimapCache])

  // 只有 assistant turn 产生实际内容后，才把计时器从乐观消息壳迁移到历史区。
  // Pi 会先推送空 assistant snapshot；若立即迁移，空消息头会把计时器下推，
  // 直到首个过程/文本块到达才填补空白。
  const hasLiveAssistantContent = streaming
    ? allGroups.some((group) => liveGroupSet.has(group) && hasRenderableAssistantTurnContent(group))
    : (liveMessages != null && liveMessages.some((message) => (
      message.type === 'assistant' && hasRenderableAssistantMessage(message as SDKAssistantMessage)
    )))

  const messageBasePaths = React.useMemo(
    () => [sessionPath, ...(attachedDirs ?? [])].filter((path): path is string => Boolean(path)),
    [sessionPath, attachedDirs],
  )

  // turn 在消息渲染时一次性标注到 DOM；历史划选只需读取锚点属性，绝不回扫全部消息。
  // （groupHistoryTurns 已随结构派生并入会话级缓存，此处不再重复遍历。）

  return (
    <BasePathsProvider basePaths={messageBasePaths} sessionId={sessionId}>
      <AgentBrowserLinkProvider sessionId={sessionId}>
        <ToolLookupProvider value={toolLookupMaps}>
        <div ref={historySelectionRootRef} className="relative flex min-h-0 flex-1 flex-col">
          {/* 交付物浮窗置于滚动容器之外（flex 兄弟）：ScrollContent 的 height:100%
              若与浮窗同处根容器，总高会超出根容器，overflow-y-hidden 裁掉底部消息。 */}
          <AgentArtifactsBar sessionId={sessionId} streaming={streaming} basePaths={messageBasePaths} />
          <Conversation resize="instant" className={cn('transition-opacity duration-150', ready ? 'opacity-100' : 'opacity-0')}>
            <ConversationFollowProvider>
        <ScrollPositionManager id={sessionId} ready={ready} />
        <ConversationContent>
          {!hasContent && !streaming ? (
            <EmptyState />
          ) : (
            <>
              {/* 统一消息渲染（持久化 + 实时合并为一个列表，确保 system 消息位置正确） */}
              <AgentTranscriptHistory
                ref={historyRef}
                groups={renderedGroups}
                liveGroupSet={liveGroupSet}
                allMessages={allSDKMessages}
                taskNotificationSignature={taskNotificationSignature}
                sessionPath={sessionPath}
                sessionModelId={sessionModelId}
                groupHistoryTurns={groupHistoryTurns}
                streaming={streaming}
                stoppedByUser={stoppedByUser}
                onFork={onFork}
                onRewind={onRewind}
                onAgentHistoryQuoteClick={onAgentHistoryQuoteClick}
                onCreateTodo={onCreateTodo}
                onRetry={onRetry}
                onRetryInNewSession={onRetryInNewSession}
                onRetryInBranch={onRetryInBranch}
                onRelinkProjectRoot={onRelinkProjectRoot}
                onRestoreProjectRoot={onRestoreProjectRoot}
                onCompact={onCompact}
                onReplyStewardWorker={onReplyStewardWorker}
                hiddenEarlierCount={messageGroupWindow.hiddenCount}
                onLoadEarlier={expandEarlierMessageGroups}
              />

              {/* 上下文压缩进度：以对话内单行纯文本呈现，不再占用输入框上方的浮层。 */}
              {contextCompaction && <CompactionNotice progress={contextCompaction} />}

              {/* 有实时助手内容时：显示运行指示器或占位（防止 streaming 结束到 Actions Bar 出现之间的高度跳动） */}
              {/* 不使用 mt：ConversationContent 的 gap-1(4px) 已提供间距，
                  匹配内部 MessageActions 的 gap-0.5(2px)+mt-0.5(2px)=4px 间距 */}
              {hasLiveAssistantContent && !suppressAgentRunning && (
                <div className="pl-[56px] min-h-[28px]">
                  {retrying && <RetryingNotice retrying={retrying} />}
                  {streaming && <AgentRunningIndicator startedAt={startedAt} messages={liveMessages ?? []} />}
                </div>
              )}

              {/* 首个 live assistant block 到达前，先乐观渲染 assistant 外壳和 Logo；文本仍完全由 SDKMessage 渲染。 */}
              {!hasLiveAssistantContent && !suppressAgentRunning && (streaming || retrying) && (
                <Message from="assistant">
                  <MessageHeader
                    model={optimisticModel}
                    time={optimisticTime}
                    logo={<AssistantLogo model={optimisticModelId} />}
                  />
                  <MessageContent>
                    {retrying && <RetryingNotice retrying={retrying} />}
                    {streaming && <AgentRunningIndicator startedAt={startedAt} messages={liveMessages ?? []} />}
                  </MessageContent>
                </Message>
              )}

            </>
          )}
          {/* 脱离跟随时给一个明确的「回到底部」入口（Agent 原先没有）。
              放在 ConversationContent 末尾，用零高度 sticky 盒子贴在视口底边，
              不依赖 fixed，也不会被输入框盖住。 */}
          <ConversationFollowButton />
        </ConversationContent>
        <ScrollMinimap
          items={minimapItems}
          searchMessages={searchMessages}
          onRevealMessage={revealMessageGroup}
        />
            </ConversationFollowProvider>
          </Conversation>
          <AgentHistorySelectionLayer
            sessionId={sessionId}
            rootRef={historySelectionRootRef}
            onAddToAgent={onAddHistoryQuote}
            explorationEnabled={explorationEnabled}
          />
        </div>
        </ToolLookupProvider>
      </AgentBrowserLinkProvider>
    </BasePathsProvider>
  )
})
