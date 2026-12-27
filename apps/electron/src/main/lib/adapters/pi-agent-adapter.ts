/**
 * Pi Agent SDK 适配器
 *
 * Proma 内部继续使用 SDKMessage 兼容协议，避免渲染层、Jotai 状态、
 * JSONL 持久化和历史会话展示在 SDK 迁移时一起改名。
 */

import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import type { Dispatcher } from 'undici'
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type {
  AgentThinkingLevel,
  AgentProviderAdapter,
  CodexOAuthCredentials,
  GithubCopilotOAuthCredentials,
  LiveCompactSessionState,
  XaiOAuthCredentials,
  AgentQueryInput,
  JsonSchemaOutputFormat,
  PromaPermissionMode,
  ProviderType,
  SendQueuedMessageOptions,
  SDKMessage,
  AgentAssistantDelta,
  AgentToolCallDelta,
  SDKUserMessageInput,
  SkillActivation,
  SshProjectTarget,
} from '@proma/shared'
import {
  calculatePiAutoCompactionReserveTokens,
  calculatePiAutoCompactionReserveTokensWithLiveCompact,
  inferReasoningTransport,
  isCodexFastModeSupportedModel,
  normalizeProjectInstructionSessionState,
  resolveReasoningProfile,
  createSkillActivationFromPath,
} from '@proma/shared'
import type { CanUseToolOptions, PermissionResult } from '../agent-permission-service'
import { onAbort as attachAbort } from '../abort-utils'
import { getWorkspaceSkillsDir } from '../config-paths'
import { createPromaSkillsOverride, isPathWithinRoot, resolveGuardedRealPath } from '../skill-runtime-override'

import type {
  AgentSession,
  AgentSessionEvent,
  ExtensionAPI,
  ResourceLoader,
  Skill,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent'
import type { Transport as PiAgentTransport } from '@earendil-works/pi-ai'
import type { AssistantMessageEvent } from '@earendil-works/pi-ai'
import type { AgentToolResult, AgentToolUpdateCallback } from '@earendil-works/pi-agent-core'
import type { AssistantMessage } from '@earendil-works/pi-ai/compat'
import { Type, type TSchema } from 'typebox'
import {
  appendOutputFormatInstruction,
  createAgentRuntimeGuard,
  type AgentRuntimeGuard,
} from '../agent-runtime-guards'
import {
  createPromaManagedResourceLoaderOptions,
  createPromaProjectInstructionFilesOverride,
  type PromaProjectInstructionFile,
} from './pi-resource-loader-overrides'
import {
  listMemoryHistory,
  listMemoryTargets,
  readMemoryDocument,
  updateMemory,
  type MemoryEntryOperation,
} from '../memory-service'
import { auditMemory } from '../memory-audit'
import { searchMemoryHybrid } from '../memory-index-service'
import { markMemoryCandidatesStatus, proposeMemoryCandidate } from '../memory-candidate-service'
import { getAgentSessionMeta } from '../agent-session-manager'
import {
  readWorkspaceTranscriptWindow,
  searchWorkspaceTranscripts,
} from '../transcript-search-service'
import {
  MEMORY_DREAM_ALLOWED_TOOLS,
  submitDreamProposal,
  type SubmitDreamProposalItemInput,
} from '../memory-dream-service'
import {
  PROJECT_MAP_PROPOSAL_ALLOWED_TOOLS,
  submitProjectMapProposalFromTool,
  type SubmitProjectMapProposalMemoryItemInput,
} from '../project-map-proposal-service'
import { presentArtifacts } from '../session-artifact-service'
import { ProjectInstructionScopeController } from './pi-project-instruction-scope'
import type { ProjectInstructionSource } from '../project-instruction-resolver'
import { createFlashShBashOperations } from './flash-sh-bash-operations'
import { appendSshWorkspaceInstruction, buildSshBuiltinToolDefinitions } from './pi-ssh-operations'
import { createCodexFastModeExtension, withCodexFastModeServiceTier } from './pi-codex-request-settings'
import { createDeepSeekReasoningRequestExtension } from './pi-deepseek-reasoning-request-settings'
import { createOpenAIReasoningRequestExtension } from './pi-openai-reasoning-request-settings'
import { mergeRuntimeEnv, type AgentRuntimeEnv } from '../agent-runtime-env'
import { sanitizePiMessageImageContent, sanitizeToolResultImageContent } from '../image-content-validation'
import { injectPersonaPrimerTurns } from './pi-persona-primer'
import {
  convertPiMessage,
  convertResultMessage,
  displayToolName,
  dropTrailingAbortedAssistant,
  hasToolResult,
  isAbortedAssistantMessage,
  isAssistantPiMessage,
  normalizePermissionInput,
  restorePiInput,
} from './pi-message-adapter'
import { DEFAULT_CONTEXT_WINDOW, buildModel } from './pi-model-registry'
import { PendingPromptSkillActivationTracker } from './pi-skill-activation-tracker'
import { normalizePiToolResultDetails, serializePiToolResultPayload } from './pi-tool-result-json'
import { extractPiToolPartialOutput } from './pi-tool-progress'
import { createVisionRelayReadToolDefinition } from './pi-vision-relay-read'
import { inspectImageWithVisionRelay } from '../vision-relay-service'
import { createPiRetryTerminalGate, mapPiNativeRetryEvent } from './pi-retry-control'
import { deferMcpToolsForToolSearch, stripMcpToolSearchFields } from './pi-mcp-tools'
import { createPiToolSearchActivationExtension } from './pi-tool-search-extension'
import { shouldTreatCurrentTurnResultAsOverflow, type PiContextOverflowMatcher } from './pi-context-overflow'
import { createPiModelConfigWarningReporter } from './pi-model-config-diagnostics'
import {
  createProviderResponseObserverExtension,
  createProviderResponseTracker,
  withProviderResponseObservation,
} from './pi-provider-response-observer'
import { createLiveCompactExtension } from './pi-live-compact-extension'
import type { LiveCompactCutRecord, LiveCompactRuntimeController } from './pi-live-compact-extension'
import { loadLiveCompactAlgorithm, validateAlgorithmShape } from './live-compact-algorithm-loader'
import type { LiveCompactAlgorithm } from './live-compact-algorithm-loader'
import type { LiveCompactQueryInput } from '../live-compact-settings'
import {
  closePiRequestProxyDispatcher,
  createPiRequestProxyDispatcher,
  installPiRequestProxyFetch,
  runWithPiRequestProxy,
} from './pi-request-proxy'

type PiSdk = typeof import('@earendil-works/pi-coding-agent')
type BashOperations = import('@earendil-works/pi-coding-agent').BashOperations
type BashToolOptions = import('@earendil-works/pi-coding-agent').BashToolOptions
type PowerShellToolOptions = import('@earendil-works/pi-coding-agent').PowerShellToolOptions

// Pi 0.86 将单次 agent retry 退避限制为 maxAgentDelayMs（默认 60 秒）。
// Proma 保持约十分钟的重试预算：1 + 2 + 4 + 8 + 16 + 32 + (8 × 60) = 543 秒。
const PI_NATIVE_MAX_RETRIES = 14
const PI_NATIVE_RETRY_BASE_DELAY_MS = 1_000
const PI_NATIVE_MAX_DELAY_MS = 60_000
const MAX_AUTOMATIC_COMPACTION_CONTINUATIONS = 20

function shouldMarkCompactionAfterCompletedTurn(
  terminalResult: SDKMessage | undefined,
  requiresOriginalTaskContinuation: boolean,
): boolean {
  return terminalResult?.type === 'result'
    && terminalResult.subtype === 'success'
    && !requiresOriginalTaskContinuation
}

/** Pi SDK 查询选项（扩展通用 AgentQueryInput） */
export interface PiAgentQueryOptions extends AgentQueryInput {
  apiKey: string
  baseUrl?: string
  provider: ProviderType
  /** OAuth credential coordination key; equals the selected Proma channel id. */
  channelId?: string
  channelName?: string
  /** 渠道配置中的模型能力手动覆盖；自动检测失败时由用户在模型设置中填写。 */
  modelCapabilities?: import('@proma/shared').ModelCapabilityOverrides
  maxTurns?: number
  permissionMode: PromaPermissionMode
  canUseTool?: (
    toolName: string,
    input: Record<string, unknown>,
    options: CanUseToolOptions,
  ) => Promise<PermissionResult>
  systemPrompt: string
  /** 会话人设的静态示范轮；每次请求在 system 消息后内存注入，不写入 artifact。 */
  personaPrimerTurns?: import('@proma/shared').PersonaPrimerTurn[]
  /** Proma 已验证的项目根 instruction files；不触发 Pi 的磁盘自动发现。 */
  projectInstructionFiles?: PromaProjectInstructionFile[]
  /** 用于 typed 文件工具的会话级子目录指令激活；不会解析 Bash。 */
  projectInstructionScope?: {
    projectRoot: string
    initialSources: ProjectInstructionSource[]
    /** 上一轮持久化的作用域状态；跨 run 去重与待注入来源恢复。 */
    resumeState?: import('@proma/shared').ProjectInstructionSessionState
  }
  resumeSessionId?: string
  piAgentDir: string
  piSessionDir: string
  customTools?: ToolDefinition[]
  /**
   * 用户配置的 MCP 服务器工具名（来自 buildPiMcpTools），是允许 deferred 声明的白名单。
   * 内置 planning/automation 产品工具也用 mcp__ 前缀但绝不裁剪，故不能靠前缀猜，
   * 必须由 orchestrator 显式传入真正的用户 MCP 工具名。缺省/空 = 不启用按需声明。
   */
  mcpToolNames?: readonly string[]
  onSessionId?: (sdkSessionId: string, sessionFile?: string) => void
  /** Pi final assistant UI UUID → 持久树状 session entry ID。 */
  onPiEntryBindings?: (bindings: Record<string, string>) => void
  /** 项目指令作用域状态变化；orchestrator 据此写入会话 meta（跨 run 去重）。 */
  onProjectInstructionState?: (state: import('@proma/shared').ProjectInstructionSessionState) => void
  onModelResolved?: (model: string) => void
  onContextWindow?: (contextWindow: number) => void
  onRetry?: (update: import('./pi-retry-control').PiRetryUpdate) => void
  /** 渲染进程创建的本轮流式开始时间，用于隔离迟到的 native retry 事件。 */
  retryRunStartedAt?: number
  thinkingLevel?: AgentThinkingLevel
  maxBudgetUsd?: number
  outputFormat?: JsonSchemaOutputFormat
  /** Proma 聚合的附加目录；Pi 内置工具 factory 不接收多 root 参数，编排层会把它们注入 systemPrompt。 */
  additionalDirectories?: string[]
  additionalSkillPaths?: string[]
  /**
   * 全局禁用的用户级 Skill slug 名单（AppSettings.disabledUserSkillSlugs）。
   * 只影响 ~/.AGENTS/skills 下的 Skill 注入，工作区同名 Skill 不受影响。
   */
  disabledUserSkillSlugs?: string[]
  /**
   * 当前工作区禁用的 Proma 内置 Skill slug 名单。
   * 只影响应用内置 default-skills 共享只读根下的 Skill 注入，工作区同名覆盖不受影响。
   */
  disabledDefaultSkillSlugs?: string[]
  /**
   * 当前工作区已停用（skills-inactive/）的本地 Skill slug 名单。
   * 用于遮蔽同名共享内置/用户全局 Skill，保证停用后运行时与列表一致。
   */
  disabledWorkspaceSkillSlugs?: string[]
  /** 当前用户输入显式引用的 Skill name（兼容历史 slug 已在编排层归一化） */
  skillMentions?: string[]
  /** Persisted user-message UUID for turn-scoped Skill attribution. */
  initialUserMessageUuid?: string
  /** 是否允许向本会话注入只读 TranscriptSearch / TranscriptRead 工具（受工作区显式开关控制）。 */
  transcriptSearchEnabled?: boolean
  /** 离线记忆整理（Dreaming）受控只读模式：仅暴露白名单工具并注入 SubmitDreamProposal。 */
  memoryDreamMode?: boolean
  /** 项目地图提案受控只读模式：仅暴露 read/ls/find/grep/MemoryInspect/MemorySearch/SubmitProjectMapProposal。 */
  projectMapProposalMode?: boolean
  /** 触发来源：delegation 时启用 P2 单写者隔离（屏蔽 MemoryUpdate，改注 MemoryPropose）。 */
  triggeredBy?: 'user' | 'automation' | 'delegation' | 'external'
  /** Workspace that owns `additionalSkillPaths`, used for relocatable Skill previews. */
  skillWorkspaceSlug?: string
  /** SSH 远端项目目标；设置时将全部 7 个 Pi 内置开发工具透明路由到远端 SSH 主机。 */
  sshTarget?: SshProjectTarget
  /** Skill 成功加载并注入 prompt 后回调。 */
  onSkillActivated?: (activations: SkillActivation[], userMessageUuid: string) => void
  proxyUrl?: string
  /** Pi 模型请求传输策略：auto / sse / websocket / websocket-cached */
  transport?: PiAgentTransport
  /** HTTP 头/响应体空闲超时，单位毫秒；0 表示交给 Pi SDK 禁用超时 */
  httpIdleTimeoutMs?: number
  /** WebSocket 建连超时，单位毫秒；0 表示交给 Pi SDK 禁用超时 */
  websocketConnectTimeoutMs?: number
  runtimeEnv?: AgentRuntimeEnv
  /** 手动压缩请求：走 pi 原生 session.compact()，而非把 /compact 当普通 prompt 发给模型 */
  compactRequest?: boolean
  /** ChatGPT Codex Fast Mode；仅 openai-codex 的受支持模型实际注入 priority service tier。 */
  codexFastMode?: boolean
  /** Pi 的 OAuth credential store 使用真实 expires 和 refresh，不读取 ~/.pi。 */
  codexOAuthCredentials?: CodexOAuthCredentials
  /** Pi 运行中刷新 OAuth 后，将新凭据回写到 Proma 渠道存储。 */
  onCodexOAuthCredentialsRefreshed?: (credentials: CodexOAuthCredentials) => void | Promise<void>
  /** GitHub Copilot OAuth credential store 使用真实 expires、模型策略和 refresh，不读取 ~/.pi。 */
  githubCopilotOAuthCredentials?: GithubCopilotOAuthCredentials
  /** Pi 运行中刷新 GitHub Copilot OAuth 后，将新凭据及模型策略回写到 Proma 渠道存储。 */
  onGithubCopilotOAuthCredentialsRefreshed?: (credentials: GithubCopilotOAuthCredentials) => void | Promise<void>
  /** xAI OAuth credential store 使用真实 expires 和 refresh，不读取 ~/.pi。 */
  xaiOAuthCredentials?: XaiOAuthCredentials
  /** Pi 运行中刷新 xAI OAuth 后，将新凭据回写到 Proma 渠道存储。 */
  onXaiOAuthCredentialsRefreshed?: (credentials: XaiOAuthCredentials) => void | Promise<void>
  /** 会话级 OpenAI（Codex OAuth / Responses API）思考深度。 */
  openAIThinkingLevel?: AgentThinkingLevel
  /**
   * 视觉助手强制挡位：存在时用视觉中转包装 Read 的图片结果。
   * 只能由编排层在 user/external 来源且 mode=force、路由完整时传入。
   */
  visionRelayRead?: {
    /** 图片外发前必须校验在这些已授权目录内。 */
    allowedRoots: string[]
  }
  /**
   * Live Compact 参数。仅在会话生效开关为 true（或历史 recall 保活）时由主进程组装后下发；
   * 缺省时不会加载第五个 extension factory，也不会注入 SPINE_* env。
   */
  liveCompact?: LiveCompactQueryInput
  /** Live Compact 跨进程会话状态变更回传主进程持久化。 */
  onLiveCompactState?: (state: LiveCompactSessionState) => void
}

interface ActivePiSession {
  session?: AgentSession
  resourceLoader?: ResourceLoader
  ready: Promise<AgentSession>
  resolveReady: (session: AgentSession) => void
  rejectReady: (error: unknown) => void
  abortRequested: boolean
  interrupting: boolean
  pendingInterruptPrompts: PendingInterruptPrompt[]
  interruptAbortPromise?: Promise<void>
  readySettled: boolean
  disposed: boolean
  runtimeGuard?: AgentRuntimeGuard
  skillWorkspaceSlug?: string
  pendingSkillActivations: PendingPromptSkillActivationTracker
  onSkillActivated?: (activations: SkillActivation[], userMessageUuid: string) => void
  /**
   * Live Compact 会话开关的可变引用。
   * 每轮 query 起点用本次解析的生效态刷新（见 applyLiveCompactEnabled）；
   * 运行中切换只改这里（工厂每轮 turn_end 现读），不需要重建会话或热换 extension。
   */
  liveCompact?: LiveCompactEnabledRef
  /** 本轮加载了 Live Compact 工厂时，开关切换同步调整 Pi 原生 reserve。 */
  updateNativeCompactionReserve?: (enabled: boolean) => void
  /** Live Compact 运行时控制句柄（用于冷缓存请求前预压缩）。 */
  liveCompactController?: LiveCompactRuntimeController
}

/** Live Compact 开关引用；与 Pi extension 共享同一个对象，写入即生效于下一轮。 */
interface LiveCompactEnabledRef {
  enabled: boolean
}

/**
 * 让会话的 Live Compact 开关引用反映本轮查询解析出的生效态。
 *
 * 只改 `enabled` 字段而保留 ref 对象身份：extension factory 的 `isEnabled` 闭包
 * 捕获的是这个对象，换对象会让工厂永远读到创建时那一刻的旧值。
 * 因此新一轮 query 也必须就地刷新，而不是整体替换。
 */
export function applyLiveCompactEnabled(
  session: { liveCompact?: LiveCompactEnabledRef },
  enabled: boolean,
): LiveCompactEnabledRef {
  const existing = session.liveCompact
  if (existing) {
    existing.enabled = enabled
    return existing
  }
  const created: LiveCompactEnabledRef = { enabled }
  session.liveCompact = created
  return created
}

interface PendingInterruptPrompt {
  content: string
  skillActivationId?: number
  resolveAccepted: () => void
  rejectAccepted: (error: unknown) => void
}

interface AssistantMessageState {
  uuid?: string
}

/**
 * 同一 assistant 流在 Pi native retry 前后必须复用 UUID：renderer 才能用恢复后的
 * partial/final frame 原地替换断流前的 partial，而不是把两段回答并排追加。
 */
function createPiAssistantUuidTracker(createUuid: () => string = randomUUID): {
  get: () => string
  reset: () => void
} {
  let state: AssistantMessageState = {}

  return {
    get: () => {
      if (!state.uuid) state = { uuid: createUuid() }
      if (!state.uuid) throw new Error('Pi assistant message uuid 初始化失败')
      return state.uuid
    },
    reset: () => { state = {} },
  }
}

function toolCallDeltaFromPartial(event: Extract<AssistantMessageEvent, { type: 'toolcall_start' | 'toolcall_delta' }>): AgentToolCallDelta | undefined {
  const block = event.partial.content[event.contentIndex]
  if (!block || block.type !== 'toolCall') return undefined
  return {
    id: block.id,
    name: displayToolName(block.name, block.arguments as Record<string, unknown>),
    ...(event.type === 'toolcall_delta' ? {} : { arguments: {} }),
  }
}

/** Extract only the small structured delta from Pi's cumulative message_update event. */
function serializePiAssistantDelta(event: AssistantMessageEvent): AgentAssistantDelta | undefined {
  switch (event.type) {
    case 'start': return { type: 'start' }
    case 'text_start': return { type: 'text_start', contentIndex: event.contentIndex }
    case 'text_delta': return { type: 'text_delta', contentIndex: event.contentIndex, delta: event.delta }
    case 'text_end': return { type: 'text_end', contentIndex: event.contentIndex, content: event.content }
    case 'thinking_start': return { type: 'thinking_start', contentIndex: event.contentIndex }
    case 'thinking_delta': return { type: 'thinking_delta', contentIndex: event.contentIndex, delta: event.delta }
    case 'thinking_end': return { type: 'thinking_end', contentIndex: event.contentIndex, content: event.content }
    case 'toolcall_start': {
      const toolCall = toolCallDeltaFromPartial(event)
      return { type: 'toolcall_start', contentIndex: event.contentIndex, ...(toolCall ? { toolCall } : {}) }
    }
    case 'toolcall_delta': {
      const toolCall = toolCallDeltaFromPartial(event)
      return { type: 'toolcall_delta', contentIndex: event.contentIndex, delta: event.delta, ...(toolCall ? { toolCall } : {}) }
    }
    case 'toolcall_end':
      return {
        type: 'toolcall_end',
        contentIndex: event.contentIndex,
        toolCall: {
          id: event.toolCall.id,
          name: displayToolName(event.toolCall.name, event.toolCall.arguments as Record<string, unknown>),
          arguments: event.toolCall.arguments as Record<string, unknown>,
        },
      }
    default:
      return undefined
  }
}

interface PiRemoteConnectionSettings {
  httpProxy?: string
  transport?: PiAgentTransport
  httpIdleTimeoutMs?: number
  websocketConnectTimeoutMs?: number
}

interface AsyncQueue<T> {
  push: (value: T) => void
  fail: (error: unknown) => void
  close: () => void
  next: () => Promise<IteratorResult<T>>
}

function getCaseInsensitiveRuntimeEnvValue(env: Record<string, string> | undefined, key: string): string | undefined {
  if (!env) return undefined
  const exact = env[key]
  if (exact) return exact
  const foundKey = Object.keys(env).find((name) => name.toLowerCase() === key.toLowerCase())
  const value = foundKey ? env[foundKey] : undefined
  return value || undefined
}

function normalizeProxyUrl(proxyUrl: string | undefined): string | undefined {
  const trimmed = proxyUrl?.trim()
  return trimmed ? trimmed : undefined
}

function resolvePiHttpProxy(input: Pick<PiAgentQueryOptions, 'proxyUrl' | 'runtimeEnv'>): string | undefined {
  return normalizeProxyUrl(input.proxyUrl)
    ?? normalizeProxyUrl(getCaseInsensitiveRuntimeEnvValue(input.runtimeEnv?.env, 'HTTPS_PROXY'))
    ?? normalizeProxyUrl(getCaseInsensitiveRuntimeEnvValue(input.runtimeEnv?.env, 'HTTP_PROXY'))
    ?? normalizeProxyUrl(getCaseInsensitiveRuntimeEnvValue(input.runtimeEnv?.env, 'ALL_PROXY'))
}

function isNonNegativeFiniteNumber(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0
}

export function buildPiRemoteConnectionSettings(
  input: Pick<
    PiAgentQueryOptions,
    'provider' | 'proxyUrl' | 'runtimeEnv' | 'transport' | 'httpIdleTimeoutMs' | 'websocketConnectTimeoutMs'
  >,
): PiRemoteConnectionSettings {
  const httpProxy = resolvePiHttpProxy(input)
  // Node/Electron 的 WebSocket 不支持请求级 HTTP 代理注入；有代理的 Codex
  // 默认改走可由 undici dispatcher 承载的 SSE。用户显式选择 transport 时保留其意图。
  const transport = input.transport ?? (httpProxy && input.provider === 'openai-codex' ? 'sse' : undefined)
  return {
    ...(httpProxy ? { httpProxy } : {}),
    ...(transport ? { transport } : {}),
    ...(isNonNegativeFiniteNumber(input.httpIdleTimeoutMs) ? { httpIdleTimeoutMs: input.httpIdleTimeoutMs } : {}),
    ...(isNonNegativeFiniteNumber(input.websocketConnectTimeoutMs)
      ? { websocketConnectTimeoutMs: input.websocketConnectTimeoutMs }
      : {}),
  }
}

function createAsyncQueue<T>(): AsyncQueue<T> {
  const values: T[] = []
  const waiters: Array<(result: IteratorResult<T>) => void> = []
  let closed = false
  let failure: unknown

  const flush = (): void => {
    while (waiters.length > 0 && (values.length > 0 || closed || failure)) {
      const waiter = waiters.shift()!
      if (values.length > 0) {
        waiter({ value: values.shift()!, done: false })
      } else if (failure) {
        const err = failure
        failure = undefined
        Promise.resolve().then(() => { throw err }).catch(() => {})
        waiter(Promise.reject(err) as unknown as IteratorResult<T>)
      } else {
        waiter({ value: undefined, done: true })
      }
    }
  }

  return {
    push(value) {
      if (closed) return
      values.push(value)
      flush()
    },
    fail(error) {
      if (closed) return
      failure = error
      closed = true
      flush()
    },
    close() {
      closed = true
      flush()
    },
    next() {
      if (values.length > 0) {
        return Promise.resolve({ value: values.shift()!, done: false })
      }
      if (failure) {
        const err = failure
        failure = undefined
        return Promise.reject(err)
      }
      if (closed) {
        return Promise.resolve({ value: undefined, done: true })
      }
      return new Promise<IteratorResult<T>>((resolve) => waiters.push(resolve))
    },
  }
}

const SESSION_READY_TIMEOUT_MS = 60_000
const SKILL_COMMAND_PATTERN = /\/skill:([A-Za-z0-9][A-Za-z0-9._-]*)/g

function createActivePiSession(): ActivePiSession {
  let resolveReady!: (session: AgentSession) => void
  let rejectReady!: (error: unknown) => void
  const ready = new Promise<AgentSession>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  ready.catch(() => {})
  return {
    ready,
    resolveReady,
    rejectReady,
    abortRequested: false,
    interrupting: false,
    pendingInterruptPrompts: [],
    pendingSkillActivations: new PendingPromptSkillActivationTracker(),
    readySettled: false,
    disposed: false,
  }
}

function resolveActiveReady(active: ActivePiSession, session: AgentSession): void {
  if (active.readySettled) return
  active.readySettled = true
  active.resolveReady(session)
}

function rejectActiveReady(active: ActivePiSession, error: unknown): void {
  if (active.readySettled) return
  active.readySettled = true
  active.rejectReady(error)
}

function createAbortError(): Error {
  const error = new Error('Agent 执行已停止')
  error.name = 'AbortError'
  return error
}

function rejectPendingInterruptPrompts(active: ActivePiSession, error: unknown): void {
  const pending = active.pendingInterruptPrompts.splice(0)
  for (const prompt of pending) {
    active.pendingSkillActivations.discard(prompt.skillActivationId)
    prompt.rejectAccepted(error)
  }
}

async function waitForActiveSession(active: ActivePiSession): Promise<AgentSession> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      active.ready,
      new Promise<AgentSession>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Agent 会话初始化超时，请稍后重试')), SESSION_READY_TIMEOUT_MS)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function findSessionFile(sessionDir: string, sdkSessionId: string): string | undefined {
  if (!existsSync(sessionDir)) return undefined
  for (const entry of readdirSync(sessionDir)) {
    if (entry.endsWith('.jsonl') && entry.includes(sdkSessionId)) {
      return join(sessionDir, entry)
    }
  }
  return undefined
}

