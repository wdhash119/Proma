/**
 * PromaKernelAdapter：把 @proma/agent-kernel 接入 apps/electron 的 AgentProviderAdapter。
 *
 * - 与 PiAgentAdapter 保持相同的查询输入 / SDKMessage 事件 / 队列与中断契约；
 * - 会话持久化使用 SessionTreeStore（Proma v2 单源 JSONL），旧 Pi JSONL 只读升级；
 * - 模型经 PiAiGateway 动态加载 @earendil-works/pi-ai，代理/重试/上下文管线均由内核负责；
 * - Live Compact 复用 @proma/live-compact 的扩展工厂：通过轻量 Pi 事件 shim 保留 L1-L3、
 *   spine_recall、Anthropic 缓存断点与状态回传，所有 context_edit 写入单源 store。
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { Dispatcher } from 'undici'
import type {
  AgentThinkingLevel,
  AgentProviderAdapter,
  AgentQueryInput,
  LiveCompactSessionState,
  PersonaPrimerTurn,
  PromaPermissionMode,
  SkillActivation,
  CodexOAuthCredentials,
  GithubCopilotOAuthCredentials,
  XaiOAuthCredentials,
  AgentAssistantDelta,
  AgentToolCallDelta,
  SDKMessage,
  SendQueuedMessageOptions,
  SDKUserMessageInput,
} from '@proma/shared'
import {
  calculatePiAutoCompactionReserveTokens,
  calculatePiAutoCompactionReserveTokensWithLiveCompact,
  inferReasoningTransport,
  isCodexFastModeSupportedModel,
  normalizeReasoningLevel,
  resolveReasoningProfile,
} from '@proma/shared'
import type {
  KernelAssistantMessage,
  KernelCompactionOptions,
  KernelMessage,
  KernelPayloadHook,
  KernelStreamOptions,
  KernelRunEvent,
  KernelSession,
  KernelSessionRunResult,
  KernelToolDefinition,
  KernelToolResult,
  KernelUserMessage,
  PiAiGateway,
  SessionTreeEntry,
  SessionTreeStore,
  ToolPermissionContext,
  ToolPermissionDecision,
  ToolRuntime as KernelToolRuntime,
  WorkspaceBackend,
} from '@proma/agent-kernel'
import {
  ToolRuntime,
  LocalWorkspaceBackend,
  SessionTreeStore as KernelSessionTreeStore,
  createKernelSession,
  createBuiltinTools,
  createReadTool,
  isLegacyPiSessionFile,
  readLegacyPiSession,
} from '@proma/agent-kernel'
import type { ContextPipelineHooks } from '@proma/agent-kernel'
import { buildKernelModel, createKernelGateway, type KernelModel, type KernelModelBuildInput } from './kernel-model-registry'
import { SshWorkspaceBackend } from './ssh-workspace-backend'
import { appendWindowsBaseModeInstruction } from './proma-system-prompt'
import {
  buildCurrentSessionCompactionTool,
  buildMemoryV2ToolDefinitions,
  buildPromaProductToolDefinitions,
} from './proma-product-tools'
import type { PromaProjectInstructionFile } from './pi-resource-loader-overrides'
import type { ProjectInstructionSource } from '../project-instruction-resolver'
import { appendOutputFormatInstruction, createAgentRuntimeGuard, type AgentRuntimeGuard } from '../agent-runtime-guards'
import { extractPiToolPartialOutput } from './pi-tool-progress'
import { displayToolName, normalizePermissionInput, restorePiInput, convertPiMessage, convertResultMessage } from './pi-message-adapter'
import { sanitizePiMessageImageContent } from '../image-content-validation'
import { injectPersonaPrimerTurns } from './pi-persona-primer'
import { ProjectInstructionScopeController } from './pi-project-instruction-scope'
import { createLiveCompactExtension } from './kernel-live-compact'
import { estimateKernelContextUsageTokens } from './kernel-context-usage'
import type { LiveCompactCutRecord, LiveCompactRuntimeController, KernelExtensionAPI, KernelLiveCompactOptions } from './kernel-live-compact'
import { appendSshWorkspaceInstruction } from './ssh-workspace-backend'
import { injectCodexFastMode } from './pi-codex-request-settings'
import { injectOpenAIReasoningLevel } from './pi-openai-reasoning-request-settings'
import {
  createPiRequestProxyDispatcher,
  closePiRequestProxyDispatcher,
  installPiRequestProxyFetch,
  runWithPiRequestProxy,
} from './pi-request-proxy'
import type { PiRetryUpdate } from './pi-retry-control'
import { deferMcpToolsForToolSearch, stripMcpToolSearchFields } from './pi-mcp-tools'
import { MEMORY_DREAM_ALLOWED_TOOLS } from '../memory-dream-service'
import { PROJECT_MAP_PROPOSAL_ALLOWED_TOOLS } from '../project-map-proposal-service'
import { inspectImageWithVisionRelay } from '../vision-relay-service'
import { createVisionRelayReadToolDefinition } from './pi-vision-relay-read'
import type { LiveCompactQueryInput } from '../live-compact-settings'
import type { CanUseToolOptions, PermissionResult } from '../agent-permission-service'
import type { AgentRuntimeEnv } from '../agent-runtime-env'

const MAX_AUTOMATIC_COMPACTION_CONTINUATIONS = 20
const DEFAULT_CONTEXT_WINDOW = 200_000

export interface PromaKernelQueryOptions extends AgentQueryInput {
  apiKey: string
  baseUrl?: string
  provider: import('@proma/shared').ProviderType
  channelId?: string
  channelName?: string
  modelCapabilities?: import('@proma/shared').ModelCapabilityOverrides
  maxTurns?: number
  permissionMode: PromaPermissionMode
  canUseTool?: (
    toolName: string,
    input: Record<string, unknown>,
    options: CanUseToolOptions,
  ) => Promise<PermissionResult>
  systemPrompt: string
  personaPrimerTurns?: PersonaPrimerTurn[]
  projectInstructionFiles?: PromaProjectInstructionFile[]
  projectInstructionScope?: {
    projectRoot: string
    initialSources: ProjectInstructionSource[]
    resumeState?: import('@proma/shared').ProjectInstructionSessionState
  }
  resumeSessionId?: string
  piAgentDir: string
  piSessionDir: string
  customTools?: KernelToolDefinition[]
  mcpToolNames?: readonly string[]
  onSessionId?: (sdkSessionId: string, sessionFile?: string) => void
  onPiEntryBindings?: (bindings: Record<string, string>) => void
  onProjectInstructionState?: (state: import('@proma/shared').ProjectInstructionSessionState) => void
  onModelResolved?: (model: string) => void
  onContextWindow?: (contextWindow: number) => void
  onRetry?: (update: PiRetryUpdate) => void
  retryRunStartedAt?: number
  thinkingLevel?: AgentThinkingLevel
  maxBudgetUsd?: number
  outputFormat?: import('@proma/shared').JsonSchemaOutputFormat
  additionalDirectories?: string[]
  additionalSkillPaths?: string[]
  disabledUserSkillSlugs?: string[]
  disabledDefaultSkillSlugs?: string[]
  disabledWorkspaceSkillSlugs?: string[]
  skillMentions?: string[]
  initialUserMessageUuid?: string
  transcriptSearchEnabled?: boolean
  memoryDreamMode?: boolean
  projectMapProposalMode?: boolean
  triggeredBy?: 'user' | 'automation' | 'delegation' | 'external'
  skillWorkspaceSlug?: string
  sshTarget?: import('@proma/shared').SshProjectTarget
  onSkillActivated?: (activations: SkillActivation[], userMessageUuid: string) => void
  proxyUrl?: string
  transport?: 'auto' | 'sse' | 'websocket' | 'websocket-cached'
  httpIdleTimeoutMs?: number
  websocketConnectTimeoutMs?: number
  runtimeEnv?: AgentRuntimeEnv
  compactRequest?: boolean
  codexFastMode?: boolean
  codexOAuthCredentials?: CodexOAuthCredentials
  onCodexOAuthCredentialsRefreshed?: (credentials: CodexOAuthCredentials) => void | Promise<void>
  githubCopilotOAuthCredentials?: GithubCopilotOAuthCredentials
  onGithubCopilotOAuthCredentialsRefreshed?: (credentials: GithubCopilotOAuthCredentials) => void | Promise<void>
  xaiOAuthCredentials?: XaiOAuthCredentials
  onXaiOAuthCredentialsRefreshed?: (credentials: XaiOAuthCredentials) => void | Promise<void>
  openAIThinkingLevel?: AgentThinkingLevel
  visionRelayRead?: { allowedRoots: string[] }
  liveCompact?: LiveCompactQueryInput
  onLiveCompactState?: (state: LiveCompactSessionState) => void
}

function resolveLiveCompactRun(request: { requested: boolean; frozen?: boolean; keepRecallTool?: boolean; contextWindow: number }): { ready: boolean; reserveTokens: number } {
  const active = request.requested && request.frozen !== true
  const ready = request.requested || request.keepRecallTool === true
  return {
    ready,
    reserveTokens: resolveLiveCompactReserveTokens(active, request.contextWindow),
  }
}

export interface PromaKernelAdapterOptions {
  /** 测试注入：自定义网关（默认 createKernelGateway 动态加载 pi-ai）。 */
  createGateway?: () => Promise<PiAiGateway>
  /** 测试注入：自定义模型解析（默认 buildKernelModel）。 */
  resolveModel?: (gateway: PiAiGateway, input: KernelModelBuildInput) => Promise<KernelModel>
  /** 测试注入：自定义 WorkspaceBackend。 */
  createBackend?: (input: PromaKernelQueryOptions) => WorkspaceBackend
  /** 测试注入：自定义 request proxy fetch。 */
  fetch?: typeof globalThis.fetch
}