function stripSkillFrontmatter(content: string): string {
  const normalized = content.replace(/^\uFEFF/, '')
  const frontmatter = normalized.match(/^---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)\s*(?:\r?\n|$)/)
  return frontmatter ? normalized.slice(frontmatter[0].length) : content
}

function escapeXmlAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function skillCommandAliases(skill: Skill): string[] {
  const aliases = [skill.name, basename(skill.baseDir), basename(dirname(skill.filePath))]
  return aliases.filter((alias, index, arr) => Boolean(alias) && arr.indexOf(alias) === index)
}

function extractSkillCommandNames(prompt: string): string[] {
  const names: string[] = []
  const seen = new Set<string>()
  for (const match of prompt.matchAll(SKILL_COMMAND_PATTERN)) {
    const name = match[1]?.trim()
    if (!name || seen.has(name)) continue
    seen.add(name)
    names.push(name)
  }
  return names
}

function buildSkillLookup(skills: Skill[]): Map<string, Skill> {
  const lookup = new Map<string, Skill>()
  for (const skill of skills) {
    for (const alias of skillCommandAliases(skill)) {
      if (!lookup.has(alias)) lookup.set(alias, skill)
    }
  }
  return lookup
}

function formatSkillForPrompt(skill: Skill): string | undefined {
  try {
    const body = stripSkillFrontmatter(readFileSync(skill.filePath, 'utf-8')).trim()
    return `<skill name="${escapeXmlAttribute(skill.name)}" location="${escapeXmlAttribute(skill.filePath)}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`
  } catch (error) {
    console.warn(`[Pi SDK] Skill 展开失败: ${skill.filePath}`, error)
    return undefined
  }
}

interface PreparedPromptWithSkills {
  content: string
  activations: SkillActivation[]
}

async function preparePromptWithPromaSkills(
  resourceLoader: ResourceLoader,
  prompt: string,
  explicitSkillNames?: string[],
  workspaceSlug?: string,
): Promise<PreparedPromptWithSkills> {
  await resourceLoader.reload()

  const requestedNames = explicitSkillNames?.length ? explicitSkillNames : extractSkillCommandNames(prompt)
  if (requestedNames.length === 0) return { content: prompt, activations: [] }

  const skillLookup = buildSkillLookup(resourceLoader.getSkills().skills)
  const workspaceSkillsRoot = workspaceSlug ? resolveGuardedRealPath(getWorkspaceSkillsDir(workspaceSlug)) : undefined
  const blocks: string[] = []
  const activations: SkillActivation[] = []
  const injectedSkillNames = new Set<string>()

  for (const requestedName of requestedNames) {
    const skill = skillLookup.get(requestedName)
    if (!skill || injectedSkillNames.has(skill.name)) continue
    const block = formatSkillForPrompt(skill)
    if (!block) continue
    injectedSkillNames.add(skill.name)
    // 只有工作区本地 Skill 才记录 workspace locator；内置共享根与用户全局目录不在工作区 skills/ 内。
    const isWorkspaceSkill = Boolean(
      workspaceSkillsRoot && isPathWithinRoot(resolveGuardedRealPath(skill.filePath), workspaceSkillsRoot),
    )
    const activation = createSkillActivationFromPath(
      skill.filePath,
      'explicit',
      skill.name,
      isWorkspaceSkill ? workspaceSlug : undefined,
    )
    if (activation) activations.push(activation)
    blocks.push(block)
  }

  if (blocks.length === 0) return { content: prompt, activations: [] }
  return {
    content: `${blocks.join('\n\n')}\n\n${prompt}`,
    activations,
  }
}

function getPiUserMessageText(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') return undefined
  const userMessage = message as { role?: unknown; content?: unknown }
  if (userMessage.role !== 'user' || !Array.isArray(userMessage.content)) return undefined
  const text = userMessage.content
    .filter((block): block is { type: 'text'; text: string } => (
      Boolean(block)
      && typeof block === 'object'
      && (block as { type?: unknown }).type === 'text'
      && typeof (block as { text?: unknown }).text === 'string'
    ))
    .map((block) => block.text)
    .join('')
  return text || undefined
}

function registerPromptSkillActivations(
  active: ActivePiSession,
  prompt: string,
  userMessageUuid: string | undefined,
  activations: SkillActivation[],
): number | undefined {
  if (!userMessageUuid) return undefined
  return active.pendingSkillActivations.register(prompt, userMessageUuid, activations)
}

interface ToolWrapOptions {
  canUseTool?: PiAgentQueryOptions['canUseTool']
}

function wrapToolWithPermission<TParams extends TSchema, TDetails, TState>(
  definition: ToolDefinition<TParams, TDetails, TState>,
  options: ToolWrapOptions,
): ToolDefinition<TParams, TDetails, TState> {
  const canUseTool = options.canUseTool
  const executionMode = 'sequential' as const
  if (!canUseTool) return { ...definition, executionMode }
  return {
    ...definition,
    executionMode,
    async execute(toolCallId, params, signal, onUpdate, ctx): Promise<AgentToolResult<TDetails>> {
      const rawInput = params as Record<string, unknown>
      let updatedParams = rawInput
      if (canUseTool) {
        const permission = await canUseTool(displayToolName(definition.name, rawInput), normalizePermissionInput(definition.name, rawInput), {
          signal: signal ?? new AbortController().signal,
          toolUseID: toolCallId,
          displayName: definition.label,
          description: definition.description,
          annotations: definition.annotations,
        })
        if (permission.behavior === 'deny') {
          throw new Error(permission.message)
        }
        updatedParams = restorePiInput(definition.name, rawInput, permission.updatedInput)
      }
      return definition.execute(
        toolCallId,
        updatedParams as typeof params,
        signal,
        onUpdate as AgentToolUpdateCallback<TDetails> | undefined,
        ctx,
      ) as Promise<AgentToolResult<TDetails>>
    },
  }
}

function createJsonToolResult(payload: unknown): AgentToolResult<unknown> {
  const serialized = serializePiToolResultPayload(payload)
  return {
    content: [{ type: 'text', text: serialized.text }],
    details: serialized.details,
  } as AgentToolResult<unknown>
}

function createTerminatingJsonToolResult(payload: unknown): AgentToolResult<unknown> {
  return {
    ...createJsonToolResult(payload),
    // Compaction must run only after the active Pi agent loop has settled. Continuing
    // this turn would otherwise race with session.compact(), which aborts that loop.
    terminate: true,
  } as AgentToolResult<unknown>
}

const PI_COMPACTION_CONTINUATION_PROMPT = `<proma_compaction_continuation>
当前会话上下文已经安全压缩。请依据压缩摘要、保留的最近上下文和已持久化的交接状态，继续完成原始用户任务。

- 不要重复已经完成或已提交的操作；先核验当前状态。
- 若仍有工作，立即执行下一项具体行动。
- 只有原始需求全部完成时才给出最终答复；若确实受阻，明确说明阻塞原因。
</proma_compaction_continuation>`

function planPiCompactionContinuation(options: {
  continuationCount: number
  abortRequested: boolean
  runtimeLimitReached: boolean
}):
  | { shouldContinue: true; prompt: string }
  | { shouldContinue: false; reason: 'aborted' | 'runtime_limit' | 'continuation_limit' } {
  if (options.abortRequested) return { shouldContinue: false, reason: 'aborted' }
  if (options.runtimeLimitReached) return { shouldContinue: false, reason: 'runtime_limit' }
  if (options.continuationCount >= MAX_AUTOMATIC_COMPACTION_CONTINUATIONS) {
    return { shouldContinue: false, reason: 'continuation_limit' }
  }
  return { shouldContinue: true, prompt: PI_COMPACTION_CONTINUATION_PROMPT }
}

function canRunCurrentSessionCompaction(toolNames: string[]): boolean {
  return toolNames.length === 1 && toolNames[0] === 'CompactContext'
}

/** AskUserQuestion 必须暂停整个工具批次，不能与后续动作混合执行。 */
function shouldBlockToolForAskUserQuestion(toolNames: string[], toolName: string): boolean {
  return toolName !== 'AskUserQuestion'
    && toolNames.includes('AskUserQuestion')
    && toolNames.length > 1
}

/**
 * Pi emits `agent_end` before it decides whether an error needs overflow
 * compaction. Keep this one error class local until the matching compaction
 * lifecycle reaches a terminal state, otherwise the outer orchestrator can
 * dispose the session before Pi calls `agent.continue()`.
 */
function shouldDeferPiOverflowTerminalError(
  message: AssistantMessage | undefined,
  contextWindow: number | undefined,
  willRetry: boolean,
  abortRequested: boolean,
  matchUpstream: PiContextOverflowMatcher,
): boolean {
  return !willRetry && !abortRequested && !!message && shouldTreatCurrentTurnResultAsOverflow(message, contextWindow, matchUpstream)
}

const reportPiModelConfigWarning = createPiModelConfigWarningReporter()

function installCurrentSessionCompactionHooks(session: AgentSession): void {
  const previousBeforeToolCall = session.agent.beforeToolCall
  session.agent.beforeToolCall = async (context, signal) => {
    const previousResult = await previousBeforeToolCall?.(context, signal)
    if (previousResult?.block) return previousResult

    const toolNames = context.assistantMessage.content
      .filter((block) => block.type === 'toolCall')
      .map((block) => block.name)
    if (shouldBlockToolForAskUserQuestion(toolNames, context.toolCall.name)) {
      return {
        block: true,
        reason: 'AskUserQuestion 会暂停 Agent，不能与其他工具在同一批次执行。请在收到用户回答后再调用后续工具。',
      }
    }

    if (context.toolCall.name !== 'CompactContext') return previousResult
    if (canRunCurrentSessionCompaction(toolNames)) return previousResult

    // Pi only honors terminate when every tool in a batch is terminating. Rejecting
    // a mixed batch prevents more tool work or another model turn before compaction.
    return {
      block: true,
      reason: 'CompactContext 必须单独调用。请先完成当前工具批次，在下一回合仅调用 CompactContext。',
    }
  }
}

/**
 * Creates a session-scoped compaction control. The callback is closed over by one
 * query invocation, so a model cannot select or compact any other user session.
 */
function buildCurrentSessionCompactionTool(
  sdk: PiSdk,
  requestCompaction: () => void,
  canUseTool: PiAgentQueryOptions['canUseTool'],
): ToolDefinition {
  const definition = sdk.defineTool({
    name: 'CompactContext',
    label: '压缩当前会话上下文',
    description: 'Compact only the current Pi Agent session after this turn finishes. Before calling, persist a durable handoff or checkpoint to the session workbench or project files as appropriate. Proma will compact the current session, then automatically continue the original task from the compacted context.',
    promptSnippet: 'CompactContext: after persisting a durable handoff/checkpoint, compact the current session context. Proma will automatically continue the original task after compaction.',
    parameters: Type.Object({}),
    async execute() {
      requestCompaction()
      return createTerminatingJsonToolResult({
        status: 'scheduled',
        message: '将在当前 Agent 回合安全结束后压缩当前会话上下文，并自动从已持久化的交接状态继续原始任务。',
      })
    },
  })

  return wrapToolWithPermission(
    definition as unknown as ToolDefinition<TSchema, unknown, unknown>,
    { canUseTool },
  ) as ToolDefinition
}

function isCompactionNoopError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /nothing to compact|already compacted/i.test(message)
}

function createCompactionNoopMessage(sessionId: string, error: unknown): SDKMessage {
  const message = error instanceof Error ? error.message : String(error)
  return {
    type: 'system',
    subtype: 'status',
    session_id: sessionId,
    compact_result: 'noop',
    message: /already compacted/i.test(message)
      ? '当前上下文已经压缩过，无需重复压缩。'
      : '当前上下文较小，暂时无需压缩。',
  } as unknown as SDKMessage
}

async function compactCurrentSessionAfterTurn(
  session: Pick<AgentSession, 'compact' | 'sessionId'>,
  onNoop: (message: SDKMessage) => void,
): Promise<'compacted' | 'noop'> {
  try {
    await session.compact()
    return 'compacted'
  } catch (error) {
    if (!isCompactionNoopError(error)) throw error
    onNoop(createCompactionNoopMessage(session.sessionId, error))
    return 'noop'
  }
}

function createCompactionContinuationLimitResult(sessionId: string): SDKMessage {
  return {
    type: 'result',
    subtype: 'error_during_execution',
    terminal_reason: 'compaction_continuation_limit',
    errors: [`自动压缩续跑已达上限（${MAX_AUTOMATIC_COMPACTION_CONTINUATIONS} 次），任务未确认完成。请检查当前状态后继续。`],
    session_id: sessionId,
  } as unknown as SDKMessage
}

function buildPromaProductToolDefinitions(
  sdk: PiSdk,
  canUseTool: PiAgentQueryOptions['canUseTool'],
  workspaceSlug: string | undefined,
  sessionId: string,
  options?: { isDelegation?: boolean },
): ToolDefinition[] {
  const isDelegation = options?.isDelegation === true
  const definitions = [
    sdk.defineTool({
      name: 'AskUserQuestion',
      label: '询问用户',
      description: '当需要用户选择、补充信息或确认偏好时调用，Proma 会展示可交互问答横幅。',
      promptSnippet: '向用户提出结构化问题并等待回答。',
      parameters: Type.Object({
        questions: Type.Array(Type.Object({
          question: Type.String({ description: '要询问用户的问题。' }),
          header: Type.Optional(Type.String({ description: '简短标题。' })),
          multiSelect: Type.Optional(Type.Boolean({ description: '是否允许多选。' })),
          options: Type.Optional(Type.Array(Type.Object({
            label: Type.String({ description: '选项标签。' }),
            description: Type.Optional(Type.String({ description: '选项说明。' })),
            preview: Type.Optional(Type.String({ description: '可选预览内容。' })),
          }))),
        })),
        answers: Type.Optional(Type.Record(Type.String(), Type.String())),
      }),
      async execute(_toolCallId, params) {
        const input = params as Record<string, unknown>
        return createJsonToolResult({ answers: input.answers ?? {} })
      },
    }),
    sdk.defineTool({
      name: 'MemorySearch',
      label: '检索记忆',
      description: '跨全局画像与项目记忆检索，返回来源、行号、命中片段与得分：保留原有逐行词法匹配（中文 2-gram、英文/版本号/路径按完整 token 与子段匹配，按命中权重与查询覆盖率排序），并在派生索引可用时融合 Markdown 小节 FTS5 检索与 1-hop 双向链接提示；不做同义词与语义联想。用于写入前确认已有事实，避免重复记账；结果只是检索候选，冲突事实必须读取原文核对，不能只按分数裁决。',
      promptSnippet: '跨全局画像与项目记忆检索已有事实（词法逐行 + 小节 FTS5 + 1-hop 链接提示，不做语义联想）。',
      parameters: Type.Object({
        query: Type.String({ description: '检索文本；中文按 2-gram 分词，英文短语、版本号与路径按完整 token 及子段匹配，重复词不会加权。' }),
        limit: Type.Optional(Type.Number({ description: '最多返回条数，默认 20。' })),
      }),
      async execute(_toolCallId, params) {
        const input = params as Record<string, unknown>
        const query = typeof input.query === 'string' ? input.query : ''
        const limit = typeof input.limit === 'number' ? input.limit : undefined
        return createJsonToolResult({ hits: searchMemoryHybrid(query, workspaceSlug, limit) })
      },
    }),
    sdk.defineTool({
      name: 'MemoryInspect',
      label: '读取记忆',
      description: '读取全局画像或某个项目记忆文件的正文与 revision。写入前必须先读取，写入时把 revision 原样带回。',
      promptSnippet: '读取记忆目标正文与 revision。',
      parameters: Type.Object({
        target: Type.Optional(Type.String({ description: 'global-profile、MEMORY.md 或 memory/ 下的主题文件名；省略时列出全部目标。' })),
      }),
      async execute(_toolCallId, params) {
        const input = params as Record<string, unknown>
        const target = typeof input.target === 'string' ? input.target.trim() : ''
        if (!target) return createJsonToolResult({ targets: listMemoryTargets(workspaceSlug) })
        return createJsonToolResult(readMemoryDocument(target, workspaceSlug))
      },
    }),
    ...(isDelegation ? [] : [sdk.defineTool({
      name: 'MemoryUpdate',
      label: '更新记忆',
      description: '带 revision 校验写入记忆。优先用 operations 增删改单条 "- " 事实或按二级/三级标题块级增改小节（upsert-section / remove-section），只有整篇重排时才传 content，content 与 operations 只能二选一。单条最长 1000 UTF-16 码元；重复 add 幂等跳过，其他写入不得制造完全重复条目。项目 user-profile.md 与 user_profile.md 仅供迁移读取，不能写入。update 省略 source/occurredAt 时保留原值；正文与元数据均无变化时幂等，不刷新记录时间。',
      promptSnippet: '带版本校验地单条增删改记忆或块级更新小节。',
      parameters: Type.Object({
        target: Type.String({ description: 'global-profile、MEMORY.md 或 memory/ 下的主题文件名。' }),
        revision: Type.String({ description: '最近一次 MemoryInspect 返回的 revision。' }),
        summary: Type.String({ description: '一句话说明这次改写做了什么，写入历史快照。' }),
        content: Type.Optional(Type.String({ description: '整篇新正文；仅在不适合单条操作时使用。其中的 "- " 条目同样受 1000 码元上限与完全重复校验。' })),
        operations: Type.Optional(Type.Array(Type.Object({
          op: Type.Union([
            Type.Literal('add'),
            Type.Literal('update'),
            Type.Literal('remove'),
            Type.Literal('upsert-section'),
            Type.Literal('remove-section'),
          ]),
          entry: Type.Optional(Type.String({ description: 'add / update 的新条目，必须以 "- " 开头、为单行且不超过 1000 UTF-16 码元。' })),
          match: Type.Optional(Type.String({ description: 'update / remove 的匹配文本，按整行匹配且必须唯一。' })),
          after: Type.Optional(Type.String({ description: 'add 时插入到该条目之后。' })),
          heading: Type.Optional(Type.String({ description: 'upsert-section / remove-section 的二级或三级标题（如 "### 经验：..."）。' })),
          body: Type.Optional(Type.String({ description: 'upsert-section 的多行小节正文。' })),
          source: Type.Optional(Type.String({ description: '可选溯源说明（session id、文件路径等），单行且不含〔〕｜。它只是调用方注记，不代表服务已验证内容；与 entry 自带后缀冲突时会被拒绝。' })),
          occurredAt: Type.Optional(Type.String({ description: '可选发生时间：YYYY-MM-DD，或带时区的 ISO 8601（会被规范成 UTC）。日期必须真实存在；不带时区的时间会被拒绝。记录时间由服务在实际写入时自动生成，entry 里的旧记录时间不会被直接采用。' })),
        }))),
      }),
      async execute(_toolCallId, params) {
        const input = params as Record<string, unknown>
        const operations = Array.isArray(input.operations)
          ? input.operations as MemoryEntryOperation[]
          : undefined
        return createJsonToolResult(updateMemory({
          target: String(input.target ?? ''),
          revision: String(input.revision ?? ''),
          summary: String(input.summary ?? ''),
          ...(typeof input.content === 'string' ? { content: input.content } : {}),
          ...(operations ? { operations } : {}),
        }, workspaceSlug))
      },
    })]),
    sdk.defineTool({
      name: 'MemoryHistory',
      label: '记忆历史',
      description: '列出某个记忆目标的历史版本，最新在前；用于说明改动影响或找回被覆盖的内容。',
      promptSnippet: '列出记忆历史版本。',
      parameters: Type.Object({
        target: Type.String({ description: '记忆目标名。' }),
        limit: Type.Optional(Type.Number({ description: '最多返回条数，默认 10。' })),
      }),
      async execute(_toolCallId, params) {
        const input = params as Record<string, unknown>
        const limit = typeof input.limit === 'number' ? input.limit : 10
        return createJsonToolResult({ revisions: listMemoryHistory(String(input.target ?? ''), workspaceSlug, limit) })
      },
    }),
    sdk.defineTool({
      name: 'MemoryAudit',
      label: '记忆审计',
      description: '只读启发式审计当前工作区记忆，按 exact-duplicate、near-duplicate、possible-conflict、unindexed-theme、dangling-route、broken-wikilink、orphan-theme 七类列出候选（含重复小节标题）。候选基于字面相似度与索引/链接结构，不是语义结论，也不判断哪条正确、哪条更新，不自动合并或删除：每条命中都必须读取原文人工确认，删除、合并或改写仍要按正常记忆流程逐步确认。审计过程不修改任何文件、不产生历史快照。',
      promptSnippet: '只读审计记忆重复、路由与主题互链候选。',
      parameters: Type.Object({
        limit: Type.Optional(Type.Number({ description: '每类发现最多返回条数，默认 20，范围 1–50。' })),
      }),
      async execute(_toolCallId, params) {
        const input = params as Record<string, unknown>
        const limit = typeof input.limit === 'number' ? input.limit : undefined
        return createJsonToolResult({ report: auditMemory(workspaceSlug, limit) })
      },
    }),
    sdk.defineTool({
      name: 'Present',
      label: '交付文件',
      description: '把真正交付给用户的成品文件登记到会话顶部。只登记最终交付物（文档、表格、幻灯片、报告、图片、打包产物），不要登记源码、配置或临时脚本。',
      promptSnippet: '登记最终交付物，供用户在会话顶部直接打开。',
      parameters: Type.Object({
        files: Type.Array(Type.Object({
          path: Type.String({ description: '交付物的绝对路径。' }),
          description: Type.Optional(Type.String({ description: '一句话说明这个文件是什么。' })),
        })),
      }),
      async execute(_toolCallId, params) {
        const input = params as Record<string, unknown>
        const files = Array.isArray(input.files)
          ? input.files
              .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
              .map((item) => ({
                path: String(item.path ?? ''),
                ...(typeof item.description === 'string' ? { description: item.description } : {}),
              }))
          : []
        if (!workspaceSlug) {
          throw new Error('当前会话没有工作区，无法登记交付物')
        }
        const artifacts = presentArtifacts(workspaceSlug, sessionId, files)
        return createJsonToolResult({ artifacts })
      },
    }),
  ] as unknown as ToolDefinition[]

  return definitions.map((tool) =>
    wrapToolWithPermission(tool as unknown as ToolDefinition<TSchema, unknown, unknown>, { canUseTool }) as ToolDefinition)
}