interface ActiveKernelSession {
  session?: KernelSession
  ready: Promise<KernelSession>
  resolveReady: (session: KernelSession) => void
  rejectReady: (error: unknown) => void
  abortRequested: boolean
  interrupting: boolean
  disposed: boolean
  runtimeGuard?: AgentRuntimeGuard
  liveCompactEnabled?: { enabled: boolean }
  updateNativeCompactionReserve?: (enabled: boolean) => void
  queueClose?: () => void
}

interface AsyncQueue<T> {
  push: (value: T) => void
  fail: (error: unknown) => void
  close: () => void
  next: () => Promise<IteratorResult<T>>
}

function createAsyncQueue<T>(): AsyncQueue<T> {
  const values: T[] = []
  let waiter: ((result: IteratorResult<T>) => void) | undefined
  let failure: unknown
  let closed = false

  const flush = (): void => {
    if (!waiter) return
    if (values.length > 0) {
      const value = values.shift()!
      const resolve = waiter
      waiter = undefined
      resolve({ value, done: false })
    } else if (failure !== undefined) {
      const reject = waiter
      waiter = undefined
      reject(Promise.reject(failure) as unknown as IteratorResult<T>)
    } else if (closed) {
      const resolve = waiter
      waiter = undefined
      resolve({ value: undefined as unknown as T, done: true })
    }
  }

  return {
    push(value) {
      if (closed) return
      values.push(value)
      flush()
    },
    fail(error) {
      if (failure === undefined) failure = error
      closed = true
      flush()
    },
    close() {
      closed = true
      flush()
    },
    next() {
      if (values.length > 0) return Promise.resolve({ value: values.shift()!, done: false })
      if (failure !== undefined) return Promise.reject(failure)
      if (closed) return Promise.resolve({ value: undefined as unknown as T, done: true })
      return new Promise<IteratorResult<T>>((resolve) => {
        waiter = resolve
      })
    },
  }
}