/**
 * Memory v2 P1-a 扩展工具：
 * - TranscriptSearch / TranscriptRead：仅在工作区显式开启 transcriptSearchEnabled 或 Dreaming 模式下注入；
 * - SubmitDreamProposal：仅在 memoryDreamMode 下注入，用于产出结构化待审整理提案。
 */
function buildMemoryV2ToolDefinitions(
  sdk: PiSdk,
  workspaceSlug: string | undefined,
  sessionId: string,
  options: {
    transcriptSearchEnabled: boolean
    memoryDreamMode: boolean
    projectMapProposalMode: boolean
    isDelegation: boolean
  },
): ToolDefinition[] {
  if (!workspaceSlug) return []
  const definitions: unknown[] = []

  if (options.projectMapProposalMode) {
    definitions.push(
      sdk.defineTool({
        name: 'SubmitProjectMapProposal',
        label: '提交项目地图提案',
        description: '将项目根 AGENTS.md 的只读起草、瘦身下沉、复查或迁移提案提交至待审队列。严禁在 afterContent 中写入本机绝对路径或 <!-- proma:... --> 注释块。',
        promptSnippet: '提交待审项目根 AGENTS.md Diff 提案（含可选瘦身下沉记忆项）。',
        parameters: Type.Object({
          afterContent: Type.String({ description: '拟写入项目根 AGENTS.md 的完整 Markdown 正文（不含本机绝对路径与 <!-- proma:... --> 注释块）。' }),
          summary: Type.String({ description: '简洁中文说明：核验依据、变更内容或冲突取舍。' }),
          memoryItems: Type.Optional(Type.Array(Type.Object({
            kind: Type.Union([
              Type.Literal('correct'),
              Type.Literal('add'),
              Type.Literal('merge'),
              Type.Literal('archive'),
              Type.Literal('index_sync'),
            ]),
            target: Type.String({ description: '目标记忆文件名（如 MEMORY.md 或主题文件名）。' }),
            baseRevision: Type.String({ description: 'MemoryInspect 返回的 64 位 sha256；新建主题填 e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855。' }),
            rationale: Type.String({ description: '下沉到项目记忆的原因说明。' }),
            operations: Type.Optional(Type.Array(Type.Object({
              op: Type.Union([
                Type.Literal('add'),
                Type.Literal('update'),
                Type.Literal('remove'),
                Type.Literal('upsert-section'),
                Type.Literal('remove-section'),
              ]),
              entry: Type.Optional(Type.String()),
              match: Type.Optional(Type.String()),
              after: Type.Optional(Type.String()),
              heading: Type.Optional(Type.String()),
              body: Type.Optional(Type.String()),
              source: Type.Optional(Type.String()),
              occurredAt: Type.Optional(Type.String()),
            }))),
            content: Type.Optional(Type.String()),
          }))),
        }),
        async execute(_toolCallId, params) {
          const input = params as Record<string, unknown>
          const proposal = submitProjectMapProposalFromTool(sessionId, {
            afterContent: String(input.afterContent ?? ''),
            summary: String(input.summary ?? ''),
            ...(Array.isArray(input.memoryItems)
              ? { memoryItems: input.memoryItems as SubmitProjectMapProposalMemoryItemInput[] }
              : {}),
          })
          return createJsonToolResult({
            proposalId: proposal.id,
            memoryItemCount: proposal.memoryItems?.length ?? 0,
          })
        },
      }),
    )
    return definitions.map((tool) => tool as ToolDefinition)
  }

  if (options.transcriptSearchEnabled || options.memoryDreamMode) {
    definitions.push(
      sdk.defineTool({
        name: 'TranscriptSearch',
        label: '检索历史会话',
        description: '在当前工作区的历史主会话中按关键词只读检索正文片段，返回带稳定 messageId 的命中列表（自动排除 Dreaming 内部会话与委派子会话，并剥离 base64 图片与超长输出）。',
        promptSnippet: '只读检索当前工作区历史会话片段，返回稳定 messageId。',
        parameters: Type.Object({
          query: Type.String({ description: '检索关键词或短语。' }),
          limit: Type.Optional(Type.Number({ description: '最多返回条数，默认 10，上限 30。' })),
          since: Type.Optional(Type.String({ description: '可选起始时间（ISO 8601 或时间戳）。' })),
          until: Type.Optional(Type.String({ description: '可选结束时间（ISO 8601 或时间戳）。' })),
        }),
        async execute(_toolCallId, params) {
          const input = params as Record<string, unknown>
          const hits = await searchWorkspaceTranscripts({
            workspaceSlug,
            query: String(input.query ?? ''),
            limit: typeof input.limit === 'number' ? input.limit : undefined,
            since: typeof input.since === 'string' ? input.since : undefined,
            until: typeof input.until === 'string' ? input.until : undefined,
            excludeSessionId: sessionId,
          })
          return createJsonToolResult({ hits })
        },
      }),
      sdk.defineTool({
        name: 'TranscriptRead',
        label: '读取会话上下文',
        description: '按稳定 messageId 只读获取当前工作区指定历史会话的局部上下文窗口（仅限当前工作区主会话，拒绝跨工作区或 Dreaming 内部会话）。',
        promptSnippet: '按稳定 messageId 读取历史会话前后上下文窗口。',
        parameters: Type.Object({
          sessionId: Type.String({ description: 'TranscriptSearch 返回的目标会话 ID。' }),
          aroundMessageId: Type.String({ description: 'TranscriptSearch 返回的稳定 messageId。' }),
          radius: Type.Optional(Type.Number({ description: '前后各取几条消息，默认 3，上限 8。' })),
        }),
        async execute(_toolCallId, params) {
          const input = params as Record<string, unknown>
          const result = readWorkspaceTranscriptWindow({
            workspaceSlug,
            sessionId: String(input.sessionId ?? ''),
            aroundMessageId: String(input.aroundMessageId ?? ''),
            radius: typeof input.radius === 'number' ? input.radius : undefined,
          })
          return createJsonToolResult(result)
        },
      }),
    )
  }

  if (options.memoryDreamMode) {
    definitions.push(
      sdk.defineTool({
        name: 'SubmitDreamProposal',
        label: '提交记忆整理提案',
        description: '将离线记忆整理（Dreaming）的结构化待审提案写入 .dreams/ 供用户审阅批准。每条提案项必须附带从 MemoryInspect 读取的 64 位 baseRevision、rationale 与稳定 messageId 证据。',
        promptSnippet: '提交结构化待审记忆整理提案。',
        parameters: Type.Object({
          summary: Type.String({ description: '本次记忆整理的整体摘要。' }),
          sourceSessionIds: Type.Optional(Type.Array(Type.String({ description: '参考的历史会话 ID 列表。' }))),
          items: Type.Array(Type.Object({
            kind: Type.Union([
              Type.Literal('correct'),
              Type.Literal('add'),
              Type.Literal('merge'),
              Type.Literal('archive'),
              Type.Literal('index_sync'),
            ]),
            target: Type.String({ description: '目标记忆名（如 MEMORY.md 或主题文件名）。' }),
            baseRevision: Type.String({ description: 'MemoryInspect 返回的 64 位 revision。' }),
            rationale: Type.String({ description: '修改理由。' }),
            confidence: Type.Optional(Type.Union([Type.Literal('high'), Type.Literal('medium')])),
            evidence: Type.Optional(Type.Array(Type.Object({
              sessionId: Type.String(),
              messageId: Type.String(),
              quote: Type.String(),
            }))),
            operations: Type.Optional(Type.Array(Type.Object({
              op: Type.Union([
                Type.Literal('add'),
                Type.Literal('update'),
                Type.Literal('remove'),
                Type.Literal('upsert-section'),
                Type.Literal('remove-section'),
              ]),
              entry: Type.Optional(Type.String()),
              match: Type.Optional(Type.String()),
              after: Type.Optional(Type.String()),
              heading: Type.Optional(Type.String()),
              body: Type.Optional(Type.String()),
              source: Type.Optional(Type.String()),
              occurredAt: Type.Optional(Type.String()),
            }))),
            content: Type.Optional(Type.String()),
            indexRevision: Type.Optional(Type.String()),
            indexContent: Type.Optional(Type.String()),
          })),
        }),
        async execute(_toolCallId, params) {
          const input = params as Record<string, unknown>
          const proposal = submitDreamProposal(workspaceSlug, {
            summary: String(input.summary ?? ''),
            sourceSessionIds: Array.isArray(input.sourceSessionIds)
              ? input.sourceSessionIds.filter((id): id is string => typeof id === 'string')
              : [],
            items: (Array.isArray(input.items) ? input.items : []) as SubmitDreamProposalItemInput[],
            sessionId,
          })
          return createJsonToolResult({ proposalId: proposal.id, itemCount: proposal.items.length })
        },
      }),
    )
  }

  // P2 单写者协议：委派子会话通过 MemoryPropose 提交持久化候选记忆；主会话通过 ConsumeMemoryCandidates 标记已消费
  if (options.isDelegation && !options.memoryDreamMode) {
    definitions.push(
      sdk.defineTool({
        name: 'MemoryPropose',
        label: '提交候选记忆',
        description: '委派子会话专用的持久化候选记忆提交工具（遵循单写者协议，不直接改写工作区记忆文件）。把高价值经验、决策或避坑点写入 memory/.candidates/<parentSessionId>.jsonl，供主控去重核实后统一落盘。',
        promptSnippet: '向主控提交持久化候选记忆（不直接改写记忆文件）。',
        parameters: Type.Object({
          target: Type.Optional(Type.String({ description: '建议写入的目标记忆文件（如 lessons.md、collaboration.md）。' })),
          rule: Type.String({ description: '提炼后的可执行规则或关键事实（<= 800 字符）。' }),
          evidence: Type.String({ description: '支撑该规则的来源证据（文件路径、命令结果或对话依据，<= 800 字符）。' }),
          pitfall: Type.Optional(Type.String({ description: '可选避坑说明或触发边界（<= 600 字符）。' })),
        }),
        async execute(_toolCallId, params) {
          const input = params as Record<string, unknown>
          const meta = getAgentSessionMeta(sessionId)
          const parentSessionId = meta?.parentSessionId?.trim() || sessionId
          const record = proposeMemoryCandidate({
            workspaceSlug,
            parentSessionId,
            childSessionId: sessionId,
            ...(meta?.sourceDelegationId ? { delegationId: meta.sourceDelegationId } : {}),
            ...(typeof input.target === 'string' && input.target.trim() ? { target: input.target.trim() } : {}),
            rule: String(input.rule ?? ''),
            evidence: String(input.evidence ?? ''),
            ...(typeof input.pitfall === 'string' && input.pitfall.trim() ? { pitfall: input.pitfall.trim() } : {}),
          })
          return createJsonToolResult({
            candidateId: record.candidateId,
            parentSessionId: record.parentSessionId,
            status: record.status,
          })
        },
      }),
    )
  } else if (!options.isDelegation && !options.memoryDreamMode) {
    definitions.push(
      sdk.defineTool({
        name: 'ConsumeMemoryCandidates',
        label: '标记候选记忆已吸收',
        description: '主控在审核完子 Agent 提交的待吸收候选记忆（并用 MemoryUpdate 落盘或决定忽略）后，将对应 candidateId 标记为 consumed 或 dismissed，避免后续重复提醒。',
        promptSnippet: '标记子 Agent 提交的候选记忆为已消费或忽略。',
        parameters: Type.Object({
          candidateIds: Type.Array(Type.String({ description: '要标记的 candidateId 列表。' })),
          status: Type.Optional(Type.Union([Type.Literal('consumed'), Type.Literal('dismissed')])),
        }),
        async execute(_toolCallId, params) {
          const input = params as Record<string, unknown>
          const candidateIds = Array.isArray(input.candidateIds)
            ? input.candidateIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
            : []
          const status = input.status === 'dismissed' ? 'dismissed' : 'consumed'
          return createJsonToolResult(
            markMemoryCandidatesStatus(workspaceSlug, sessionId, candidateIds, status),
          )
        },
      }),
    )
  }

  return definitions as ToolDefinition[]
}

const WSL_EXPORT_ENV_KEYS = [
  'PROMA_CLI',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'PROMA_WINDOWS_SHELL',
  'PROMA_WSL_DISTRO',
] as const

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, String.raw`'\''`)}'`
}