function createAbortError(): Error {
  const error = new Error('操作已取消')
  error.name = 'AbortError'
  return error
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function resolveLiveCompactReserveTokens(enabled: boolean, contextWindow: number): number {
  return enabled
    ? calculatePiAutoCompactionReserveTokensWithLiveCompact(contextWindow)
    : calculatePiAutoCompactionReserveTokens(contextWindow)
}

function findSessionFile(sessionDir: string, sdkSessionId: string): string | undefined {
  if (!existsSync(sessionDir)) return undefined
  for (const entry of readdirSync(sessionDir)) {
    if (!entry.endsWith('.jsonl') || !entry.includes(sdkSessionId)) continue
    return join(sessionDir, entry)
  }
  // 兜底：v2 会话文件名不一定包含 header.sessionId，扫描首行 header 匹配的文件。
  for (const entry of readdirSync(sessionDir)) {
    if (!entry.endsWith('.jsonl')) continue
    const file = join(sessionDir, entry)
    try {
      const firstLine = readFileSync(file, 'utf-8').split(/\r?\n/).find((line) => line.trim().length > 0)
      if (!firstLine) continue
      const parsed: unknown = JSON.parse(firstLine)
      if (!isRecord(parsed)) continue
      if (parsed.type === 'session' && parsed.id === sdkSessionId) return file
      if (parsed.type === 'header' && parsed.sessionId === sdkSessionId) return file
    } catch {
      // 忽略损坏文件，继续查找
    }
  }
  return undefined
}

function openOrUpgradeKernelStore(options: {
  sessionDir: string
  resumeSessionId?: string
  cwd: string
  requestedSessionId?: string
}): { store: SessionTreeStore; sessionId: string; sessionFile: string } {
  mkdirSync(options.sessionDir, { recursive: true })
  if (options.resumeSessionId) {
    const existing = findSessionFile(options.sessionDir, options.resumeSessionId)
    if (!existing) throw new Error(`No conversation found with session ID ${options.resumeSessionId}`)
    if (isLegacyPiSessionFile(existing)) {
      // 旧 Pi JSONL 只读升级：永不原地修改源文件，生成同目录 .proma-v2.jsonl 副本。
      const base = basename(existing, '.jsonl')
      const upgradedPath = join(dirname(existing), `${base}.proma-v2.jsonl`)
      const store = existsSync(upgradedPath)
        ? KernelSessionTreeStore.open(upgradedPath)
        : readLegacyPiSession(existing).exportAsV2(upgradedPath, { cwd: options.cwd })
      const header = store.getHeader()
      return { store, sessionId: header.sessionId, sessionFile: store.getFilePath() ?? upgradedPath }
    }
    const store = KernelSessionTreeStore.open(existing)
    const header = store.getHeader()
    return { store, sessionId: header.sessionId, sessionFile: store.getFilePath() ?? existing }
  }
  const sessionId = randomUUID()
  const sessionFile = join(options.sessionDir, `${Date.now()}_${sessionId}.jsonl`)
  const store = KernelSessionTreeStore.create({
    filePath: sessionFile,
    sessionId,
    cwd: options.cwd,
  })
  return { store, sessionId, sessionFile }
}

/** 把内核事件映射为旧的 retry 通知形状（字段与 pi-retry-control 对齐）。 */
function mapKernelRetryUpdate(
  event: Extract<KernelRunEvent, { type: 'retry_scheduled' | 'retry_attempt' | 'retry_succeeded' | 'retry_exhausted' | 'retry_cancelled' }>,
  runStartedAt: number,
): PiRetryUpdate | undefined {
  if (event.type === 'retry_scheduled') {
    const retry = event.retry
    return {
      status: 'starting',
      attempt: retry.attempt,
      maxAttempts: retry.maxRetries,
      totalAttempt: retry.totalAttempt,
      maxTotalAttempts: retry.maxTotalRetries,
      runStartedAt,
      delaySeconds: retry.delayMs / 1_000,
      reason: retry.errorMessage || '未知错误',
      scheduledAt: event.timestamp,
    }
  }
  if (event.type === 'retry_attempt') {
    const retry = event.retry
    return {
      status: 'attempt',
      attempt: retry.attempt,
      maxAttempts: retry.maxRetries,
      totalAttempt: retry.totalAttempt,
      maxTotalAttempts: retry.maxTotalRetries,
      runStartedAt,
      attemptData: {
        attempt: retry.attempt,
        totalAttempt: retry.totalAttempt,
        maxTotalAttempts: retry.maxTotalRetries,
        timestamp: event.timestamp,
        reason: '重试请求',
        errorMessage: retry.errorMessage,
        delaySeconds: retry.delayMs / 1_000,
      },
    }
  }
  if (event.type === 'retry_succeeded') {
    const retry = event.retry
    return {
      status: 'cleared',
      attempt: retry.attempt,
      maxAttempts: retry.maxRetries,
      totalAttempt: retry.totalAttempt,
      maxTotalAttempts: retry.maxTotalRetries,
      runStartedAt,
    }
  }
  if (event.type === 'retry_cancelled') {
    const retry = event.retry
    return {
      status: 'cancelled',
      attempt: retry.attempt,
      maxAttempts: retry.maxRetries,
      totalAttempt: retry.totalAttempt,
      maxTotalAttempts: retry.maxTotalRetries,
      runStartedAt,
      reason: 'Retry cancelled',
    }
  }
  if (event.type === 'retry_exhausted') {
    const retry = event.retry
    if (!retry) return undefined
    return {
      status: 'failed',
      attempt: retry.attempt,
      maxAttempts: retry.maxRetries,
      totalAttempt: retry.totalAttempt,
      maxTotalAttempts: retry.maxTotalRetries,
      runStartedAt,
      attemptData: {
        attempt: retry.attempt,
        totalAttempt: retry.totalAttempt,
        maxTotalAttempts: retry.maxTotalRetries,
        timestamp: event.timestamp,
        reason: event.error || '未知错误',
        errorMessage: event.error || retry.errorMessage,
        delaySeconds: retry.delayMs / 1_000,
      },
    }
  }
  return undefined
}

/** 把内核 assistant delta 转为旧 UI 期望的形状。 */
function buildAssistantDelta(
  event: Extract<KernelRunEvent, { type: 'assistant_delta' }>,
): AgentAssistantDelta {
  if (event.channel === 'text') {
    return { type: 'text_delta', contentIndex: event.contentIndex, delta: event.delta }
  }
  if (event.channel === 'thinking') {
    return { type: 'thinking_delta', contentIndex: event.contentIndex, delta: event.delta }
  }
  const block = event.partial.content[event.contentIndex]
  const toolCall: AgentToolCallDelta | undefined = block && block.type === 'toolCall'
    ? {
        id: block.id,
        name: displayToolName(block.name, block.arguments),
        arguments: block.arguments as unknown as Record<string, unknown>,
      }
    : undefined
  return {
    type: 'toolcall_delta',
    contentIndex: event.contentIndex,
    delta: event.delta,
    ...(toolCall ? { toolCall } : {}),
  }
}

function convertKernelResult(
  result: KernelSessionRunResult,
  messages: readonly KernelMessage[],
  sessionId: string,
  input: PromaKernelQueryOptions,
  guard: AgentRuntimeGuard,
): SDKMessage {
  const fallback = convertResultMessage(messages as never, sessionId)
  const usage = {
    input_tokens: result.usage.input,
    output_tokens: result.usage.output,
    cache_read_input_tokens: result.usage.cacheRead,
    cache_creation_input_tokens: result.usage.cacheWrite,
  }
  const lastAssistant = [...messages].reverse().find((message): message is KernelAssistantMessage => message.role === 'assistant')
  if (result.terminalReason === 'max_turns' || result.terminalReason === 'max_budget_usd') {
    const limitOverride = guard.getLimitResultOverride()
    if (limitOverride) {
      return {
        type: 'result',
        subtype: limitOverride.subtype,
        usage,
        total_cost_usd: result.usage.cost.total,
        terminal_reason: limitOverride.terminalReason,
        errors: limitOverride.errors,
        session_id: sessionId,
      } as unknown as SDKMessage
    }
  }
  if (result.terminalReason === 'error' || result.error) {
    return {
      type: 'result',
      subtype: 'error_during_execution',
      usage,
      total_cost_usd: result.usage.cost.total,
      terminal_reason: 'error',
      errors: [result.error ?? '执行失败'],
      session_id: sessionId,
    } as unknown as SDKMessage
  }
  const outputOverride = input.outputFormat ? guard.getResultOverride(messages as never) : undefined
  if (outputOverride) {
    return {
      ...fallback,
      subtype: outputOverride.subtype,
      terminal_reason: outputOverride.terminalReason,
      errors: outputOverride.errors,
      usage,
      total_cost_usd: result.usage.cost.total,
      session_id: sessionId,
    } as unknown as SDKMessage
  }
  const stopReason = lastAssistant?.stopReason
  const terminalReason = stopReason === 'length' ? 'max_tokens' : 'completed'
  return {
    ...fallback,
    subtype: terminalReason === 'max_tokens' ? 'max_tokens' : 'success',
    terminal_reason: terminalReason,
    usage,
    total_cost_usd: result.usage.cost.total,
    session_id: sessionId,
  } as unknown as SDKMessage
}

interface LiveCompactShimState {
  extensionTools: KernelToolDefinition[]
  context?: unknown
  currentModel: KernelModel
  cwd: string
  store: SessionTreeStore
  invoke: (eventName: string, event: Record<string, unknown>) => unknown
}

function createLiveCompactShim(options: {
  sessionId: string
  cwd: string
  model: KernelModel
  store: SessionTreeStore
  liveCompact: LiveCompactQueryInput | undefined
  enabledRef: { enabled: boolean }
  input: PromaKernelQueryOptions
  onCut?: (record: LiveCompactCutRecord) => void
}): LiveCompactShimState | undefined {
  const liveCompact = options.liveCompact
  if (!liveCompact) return undefined
  const handlers = new Map<string, Array<(event: Record<string, unknown>, ctx: unknown) => unknown>>()
  const extensionTools: KernelToolDefinition[] = []
  let controller: LiveCompactRuntimeController | undefined
  const runtime = options.input

  const state: LiveCompactShimState = {
    extensionTools,
    currentModel: options.model,
    cwd: options.cwd,
    store: options.store,
    invoke(eventName, event) {
      const list = handlers.get(eventName)
      if (!list) return undefined
      let result: unknown
      for (const handler of list) {
        try {
          const next = handler(event, state.context)
          if (next !== undefined && next !== null) result = next
        } catch (error) {
          console.warn(`[Proma Kernel] Live Compact 事件处理失败: ${eventName}`, error)
        }
      }
      return result
    },
  }

  const piStub = {
    on(eventName: string, handler: (event: Record<string, unknown>, ctx: unknown) => unknown) {
      const list = handlers.get(eventName) ?? []
      list.push(handler)
      handlers.set(eventName, list)
      return () => {
        const current = handlers.get(eventName)
        if (!current) return
        const index = current.indexOf(handler)
        if (index >= 0) current.splice(index, 1)
      }
    },
    registerTool(tool: KernelToolDefinition) {
      extensionTools.push(tool)
    },
    getSettings() {
      return {
        compaction: {
          reserveTokens: resolveLiveCompactReserveTokens(options.enabledRef.enabled, options.model.contextWindow),
        },
      }
    },
  }

  const liveCompactOptions: KernelLiveCompactOptions = {
    getToolContext: () => state.context as never,
    // enabledRef 已包含启动时的 frozen 语义（effectiveActive = enabled && !frozen）；
    // 不再传静态 frozen，否则运行中解冻后即使 enabledRef 被置 true 仍会被旧标志挡住。
    isEnabled: () => options.enabledRef.enabled,
    sessionId: options.sessionId,
    mode: liveCompact.mode,
    ingressOffload: liveCompact.ingressOffload,
    localCut: liveCompact.localCut,
    stageFold: liveCompact.stageFold,
    penroPreset: liveCompact.penroPreset,
    foldConservatism: liveCompact.foldConservatism,
    activeWorkHysteresis: liveCompact.activeWorkHysteresis,
    appendOnlyGuard: liveCompact.appendOnlyGuard,
    contextWindow: liveCompact.contextWindow,
    ...(liveCompact.resumeState ? { resumeState: liveCompact.resumeState } : {}),
    ...(runtime.onLiveCompactState
      ? { onStateChange: (snapshot: Parameters<NonNullable<PromaKernelQueryOptions['onLiveCompactState']>>[0]) => runtime.onLiveCompactState?.(snapshot) }
      : {}),
    onCut: (record) => {
      options.onCut?.(record)
    },
    onReady: (readyController) => {
      controller = readyController
    },
  }
  const factory = createLiveCompactExtension(liveCompactOptions)
  factory(piStub as unknown as KernelExtensionAPI)
  void controller

  const makeContext = (): Record<string, unknown> => {
    const model = state.currentModel
    const sessionManager = {
      getSessionFile: () => state.store.getFilePath(),
      buildSessionProjection: () => state.store.buildProjection(),
      buildSessionContext: () => ({ messages: state.store.buildProjection().messages }),
      appendContextEdit: (targetId: string, replacement: unknown) => (
        state.store.appendContextEdit(targetId, replacement as never, 'live-compact')
      ),
    }
    return {
      cwd: state.cwd,
      mode: 'rpc',
      hasUI: false,
      model,
      sessionManager,
      isIdle: () => true,
      isProjectTrusted: () => true,
      signal: undefined,
      getContextUsage: () => ({
        tokens: estimateKernelContextUsageTokens(state.store),
        contextWindow: model.contextWindow,
      }),
      ui: {},
      modelRegistry: {},
      scopedModels: [],
      sessionId: options.sessionId,
    }
  }
  state.context = makeContext()
  state.invoke('session_start', { type: 'session_start' })
  return state
}

/** 运行 Live Compact 的 turn_end 钩子：应用扩展返回的 context_edit 草稿。 */
async function applyLiveCompactTurnEnd(
  shim: LiveCompactShimState,
  event: {
    turn: number
    assistantMessage?: KernelAssistantMessage
    store: SessionTreeStore
    projection: ReturnType<SessionTreeStore['buildProjection']>
  },
): Promise<number> {
  const assistant = event.assistantMessage
  if (!assistant) return 0
  const assistantEntry = assistant.uuid ? event.store.findEntryByMessageUuid(assistant.uuid) : undefined
  const entries = event.store.getEntries()
  const toolResultEntries = entries.filter((entry): entry is Extract<SessionTreeEntry, { type: 'message' }> => (
    entry.type === 'message' && entry.message.role === 'toolResult'
  ))
  const toolResults = toolResultEntries.map((entry) => entry.message)
  const toolResultEntryIds = toolResultEntries.map((entry) => entry.id)
  const outcome = assistant.stopReason === 'error' || assistant.stopReason === 'aborted' ? 'error' : 'completed'
  const result = shim.invoke('turn_end', {
    type: 'turn_end',
    turnIndex: event.turn,
    message: assistant,
    messageEntryId: assistantEntry?.id ?? '',
    toolResultEntryIds,
    toolResults,
    outcome,
    context: {
      contextEntries: event.projection.entries,
      messages: event.projection.messages,
    },
  })
  if (!isRecord(result) || !Array.isArray(result.entries)) return 0
  let edited = 0
  for (const draft of result.entries) {
    if (!isRecord(draft) || typeof draft.targetId !== 'string' || draft.replacement === undefined) continue
    try {
      event.store.appendContextEdit(draft.targetId, draft.replacement as never, 'live-compact')
      edited += 1
    } catch (error) {
      console.warn('[Proma Kernel] Live Compact context_edit 应用失败:', error)
    }
  }
  return edited
}

function mapKernelThinkingLevel(level: AgentThinkingLevel): 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'off' {
  switch (level) {
    case 'minimal': return 'minimal'
    case 'low': return 'low'
    case 'medium': return 'medium'
    case 'high': return 'high'
    case 'xhigh': return 'xhigh'
    case 'max': return 'max'
    case 'off': return 'off'
    default: return 'high'
  }
}

/** DeepSeek V4 Anthropic 兼容协议的 reasoning 注入（复用旧扩展的映射规则）。 */
function injectDeepSeekReasoningLevel(
  payload: unknown,
  profile: ReturnType<typeof resolveReasoningProfile>,
  thinkingLevel: AgentThinkingLevel | undefined,
): unknown {
  if (!isRecord(payload)) return payload
  const modelId = typeof payload.model === 'string' ? payload.model : undefined
  const resolvedProfile = profile ?? resolveReasoningProfile({ modelId, transport: 'anthropic-messages' })
  const encoding = resolvedProfile?.encodings['anthropic-messages']
  if (encoding?.kind !== 'deepseek-output-effort' || !thinkingLevel) return payload
  const normalized = normalizeReasoningLevel(resolvedProfile, thinkingLevel)
  if (!normalized) return payload
  const { thinking: _thinking, output_config: _outputConfig, ...body } = payload
  if (normalized === 'off') return { ...body, thinking: { type: 'disabled' } }
  const effort = encoding.effortMap[normalized]
  if (typeof effort !== 'string') return payload
  return { ...body, thinking: { type: 'enabled' }, output_config: { effort } }
}

export class PromaKernelAdapter implements AgentProviderAdapter {
  private readonly activeSessions = new Map<string, ActiveKernelSession>()
  private readonly dependencies: PromaKernelAdapterOptions

  constructor(options: PromaKernelAdapterOptions = {}) {
    this.dependencies = options
  }

  query(input: PromaKernelQueryOptions): AsyncIterable<SDKMessage> {
    const active: ActiveKernelSession = {
      ready: Promise.resolve(undefined as unknown as KernelSession),
      resolveReady: () => {},
      rejectReady: () => {},
      abortRequested: false,
      interrupting: false,
      disposed: false,
    }
    active.ready = new Promise<KernelSession>((resolve, reject) => {
      active.resolveReady = resolve
      active.rejectReady = reject
    })
    active.ready.catch(() => undefined)
    this.activeSessions.set(input.sessionId, active)
    const queue = createAsyncQueue<SDKMessage>()
    active.queueClose = () => queue.close()
    this.runKernelQuery(input, active, queue).catch((error) => {
      queue.fail(error)
      if (!active.session) active.rejectReady(error)
    }).finally(() => {
      if (this.activeSessions.get(input.sessionId) === active) {
        this.activeSessions.delete(input.sessionId)
      }
    })
    return {
      [Symbol.asyncIterator]: () => ({
        next: () => queue.next(),
      }),
    }
  }

  private async runKernelQuery(
    input: PromaKernelQueryOptions,
    active: ActiveKernelSession,
    queue: AsyncQueue<SDKMessage>,
  ): Promise<void> {
    const runtimeGuard = createAgentRuntimeGuard(input)
    active.runtimeGuard = runtimeGuard
    const retryRunStartedAt = input.retryRunStartedAt ?? Date.now()
    let dispatcher: Dispatcher | undefined
    const enabledRef = { enabled: input.liveCompact?.enabled === true && input.liveCompact?.frozen !== true }
    active.liveCompactEnabled = enabledRef
    try {
      if (active.abortRequested) throw createAbortError()
      const cwd = input.cwd ?? process.cwd()
      mkdirSync(cwd, { recursive: true })
      const opened = openOrUpgradeKernelStore({
        sessionDir: input.piSessionDir,
        ...(input.resumeSessionId ? { resumeSessionId: input.resumeSessionId } : {}),
        cwd,
        requestedSessionId: input.sessionId,
      })
      const store = opened.store
      input.onSessionId?.(opened.sessionId, opened.sessionFile)

      const gateway = await (this.dependencies.createGateway ?? createKernelGateway)()
      const modelInput: KernelModelBuildInput = {
        provider: input.provider,
        ...(input.model !== undefined ? { model: input.model } : {}),
        apiKey: input.apiKey,
        ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
        ...(input.channelName !== undefined ? { channelName: input.channelName } : {}),
        ...(input.channelId !== undefined ? { channelId: input.channelId } : {}),
        sessionId: input.sessionId,
        ...(input.modelCapabilities !== undefined ? { modelCapabilities: input.modelCapabilities } : {}),
        ...(input.codexOAuthCredentials ? { codexOAuthCredentials: input.codexOAuthCredentials } : {}),
        ...(input.githubCopilotOAuthCredentials ? { githubCopilotOAuthCredentials: input.githubCopilotOAuthCredentials } : {}),
        ...(input.xaiOAuthCredentials ? { xaiOAuthCredentials: input.xaiOAuthCredentials } : {}),
      }
      const model = await (this.dependencies.resolveModel ?? buildKernelModel)(gateway, modelInput)
      input.onModelResolved?.(model.id)
      input.onContextWindow?.(model.contextWindow)

      const contextWindow = model.contextWindow || DEFAULT_CONTEXT_WINDOW
      const liveCompactRun = resolveLiveCompactRun({
        requested: input.liveCompact?.enabled === true,
        frozen: input.liveCompact?.frozen === true,
        keepRecallTool: input.liveCompact?.keepRecallTool === true,
        contextWindow,
      })
      if (!liveCompactRun.ready) enabledRef.enabled = false
      active.updateNativeCompactionReserve = (enabled: boolean) => {
        enabledRef.enabled = enabled && liveCompactRun.ready
      }

      // 请求级代理：为当前 query 创建 dispatcher，stream fetch 走 AsyncLocalStorage。
      installPiRequestProxyFetch()
      const proxyUrl = input.proxyUrl?.trim()
      if (proxyUrl) {
        try {
          dispatcher = await createPiRequestProxyDispatcher({
            proxyUrl,
            ...(input.httpIdleTimeoutMs !== undefined ? { httpIdleTimeoutMs: input.httpIdleTimeoutMs } : {}),
          })
        } catch (error) {
          console.warn('[Proma Kernel] 创建请求代理失败，回退直连:', error)
        }
      }
      const fetchImpl = this.dependencies.fetch ?? (dispatcher
        ? (fetchInput: RequestInfo | URL, fetchInit?: RequestInit) => runWithPiRequestProxy(dispatcher, () => globalThis.fetch(fetchInput, fetchInit))
        : undefined)

      const backend = this.dependencies.createBackend
        ? this.dependencies.createBackend(input)
        : input.sshTarget
          ? new SshWorkspaceBackend({ target: input.sshTarget })
          : new LocalWorkspaceBackend({
              cwd,
              ...(input.runtimeEnv?.shellKind ? { shellKind: input.runtimeEnv.shellKind } : {}),
              ...(input.runtimeEnv?.shellPath ? { shellPath: input.runtimeEnv.shellPath } : {}),
              ...(input.runtimeEnv?.env ? { env: input.runtimeEnv.env } : {}),
            })

      const liveCompact: LiveCompactQueryInput | undefined = input.liveCompact
      const liveShim = createLiveCompactShim({
        sessionId: opened.sessionId,
        cwd,
        model,
        store,
        liveCompact,
        enabledRef,
        input,
        onCut: (record) => {
          queue.push({
            type: 'system',
            subtype: 'spine_cut',
            session_id: input.sessionId,
            spineCutCount: record.spans.length,
            spineSavedTokens: record.savedTokens,
            spineDrain: record.drain,
          } as unknown as SDKMessage)
        },
      })
      active.liveCompactEnabled = enabledRef

      // 工具装配：内置开发工具 + 产品工具 + 旧 custom/MCP 桥接 + Live Compact spine_recall。
      const builtinTools = this.buildBuiltinKernelTools(backend, cwd, input)
      const isProjectMapProposalMode = input.projectMapProposalMode === true
      const isDreamMode = !isProjectMapProposalMode && input.memoryDreamMode === true
      const isRestrictedMaintenanceMode = isDreamMode || isProjectMapProposalMode
      const productTools: KernelToolDefinition[] = [
        buildCurrentSessionCompactionTool(),
        ...buildPromaProductToolDefinitions(input.skillWorkspaceSlug, input.sessionId, {
          isDelegation: input.triggeredBy === 'delegation',
        }),
        ...buildMemoryV2ToolDefinitions(input.skillWorkspaceSlug, input.sessionId, {
          transcriptSearchEnabled: !isProjectMapProposalMode && input.transcriptSearchEnabled === true,
          memoryDreamMode: isDreamMode,
          projectMapProposalMode: isProjectMapProposalMode,
          isDelegation: input.triggeredBy === 'delegation',
        }),
      ]
      const useToolSearch = !isRestrictedMaintenanceMode && (input.mcpToolNames?.length ?? 0) > 0
      const deferrableMcpNames = new Set(input.mcpToolNames ?? [])
      const customToolDefs = isRestrictedMaintenanceMode
        ? []
        : (input.customTools ?? [])
            .filter((tool) => !builtinTools.some((item) => item.name === tool.name))
            .map((tool) => {
              if (useToolSearch) return deferMcpToolsForToolSearch([tool], deferrableMcpNames)[0] ?? tool
              return stripMcpToolSearchFields([tool])[0] ?? tool
            })
      let kernelTools: KernelToolDefinition[] = []
      const seenNames = new Set<string>()
      for (const tool of [
        ...builtinTools,
        ...productTools,
        ...(liveShim?.extensionTools ?? []),
        ...customToolDefs,
      ]) {
        if (seenNames.has(tool.name)) continue
        seenNames.add(tool.name)
        kernelTools.push(tool)
      }
      if (isProjectMapProposalMode) {
        kernelTools = kernelTools.filter((tool) => PROJECT_MAP_PROPOSAL_ALLOWED_TOOLS.has(tool.name))
      } else if (isDreamMode) {
        kernelTools = kernelTools.filter((tool) => MEMORY_DREAM_ALLOWED_TOOLS.has(tool.name))
      }

      let toolRuntime: KernelToolRuntime | undefined
      const canUseTool = async (
        toolName: string,
        params: unknown,
        context: ToolPermissionContext,
      ): Promise<ToolPermissionDecision> => {
        if (!input.canUseTool) return { behavior: 'allow', updatedInput: isRecord(params) ? params : {} }
        const original = isRecord(params) ? params : {}
        const definition = toolRuntime?.registry.get(toolName)
        const permission = await input.canUseTool(
          displayToolName(toolName, original),
          normalizePermissionInput(toolName, original),
          {
            signal: context.signal ?? new AbortController().signal,
            toolUseID: context.toolCallId,
            ...(definition?.label ? { displayName: definition.label } : {}),
            ...(definition?.description ? { description: definition.description } : {}),
            ...(definition?.annotations ? { annotations: definition.annotations } : {}),
          },
        )
        if (permission.behavior === 'deny') return { behavior: 'deny', message: permission.message }
        return {
          behavior: 'allow',
          updatedInput: restorePiInput(toolName, original, permission.updatedInput),
        }
      }
      toolRuntime = new ToolRuntime({
        gateway,
        tools: kernelTools,
        backend,
        canUseTool,
        maxToolConcurrency: 1,
      })

      const personaPrimerHook: ContextPipelineHooks['injectPersonaPrimer'] = (context) => {
        if (!input.personaPrimerTurns || input.personaPrimerTurns.length === 0) return undefined
        const injected = injectPersonaPrimerTurns(context.messages as never, input.personaPrimerTurns, {
          api: model.api as never,
          provider: model.provider as never,
          modelId: model.id,
        })
        return { messages: injected as never }
      }

      let projectScope: ProjectInstructionScopeController | undefined
      if (input.projectInstructionScope) {
        projectScope = new ProjectInstructionScopeController({
          projectRoot: input.projectInstructionScope.projectRoot,
          cwd,
          initialSources: input.projectInstructionScope.initialSources,
          ...(input.projectInstructionScope.resumeState
            ? { resumeState: input.projectInstructionScope.resumeState }
            : {}),
          ...(input.onProjectInstructionState
            ? { onStateChange: (state) => input.onProjectInstructionState?.(state) }
            : {}),
          supportsMidConvoSystemMessages: false,
        })
      }

      const projectInstructionHook: ContextPipelineHooks['projectInstructionHook'] = (context) => {
        let systemPrompt = context.systemPrompt
        if (projectScope && systemPrompt !== undefined) {
          systemPrompt = projectScope.appendPendingInstructions(systemPrompt)
          if (input.onProjectInstructionState) input.onProjectInstructionState(projectScope.exportState())
        }
        let messages: readonly KernelMessage[] = context.messages
        if (liveShim) {
          const liveContextResult = liveShim.invoke('context', {
            type: 'context',
            ...(systemPrompt !== undefined ? { systemPrompt } : {}),
            messages,
          })
          if (isRecord(liveContextResult) && Array.isArray(liveContextResult.messages)) {
            messages = liveContextResult.messages as KernelMessage[]
          }
        }
        if (systemPrompt !== context.systemPrompt) {
          return { ...(systemPrompt !== undefined ? { systemPrompt } : {}), messages }
        }
        if (messages !== context.messages) return { messages }
        return undefined
      }

      const payloadTransformers: KernelPayloadHook[] = []
      if (input.codexFastMode && input.provider === 'openai-codex' && isCodexFastModeSupportedModel(model.id)) {
        payloadTransformers.push((payload: unknown) => injectCodexFastMode(payload))
      }
      if (input.provider === 'openai-codex' || input.provider === 'openai-responses' || input.provider === 'openai') {
        const thinkingLevel = input.openAIThinkingLevel ?? input.thinkingLevel
        const profile = resolveReasoningProfile({ modelId: model.id, transport: inferReasoningTransport(input.provider) })
        if (thinkingLevel) {
          payloadTransformers.push((payload: unknown) => injectOpenAIReasoningLevel(payload, {
            ...(profile ? { profile } : {}),
            thinkingLevel,
          }))
        }
      }
      if (input.provider === 'deepseek') {
        payloadTransformers.push((payload: unknown) => {
          const profile = resolveReasoningProfile({ modelId: model.id, transport: 'anthropic-messages' })
          if (!profile) return payload
          return injectDeepSeekReasoningLevel(payload, profile, input.thinkingLevel)
        })
      }
      if (liveShim) {
        payloadTransformers.push((payload: unknown, payloadModel: KernelModel) => {
          liveShim.currentModel = payloadModel
          const result = liveShim.invoke('before_provider_request', {
            type: 'before_provider_request',
            payload,
          })
          return result !== undefined ? result : payload
        })
      }

      const pipelineHooks: ContextPipelineHooks = {
        sanitizeImages: (messages) => sanitizePiMessageImageContent(messages as never) as never,
        ...(personaPrimerHook ? { injectPersonaPrimer: personaPrimerHook } : {}),
        ...(projectScope || liveShim ? { projectInstructionHook } : {}),
        ...(liveShim
          ? {
              liveCompactHook: async (liveInput) => {
                const edited = await applyLiveCompactTurnEnd(liveShim, {
                  turn: liveInput.turn ?? 0,
                  ...(liveInput.assistantMessage ? { assistantMessage: liveInput.assistantMessage } : {}),
                  store: liveInput.store,
                  projection: liveInput.projection,
                })
                return { edited }
              },
            }
          : {}),
        ...(payloadTransformers.length > 0 ? { payloadTransformers } : {}),
      }

      const systemPrompt = input.sshTarget
        ? appendSshWorkspaceInstruction(input.systemPrompt, input.sshTarget)
        : appendWindowsBaseModeInstruction(input.systemPrompt, input.runtimeEnv)

      const compactionOptions: KernelCompactionOptions = {
        autoThreshold: true,
        reserveTokens: () => resolveLiveCompactReserveTokens(
          enabledRef.enabled,
          model.contextWindow || DEFAULT_CONTEXT_WINDOW,
        ),
        maxAutomaticContinuations: MAX_AUTOMATIC_COMPACTION_CONTINUATIONS,
      }
      const streamOptions: KernelStreamOptions = {
        ...(fetchImpl ? { fetch: fetchImpl as unknown as KernelStreamOptions['fetch'] } : {}),
        ...(input.httpIdleTimeoutMs !== undefined && input.httpIdleTimeoutMs > 0
          ? { timeoutMs: input.httpIdleTimeoutMs }
          : {}),
        ...(input.thinkingLevel && model.reasoning ? { reasoning: mapKernelThinkingLevel(input.thinkingLevel) } : {}),
        ...(input.codexFastMode && input.provider === 'openai-codex' && isCodexFastModeSupportedModel(model.id)
          ? { serviceTier: 'priority' as const }
          : {}),
        ...(input.sshTarget ? { env: input.runtimeEnv?.env ?? {} } : {}),
      }
      const runningProjectScope = projectScope

      const session = createKernelSession({
        store,
        gateway,
        model,
        systemPrompt,
        toolRuntime,
        pipelineHooks,
        compaction: compactionOptions,
        outputRecovery: { enabled: true },
        streamOptions,
        guard: {
          ...(input.maxTurns !== undefined ? { maxTurns: input.maxTurns } : {}),
          ...(input.maxBudgetUsd !== undefined ? { maxBudgetUsd: input.maxBudgetUsd } : {}),
        },
        hooks: {
          beforeToolCall: runningProjectScope
            ? [({ toolCall, input: toolInput }) => {
                if (!isRecord(toolInput)) return undefined
                runningProjectScope.beforeToolCall({ toolName: toolCall.name, input: toolInput })
                return undefined
              }]
            : [],
          afterToolCall: liveShim
            ? [({ toolCall, input: toolInput, result, isError }) => {
                const liveResult = liveShim.invoke('tool_result', {
                  type: 'tool_result',
                  toolCallId: toolCall.id,
                  toolName: toolCall.name,
                  args: isRecord(toolInput) ? toolInput : undefined,
                  content: result.content,
                  ...(result.details !== undefined ? { details: result.details } : {}),
                  isError,
                })
                if (!isRecord(liveResult) || !Array.isArray(liveResult.content)) return undefined
                const content: KernelToolResult['content'] = []
                for (const block of liveResult.content) {
                  if (!isRecord(block)) continue
                  if (block.type === 'text' && typeof block.text === 'string') {
                    content.push({ type: 'text', text: block.text })
                  } else if (block.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string') {
                    content.push({ type: 'image', data: block.data, mimeType: block.mimeType })
                  }
                }
                return { result: { ...result, content } }
              }]
            : [],
        },
        sessionId: input.sessionId,
        onEvent: (event) => {
          handleKernelEvent({ event, input, store, queue, runtimeGuard, retryRunStartedAt })
        },
      })

      active.session = session
      active.resolveReady(session)
      if (input.abortSignal) {
        if (input.abortSignal.aborted) session.abort()
        else input.abortSignal.addEventListener('abort', () => session.abort(), { once: true })
      }
      if (active.abortRequested) session.abort()
      liveShim?.invoke('agent_start', { type: 'agent_start' })

      if (input.compactRequest) {
        try {
          const compactResult = await session.compact({ reason: 'manual' })
          if (compactResult.status === 'noop') {
            queue.push({
              type: 'system',
              subtype: 'status',
              session_id: input.sessionId,
              compact_result: 'noop',
              message: compactResult.reason === 'already_compacted'
                ? '当前上下文已经压缩过，无需重复压缩。'
                : '当前上下文较小，暂时无需压缩。',
            } as unknown as SDKMessage)
          }
        } catch (error) {
          queue.fail(error)
          return
        }
        queue.push({
          type: 'result',
          subtype: 'success',
          usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          terminal_reason: 'completed',
          isSyntheticCompactionResult: true,
          session_id: input.sessionId,
        } as unknown as SDKMessage)
        queue.close()
        return
      }

      const prompt = appendOutputFormatInstruction(input.prompt, input.outputFormat)
      const runResult = await session.prompt(prompt, {
        ...(input.initialUserMessageUuid ? { uuid: input.initialUserMessageUuid } : {}),
      })
      const bindings: Record<string, string> = {}
      for (const entry of store.getEntries()) {
        if (entry.type === 'message' && (entry.message.role === 'assistant' || entry.message.role === 'toolResult')) {
          bindings[entry.uuid] = entry.id
        }
      }
      if (Object.keys(bindings).length > 0) input.onPiEntryBindings?.(bindings)
      await persistOAuthRefresh(input, gateway)
      if (runningProjectScope && input.onProjectInstructionState) {
        input.onProjectInstructionState(runningProjectScope.exportState())
      }
      queue.push(convertKernelResult(
        runResult,
        store.buildProjection().messages,
        input.sessionId,
        input,
        runtimeGuard,
      ))
      queue.close()
    } catch (error) {
      queue.fail(error)
    } finally {
      if (dispatcher) await closePiRequestProxyDispatcher(dispatcher)
    }
  }

  private buildBuiltinKernelTools(
    backend: WorkspaceBackend,
    cwd: string,
    input: PromaKernelQueryOptions,
  ): KernelToolDefinition[] {
    const all = createBuiltinTools(backend)
    const isWindows = process.platform === 'win32'
    const hasBash = !isWindows || input.sshTarget !== undefined
      || input.runtimeEnv?.shellKind === 'flash-sh'
      || input.runtimeEnv?.shellKind === 'git-bash'
      || input.runtimeEnv?.shellKind === 'wsl'
    const tools = all.filter((tool) => {
      if (tool.name === 'powershell') return isWindows && !hasBash && !input.sshTarget
      if (tool.name === 'bash') return hasBash
      return true
    })
    if (!input.visionRelayRead) return tools
    return tools.map((tool) => {
      if (tool.name !== 'read') return tool
      return createVisionRelayReadToolDefinition(createReadTool(backend), cwd, {
        allowedRoots: input.visionRelayRead!.allowedRoots,
        inspectImage: (inspectInput) => inspectImageWithVisionRelay(inspectInput),
      })
    })
  }

  abort(sessionId: string): void {
    const active = this.activeSessions.get(sessionId)
    if (!active) return
    active.abortRequested = true
    if (!active.session) active.rejectReady(createAbortError())
    active.session?.abort()
  }

  async interruptQuery(sessionId: string): Promise<void> {
    const active = this.activeSessions.get(sessionId)
    if (!active) return
    const session = await active.ready.catch(() => undefined)
    session?.interrupt()
  }

  async sendQueuedMessage(
    sessionId: string,
    message: SDKUserMessageInput,
    options?: SendQueuedMessageOptions,
  ): Promise<void> {
    const active = this.activeSessions.get(sessionId)
    if (!active) throw new Error('当前会话没有正在运行的 Agent')
    const session = await active.ready
    if (active.abortRequested) throw createAbortError()
    if (active.runtimeGuard?.shouldStopBeforeNextTurn()) {
      session.clearQueue()
      const stopOverride = active.runtimeGuard.getLimitResultOverride()
      throw new Error(stopOverride?.errors[0] ?? 'Agent 已达到运行限制，无法继续追加消息')
    }
    const userMessage: KernelUserMessage = {
      role: 'user',
      content: message.message.content,
      timestamp: Date.now(),
      ...(message.uuid ? { uuid: message.uuid } : {}),
    }
    if (options?.interrupt) {
      active.interrupting = true
      session.interrupt(userMessage)
      options.onAccepted?.()
      return
    }
    session.enqueue(userMessage, message.priority === 'now' ? 'steer' : 'followUp', {
      ...(message.uuid ? { uuid: message.uuid } : {}),
      timestamp: Date.now(),
    })
    options?.onAccepted?.()
  }

  async cancelQueuedMessage(sessionId: string, messageUuid: string): Promise<void> {
    const active = this.activeSessions.get(sessionId)
    if (!active?.session) return
    active.session.cancelQueued(messageUuid)
  }

  async setPermissionMode(_sessionId: string, _mode: string): Promise<void> {
    // 权限由 ToolRuntime.canUseTool 实时读取，无需同步给 provider。
  }

  async setLiveCompactEnabled(sessionId: string, enabled: boolean): Promise<void> {
    const active = this.activeSessions.get(sessionId)
    if (!active?.liveCompactEnabled) return
    active.liveCompactEnabled.enabled = enabled
    active.updateNativeCompactionReserve?.(enabled)
    console.log(`[Proma Kernel] Live Compact 会话开关已刷新: sessionId=${sessionId}, enabled=${enabled}`)
  }

  dispose(): void {
    for (const active of this.activeSessions.values()) {
      if (!active.disposed) {
        active.disposed = true
        active.abortRequested = true
        active.session?.abort()
        if (!active.session) active.rejectReady(createAbortError())
      }
      active.queueClose?.()
    }
    this.activeSessions.clear()
  }
}

function handleKernelEvent(params: {
  event: KernelRunEvent
  input: PromaKernelQueryOptions
  store: SessionTreeStore
  queue: AsyncQueue<SDKMessage>
  runtimeGuard: AgentRuntimeGuard
  retryRunStartedAt: number
}): void {
  const { event, input, store, queue, runtimeGuard } = params
  switch (event.type) {
    case 'assistant_delta': {
      queue.push({
        type: 'assistant_delta',
        uuid: event.assistantUuid,
        delta: buildAssistantDelta(event),
        session_id: input.sessionId,
        ...(input.model ? { _channelModelId: input.model } : {}),
      } as unknown as SDKMessage)
      break
    }
    case 'message_end': {
      runtimeGuard.recordMessage(event.message as never)
      const converted = convertPiMessage(event.message as never, input.sessionId, input.model, {
        ...(event.message.uuid ? { uuid: event.message.uuid } : {}),
      })
      if (converted) queue.push(converted)
      break
    }
    case 'tool_update': {
      queue.push({
        type: 'tool_progress',
        session_id: input.sessionId,
        tool_use_id: event.toolCallId,
        tool_name: displayToolName(event.toolName),
        parent_tool_use_id: null,
        partial_output: extractPiToolPartialOutput(event.partial),
      } as unknown as SDKMessage)
      break
    }
    case 'tool_end': {
      const entries = store.getEntries()
      let toolResultEntry: Extract<SessionTreeEntry, { type: 'message' }> | undefined
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index]
        if (entry?.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolCallId === event.toolCallId) {
          toolResultEntry = entry
          break
        }
      }
      const messageUuid = toolResultEntry?.uuid ?? randomUUID()
      const message = {
        role: 'toolResult' as const,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        content: event.result.content,
        ...(event.result.details !== undefined ? { details: event.result.details } : {}),
        ...(event.result.usage !== undefined ? { usage: event.result.usage } : {}),
        isError: event.isError,
        timestamp: event.timestamp,
        durationMs: event.durationMs,
        uuid: messageUuid,
      }
      const converted = convertPiMessage(message as never, input.sessionId, input.model, { uuid: messageUuid })
      if (converted) queue.push(converted)
      break
    }
    case 'retry_scheduled':
    case 'retry_attempt':
    case 'retry_succeeded':
    case 'retry_cancelled':
    case 'retry_exhausted': {
      const update = mapKernelRetryUpdate(event, params.retryRunStartedAt)
      if (update) input.onRetry?.(update)
      break
    }
    case 'compaction_start': {
      queue.push({
        type: 'system',
        subtype: 'compacting',
        session_id: input.sessionId,
        afterCompletedTurn: false,
      } as unknown as SDKMessage)
      break
    }
    case 'compaction_end': {
      if (event.status === 'compacted') {
        let summary: string | undefined
        if (event.entryId) {
          const entry = store.getEntries().find((item) => item.id === event.entryId)
          if (entry?.type === 'compaction') summary = entry.summary
        }
        queue.push({
          type: 'system',
          subtype: 'compact_boundary',
          session_id: input.sessionId,
          ...(summary !== undefined ? { summary } : {}),
          ...(event.reason === 'manual' && event.tokensAfter !== undefined
            ? { compactionEstimatedTokensAfter: event.tokensAfter }
            : {}),
        } as unknown as SDKMessage)
      } else if (event.status === 'error') {
        queue.push({
          type: 'system',
          subtype: 'status',
          session_id: input.sessionId,
          compact_result: 'failed',
          compact_error: event.error ?? '上下文压缩失败',
        } as unknown as SDKMessage)
      } else if (event.reason === 'manual') {
        queue.push({
          type: 'system',
          subtype: 'status',
          session_id: input.sessionId,
          compact_result: 'noop',
          message: event.noopReason === 'already_compacted'
            ? '当前上下文已经压缩过，无需重复压缩。'
            : '当前上下文较小，暂时无需压缩。',
        } as unknown as SDKMessage)
      }
      break
    }
    default:
      break
  }
}