export function windowsPathToWslPath(value: string): string {
  const driveMatch = value.match(/^([A-Za-z]):[\\/](.*)$/)
  if (!driveMatch) return value
  const drive = driveMatch[1]!.toLowerCase()
  const rest = driveMatch[2]!.replace(/\\/g, '/')
  return `/mnt/${drive}/${rest}`
}

function buildWslCommand(command: string, env: NodeJS.ProcessEnv | undefined): string {
  const exportLines: string[] = []
  for (const key of WSL_EXPORT_ENV_KEYS) {
    const rawValue = env?.[key]
    if (!rawValue) continue
    const value = key === 'PROMA_CLI' ? windowsPathToWslPath(rawValue) : rawValue
    exportLines.push(`export ${key}=${shellQuote(value)}`)
  }

  return exportLines.length > 0
    ? `${exportLines.join('\n')}\n${command}`
    : command
}

export function buildWslBashArgs(
  runtimeEnv: Pick<AgentRuntimeEnv, 'wslDistro'>,
  cwd: string,
  command: string,
  env: NodeJS.ProcessEnv | undefined,
): string[] {
  return [
    ...(runtimeEnv.wslDistro ? ['--distribution', runtimeEnv.wslDistro] : []),
    '--cd',
    windowsPathToWslPath(cwd),
    '--exec',
    'bash',
    '-lc',
    buildWslCommand(command, env),
  ]
}

/** Bash 未显式指定 timeout 时的默认上限（秒）。避免模型漏传参数导致调用永久挂死。 */
export const PROMA_DEFAULT_BASH_TIMEOUT_SECONDS = 300

/**
 * 为 Bash 工具的执行层补上默认超时。
 *
 * Pi 的 Bash schema 中 timeout 是可选参数且没有默认值；模型经常不传，
 * 进程异常时调用会永久挂起。这里只在调用方缺省或传了非正数时填入默认值，
 * 显式传入的超时（包括极大的值）保持原样。
 */
export function withDefaultBashTimeout(
  operations: BashOperations,
  defaultTimeoutSeconds: number = PROMA_DEFAULT_BASH_TIMEOUT_SECONDS,
): BashOperations {
  return {
    exec(command, cwd, options) {
      const timeout = options.timeout !== undefined && options.timeout > 0
        ? options.timeout
        : defaultTimeoutSeconds
      return operations.exec(command, cwd, { ...options, timeout })
    },
  }
}

function createWslBashOperations(runtimeEnv: AgentRuntimeEnv): BashOperations {
  return {
    exec(command, cwd, options) {
      return new Promise((resolve, reject) => {
        const mergedEnv = mergeRuntimeEnv(process.env, options.env)
        const args = buildWslBashArgs(runtimeEnv, cwd, command, mergedEnv)
        const child = spawn(runtimeEnv.wslCommand ?? 'wsl.exe', args, {
          env: mergedEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        })
        let settled = false
        let timedOut = false
        let timeoutHandle: NodeJS.Timeout | undefined

        const cleanup = (): void => {
          if (timeoutHandle) clearTimeout(timeoutHandle)
          options.signal?.removeEventListener('abort', onAbort)
        }
        const settle = (fn: () => void): void => {
          if (settled) return
          settled = true
          cleanup()
          fn()
        }
        const killChild = (): void => {
          if (!child.killed) child.kill('SIGTERM')
        }
        const onAbort = (): void => {
          killChild()
        }

        if (options.signal?.aborted) {
          killChild()
          settle(() => reject(new Error('aborted')))
          return
        }

        child.stdout?.on('data', options.onData)
        child.stderr?.on('data', options.onData)
        child.on('error', (error) => {
          settle(() => reject(error))
        })
        child.on('close', (code) => {
          if (options.signal?.aborted) {
            settle(() => reject(new Error('aborted')))
          } else if (timedOut) {
            settle(() => reject(new Error(`timeout:${options.timeout}`)))
          } else {
            settle(() => resolve({ exitCode: code }))
          }
        })

        if (options.timeout !== undefined && options.timeout > 0) {
          timeoutHandle = setTimeout(() => {
            timedOut = true
            killChild()
          }, options.timeout * 1000)
        }
        if (options.signal) attachAbort(options.signal, onAbort)
      })
    },
  }
}

/**
 * 选择 Bash 工具真正的执行后端。
 *
 * flash-sh、WSL 各有自己的进程启动语义；其余平台与 Git Bash 交给 Pi 的本地 Shell 实现。
 */
export function createPromaBashOperations(sdk: PiSdk, runtimeEnv: AgentRuntimeEnv | undefined): BashOperations {
  if (runtimeEnv?.shellKind === 'flash-sh' && runtimeEnv.shellPath) {
    return createFlashShBashOperations(runtimeEnv.shellPath)
  }
  if (runtimeEnv?.shellKind === 'wsl') return createWslBashOperations(runtimeEnv)
  return sdk.createLocalBashOperations({ ...(runtimeEnv?.shellPath && { shellPath: runtimeEnv.shellPath }) })
}

function createPromaBashToolOptions(sdk: PiSdk, runtimeEnv: AgentRuntimeEnv | undefined): BashToolOptions {
  const spawnHook: NonNullable<BashToolOptions['spawnHook']> = ({ command, cwd, env }) => ({
    command,
    cwd,
    env: mergeRuntimeEnv(env, runtimeEnv?.env),
  })

  // 模型常常不传 timeout；默认 300 秒兜底，避免进程异常挂死后调用永久卡住。
  return {
    operations: withDefaultBashTimeout(createPromaBashOperations(sdk, runtimeEnv)),
    spawnHook,
  }
}

export function isPiBashToolAvailable(
  platform: NodeJS.Platform,
  runtimeEnv: Pick<AgentRuntimeEnv, 'shellKind'> | undefined,
): boolean {
  // Windows 上 Pi 的 Bash 工具只能通过 Proma 解析出的 Shell（flash-sh / Git Bash / WSL）执行。
  return platform !== 'win32'
    || runtimeEnv?.shellKind === 'flash-sh'
    || runtimeEnv?.shellKind === 'git-bash'
    || runtimeEnv?.shellKind === 'wsl'
}

/** Pi 0.84.3 起可在 Windows 无 Git Bash / WSL 时使用系统原生 PowerShell。 */
function isPiPowerShellToolAvailable(platform: NodeJS.Platform): boolean {
  return platform === 'win32'
}

type PiBuiltinShellTool = 'bash' | 'powershell' | 'none'

/** 每个会话只暴露一种 Shell，避免模型混用 Bash 与 PowerShell 语法。 */
export function selectPiBuiltinShellTool(
  platform: NodeJS.Platform,
  runtimeEnv: Pick<AgentRuntimeEnv, 'shellKind'> | undefined,
): PiBuiltinShellTool {
  if (isPiBashToolAvailable(platform, runtimeEnv)) return 'bash'
  if (isPiPowerShellToolAvailable(platform)) return 'powershell'
  return 'none'
}

function createPromaPowerShellToolOptions(runtimeEnv: AgentRuntimeEnv | undefined): PowerShellToolOptions | undefined {
  if (!runtimeEnv) return undefined
  return {
    spawnHook: ({ command, cwd, env }) => ({
      command,
      cwd,
      env: mergeRuntimeEnv(env, runtimeEnv.env),
    }),
  }
}

function buildBuiltinToolDefinitions(
  sdk: PiSdk,
  cwd: string,
  canUseTool: PiAgentQueryOptions['canUseTool'],
  runtimeEnv: AgentRuntimeEnv | undefined,
  visionRelayRead: PiAgentQueryOptions['visionRelayRead'],
  sshTarget?: SshProjectTarget,
): ToolDefinition[] {
  if (sshTarget) {
    const sshDefinitions = buildSshBuiltinToolDefinitions(
      sdk,
      cwd,
      sshTarget,
      (ops) => withDefaultBashTimeout(ops),
    )
    return sshDefinitions.map((tool) =>
      wrapToolWithPermission(tool as unknown as ToolDefinition<TSchema, unknown, unknown>, { canUseTool }) as ToolDefinition)
  }

  const shellTool = selectPiBuiltinShellTool(process.platform, runtimeEnv)
  // 强制档下 Read 的图片结果必须先经视觉模型转成文本，才允许进入 transcript。
  const readTool = visionRelayRead
    ? createVisionRelayReadToolDefinition(sdk, cwd, {
        allowedRoots: visionRelayRead.allowedRoots,
        inspectImage: inspectImageWithVisionRelay,
      })
    : sdk.createReadToolDefinition(cwd)
  const definitions = [
    readTool,
    ...(shellTool === 'bash'
      ? [sdk.createBashToolDefinition(cwd, createPromaBashToolOptions(sdk, runtimeEnv))]
      : []),
    ...(shellTool === 'powershell'
      ? [sdk.createPowerShellToolDefinition(cwd, createPromaPowerShellToolOptions(runtimeEnv))]
      : []),
    sdk.createEditToolDefinition(cwd),
    sdk.createWriteToolDefinition(cwd),
    sdk.createGrepToolDefinition(cwd),
    sdk.createFindToolDefinition(cwd),
    sdk.createLsToolDefinition(cwd),
  ] as unknown as ToolDefinition[]

  return definitions.map((tool) =>
    wrapToolWithPermission(tool as unknown as ToolDefinition<TSchema, unknown, unknown>, { canUseTool }) as ToolDefinition)
}

export function appendWindowsBaseModeInstruction(systemPrompt: string, runtimeEnv: AgentRuntimeEnv | undefined): string {
  const shellTool = selectPiBuiltinShellTool(process.platform, runtimeEnv)
  if (process.platform !== 'win32') return systemPrompt

  if (shellTool === 'bash') {
    if (runtimeEnv?.shellKind !== 'flash-sh') return systemPrompt
    // flash-sh 的兼容边界必须提前说明，否则模型会按完整 GNU Bash 习惯使用 TTY、coproc 或后台常驻进程。
    return `${systemPrompt}

<runtime_capabilities>
当前 Windows 设备的 Bash 工具由 flash-sh 提供（Bash 兼容子集）。
- 不要依赖交互式 TTY、coproc 或 mkfifo。
- 用 &、disown、Start-Process 等方式启动的后台进程会在命令结束时随进程树一起被结束；需要长驻服务时使用 Terminal 工具。
</runtime_capabilities>`
  }

  if (shellTool === 'powershell') {
    return `${systemPrompt}

<runtime_capabilities>
当前 Windows 设备没有可用的 Bash Shell（Git Bash、WSL、flash-sh 均不可用），因此 Bash 工具不可用；已启用原生 PowerShell 工具。需要运行命令、测试或 Git 操作时，请使用 PowerShell，并采用 PowerShell 语法；不要调用 InstallWindowsShell。
</runtime_capabilities>`
  }

  return `${systemPrompt}

<runtime_capabilities>
当前 Windows 设备没有可用的 Bash Shell（Git Bash、WSL、flash-sh 均不可用），因此 Bash 工具不可用。你仍可使用 Read、Write、Edit、Grep、Find、Ls 及 Proma 提供的其他工具完成任务；不要声称已运行命令、测试或 Git 操作。若任务确实需要命令行，请默认调用 InstallWindowsShell 帮助用户安装 Git Bash；该工具会要求用户确认下载并打开官方安装程序。
</runtime_capabilities>`
}

function wrapCustomToolDefinitions(
  tools: ToolDefinition[] | undefined,
  canUseTool: PiAgentQueryOptions['canUseTool'],
): ToolDefinition[] {
  return (tools ?? []).map((tool) =>
    wrapToolWithPermission(tool as unknown as ToolDefinition<TSchema, unknown, unknown>, { canUseTool }) as ToolDefinition)
}

function installRuntimeGuardHooks(session: AgentSession, guard: AgentRuntimeGuard): void {
  const previousAfterToolCall = session.agent.afterToolCall
  session.agent.afterToolCall = async (context, signal) => {
    const previousResult = await previousAfterToolCall?.(context, signal)
    const resultAfterPreviousHooks = {
      content: previousResult?.content ?? context.result.content,
      details: previousResult?.details ?? context.result.details,
      terminate: previousResult?.terminate ?? context.result.terminate,
    }
    const sanitizedContent = sanitizeToolResultImageContent(resultAfterPreviousHooks.content)
    const guardedResult = guard.applyToolResult({
      ...resultAfterPreviousHooks,
      content: sanitizedContent,
    })

    if (
      !previousResult
      && guardedResult.terminate === context.result.terminate
      && sanitizedContent === context.result.content
    ) {
      return undefined
    }

    return {
      ...previousResult,
      content: sanitizedContent,
      details: normalizePiToolResultDetails(resultAfterPreviousHooks.details),
      terminate: guardedResult.terminate,
    }
  }

  const previousPrepareNextTurnWithContext = session.agent.prepareNextTurnWithContext
  session.agent.prepareNextTurnWithContext = async (context, signal) => {
    const previousSnapshot = await previousPrepareNextTurnWithContext?.(context, signal)
    if (guard.shouldStopBeforeNextTurn()) {
      // Pi 的 steer/follow-up 队列在 turn 完成后才 drain；达到 Proma 上限时必须在这里清空，
      // 否则纯文本 turn 之后追加的队列消息会绕过 afterToolCall 继续进入下一轮。
      session.agent.clearAllQueues()
    }
    return previousSnapshot
  }
}

/** Live Compact 算法模块加载入口；测试注入以模拟打包失败或导出缺件。 */
type LiveCompactAlgorithmModuleLoader = () => Promise<unknown>

/** 本轮 Live Compact 的实际运行态（请求开关 ≠ 算法就绪）。 */
interface LiveCompactRun {
  /** 算法确实导入成功且通过形状闸时才有值；undefined 表示本会话不启用 Live Compact。 */
  algorithm?: LiveCompactAlgorithm
  /** 本轮初始的原生压缩保留线：只有算法可用时才取 Live Compact 停手线。 */
  reserveTokens: number
}

/**
 * 原生压缩保留线的单点决策。
 *
 * 只有「算法已加载」且「会话开关打开」两个条件同时成立，才把原生线推迟到 Live Compact
 * 停手线（bigGate，约 90%）；否则一律走 `calculatePiAutoCompactionReserveTokens`（约 80%）。
 * 首轮初始化与运行中 toggle 共用这里，避免把请求开关误当成算法已加载。
 */
function resolveLiveCompactReserveTokens(input: {
  algorithmLoaded: boolean
  enabled: boolean
  contextWindow: number
  bigGateTokens?: number
}): number {
  return input.algorithmLoaded && input.enabled
    ? calculatePiAutoCompactionReserveTokensWithLiveCompact(input.contextWindow, input.bigGateTokens)
    : calculatePiAutoCompactionReserveTokens(input.contextWindow)
}

/**
 * 构造会话开关切换时的原生压缩保留线写入口。
 *
 * 运行中 disable / re-enable 只改“开关”这一维，算法是否就绪沿用本轮加载结果；
 * 加载失败时这里永远写回 80% 线，不会因为用户重新打开开关而误接 90% 停手线。
 */
export function createNativeCompactionReserveUpdater(input: {
  algorithmLoaded: boolean
  contextWindow: number
  bigGateTokens?: number
  apply: (reserveTokens: number) => void
}): (enabled: boolean) => void {
  return (enabled) => {
    input.apply(resolveLiveCompactReserveTokens({
      algorithmLoaded: input.algorithmLoaded,
      enabled,
      contextWindow: input.contextWindow,
      bigGateTokens: input.bigGateTokens,
    }))
  }
}

/**
 * 按需加载 bundled 算法，失败一律降级为 undefined（本会话不启用）。
 *
 * 形状闸在这里再跑一遍：注入的加载器可能绕过 `loadLiveCompactAlgorithm` 自己的校验，
 * 只有真正过了闸的算法才允许接管上下文改写。
 */
async function loadLiveCompactAlgorithmForQuery(
  loadModule: LiveCompactAlgorithmModuleLoader,
): Promise<LiveCompactAlgorithm | undefined> {
  try {
    const validation = validateAlgorithmShape(await loadModule())
    if ('missing' in validation) {
      console.warn(`[Live Compact] 内置算法缺少必需导出，本会话不启用: ${validation.missing.join(', ')}`)
      return undefined
    }
    return validation.algorithm
  } catch (error) {
    console.warn('[Live Compact] 算法加载失败，本会话不启用:', error)
    return undefined
  }
}

/**
 * 解析本轮 Live Compact 的加载状态与初始保留线。
 *
 * - 请求开关只决定“要不要尝试加载”，绝不等于“算法已就绪”；
 * - 加载 reject、导出缺件都收敛成 algorithm=undefined，原生线保持 80%；
 * - 未请求时不加载模块，与从前“默认关闭零开销”一致。
 */
export async function resolveLiveCompactRun(
  request: { requested: boolean; keepRecallTool?: boolean; contextWindow: number; bigGateTokens?: number },
  loadModule: LiveCompactAlgorithmModuleLoader = loadLiveCompactAlgorithm,
): Promise<LiveCompactRun> {
  const shouldLoad = request.requested || request.keepRecallTool === true
  const algorithm = shouldLoad ? await loadLiveCompactAlgorithmForQuery(loadModule) : undefined
  return {
    algorithm,
    reserveTokens: resolveLiveCompactReserveTokens({
      algorithmLoaded: algorithm !== undefined,
      enabled: request.requested,
      contextWindow: request.contextWindow,
      bigGateTokens: request.bigGateTokens,
    }),
  }
}

/**
 * 组装 Live Compact 的第五个 extension factory。
 */
export function buildLiveCompactExtensionFactories(
  algorithm: LiveCompactAlgorithm | undefined,
  liveCompact: LiveCompactQueryInput | undefined,
  session: { liveCompact?: LiveCompactEnabledRef; updateNativeCompactionReserve?: (enabled: boolean) => void },
  sessionId: string,
  emitCutNotice?: (record: LiveCompactCutRecord) => void,
  runtimeHooks?: {
    onStateChange?: (state: LiveCompactSessionState) => void
    onControllerReady?: (controller: LiveCompactRuntimeController) => void
  },
): Array<(pi: ExtensionAPI) => void> {
  if (!algorithm || !liveCompact) return []
  const enabledRef = applyLiveCompactEnabled(session, liveCompact.enabled)
  try {
    return [
      createLiveCompactExtension({
        isEnabled: () => enabledRef.enabled,
        sessionId,
        algorithm,
        thresholds: liveCompact.thresholds,
        protectCurrentTurn: liveCompact.protectCurrentTurn,
        midTurn: liveCompact.midTurn,
        ingressOffload: liveCompact.ingressOffload,
        economicsGate: liveCompact.economicsGate,
        strategy: liveCompact.strategy ?? 'observation_masking',
        penroPreset: liveCompact.penroPreset,
        foldConservatism: liveCompact.foldConservatism,
        stageFold: liveCompact.stageFold === true,
        appendOnlyGuard: liveCompact.appendOnlyGuard ?? 'auto',
        ...(liveCompact.contextWindow !== undefined ? { contextWindow: liveCompact.contextWindow } : {}),
        ...(liveCompact.resumeState ? { resumeState: liveCompact.resumeState } : {}),
        ...(runtimeHooks?.onStateChange ? { onStateChange: runtimeHooks.onStateChange } : {}),
        ...(runtimeHooks?.onControllerReady ? { onReady: runtimeHooks.onControllerReady } : {}),
        onCut: (record) => {
          console.log('[live-compact] ' + JSON.stringify(record))
          emitCutNotice?.(record)
        },
        eventsPath: join(liveCompact.configDir, 'live-compact', 'events.jsonl'),
      }),
    ]
  } catch (error) {
    // 工厂组装失败与加载失败同等对待：关掉开关引用，并把原生线退回 80%。
    console.warn('[Live Compact] extension 组装失败，本会话不启用:', error)
    enabledRef.enabled = false
    session.updateNativeCompactionReserve?.(false)
    return []
  }
}

export class PiAgentAdapter implements AgentProviderAdapter {
  private activeSessions = new Map<string, ActivePiSession>()