async function persistOAuthRefresh(
  input: PromaKernelQueryOptions,
  gateway: PiAiGateway,
): Promise<void> {
  const readOAuth = async (providerId: string): Promise<Record<string, unknown> | undefined> => {
    try {
      const credential = await gateway.credentials.read(providerId)
      return isRecord(credential) ? credential : undefined
    } catch {
      return undefined
    }
  }
  if (input.onCodexOAuthCredentialsRefreshed && input.provider === 'openai-codex') {
    const next = await readOAuth('openai-codex')
    if (next && typeof next.access === 'string' && typeof next.refresh === 'string' && typeof next.expires === 'number') {
      const updated: CodexOAuthCredentials = {
        access: next.access,
        refresh: next.refresh,
        expires: next.expires,
        ...(typeof next.accountId === 'string' ? { accountId: next.accountId } : {}),
      }
      if (updated.access !== input.codexOAuthCredentials?.access || updated.refresh !== input.codexOAuthCredentials?.refresh) {
        await input.onCodexOAuthCredentialsRefreshed(updated)
      }
    }
  }
  if (input.onGithubCopilotOAuthCredentialsRefreshed && input.provider === 'github-copilot') {
    const next = await readOAuth('github-copilot')
    if (next && typeof next.access === 'string' && typeof next.refresh === 'string' && typeof next.expires === 'number') {
      const updated: GithubCopilotOAuthCredentials = {
        access: next.access,
        refresh: next.refresh,
        expires: next.expires,
        availableModelIds: Array.isArray(next.availableModelIds)
          ? next.availableModelIds.filter((id): id is string => typeof id === 'string')
          : (input.githubCopilotOAuthCredentials?.availableModelIds ?? []),
        ...(typeof next.enterpriseUrl === 'string' ? { enterpriseUrl: next.enterpriseUrl } : {}),
      }
      if (updated.access !== input.githubCopilotOAuthCredentials?.access || updated.refresh !== input.githubCopilotOAuthCredentials?.refresh) {
        await input.onGithubCopilotOAuthCredentialsRefreshed(updated)
      }
    }
  }
  if (input.onXaiOAuthCredentialsRefreshed && input.provider === 'xai') {
    const next = await readOAuth('xai')
    if (next && typeof next.access === 'string' && typeof next.refresh === 'string' && typeof next.expires === 'number') {
      const updated: XaiOAuthCredentials = { access: next.access, refresh: next.refresh, expires: next.expires }
      if (updated.access !== input.xaiOAuthCredentials?.access || updated.refresh !== input.xaiOAuthCredentials?.refresh) {
        await input.onXaiOAuthCredentialsRefreshed(updated)
      }
    }
  }
}

export function createPromaKernelAdapter(options: PromaKernelAdapterOptions = {}): PromaKernelAdapter {
  return new PromaKernelAdapter(options)
}