  async *query(input: PiAgentQueryOptions): AsyncIterable<SDKMessage> {
    const active = createActivePiSession()
    this.activeSessions.set(input.sessionId, active)
    // Live Compact 开关引用：每轮都按本次解析的生效态刷新（不跨轮残留旧值），
    // 且沿用已有 ref 对象身份，工厂的 isEnabled 闭包仍然读同一个对象。
    applyLiveCompactEnabled(active, input.liveCompact?.enabled === true)
    const queue = createAsyncQueue<SDKMessage>()
    const runtimeGuard = createAgentRuntimeGuard(input)
    // 同一 session 的新请求可能在旧 IPC 事件之后开始；所有 retry 生命周期均携带这一轮标识。
    const retryRunStartedAt = input.retryRunStartedAt ?? Date.now()
    active.runtimeGuard = runtimeGuard
    active.skillWorkspaceSlug = input.skillWorkspaceSlug
    active.onSkillActivated = input.onSkillActivated
    let unsubscribe: (() => void) | undefined
    let requestProxyDispatcher: Dispatcher | undefined
    // 项目指令作用域状态：声明早于 cleanup，保证任何退出路径都能安全持久化。
    let projectInstructionScope: ProjectInstructionScopeController | undefined
    let lastInstructionStateJson: string | undefined
    const persistProjectInstructionState = (): void => {
      if (!projectInstructionScope || !input.onProjectInstructionState) return
      try {
        const state = normalizeProjectInstructionSessionState(projectInstructionScope.exportState())
        const json = JSON.stringify(state)
        if (json === lastInstructionStateJson) return
        lastInstructionStateJson = json
        if (state) input.onProjectInstructionState(state)
      } catch (error) {
        console.warn('[Pi 项目指令] 作用域状态持久化失败，下一轮将重新激活:', error)
      }
    }

    const cleanupActiveSession = (): void => {
      try {
        persistProjectInstructionState()
        unsubscribe?.()
        unsubscribe = undefined
        if (!active.disposed) {
          active.disposed = true
          rejectPendingInterruptPrompts(active, createAbortError())
          active.pendingSkillActivations.clear()
          active.session?.dispose()
        }
        if (this.activeSessions.get(input.sessionId) === active) {
          this.activeSessions.delete(input.sessionId)
        }
      } finally {
        void closePiRequestProxyDispatcher(requestProxyDispatcher)
        requestProxyDispatcher = undefined
      }
    }

    try {
      installPiRequestProxyFetch()
      requestProxyDispatcher = await createPiRequestProxyDispatcher({
        proxyUrl: resolvePiHttpProxy(input),
        noProxy: getCaseInsensitiveRuntimeEnvValue(input.runtimeEnv?.env, 'NO_PROXY'),
        httpIdleTimeoutMs: input.httpIdleTimeoutMs,
      })
      const sdk = await import('@earendil-works/pi-coding-agent')
      // 上游溢出匹配器经动态 import 取得后注入判定函数：pi 包 exports 仅暴露 import 条件，
      // 静态值导入会在 CJS bundle 里变成 require 而报 ERR_PACKAGE_PATH_NOT_EXPORTED。
      const { isContextOverflow } = await import('@earendil-works/pi-ai')
      const piAi = input.codexFastMode && input.provider === 'openai-codex'
        ? await import('@earendil-works/pi-ai/compat')
        : undefined
      if (active.abortRequested) throw createAbortError()

      if (!existsSync(input.piSessionDir)) mkdirSync(input.piSessionDir, { recursive: true })
      const cwd = input.cwd ?? process.cwd()
      const sessionFile = input.resumeSessionId ? findSessionFile(input.piSessionDir, input.resumeSessionId) : undefined
      if (input.resumeSessionId && !sessionFile) {
        throw new Error(`No conversation found with session ID ${input.resumeSessionId}`)
      }
      const sessionManager = sessionFile
        ? sdk.SessionManager.open(sessionFile, input.piSessionDir, cwd)
        : sdk.SessionManager.create(cwd, input.piSessionDir)
      const { modelRuntime, model } = await buildModel(sdk, input)
      reportPiModelConfigWarning(modelRuntime)
      // 阶段三 #11：mid-convo system 注入按已解析模型 compat 单点判定，整会话稳定；
      // 自建渠道 compat 不含该字段，恒为 false，走现有注入路径。
      const modelCompat = model.compat as { supportsMidConvoSystemMessages?: boolean } | undefined
      const supportsMidConvoSystemMessages = modelCompat?.supportsMidConvoSystemMessages === true
      // 阶段三 #9 Layer 2：tool_search 检索对任意模型可用——SDK 源码确认 deferred 排除与
      // setActiveTools 激活均不受 compat 门控，supportsToolSearch 只优化 provider 层增量声明。
      // 仅当会话配了用户 MCP 工具（orchestrator 显式传入的白名单）才启用 deferred + 检索回退；
      // 内置 planning/automation 产品工具虽用 mcp__ 前缀但永不裁剪，无用户 MCP 的会话零变化。
      const deferrableMcpNames = new Set(input.mcpToolNames ?? [])
      // Dreaming 与项目地图提案只读模式完全不注册 MCP 工具与 tool_search，白名单只面向受信任工具。
      const isProjectMapProposalMode = input.projectMapProposalMode === true
      const isDreamMode = !isProjectMapProposalMode && input.memoryDreamMode === true
      const isRestrictedMaintenanceMode = isDreamMode || isProjectMapProposalMode
      const useToolSearch = !isRestrictedMaintenanceMode && deferrableMcpNames.size > 0
      const piContextWindow = model.contextWindow ?? DEFAULT_CONTEXT_WINDOW
      const liveCompactBigGateTokens = input.liveCompact?.thresholds.bigGateTokens
      // 先拿真实加载结果，再决定原生压缩保留线：请求开关本身不构成“算法就绪”。
      const liveCompactRun = await resolveLiveCompactRun({
        requested: input.liveCompact?.enabled === true,
        keepRecallTool: input.liveCompact?.keepRecallTool === true,
        contextWindow: piContextWindow,
        bigGateTokens: liveCompactBigGateTokens,
      })
      // 加载失败时把共享开关引用归零：本会话没有可用的 Live Compact，不能对外表现为“已启用”。
      if (!liveCompactRun.algorithm) applyLiveCompactEnabled(active, false)
      const autoCompactionReserveTokens = liveCompactRun.reserveTokens
      let compactContextRequested = false
      let pendingCompactionContinuation: string | undefined
      let automaticCompactionContinuations = 0
      let pendingTerminalResult: SDKMessage | undefined
      /** 当前压缩是否紧随一个成功完成的主 Agent turn。 */
      let completedAgentTurnPendingCompaction = false
      const rawCustomTools = [
        buildCurrentSessionCompactionTool(
          sdk,
          () => { compactContextRequested = true },
          input.canUseTool,
        ),
        ...buildBuiltinToolDefinitions(
          sdk,
          cwd,
          input.canUseTool,
          input.runtimeEnv,
          input.visionRelayRead,
          input.sshTarget,
        ),
        ...buildPromaProductToolDefinitions(sdk, input.canUseTool, input.skillWorkspaceSlug, input.sessionId, {
          isDelegation: input.triggeredBy === 'delegation',
        }),
        ...buildMemoryV2ToolDefinitions(sdk, input.skillWorkspaceSlug, input.sessionId, {
          transcriptSearchEnabled: !isProjectMapProposalMode && input.transcriptSearchEnabled === true,
          memoryDreamMode: isDreamMode,
          projectMapProposalMode: isProjectMapProposalMode,
          isDelegation: input.triggeredBy === 'delegation',
        }),
        // 只读维护模式下不注册任何 MCP 自定义工具，避免同名工具绕过按名称过滤的白名单。
        ...(isRestrictedMaintenanceMode
          ? []
          : wrapCustomToolDefinitions(
              input.customTools === undefined
                ? undefined
                : useToolSearch
                  ? deferMcpToolsForToolSearch(input.customTools, deferrableMcpNames)
                  : stripMcpToolSearchFields(input.customTools),
              input.canUseTool,
            )),
      ]
      const customTools = isProjectMapProposalMode
        ? rawCustomTools.filter((tool) => PROJECT_MAP_PROPOSAL_ALLOWED_TOOLS.has(tool.name))
        : isDreamMode
          ? rawCustomTools.filter((tool) => MEMORY_DREAM_ALLOWED_TOOLS.has(tool.name))
          : rawCustomTools

      if (useToolSearch) {
        const deferredMcpCount = (input.customTools ?? []).filter((tool) => deferrableMcpNames.has(tool.name)).length
        if (deferredMcpCount > 0) {
          console.log(`[Pi MCP] ${deferredMcpCount} 个 MCP 工具已按需声明（deferred），由 tool_search 检索激活`)
        }
      }

      const settingsManager = sdk.SettingsManager.inMemory({
        // 使用 Pi SDK 原生压缩策略：
        // - 手动压缩由 session.compact() 触发；
        // - 未启用 Live Compact 时，自动压缩在上下文达到模型窗口约 80% 时触发；
        // - Live Compact 算法加载成功且开关打开时，原生阈值才取本会话实际 bigGateTokens，
        //   仅在 Live Compact 让位后兜底；算法缺失时保持 80% 安全线。overflow 恢复始终保持启用。
        compaction: { enabled: true, reserveTokens: autoCompactionReserveTokens },
        // Pi 原生 retry 通过 agent.continue() 在同一 transcript 中恢复，能保留已完成的
        // tool_result；不能用外层重投原始 prompt 替代，否则会重复执行副作用工具。
        retry: {
          enabled: true,
          maxRetries: PI_NATIVE_MAX_RETRIES,
          baseDelayMs: PI_NATIVE_RETRY_BASE_DELAY_MS,
          maxAgentDelayMs: PI_NATIVE_MAX_DELAY_MS,
        },
        // Cache warming 会额外发送 provider 请求；在提供显式开关前不应静默增加消耗。
        cacheWarming: 'off',
        ...buildPiRemoteConnectionSettings(input),
      })
      // 只有本轮算法真的加载成功，会话开关才允许推迟原生线；
      // 加载失败（或本轮未请求）时 disable / re-enable 都留在原生 80% 线。
      active.updateNativeCompactionReserve = createNativeCompactionReserveUpdater({
        algorithmLoaded: liveCompactRun.algorithm !== undefined,
        contextWindow: piContextWindow,
        bigGateTokens: liveCompactBigGateTokens,
        apply: (reserveTokens) => settingsManager.applyOverrides({ compaction: { reserveTokens } }),
      })
      const openAIReasoningProfile = (input.provider === 'openai-codex' || input.provider === 'xai' || input.provider === 'openai-responses')
        ? resolveReasoningProfile({
          modelId: input.model,
          transport: inferReasoningTransport(input.provider),
        })
        : undefined
      const deepSeekReasoningProfile = input.provider === 'deepseek'
        ? resolveReasoningProfile({
          modelId: input.model,
          transport: 'anthropic-messages',
        })
        : undefined
      projectInstructionScope = input.projectInstructionScope
        ? new ProjectInstructionScopeController({
            projectRoot: input.projectInstructionScope.projectRoot,
            cwd,
            initialSources: input.projectInstructionScope.initialSources,
            resumeState: input.projectInstructionScope.resumeState,
            supportsMidConvoSystemMessages,
            onStateChange: () => persistProjectInstructionState(),
          })
        : undefined
      const providerResponses = createProviderResponseTracker()
      const extensionFactories = [
        ...(projectInstructionScope ? [projectInstructionScope.createExtension()] : []),
        ...(openAIReasoningProfile
          ? [createOpenAIReasoningRequestExtension({
              profile: openAIReasoningProfile,
              thinkingLevel: input.openAIThinkingLevel,
            })]
          : []),
        ...(deepSeekReasoningProfile?.encodings['anthropic-messages']?.kind === 'deepseek-output-effort'
          ? [createDeepSeekReasoningRequestExtension({
              profile: deepSeekReasoningProfile,
              thinkingLevel: input.thinkingLevel,
            })]
          : []),
        ...(input.provider === 'openai-codex' && input.codexFastMode
          ? [createCodexFastModeExtension({ fastMode: true })]
          : []),
        // 第五个工厂：Live Compact。默认关闭或算法加载失败时 algorithm 为 undefined，
        // 这里不注册 spine_recall、不注入任何提示，行为与从前默认关闭时完全一致。
        ...(liveCompactRun.algorithm
          ? buildLiveCompactExtensionFactories(liveCompactRun.algorithm, input.liveCompact, active, input.sessionId, (record) => {
              // 切割事件始终发射并持久化；渲染层按「显示压缩事件」开关决定是否展示。
              queue.push({
                type: 'system',
                subtype: 'spine_cut',
                session_id: input.sessionId,
                spineCutCount: record.spans.length,
                spineSavedTokens: record.savedTokens,
                spineDrain: record.drain,
              } as unknown as SDKMessage)
            }, {
              onStateChange: input.onLiveCompactState,
              onControllerReady: (controller) => {
                active.liveCompactController = controller
              },
            })
          : []),
        // 第六个工厂：provider 响应纯观测，仅向现有 retry UI 补充确定信息。
        createProviderResponseObserverExtension({
          runStartedAt: retryRunStartedAt,
          onObservation: providerResponses.record,
          onObserverError: (error) => console.warn('[Pi SDK] Provider 响应观测失败:', error),
        }),
        // 第七组工厂：会话配了 MCP 工具即启用按需声明（任意模型，tool_search 检索回退）。
        // 先注册 tool_search（inactive），再由激活扩展把它加进 active；
        // 无 MCP 的会话不注册、不 defer，行为与升级前完全一致。
        ...(useToolSearch
          ? [sdk.createToolSearchExtension(), createPiToolSearchActivationExtension()]
          : []),
      ]
      const resourceLoader = new sdk.DefaultResourceLoader({
        cwd,
        agentDir: input.piAgentDir,
        settingsManager,
        ...createPromaManagedResourceLoaderOptions(),
        agentsFilesOverride: createPromaProjectInstructionFilesOverride(input.projectInstructionFiles ?? []),
        additionalSkillPaths: input.additionalSkillPaths ?? [],
        skillsOverride: createPromaSkillsOverride({
          additionalSkillPaths: input.additionalSkillPaths,
          disabledUserSkillSlugs: input.disabledUserSkillSlugs,
          disabledDefaultSkillSlugs: input.disabledDefaultSkillSlugs,
          disabledWorkspaceSkillSlugs: input.disabledWorkspaceSkillSlugs,
        }),
        ...(extensionFactories.length > 0 && { extensionFactories }),
        systemPromptOverride: () => input.sshTarget
          ? appendSshWorkspaceInstruction(input.systemPrompt, input.sshTarget)
          : appendWindowsBaseModeInstruction(input.systemPrompt, input.runtimeEnv),
      })
      await resourceLoader.reload()
      active.resourceLoader = resourceLoader

      const skillDiagnostics = resourceLoader.getSkills().diagnostics
      for (const diagnostic of skillDiagnostics) {
        const level = diagnostic.type === 'error' ? 'error' : 'warn'
        console[level](`[Pi SDK] Skill 加载诊断: ${diagnostic.path ?? '(unknown)'} ${diagnostic.message}`)
      }

      const { session } = await sdk.createAgentSession({
        cwd,
        agentDir: input.piAgentDir,
        modelRuntime,
        settingsManager,
        resourceLoader,
        sessionManager,
        model,
        // 会话层必须有一个具体档位，缺档位时建模为 off。
        // 单次请求体层不下发 reasoning：openAI/DeepSeek 扩展拿到的仍是 input.thinkingLevel 原值，
        // undefined 就不写 reasoning 字段，由模型服务端默认接管（不冒充档位）。
        thinkingLevel: input.thinkingLevel ?? 'off',
        noTools: 'builtin',
        customTools,
      })
      session.agent.toolExecution = 'sequential'
      // Pi session artifact 可以来自旧版本，不能假设其历史 tool_result 已通过当前校验。
      // transformContext 在每个 provider 请求前执行，能隔离 resume 的坏图片而不篡改原 artifact。
      // 人设示范轮同样在此注入：静态前缀、纯内存变换，不污染会话历史。
      const previousTransformContext = session.agent.transformContext
      const personaPrimerTurns = input.personaPrimerTurns
      session.agent.transformContext = async (messages, signal) => {
        const transformed = await previousTransformContext?.(messages, signal) ?? messages
        const sanitized = sanitizePiMessageImageContent(transformed)
        return injectPersonaPrimerTurns(sanitized, personaPrimerTurns, {
          api: model.api,
          provider: model.provider,
          modelId: model.id,
        })
      }
      // Pi 0.86 的 transcript-aware before_agent_start extension 会在下一轮注入动态项目指令。
      if (piAi && input.codexFastMode && input.provider === 'openai-codex' && isCodexFastModeSupportedModel(input.model)) {
        // Pi 的通用 streamSimple 会丢弃 provider 专属 serviceTier；这里直接走
        // provider stream，确保 request body 与 usage.cost 都使用 priority tier。
        session.agent.streamFunction = async (requestModel, context, options) => {
          const authResult = await modelRuntime.getAuth(requestModel)
          if (!authResult?.auth.apiKey) throw new Error('无法获取 ChatGPT (Codex) OAuth access token')
          const auth = authResult.auth

          const env = authResult.env || options?.env ? { ...(authResult.env ?? {}), ...(options?.env ?? {}) } : undefined
          const retrySettings = settingsManager.getProviderRetrySettings()
          const configuredTimeoutMs = settingsManager.getHttpIdleTimeoutMs()
          const timeoutMs = options?.timeoutMs ?? retrySettings.timeoutMs ?? (configuredTimeoutMs === 0 ? 2_147_483_647 : configuredTimeoutMs)
          const websocketConnectTimeoutMs = options?.websocketConnectTimeoutMs ?? settingsManager.getWebSocketConnectTimeoutMs()

          return piAi.stream(requestModel, context, withCodexFastModeServiceTier({
            ...options,
            apiKey: auth.apiKey,
            env,
            timeoutMs,
            websocketConnectTimeoutMs,
            maxRetries: options?.maxRetries ?? retrySettings.maxRetries,
            maxRetryDelayMs: options?.maxRetryDelayMs ?? retrySettings.maxRetryDelayMs,
            headers: { ...auth.headers, ...options?.headers },
          }))
        }
      }
      // 代理作用域必须只覆盖模型 provider stream：在整个 session.prompt() 链上设
      // AsyncLocalStorage 会把 MCP/产品工具等同一 Agent loop 中的 fetch 也错误地送进 Codex 代理。
      const providerStreamFn = session.agent.streamFunction
      session.agent.streamFunction = (requestModel, context, options) => runWithPiRequestProxy(
        requestProxyDispatcher,
        () => providerStreamFn(requestModel, context, options),
      )
      installRuntimeGuardHooks(session, runtimeGuard)
      installCurrentSessionCompactionHooks(session)
      active.session = session
      resolveActiveReady(active, session)

      if (active.abortRequested) {
        await session.abort().catch(() => {})
        throw createAbortError()
      }

      input.onSessionId?.(session.sessionId, session.sessionFile)
      input.onModelResolved?.(session.model?.id ?? input.model ?? 'default')
      input.onContextWindow?.(model.contextWindow ?? DEFAULT_CONTEXT_WINDOW)

      queue.push({
        type: 'system',
        subtype: 'init',
        session_id: session.sessionId,
        model: session.model?.id ?? input.model,
      } as unknown as SDKMessage)

      const assistantUuidTracker = createPiAssistantUuidTracker()
      // Pi 会在 native retry 前先发出 error assistant，再以 agent_end.willRetry 标记。
      // 延迟向 orchestrator 透传该 error，避免它先触发外层重试而重放整个 prompt。
      const retryTerminalGate = createPiRetryTerminalGate<{
        assistantMessage: AssistantMessage
        sdkMessage: SDKMessage
        assistantUuid: string
      }>()
      let pendingNativeOverflowRecovery = false
      // message_end 发生在 Pi 落盘前；保留对象身份，待 prompt 完成后从
      // SessionManager entries 精确取得 Pi entry ID，绝不按文本猜测。
      const finalAssistantUuids = new Map<AssistantMessage, string>()

      const persistPiEntryBindings = (): void => {
        const bindings: Record<string, string> = {}
        for (const entry of sessionManager.getEntries()) {
          if (entry.type !== 'message' || entry.message.role !== 'assistant') continue
          const uuid = finalAssistantUuids.get(entry.message as AssistantMessage)
          if (uuid) bindings[uuid] = entry.id
        }
        if (Object.keys(bindings).length > 0) input.onPiEntryBindings?.(bindings)
      }

      const assistantUuidFor = (): string => assistantUuidTracker.get()
      const resetAssistantStream = (): void => {
        assistantUuidTracker.reset()
      }

      const emitTerminalRetryError = (terminalRetryError: {
        assistantMessage: AssistantMessage
        sdkMessage: SDKMessage
        assistantUuid: string
      }): void => {
        finalAssistantUuids.set(terminalRetryError.assistantMessage, terminalRetryError.assistantUuid)
        runtimeGuard.recordMessage(terminalRetryError.assistantMessage)
        queue.push(terminalRetryError.sdkMessage)
        resetAssistantStream()
      }

      unsubscribe = session.subscribe((event: AgentSessionEvent) => {
        try {
          switch (event.type) {
            case 'agent_start':
              // 每个新 agent loop 都从空观测开始，避免上一段的 429 被贴到后续无关错误。
              providerResponses.reset()
              break
            case 'message_start': {
              const prompt = getPiUserMessageText(event.message)
              if (!prompt) break
              const pending = active.pendingSkillActivations.consume(prompt)
              if (pending) active.onSkillActivated?.(pending.activations, pending.userMessageUuid)
              break
            }
            case 'message_update': {
              if (!isAssistantPiMessage(event.message)) break
              const assistantUuid = assistantUuidFor()
              const delta = serializePiAssistantDelta(event.assistantMessageEvent)
              if (delta) {
                queue.push({
                  type: 'assistant_delta',
                  uuid: assistantUuid,
                  delta,
                  session_id: session.sessionId,
                  ...(input.model && { _channelModelId: input.model }),
                } as unknown as SDKMessage)
              }
              break
            }
            case 'message_end': {
              if (active.interrupting && isAbortedAssistantMessage(event.message)) {
                const converted = convertPiMessage(event.message, session.sessionId, input.model, {
                  uuid: assistantUuidFor(),
                })
                if (converted?.type === 'assistant') queue.push(converted)
                resetAssistantStream()
                break
              }
              const isAssistant = isAssistantPiMessage(event.message)
              const assistantUuid = isAssistant ? assistantUuidFor() : undefined
              const converted = convertPiMessage(event.message, session.sessionId, input.model, {
                ...(assistantUuid && { uuid: assistantUuid }),
              })
              const shouldDeferNativeOverflow = isAssistant
                && shouldTreatCurrentTurnResultAsOverflow(event.message as AssistantMessage, model.contextWindow, isContextOverflow)
              const shouldDeferAssistantTerminal = isAssistant && (
                (event.message as AssistantMessage).stopReason === 'error' || shouldDeferNativeOverflow
              )
              if (shouldDeferAssistantTerminal && converted?.type === 'assistant' && assistantUuid) {
                // Native retry 会丢弃该失败 assistant；不应消耗 Proma 的 turn/budget 配额。
                // 关键：此处不能重置 UUID。retry 后的新 partial/final 必须原地替换此前
                // 已经展示的 partial，避免用户同时看到断流残片和恢复后的完整回答。
                retryTerminalGate.defer({
                  assistantMessage: event.message as AssistantMessage,
                  sdkMessage: converted,
                  assistantUuid,
                })
              } else {
                runtimeGuard.recordMessage(event.message)
                if (converted && (converted.type !== 'user' || hasToolResult(converted))) queue.push(converted)
                if (isAssistant && assistantUuid) {
                  finalAssistantUuids.set(event.message as AssistantMessage, assistantUuid)
                  resetAssistantStream()
                }
              }
              break
            }
            case 'agent_end':
              completedAgentTurnPendingCompaction = false
              if (active.abortRequested || (active.interrupting && active.pendingInterruptPrompts.length > 0)) {
                // 用户停止或插入新 prompt 时，当前 loop 的错误与 result 都不得泄漏到下一轮。
                retryTerminalGate.settle(true)
                pendingNativeOverflowRecovery = false
                pendingTerminalResult = undefined
                resetAssistantStream()
                break
              }
              const deferredRetryError = retryTerminalGate.peek()
              const waitsForNativeOverflowRecovery = shouldDeferPiOverflowTerminalError(
                deferredRetryError?.assistantMessage,
                model.contextWindow,
                event.willRetry,
                active.abortRequested,
                isContextOverflow,
              )
              // Pi 在 agent_end 后才会检测 overflow 并压缩。此时若先将错误交给
              // orchestrator，会触发外层恢复或清理，打断同 transcript 的 continue。
              const terminalRetryError = waitsForNativeOverflowRecovery
                ? undefined
                : retryTerminalGate.settle(event.willRetry)
              if (waitsForNativeOverflowRecovery) pendingNativeOverflowRecovery = true
              if (event.willRetry) {
                // native retry 会在同一 session 中调用 continue()，不要向上游发送终态，
                // 并保留当前 UUID，供恢复后的输出替换此前 partial。
                break
              }
              if (terminalRetryError) {
                emitTerminalRetryError(terminalRetryError)
              }
              // Pi can start auto-compaction after agent_end but before session.prompt()
              // resolves. Defer the terminal result until then, otherwise the orchestrator's
              // result-drain timeout may dispose the session and abort compaction.
              const terminalResult = convertResultMessage(
                event.messages,
                session.sessionId,
                runtimeGuard.getResultOverride(event.messages),
              )
              pendingTerminalResult = terminalResult
              completedAgentTurnPendingCompaction = shouldMarkCompactionAfterCompletedTurn(
                terminalResult,
                compactContextRequested,
              )
              break
            case 'auto_retry_start': {
              const providerResponse = providerResponses.consume()
              for (const retry of mapPiNativeRetryEvent(event, { runStartedAt: retryRunStartedAt, maxAttempts: PI_NATIVE_MAX_RETRIES })) {
                input.onRetry?.(withProviderResponseObservation(retry, providerResponse))
              }
              break
            }
            case 'auto_retry_end':
              providerResponses.reset()
              for (const retry of mapPiNativeRetryEvent(event, { runStartedAt: retryRunStartedAt, maxAttempts: PI_NATIVE_MAX_RETRIES })) input.onRetry?.(retry)
              break
            case 'tool_execution_update':
              // 嵌套调用（ctx.executeTool）的进度事件带 parentToolCallId，前端没有对应
              // tool_use 块，透传只会产生找不到归属的噪声，这里直接丢弃。
              if ('parentToolCallId' in event && event.parentToolCallId) break
              queue.push({
                type: 'tool_progress',
                session_id: session.sessionId,
                tool_use_id: event.toolCallId,
                tool_name: displayToolName(event.toolName, event.args as Record<string, unknown> | undefined),
                parent_tool_use_id: null,
                // 工具执行中的累计输出快照，供前端运行中展开面板实时展示
                partial_output: extractPiToolPartialOutput(event.partialResult),
              } as unknown as SDKMessage)
              break
            case 'compaction_start': {
              const afterCompletedTurn = completedAgentTurnPendingCompaction
              completedAgentTurnPendingCompaction = false
              // 压缩开始（手动 /compact 或自动阈值/溢出触发）：发前端已识别的 compacting system 消息，
              // 展示「正在压缩上下文...」分隔符。此前迁移遗漏了该事件，导致自动压缩与手动压缩都无 UI。
              // 只有成功完成主 turn 后才进入可验收完成态；运行中压缩仍保持 running。
              queue.push({
                type: 'system',
                subtype: 'compacting',
                session_id: session.sessionId,
                afterCompletedTurn,
              } as unknown as SDKMessage)
              break
            }
            case 'compaction_end':
              if (pendingNativeOverflowRecovery && event.reason === 'overflow') {
                pendingNativeOverflowRecovery = false
                const recovered = !event.aborted && event.result !== undefined && event.willRetry
                const terminalRetryError = retryTerminalGate.settle(
                  recovered || active.abortRequested || active.interrupting,
                )
                if (terminalRetryError) emitTerminalRetryError(terminalRetryError)
              }
              // 所有压缩结果都必须有可识别的终态，确保 renderer 能结束底部进度追踪。
              if (!event.aborted && event.result) {
                queue.push({
                  type: 'system',
                  subtype: 'compact_boundary',
                  session_id: session.sessionId,
                  summary: event.result.summary,
                  // 仅手动压缩展示 Pi 的压缩后预估值，自动压缩保持既有行为。
                  ...(event.reason === 'manual' && event.result.estimatedTokensAfter != null && {
                    compactionEstimatedTokensAfter: event.result.estimatedTokensAfter,
                  }),
                } as unknown as SDKMessage)
              } else if (event.aborted) {
                queue.push({
                  type: 'system',
                  subtype: 'status',
                  session_id: session.sessionId,
                  compact_result: 'failed',
                  compact_error: '上下文压缩已取消。',
                } as unknown as SDKMessage)
              } else if (event.errorMessage && !isCompactionNoopError(event.errorMessage)) {
                queue.push({
                  type: 'system',
                  subtype: 'status',
                  session_id: session.sessionId,
                  compact_result: 'failed',
                  compact_error: event.errorMessage,
                } as unknown as SDKMessage)
              }
              break
            case 'agent_settled':
              // 防御上游缺少 compaction_end 的异常事件序列，不能无限吞掉已 deferred 的错误。
              if (pendingNativeOverflowRecovery) {
                pendingNativeOverflowRecovery = false
                const terminalRetryError = retryTerminalGate.settle(active.abortRequested || active.interrupting)
                if (terminalRetryError) emitTerminalRetryError(terminalRetryError)
              }
              break
          }
        } catch (error) {
          queue.fail(error)
        }
      })

      if (input.compactRequest) {
        // 手动压缩：走 pi 原生 session.compact()，而非把 /compact 当普通 prompt 发给模型。
        // compaction_start/end 事件已在上面的 subscribe 中转成 compacting/compact_boundary system 消息；
        // compact() 不发 agent_end，故这里补一个合成 result 消息收束本轮（供 orchestrator 结束消费循环）。
        session.compact()
          .then(() => {
            queue.push({
              type: 'result',
              subtype: 'success',
              usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
              terminal_reason: 'completed',
              isSyntheticCompactionResult: true,
              session_id: session.sessionId,
            } as unknown as SDKMessage)
            queue.close()
          })
          .catch((error) => {
            // 「会话太小无需压缩」/「已压缩」是良性情况，不是执行错误：
            // pi 会抛 "Nothing to compact (session too small)" / "Already compacted"。
            // 这里不 fail 队列（否则前端弹通用「执行错误」），改为正常收尾并给出友好提示。
            if (isCompactionNoopError(error)) {
              queue.push(createCompactionNoopMessage(session.sessionId, error))
              queue.push({
                type: 'result',
                subtype: 'success',
                usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
                terminal_reason: 'completed',
                isSyntheticCompactionResult: true,
                session_id: session.sessionId,
              } as unknown as SDKMessage)
              queue.close()
            } else {
              queue.fail(error)
            }
          })
          .finally(cleanupActiveSession)
      } else {
        const runPromptChain = async (): Promise<void> => {
          let nextPrompt: {
            content: string
            skipSkillExpansion: boolean
            skillMentions?: string[]
            userMessageUuid?: string
          } | undefined = {
            content: appendOutputFormatInstruction(input.prompt, input.outputFormat),
            skipSkillExpansion: false,
            skillMentions: input.skillMentions,
            userMessageUuid: input.initialUserMessageUuid,
          }
          let nextInterrupt: PendingInterruptPrompt | undefined
          while (nextPrompt !== undefined) {
            const currentInterrupt = nextInterrupt
            nextInterrupt = undefined
            if (runtimeGuard.shouldStopBeforeNextTurn()) {
              currentInterrupt?.rejectAccepted(createAbortError())
              rejectPendingInterruptPrompts(active, createAbortError())
              return
            }
            const promptInput = nextPrompt
            let preparedPrompt: PreparedPromptWithSkills
            try {
              preparedPrompt = promptInput.skipSkillExpansion
                ? { content: promptInput.content, activations: [] }
                : await preparePromptWithPromaSkills(
                  resourceLoader,
                  promptInput.content,
                  promptInput.skillMentions,
                  input.skillWorkspaceSlug,
                )
            } catch (error) {
              currentInterrupt?.rejectAccepted(error)
              throw error
            }
            const prompt = preparedPrompt.content
            const skillActivationId = registerPromptSkillActivations(
              active,
              prompt,
              promptInput.userMessageUuid,
              preparedPrompt.activations,
            )
            nextPrompt = undefined
            try {
              if (active.abortRequested) {
                active.pendingSkillActivations.discard(skillActivationId)
                currentInterrupt?.rejectAccepted(createAbortError())
                rejectPendingInterruptPrompts(active, createAbortError())
                return
              }
              currentInterrupt?.resolveAccepted()
              // P1-B：在发出新请求前检测冷缓存窗口（如 >5 分钟闲置导致 TTL 过期），
              // 若满足压力条件则先无缓存惩罚地批量瘦身，再发请求重建轻前缀缓存。
              await active.liveCompactController?.runColdCachePreCompaction(session as never)
              // 若在技能展开或冷缓存瘦身期间收到了抢占式 steering/interrupt 指令，
              // 跳过本轮旧 prompt，并把挂起的抢占指令装入下一轮输入，
              // 由 while 循环立即消费（不能只置 interrupting 就 continue，
              // 此时 nextPrompt 已为空，循环会直接退出并丢单）。
              if (active.pendingInterruptPrompts.length > 0 && !currentInterrupt) {
                active.pendingSkillActivations.discard(skillActivationId)
                active.interrupting = true
                const preemptingInterrupt = active.pendingInterruptPrompts.shift()
                if (preemptingInterrupt) {
                  nextInterrupt = preemptingInterrupt
                  nextPrompt = { content: preemptingInterrupt.content, skipSkillExpansion: true }
                }
                continue
              }
              await session.prompt(prompt, { source: 'rpc' })
              persistPiEntryBindings()
              if (compactContextRequested) {
                try {
                  await compactCurrentSessionAfterTurn(session, (message) => queue.push(message))
                } catch (error) {
                  // 用户在压缩期间停止时，Pi 会取消 summarization；这是正常中止而不是运行错误。
                  if (active.abortRequested) return
                  throw error
                }
                compactContextRequested = false
                const continuation = planPiCompactionContinuation({
                  continuationCount: automaticCompactionContinuations,
                  abortRequested: active.abortRequested,
                  runtimeLimitReached: runtimeGuard.shouldStopBeforeNextTurn(),
                })
                if (continuation.shouldContinue) {
                  automaticCompactionContinuations += 1
                  pendingCompactionContinuation = appendOutputFormatInstruction(continuation.prompt, input.outputFormat)
                  // 当前终态仅表示为执行压缩而结束的内部 loop，不应让上层把原任务视为完成。
                  pendingTerminalResult = undefined
                } else if (continuation.reason === 'continuation_limit') {
                  pendingTerminalResult = createCompactionContinuationLimitResult(session.sessionId)
                }
              }
              if (active.abortRequested || active.interrupting) {
                // Cancellation can arrive while Pi is compacting, after its first agent_end.
                // Do not render that stale terminal result before the next interrupt prompt starts.
                retryTerminalGate.settle(true)
                pendingNativeOverflowRecovery = false
                pendingTerminalResult = undefined
              } else if (pendingTerminalResult) {
                queue.push(pendingTerminalResult)
                pendingTerminalResult = undefined
              }
            } finally {
              if (active.interrupting) {
                session.agent.state.messages = dropTrailingAbortedAssistant(session.agent.state.messages)
              }
              active.interrupting = false
            }
            if (active.abortRequested) {
              rejectPendingInterruptPrompts(active, createAbortError())
              return
            }
            if (runtimeGuard.shouldStopBeforeNextTurn()) {
              rejectPendingInterruptPrompts(active, createAbortError())
              return
            }
            const pendingInterrupt = active.pendingInterruptPrompts.shift()
            nextInterrupt = pendingInterrupt
            if (pendingInterrupt) {
              nextPrompt = { content: pendingInterrupt.content, skipSkillExpansion: true }
            } else if (pendingCompactionContinuation) {
              nextPrompt = { content: pendingCompactionContinuation, skipSkillExpansion: true }
              pendingCompactionContinuation = undefined
            }
          }
        }

        runPromptChain()
          .then(() => queue.close())
          .catch((error) => queue.fail(error))
          .finally(cleanupActiveSession)
      }
    } catch (error) {
      rejectActiveReady(active, error)
      queue.fail(error)
    }

    try {
      while (true) {
        const next = await queue.next()
        if (next.done) break
        yield next.value
      }
    } finally {
      cleanupActiveSession()
    }
  }

  abort(sessionId: string): void {
    const active = this.activeSessions.get(sessionId)
    if (!active) return
    active.abortRequested = true
    rejectPendingInterruptPrompts(active, createAbortError())
    if (!active.session) rejectActiveReady(active, createAbortError())
    active.session?.abortCompaction()
    active.session?.abort().catch(() => {})
  }

  async sendQueuedMessage(
    sessionId: string,
    message: SDKUserMessageInput,
    options?: SendQueuedMessageOptions,
  ): Promise<void> {
    const active = this.activeSessions.get(sessionId)
    if (!active) throw new Error('当前会话没有正在运行的 Agent')
    const session = await waitForActiveSession(active)
    if (active.abortRequested) throw createAbortError()
    if (active.runtimeGuard?.shouldStopBeforeNextTurn()) {
      session.agent.clearAllQueues()
      const stopOverride = active.runtimeGuard.getLimitResultOverride()
      throw new Error(stopOverride?.errors[0] ?? 'Agent 已达到运行限制，无法继续追加消息')
    }
    const preparedPrompt = active.resourceLoader
      ? await preparePromptWithPromaSkills(
        active.resourceLoader,
        message.message.content,
        options?.skillMentions,
        active.skillWorkspaceSlug,
      )
      : { content: message.message.content, activations: [] }
    const content = preparedPrompt.content
    const skillActivationId = registerPromptSkillActivations(
      active,
      content,
      message.uuid,
      preparedPrompt.activations,
    )
    if (active.runtimeGuard?.shouldStopBeforeNextTurn()) {
      active.pendingSkillActivations.discard(skillActivationId)
      session.agent.clearAllQueues()
      const stopOverride = active.runtimeGuard.getLimitResultOverride()
      throw new Error(stopOverride?.errors[0] ?? 'Agent 已达到运行限制，无法继续追加消息')
    }
    if (options?.interrupt) {
      const accepted = new Promise<void>((resolve, reject) => {
        active.pendingInterruptPrompts.push({
          content,
          skillActivationId,
          resolveAccepted: resolve,
          rejectAccepted: reject,
        })
      })
      accepted.catch(() => {})
      // 无论当前处于流式输出、工具执行还是压缩中，只要未空闲就立即触发 abort，
      // 确保 steering/interrupt 指令马上生效，而不是等待整轮结束。
      active.interrupting = true
      if (session.isStreaming || session.isCompacting) {
        // Pi 没有单独的 interrupt()；公开取消 API 是 abort()（同时中止流、工具与压缩）。
        // 这里把 abort 产生的内部 aborted 终态压住，再由 query 的 prompt chain 立即发送新消息。
        active.interruptAbortPromise ??= session.abort()
          .finally(() => {
            active.interruptAbortPromise = undefined
          })
        await active.interruptAbortPromise
      }
      await accepted
      options.onAccepted?.()
      return
    }
    try {
      if (message.priority === 'now') {
        await session.steer(content)
      } else {
        await session.followUp(content)
      }
    } catch (error) {
      active.pendingSkillActivations.discard(skillActivationId)
      throw error
    }
    options?.onAccepted?.()
  }

  async cancelQueuedMessage(_sessionId: string, _messageUuid: string): Promise<void> {
    // Pi 的公开 SDK 当前只暴露 clearQueue，不支持按消息 UUID 删除。
  }

  async setPermissionMode(_sessionId: string, _mode: string): Promise<void> {
    // Proma 权限由工具包装层实时读取 sessionPermissionModes，自身无需同步给 Pi。
  }

  async setLiveCompactEnabled(sessionId: string, enabled: boolean): Promise<void> {
    // 只改与 extension 共享的引用：工厂每轮 turn_end 现读 isEnabled，
    // 因此中途关闭在本轮剩余决策点即停手，不需要重建会话。
    // 若本轮查询起点开关为关（没有加载工厂），这里自然无消费者，
    // 下一轮 query 会按最新 meta/全局设置重新解析并决定是否加载工厂。
    const active = this.activeSessions.get(sessionId)
    if (!active?.liveCompact) return
    active.liveCompact.enabled = enabled
    active.updateNativeCompactionReserve?.(enabled)
    console.log(`[Live Compact] 会话开关已刷新: sessionId=${sessionId}, enabled=${enabled}`)
  }

  dispose(): void {
    for (const active of this.activeSessions.values()) {
      if (!active.disposed) {
        active.disposed = true
        rejectPendingInterruptPrompts(active, createAbortError())
        active.pendingSkillActivations.clear()
        active.session?.dispose()
      }
      rejectActiveReady(active, createAbortError())
    }
    this.activeSessions.clear()
  }
}
