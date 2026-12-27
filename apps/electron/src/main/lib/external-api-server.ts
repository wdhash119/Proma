/**
 * ExternalApiServer — Proma 主进程本地 HTTP/SSE 控制面（Phase 1）
 *
 * 为每个 Proma 会话提供独立 Scoped Token 保护的外部调用入口：
 * - GET  /health
 * - GET  /v1/models                         (OpenAI 兼容，列出当前 Token 绑定的会话模型)
 * - POST /v1/chat/completions               (OpenAI 兼容，支持 stream: true/false)
 * - GET  /v1/sessions/:sessionId            (读取会话元信息与忙碌状态)
 * - GET  /v1/sessions/:sessionId/messages   (读取会话最近消息摘要)
 * - POST /v1/sessions/:sessionId/runs       (发起一轮对话，支持 sync 与 SSE)
 * - POST /v1/sessions/:sessionId/stop       (中止当前正在运行的会话)
 *
 * 直接复用主进程 `runAgentHeadless` 与 `agentEventBus`，桌面端打开同一会话时
 * 自动实时同步看到外部 Agent 发来的消息与回复过程。
 */

import { createHmac, randomUUID } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { isIP } from 'node:net'
import { dirname, join } from 'node:path'
import { writeJsonFileAtomic } from './safe-file'
import type {
  AgentDelegationPolicy,
  AgentExecutionMode,
  AgentSendInput,
  AgentSessionMeta,
  AgentStreamPayload,
  ExternalApiServerConfig,
  ExternalApiServerStatus,
  MemoryCandidateRecord,
  MemoryDocumentPayload,
  MemoryFactOperationPayload,
  MemorySearchResultItem,
  MemoryUpdateTargetResult,
  PromaPermissionMode,
  SDKMessage,
  SDKSystemMessage,
  SessionApiTokenRecord,
  StewardRelayDto,
  StewardRelayHealth,
  StewardRelayListFilter,
  StewardRelayStatus,
  StewardWorkerMessageEvent,
  UpdateExternalApiConfigInput,
  WeChatBridgeState,
} from '@proma/shared'
import { normalizeDelegationPolicy, resolveAgentExecutionMode } from '@proma/shared'
import { getConfigDir } from './config-paths'
import { getAgentWorkspace } from './agent-workspace-manager'
import {
  buildInjectedMemorySnapshot,
  listMemoryOverview,
  MemoryError,
  readMemoryDocument,
  searchAllMemory,
  updateMemory,
  type InjectedMemorySnapshot,
  type InjectedMemoryTier,
} from './memory-service'
import { searchMemoryHybrid } from './memory-index-service'
import { proposeMemoryCandidate } from './memory-candidate-service'
import { withMemoryWriteLock } from './project-memory-scaffold'
import { agentEventBus, isAgentSessionBusy, runAgentHeadless, stopAgent } from './agent-service'
import {
  createAgentSession,
  getAgentSessionMeta,
  getAgentSessionSDKMessages,
  listAgentSessions,
  updateAgentSessionMeta,
} from './agent-session-manager'
import {
  getStewardConfig,
  isStewardWorkspaceId,
  listStewardProjectDirectorySync,
} from './steward-service'
import {
  cancelStewardRelay,
  listStewardRelayDtos,
  toStewardRelayDto,
} from './steward-relay-service'
import {
  onStewardRelaySettled,
  onStewardWorkerMessage,
} from './steward-events'
import { extractFinalAssistantText, isPartialSDKMessage } from './bridge-agent-message-utils'
import { getSettings } from './settings-service'
import { getEnabledModels, listSwitchableChannels } from './bridge-model-utils'
import { wechatBridge } from './wechat-bridge'
import {
  getExternalApiConfig,
  hasAnyExternalApiTokens,
  normalizeExternalApiHost,
  updateExternalApiConfig,
  verifySessionApiToken,
  type VerifyTokenResult,
} from './external-api-token-store'

const MAX_BODY_BYTES = 4 * 1024 * 1024 // 4 MiB
const DEFAULT_RUN_TIMEOUT_MS = 10 * 60 * 1000 // 10 min
const MAX_RUN_TIMEOUT_MS = 30 * 60 * 1000 // 30 min
const MAX_PORT_PROBE_ATTEMPTS = 20
const MAX_TRACKED_RUNS = 200
const MAX_INFLIGHT_RUNS_TOTAL = 100
const MAX_INFLIGHT_RUNS_PER_SESSION = 20
const MAX_WEBHOOK_REDIRECTS = 3
const MAX_WECHAT_NOTIFY_TEXT_CHARS = 2000

/** 智能会话对外能力画像（脱敏；不含 IM 凭证、Token 与原始消息）。 */
export interface StewardSessionCapability {
  role: 'cross_project_router'
  enabled: boolean
  scope: 'all' | 'selected'
  selfExecutionMode: 'standard'
  dispatchedExecutionMode: AgentExecutionMode
  dispatchedDelegationPolicy?: AgentDelegationPolicy
  managedProjects: Array<{ id: string; name: string; runningSessionCount: number }>
  runningRelaysCount: number
  capabilities: string[]
  usageGuide: string
}

/** 会话所属工作区类型与智能会话能力；普通项目会话仅返回 workspaceKind。 */
export interface SessionCapabilityInfo {
  workspaceKind: 'project' | 'steward'
  steward?: StewardSessionCapability
}

/** 智能会话运行中派发任务在外部 API 响应中的脱敏摘要。 */
export interface PendingStewardRelaySummary {
  relayId: string
  assignmentId: string
  workspaceId: string
  sessionId: string
  sessionTitle: string
  status: StewardRelayStatus
  executionMode?: AgentExecutionMode
  modelId?: string
  createdAt: number
  updatedAt: number
  elapsedMs?: number
  health?: StewardRelayHealth
  note?: string
}

/** 外部 API 对智能会话能力的依赖注入形状；测试可整体替换。 */
export interface ExternalApiStewardDeps {
  getSessionCapability: (sessionId: string, meta: AgentSessionMeta) => SessionCapabilityInfo
  listRelays: (originSessionId: string, filter?: StewardRelayListFilter) => StewardRelayDto[]
  cancelRelay: (
    originSessionId: string,
    relayId: string,
    reason?: string,
  ) => { relay: StewardRelayDto; alreadySettled: boolean }
  updateDispatchedExecutionMode: (
    originSessionId: string,
    policy: AgentDelegationPolicy | undefined,
  ) => { dispatchedExecutionMode: AgentExecutionMode; dispatchedDelegationPolicy?: AgentDelegationPolicy }
  onWorkerMessage?: (handler: (event: StewardWorkerMessageEvent) => void) => () => void
  onRelaySettled?: (handler: (relay: StewardRelayDto) => void) => () => void
}

export interface ExternalApiServerDeps {
  getConfigDir: () => string
  getConfig: () => ExternalApiServerConfig
  verifyToken: (rawToken: string, expectedSessionId?: string) => VerifyTokenResult | null
  listSessions: () => AgentSessionMeta[]
  createSession: (input: {
    title?: string
    channelId?: string
    workspaceId?: string
    modelId?: string
  }) => AgentSessionMeta
  deleteSession: (sessionId: string) => Promise<void> | void
  getSessionMeta: (sessionId: string) => AgentSessionMeta | undefined
  getSessionMessages: (sessionId: string) => SDKMessage[]
  isSessionBusy: (sessionId: string) => boolean
  stopSession: (sessionId: string) => void
  resolveModelTarget: (meta: AgentSessionMeta) => { channelId: string; modelId?: string } | null
  subscribeEvents: (handler: (sessionId: string, payload: AgentStreamPayload) => void) => () => void
  runHeadless: (
    input: AgentSendInput,
    callbacks: {
      onError: (error: string) => void
      onComplete: (messages?: unknown, opts?: {
        stoppedByUser?: boolean
        resultSubtype?: string
        resultErrors?: string[]
        backgroundTasksPending?: boolean
      }) => void
      onTitleUpdated: (title: string) => void
      source: 'api'
    },
  ) => Promise<void>
  dispatchWebhook?: (url: string, payload: Record<string, unknown>, secret?: string) => Promise<void>
  wechat: {
    getStatus: () => WeChatBridgeState
    listBindings: () => Array<{
      chatId: string
      sessionId: string
      workspaceId: string
      channelId: string
      modelId?: string
      hasContextToken: boolean
    }>
    start: () => Promise<void>
    stop: () => void
    bindChatToSession: (chatId: string, sessionId: string) => {
      chatId: string
      sessionId: string
      workspaceId: string
    }
    sendText: (params: {
      chatId?: string
      sessionId?: string
      text: string
      contextToken?: string
    }) => Promise<{ chatId: string; sessionId?: string }>
  }
  memory: {
    listWorkspaces: () => Array<{
      slug: string
      name: string
      projectRootPath?: string
      themeCount: number
      totalChars: number
      updatedAt?: number
    }>
    getWorkspaceById: (workspaceId: string) => { id: string; slug: string; name: string } | undefined
    buildContext: (workspaceSlug: string | undefined, tier: Exclude<InjectedMemoryTier, 'none'>) => InjectedMemorySnapshot
    searchWorkspace: (query: string, workspaceSlug: string | undefined, limit: number) => MemorySearchResultItem[]
    searchAll: (query: string, limit: number) => MemorySearchResultItem[]
    inspect: (target: string, workspaceSlug?: string) => MemoryDocumentPayload
    propose: (input: {
      workspaceSlug: string
      parentSessionId: string
      childSessionId: string
      target?: string
      rule: string
      evidence: string
      pitfall?: string
    }) => MemoryCandidateRecord
    update: (
      input: {
        target: string
        revision: string
        summary: string
        operations: MemoryFactOperationPayload[]
      },
      workspaceSlug?: string,
    ) => Promise<MemoryUpdateTargetResult>
  }
  /** 智能会话能力依赖；未注入时优雅降级为普通项目会话。 */
  steward?: ExternalApiStewardDeps
}

interface RunExecutionResult {
  runId: string
  sessionId: string
  status: 'completed' | 'failed' | 'timeout'
  text: string
  error?: string
  durationMs: number
  /** 本轮结束时仍处于 running 的智能会话派发摘要；存在时才附带。 */
  pendingRelays?: PendingStewardRelaySummary[]
}

interface ExternalRunHooks {
  runId?: string
  signal?: AbortSignal
  onStarted?: (runId: string) => void
  onTextDelta?: (runId: string, delta: string) => void
  onThinkingDelta?: (runId: string, delta: string) => void
  onToolStart?: (runId: string, id: string, name: string) => void
  onToolEnd?: (runId: string, id: string, name: string) => void
}

interface TrackedRunRecord {
  runId: string
  sessionId: string
  status: 'queued' | 'running' | 'completed' | 'failed' | 'timeout'
  createdAt: number
  startedAt?: number
  finishedAt?: number
  durationMs?: number
  text?: string
  error?: string
  webhookUrl?: string
  webhookDelivered?: boolean
  wechatNotified?: boolean
  wechatError?: string
  /** 本轮结束时仍处于 running 的智能会话派发摘要。 */
  pendingRelays?: PendingStewardRelaySummary[]
}

/** 判断 IP 是否属于回环/私网/链路本地/保留/组播等禁止作为 Webhook 目标的地址段。 */
function isBlockedIpAddress(rawAddress: string): boolean {
  let address = rawAddress.trim().toLowerCase()
  if (address.startsWith('[') && address.endsWith(']')) address = address.slice(1, -1)
  const mapped = address.match(/^::ffff:(.+)$/)
  if (mapped && isIP(mapped[1]!) === 4) address = mapped[1]!
  const family = isIP(address)
  if (family === 4) {
    const parts = address.split('.').map(Number)
    const [a, b, c] = parts
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 100 && b! >= 64 && b! <= 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b! >= 16 && b! <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 192 && b === 0 && c === 0) return true
    if (a === 198 && (b === 18 || b === 19)) return true
    if (a! >= 224) return true
    return false
  }
  if (family === 6) {
    if (address === '::' || address === '::1') return true
    const firstGroup = Number.parseInt(address.split(':')[0] || '0', 16)
    if ((firstGroup & 0xfe00) === 0xfc00) return true
    if ((firstGroup & 0xffc0) === 0xfe80) return true
    if ((firstGroup & 0xff00) === 0xff00) return true
    return false
  }
  return true
}

function isBlockedWebhookHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return !normalized
    || normalized === 'localhost'
    || normalized.endsWith('.localhost')
    || normalized.endsWith('.local')
}

/** 仅允许 https 公网地址，禁止凭据、localhost/local 域名与内网字面量 IP。 */
function parseWebhookUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || !value.trim()) return null
  try {
    const url = new URL(value.trim())
    if (url.protocol !== 'https:') return null
    if (url.username || url.password) return null
    const hostname = url.hostname
    if (isBlockedWebhookHostname(hostname)) return null
    const bareHost = hostname.toLowerCase().replace(/^\[|\]$/g, '')
    if (isIP(bareHost) !== 0 && isBlockedIpAddress(bareHost)) return null
    return url
  } catch {
    return null
  }
}

function isValidWebhookUrl(value: unknown): value is string {
  return parseWebhookUrl(value) !== null
}

/** 解析并逐一校验目标 IP，返回固定连接的地址，防止 DNS rebinding 与私网 SSRF。 */
async function resolveWebhookTarget(url: URL): Promise<{ address: string; family: 4 | 6 }> {
  const hostname = url.hostname
  if (isBlockedWebhookHostname(hostname)) throw new Error('Webhook 目标主机不被允许')
  const bareHost = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const literalFamily = isIP(bareHost)
  if (literalFamily !== 0) {
    if (isBlockedIpAddress(bareHost)) throw new Error('Webhook 目标地址不允许指向内网、回环或保留地址')
    return { address: bareHost, family: literalFamily === 6 ? 6 : 4 }
  }
  const records = await dnsLookup(bareHost, { all: true, verbatim: true })
  if (records.length === 0) throw new Error('Webhook 域名无法解析')
  for (const record of records) {
    if (isBlockedIpAddress(record.address)) {
      throw new Error('Webhook 域名解析到禁止的内网、回环或保留地址')
    }
  }
  const picked = records[0]!
  return { address: picked.address, family: picked.family === 6 ? 6 : 4 }
}

async function postWebhookOnce(
  url: URL,
  body: string,
  headers: Record<string, string>,
): Promise<{ status: number; location?: string }> {
  const { address, family } = await resolveWebhookTarget(url)
  const servername = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return await new Promise((resolve, reject) => {
    const req = httpsRequest({
      protocol: 'https:',
      host: address,
      servername,
      family,
      port: url.port ? Number(url.port) : 443,
      path: `${url.pathname}${url.search}`,
      method: 'POST',
      headers: {
        ...headers,
        Host: url.host,
        'Content-Length': Buffer.byteLength(body),
      },
      timeout: 10_000,
    }, (res) => {
      res.on('error', () => {})
      const status = res.statusCode ?? 0
      const location = typeof res.headers.location === 'string' ? res.headers.location : undefined
      res.destroy()
      resolve({ status, ...(location ? { location } : {}) })
    })
    req.on('timeout', () => req.destroy(new Error('Webhook 请求超时')))
    req.on('error', reject)
    req.end(body)
  })
}

async function defaultDispatchWebhook(
  url: string,
  payload: Record<string, unknown>,
  secret?: string,
): Promise<void> {
  const body = JSON.stringify(payload)
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'Proma-External-API/1.0',
  }
  if (secret) {
    const sig = createHmac('sha256', secret).update(body, 'utf-8').digest('hex')
    headers['X-Proma-Signature'] = `sha256=${sig}`
  }

  let lastErr: unknown
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      let current = parseWebhookUrl(url)
      if (!current) throw new Error('Webhook URL 仅允许 https:// 公网地址')
      let delivered = false
      for (let hop = 0; hop <= MAX_WEBHOOK_REDIRECTS; hop++) {
        const res = await postWebhookOnce(current, body, headers)
        if (res.status >= 200 && res.status < 300) {
          delivered = true
          break
        }
        if (res.status >= 300 && res.status < 400 && res.location) {
          if (hop === MAX_WEBHOOK_REDIRECTS) throw new Error('Webhook 重定向次数过多')
          const next = new URL(res.location, current)
          const validated = parseWebhookUrl(next.toString())
          if (!validated) throw new Error('Webhook 重定向目标不被允许（仅允许 https 公网地址）')
          current = validated
          continue
        }
        throw new Error(`Webhook HTTP ${res.status}`)
      }
      if (delivered) return
    } catch (error) {
      lastErr = error
    }
    if (attempt === 0) {
      await new Promise((r) => setTimeout(r, 1000))
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

function defaultResolveModelTarget(meta: AgentSessionMeta): { channelId: string; modelId?: string } | null {
  if (meta.channelId) {
    return { channelId: meta.channelId, modelId: meta.modelId }
  }
  const settings = getSettings()
  if (settings.agentChannelId) {
    return {
      channelId: settings.agentChannelId,
      modelId: meta.modelId ?? settings.agentModelId,
    }
  }
  const firstChannel = listSwitchableChannels()[0]
  if (!firstChannel) return null
  const firstModel = getEnabledModels(firstChannel)[0]
  return {
    channelId: firstChannel.id,
    modelId: meta.modelId ?? firstModel?.id,
  }
}

const STEWARD_CAPABILITY_TAGS = [
  'cross_project_dispatch',
  'async_bidirectional_steer',
  'group_chat_worker_reply',
  'dispatched_execution_mode_control',
  'project_session_management',
] as const

const STEWARD_USAGE_GUIDE = [
  '智能会话可以跨项目异步派发任务：派发不会立即完成，派出会话的结果会以 role="worker" 的条目直接回复在本会话消息流中。',
  '可用 GET /v1/sessions/:sessionId/steward/relays 查看或过滤运行中任务，POST /v1/sessions/:sessionId/steward/relays/:relayId/cancel 中止任务；',
  '可用 PATCH /v1/sessions/:sessionId/steward/execution-mode 修改派出会话的执行模式（standard / delegation / collaboration / deep_research）。',
].join('')

function defaultGetSessionCapability(sessionId: string, meta: AgentSessionMeta): SessionCapabilityInfo {
  const config = getStewardConfig()
  if (!config.enabled || !isStewardWorkspaceId(meta.workspaceId)) {
    return { workspaceKind: 'project' }
  }
  const dispatchedDelegationPolicy = normalizeDelegationPolicy(meta.delegationPolicy)
  const capability: StewardSessionCapability = {
    role: 'cross_project_router',
    enabled: true,
    scope: config.scope,
    selfExecutionMode: 'standard',
    dispatchedExecutionMode: resolveAgentExecutionMode(dispatchedDelegationPolicy),
    ...(dispatchedDelegationPolicy ? { dispatchedDelegationPolicy } : {}),
    managedProjects: listStewardProjectDirectorySync(100),
    runningRelaysCount: listStewardRelayDtos({ originSessionId: sessionId, status: 'running', limit: 200 }).length,
    capabilities: [...STEWARD_CAPABILITY_TAGS],
    usageGuide: STEWARD_USAGE_GUIDE,
  }
  return { workspaceKind: 'steward', steward: capability }
}

function toPendingStewardRelaySummary(relay: StewardRelayDto): PendingStewardRelaySummary {
  return {
    relayId: relay.relayId,
    assignmentId: relay.assignmentId,
    workspaceId: relay.workspaceId,
    sessionId: relay.sessionId,
    sessionTitle: relay.sessionTitle,
    status: relay.status,
    ...(relay.executionMode ? { executionMode: relay.executionMode } : {}),
    ...(relay.modelId ? { modelId: relay.modelId } : {}),
    createdAt: relay.createdAt,
    updatedAt: relay.updatedAt,
    ...(relay.elapsedMs !== undefined ? { elapsedMs: relay.elapsedMs } : {}),
    ...(relay.health ? { health: relay.health } : {}),
    ...(relay.note ? { note: relay.note } : {}),
  }
}

type StewardPolicyUpdateParseResult =
  | { ok: true; policy: AgentDelegationPolicy | undefined }
  | { ok: false; message: string }

/** 解析 PATCH execution-mode 请求体：支持完整 delegationPolicy 或简写 executionMode。 */
function parseStewardPolicyUpdate(body: Record<string, unknown>): StewardPolicyUpdateParseResult {
  if (Object.prototype.hasOwnProperty.call(body, 'delegationPolicy')) {
    const raw = body.delegationPolicy
    if (raw === null) return { ok: true, policy: undefined }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, message: 'delegationPolicy 必须是对象或 null' }
    }
    const record = raw as Record<string, unknown>
    if (record.executionMode === 'standard') return { ok: true, policy: undefined }
    const normalized = normalizeDelegationPolicy(record)
    if (!normalized) {
      return { ok: false, message: 'delegationPolicy 不合法：请提供合法的 executionMode 与 mode/channelId/modelId' }
    }
    return { ok: true, policy: normalized }
  }

  const executionMode = body.executionMode
  if (executionMode === 'standard') return { ok: true, policy: undefined }
  if (executionMode !== 'delegation' && executionMode !== 'collaboration' && executionMode !== 'deep_research') {
    return { ok: false, message: 'executionMode 必须是 standard / delegation / collaboration / deep_research' }
  }
  if (body.mode !== undefined && body.mode !== 'default' && body.mode !== 'inherit' && body.mode !== 'specified') {
    return { ok: false, message: 'mode 必须是 default / inherit / specified' }
  }
  const normalized = normalizeDelegationPolicy({ ...body, executionMode, mode: body.mode ?? 'default' })
  if (!normalized) {
    return { ok: false, message: '委派策略参数不完整：mode=specified 时必须同时提供 channelId 与 modelId' }
  }
  return { ok: true, policy: normalized }
}

function createDefaultDeps(): ExternalApiServerDeps {
  return {
    getConfigDir,
    getConfig: () => getExternalApiConfig(),
    verifyToken: (rawToken, expectedSessionId) => verifySessionApiToken(rawToken, expectedSessionId),
    listSessions: listAgentSessions,
    createSession: (input) => createAgentSession(input.title, input.channelId, input.workspaceId, input.modelId),
    deleteSession: async (sessionId) => {
      // 动态加载完整删除流程，避免测试环境仅导入本模块时连带加载 Electron UI 服务。
      const { deleteAgentSessionCompletely } = await import('./agent-session-delete')
      await deleteAgentSessionCompletely(sessionId)
    },
    getSessionMeta: getAgentSessionMeta,
    getSessionMessages: getAgentSessionSDKMessages,
    isSessionBusy: isAgentSessionBusy,
    stopSession: stopAgent,
    resolveModelTarget: defaultResolveModelTarget,
    subscribeEvents: (handler) => agentEventBus.on(handler),
    runHeadless: (input, callbacks) => runAgentHeadless(input, callbacks),
    dispatchWebhook: defaultDispatchWebhook,
    steward: {
      getSessionCapability: (sessionId, meta) => defaultGetSessionCapability(sessionId, meta),
      listRelays: (originSessionId, filter) => listStewardRelayDtos({ ...filter, originSessionId }),
      cancelRelay: (originSessionId, relayId, reason) => {
        const { relay, alreadySettled } = cancelStewardRelay(relayId, originSessionId, reason)
        return { relay: toStewardRelayDto(relay), alreadySettled }
      },
      updateDispatchedExecutionMode: (originSessionId, policy) => {
        const normalized = policy ? normalizeDelegationPolicy(policy) : undefined
        const updated = updateAgentSessionMeta(originSessionId, { delegationPolicy: normalized })
        const currentPolicy = normalizeDelegationPolicy(updated.delegationPolicy)
        return {
          dispatchedExecutionMode: resolveAgentExecutionMode(currentPolicy),
          ...(currentPolicy ? { dispatchedDelegationPolicy: currentPolicy } : {}),
        }
      },
      onWorkerMessage: (handler) => onStewardWorkerMessage(handler),
      onRelaySettled: (handler) => onStewardRelaySettled(handler),
    },
    wechat: {
      getStatus: () => wechatBridge.getStatus(),
      listBindings: () => wechatBridge.listBindings(),
      start: () => wechatBridge.start(),
      stop: () => wechatBridge.stop(),
      bindChatToSession: (chatId, sessionId) => wechatBridge.bindChatToSession(chatId, sessionId),
      sendText: (params) => wechatBridge.sendExternalText(params),
    },
    memory: {
      listWorkspaces: () => listMemoryOverview().projects.map((project) => ({
        slug: project.slug,
        name: project.name,
        ...(project.projectRootPath ? { projectRootPath: project.projectRootPath } : {}),
        themeCount: project.themeCount,
        totalChars: project.totalChars,
        ...(project.updatedAt !== undefined ? { updatedAt: project.updatedAt } : {}),
      })),
      getWorkspaceById: (workspaceId) => {
        const ws = getAgentWorkspace(workspaceId)
        return ws ? { id: ws.id, slug: ws.slug, name: ws.name } : undefined
      },
      buildContext: (workspaceSlug, tier) => buildInjectedMemorySnapshot(workspaceSlug, tier),
      searchWorkspace: (query, workspaceSlug, limit) => searchMemoryHybrid(query, workspaceSlug, limit),
      searchAll: (query, limit) => searchAllMemory(query, limit),
      inspect: (target, workspaceSlug) => readMemoryDocument(target, workspaceSlug),
      propose: (input) => proposeMemoryCandidate(input),
      update: async (input, workspaceSlug) => {
        const lockKey = `memory:${workspaceSlug ?? 'global'}:${input.target}`
        return await withMemoryWriteLock(lockKey, () => updateMemory(input, workspaceSlug))
      },
    },
  }
}

function setCorsHeaders(res: ServerResponse): void {
  // 外部 API 面向 CLI/Node/SDK 客户端，不下发 Access-Control-Allow-Origin: *，
  // 避免任意网页在用户浏览器中读取本地 API 响应或触发跨域请求。
  res.setHeader('Cache-Control', 'no-store')
}

function extractRequestHostname(hostHeader: string): string {
  const lower = hostHeader.trim().toLowerCase()
  if (lower.startsWith('[')) {
    const end = lower.indexOf(']')
    return end > 1 ? lower.slice(1, end) : ''
  }
  return lower.split(':')[0] ?? ''
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1'
}

function decodePathSegment(value: string): string | null {
  try {
    return decodeURIComponent(value)
  } catch {
    return null
  }
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  if (res.writableEnded) return
  setCorsHeaders(res)
  const payload = JSON.stringify(body)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

function sendError(res: ServerResponse, statusCode: number, code: string, message: string): void {
  sendJson(res, statusCode, {
    error: {
      code,
      message,
      type: code,
    },
  })
}

const MAX_SSE_BUFFER_BYTES = 4 * 1024 * 1024

/** 写入 SSE 数据；慢客户端缓冲超限时主动断开连接，防止主进程内存被无限占用。 */
function writeSseRaw(res: ServerResponse, chunk: string): boolean {
  if (res.writableEnded || res.destroyed) return false
  if (res.writableLength > MAX_SSE_BUFFER_BYTES) {
    res.destroy()
    return false
  }
  res.write(chunk)
  return true
}

function writeSseEvent(res: ServerResponse, eventName: string, data: unknown): void {
  writeSseRaw(res, `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`)
}

function writeOpenAiSseChunk(res: ServerResponse, chunk: unknown): void {
  writeSseRaw(res, `data: ${JSON.stringify(chunk)}\n\n`)
}

function extractBearerToken(req: IncomingMessage): string | null {
  const auth = req.headers.authorization
  if (typeof auth === 'string') {
    const match = auth.match(/^Bearer\s+(.+)$/i)
    if (match?.[1]) return match[1].trim()
  }
  const apiKey = req.headers['x-api-key']
  if (typeof apiKey === 'string' && apiKey.trim()) {
    return apiKey.trim()
  }
  return null
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let totalBytes = 0

    let tooLarge = false
    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return
      totalBytes += chunk.length
      if (totalBytes > MAX_BODY_BYTES) {
        tooLarge = true
        chunks.length = 0
        // 不立即销毁连接：继续丢弃读取以便调用方能收到 413 响应，同时不再缓存字节。
        reject(new Error('BODY_TOO_LARGE'))
        return
      }
      chunks.push(chunk)
    })

    req.on('end', () => {
      if (tooLarge) return
      if (chunks.length === 0) {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('INVALID_JSON_OBJECT'))
          return
        }
        resolve(parsed as Record<string, unknown>)
      } catch {
        reject(new Error('INVALID_JSON'))
      }
    })

    req.on('error', (error) => reject(error))
  })
}

function extractOpenAiPrompt(messages: unknown): string | null {
  if (!Array.isArray(messages) || messages.length === 0) return null

  const extractContent = (content: unknown): string => {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    return content
      .map((part) => {
        if (!part || typeof part !== 'object') return ''
        const item = part as Record<string, unknown>
        if (item.type === 'text' && typeof item.text === 'string') return item.text
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }

  // 取最后一条 user 消息；若之前存在 system 消息且本轮只有 system + user，将 system 附带作前置指令
  let lastUserIndex = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i] as Record<string, unknown> | undefined
    if (item?.role === 'user') {
      lastUserIndex = i
      break
    }
  }
  if (lastUserIndex < 0) return null

  const userItem = messages[lastUserIndex] as Record<string, unknown>
  const userText = extractContent(userItem.content).trim()
  if (!userText) return null

  const systemParts: string[] = []
  for (let i = 0; i < lastUserIndex; i++) {
    const item = messages[i] as Record<string, unknown> | undefined
    if (item?.role === 'system' || item?.role === 'developer') {
      const text = extractContent(item.content).trim()
      if (text) systemParts.push(text)
    }
  }

  if (systemParts.length > 0 && lastUserIndex === systemParts.length) {
    return `${systemParts.join('\n\n')}\n\n${userText}`
  }
  return userText
}

interface SummarizedSdkMessage {
  uuid?: string
  role: 'user' | 'assistant' | 'worker'
  text: string
  createdAt?: number
  worker?: {
    relayId: string
    assignmentId: string
    workspaceId: string
    workspaceName: string
    sessionId: string
    sessionTitle: string
    messageKind: string
    executionMode?: AgentExecutionMode
  }
}

function summarizeSdkMessages(messages: SDKMessage[], limit: number): SummarizedSdkMessage[] {
  const items: SummarizedSdkMessage[] = []
  for (const msg of messages) {
    if (msg.type === 'user') {
      const content = (msg as { message?: { content?: unknown } }).message?.content
      let text = ''
      if (typeof content === 'string') {
        text = content
      } else if (Array.isArray(content)) {
        text = content
          .map((block) => (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text' && typeof (block as { text?: unknown }).text === 'string'
            ? (block as { text: string }).text
            : ''))
          .join('')
      }
      if (text.trim()) {
        items.push({
          uuid: typeof msg.uuid === 'string' ? msg.uuid : undefined,
          role: 'user',
          text,
        })
      }
    } else if (msg.type === 'assistant' && !isPartialSDKMessage(msg)) {
      const text = extractFinalAssistantText(msg)
      if (text.trim()) {
        items.push({
          uuid: typeof msg.uuid === 'string' ? msg.uuid : undefined,
          role: 'assistant',
          text,
        })
      }
    } else if (msg.type === 'system' && msg.subtype === 'steward_worker_message') {
      const systemMessage = msg as SDKSystemMessage
      const payload = systemMessage.stewardWorker
      if (!payload) continue
      const text = typeof systemMessage.message === 'string' ? systemMessage.message : (payload.summary ?? '')
      const rawCreatedAt = (msg as unknown as Record<string, unknown>)._createdAt
      items.push({
        uuid: typeof systemMessage.uuid === 'string' ? systemMessage.uuid : undefined,
        role: 'worker',
        text,
        ...(typeof rawCreatedAt === 'number' && Number.isFinite(rawCreatedAt) ? { createdAt: rawCreatedAt } : {}),
        worker: {
          relayId: payload.relayId,
          assignmentId: payload.assignmentId,
          workspaceId: payload.workspaceId,
          workspaceName: payload.workspaceName,
          sessionId: payload.sessionId,
          sessionTitle: payload.sessionTitle,
          messageKind: payload.messageKind,
          ...(payload.executionMode ? { executionMode: payload.executionMode } : {}),
        },
      })
    }
  }
  return items.slice(-Math.max(1, Math.min(limit, 200)))
}

export class ExternalApiServer {
  private readonly deps: ExternalApiServerDeps
  private server: Server | null = null
  private listeningHost: string | null = null
  private listeningPort: number | null = null
  private lastError: string | undefined = undefined
  /** 每个 sessionId 的串行排队链，用于 concurrencyPolicy === 'queue' */
  private readonly sessionQueues = new Map<string, Promise<void>>()
  /** 最近运行状态表（供 GET /v1/runs/:runId 查询，最多保留 MAX_TRACKED_RUNS 条） */
  private readonly trackedRuns = new Map<string, TrackedRunRecord>()
  /** 活跃 SSE 响应，用于断连取消与停服时主动销毁，避免 srv.close 被长连接卡住。 */
  private readonly activeSseResponses = new Set<ServerResponse>()
  /** 活跃 TCP 连接，停服时兜底销毁。 */
  private readonly activeSockets = new Set<import('node:net').Socket>()
  /** 进行中/排队中的外部运行计数，防止无限堆叠消耗内存与模型额度。 */
  private readonly inFlightBySession = new Map<string, number>()
  private inFlightTotal = 0
  private startPromise: Promise<ExternalApiServerStatus> | null = null
  /** 服务生命周期代数：stop() 递增，使已排队但尚未开始的运行快速失败。 */
  private generation = 0

  constructor(deps?: Partial<ExternalApiServerDeps>) {
    this.deps = { ...createDefaultDeps(), ...deps }
  }

  private hasRunCapacity(sessionId: string): boolean {
    return this.inFlightTotal < MAX_INFLIGHT_RUNS_TOTAL
      && (this.inFlightBySession.get(sessionId) ?? 0) < MAX_INFLIGHT_RUNS_PER_SESSION
  }

  private trackRun(record: TrackedRunRecord): void {
    this.trackedRuns.set(record.runId, record)
    if (this.trackedRuns.size > MAX_TRACKED_RUNS) {
      const oldestKey = this.trackedRuns.keys().next().value
      if (oldestKey) this.trackedRuns.delete(oldestKey)
    }
  }

  private resolveSessionCapability(meta: AgentSessionMeta): SessionCapabilityInfo {
    const resolved = this.deps.steward?.getSessionCapability(meta.id, meta)
    return resolved ?? { workspaceKind: 'project' }
  }

  private buildSessionCapabilityFields(meta: AgentSessionMeta): {
    workspaceKind: 'project' | 'steward'
    steward?: StewardSessionCapability
  } {
    const capability = this.resolveSessionCapability(meta)
    return {
      workspaceKind: capability.workspaceKind,
      ...(capability.steward ? { steward: capability.steward } : {}),
    }
  }

  private buildPromaSessionModelMetadata(meta: AgentSessionMeta): {
    title: string
    workspaceKind: 'project' | 'steward'
    isSteward: boolean
    dispatchedExecutionMode?: AgentExecutionMode
    managedProjectCount?: number
  } {
    const capability = this.resolveSessionCapability(meta)
    const steward = capability.steward
    const isSteward = capability.workspaceKind === 'steward' && steward !== undefined
    return {
      title: meta.title,
      workspaceKind: capability.workspaceKind,
      isSteward,
      ...(isSteward && steward
        ? {
            dispatchedExecutionMode: steward.dispatchedExecutionMode,
            managedProjectCount: steward.managedProjects.length,
          }
        : {}),
    }
  }

  private collectPendingRelays(meta: AgentSessionMeta): PendingStewardRelaySummary[] | undefined {
    const stewardDeps = this.deps.steward
    if (!stewardDeps) return undefined
    const capability = this.resolveSessionCapability(meta)
    if (capability.workspaceKind !== 'steward' || !capability.steward?.enabled) return undefined
    try {
      const relays = stewardDeps.listRelays(meta.id, { status: 'running', limit: 20 })
      const running = relays.filter((relay) => relay.status === 'running')
      if (running.length === 0) return undefined
      return running.map(toPendingStewardRelaySummary)
    } catch (error) {
      console.warn('[ExternalAPI] 读取智能会话运行中派发失败:', error)
      return undefined
    }
  }

  private requireStewardSession(
    res: ServerResponse,
    meta: AgentSessionMeta,
  ): { steward: ExternalApiStewardDeps; capability: StewardSessionCapability } | null {
    const steward = this.deps.steward
    if (!steward) {
      sendError(res, 400, 'steward_unavailable', '服务端未接入智能会话能力')
      return null
    }
    const capabilityInfo = this.resolveSessionCapability(meta)
    if (capabilityInfo.workspaceKind !== 'steward' || !capabilityInfo.steward?.enabled) {
      sendError(res, 400, 'not_steward_session', '目标会话不是已启用的智能会话')
      return null
    }
    return { steward, capability: capabilityInfo.steward }
  }

  getStatus(): ExternalApiServerStatus {
    const config = this.deps.getConfig()
    const running = this.server !== null && this.listeningPort !== null && this.listeningHost !== null
    const host = this.listeningHost ?? config.host
    const port = this.listeningPort ?? config.port
    return {
      enabled: config.enabled,
      running,
      host,
      port,
      baseUrl: running ? `http://${host}:${port}` : null,
      ...(this.lastError ? { error: this.lastError } : {}),
    }
  }

  private getDiscoveryFilePath(): string {
    return join(this.deps.getConfigDir(), 'api-server.json')
  }

  private writeDiscoveryFile(host: string, port: number): void {
    try {
      const filePath = this.getDiscoveryFilePath()
      mkdirSync(dirname(filePath), { recursive: true })
      writeJsonFileAtomic(filePath, {
        pid: process.pid,
        host,
        port,
        baseUrl: `http://${host}:${port}`,
        startedAt: Date.now(),
      })
    } catch (error) {
      console.warn('[ExternalAPI] 写入 api-server.json 失败:', error)
    }
  }

  private removeDiscoveryFile(): void {
    try {
      const filePath = this.getDiscoveryFilePath()
      if (existsSync(filePath)) unlinkSync(filePath)
    } catch {
      /* ignore */
    }
  }

  async start(override?: { host?: string; port?: number }): Promise<ExternalApiServerStatus> {
    if (this.server) return this.getStatus()
    if (this.startPromise) return this.startPromise
    const promise = this.startInternal(override).finally(() => {
      if (this.startPromise === promise) this.startPromise = null
    })
    this.startPromise = promise
    return promise
  }

  private async startInternal(override?: { host?: string; port?: number }): Promise<ExternalApiServerStatus> {
    if (this.server) return this.getStatus()

    const config = this.deps.getConfig()
    // 仅允许监听回环地址；即使配置或调用方传入 0.0.0.0/局域网地址也回落默认回环。
    const host = normalizeExternalApiHost(override?.host ?? config.host)
    const preferredPort = override?.port ?? config.port
    const probeCount = preferredPort === 0 ? 1 : MAX_PORT_PROBE_ATTEMPTS

    this.lastError = undefined

    for (let offset = 0; offset < probeCount; offset++) {
      const candidatePort = preferredPort === 0 ? 0 : preferredPort + offset
      try {
        const bound = await this.listenOnPort(host, candidatePort)
        this.server = bound.server
        this.listeningHost = host
        this.listeningPort = bound.port
        this.writeDiscoveryFile(host, bound.port)
        console.log(`[ExternalAPI] 本地外部 API 服务已启动: http://${host}:${bound.port}`)
        return this.getStatus()
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code === 'EADDRINUSE' && offset < probeCount - 1) {
          continue
        }
        this.lastError = error instanceof Error ? error.message : String(error)
        console.error('[ExternalAPI] 启动失败:', error)
        return this.getStatus()
      }
    }

    this.lastError = `端口 ${preferredPort} 及其顺延区间均被占用`
    return this.getStatus()
  }

  private listenOnPort(host: string, port: number): Promise<{ server: Server; port: number }> {
    return new Promise((resolve, reject) => {
      const srv = createServer((req, res) => {
        void this.handleRequest(req, res).catch((error) => {
          console.error('[ExternalAPI] 请求处理未捕获异常:', error)
          if (!res.headersSent) {
            sendError(res, 500, 'internal_error', error instanceof Error ? error.message : 'Internal server error')
          } else if (!res.writableEnded) {
            res.end()
          }
        })
      })

      srv.on('connection', (socket) => {
        this.activeSockets.add(socket)
        socket.once('close', () => {
          this.activeSockets.delete(socket)
        })
      })

      const onError = (error: Error): void => {
        srv.close()
        reject(error)
      }

      srv.once('error', onError)
      srv.listen(port, host, () => {
        srv.removeListener('error', onError)
        const address = srv.address()
        const actualPort = typeof address === 'object' && address ? address.port : port
        resolve({ server: srv, port: actualPort })
      })
    })
  }

  private trackSseResponse(res: ServerResponse, onClose?: () => void): () => void {
    this.activeSseResponses.add(res)
    let cleaned = false
    const cleanup = (): void => {
      if (cleaned) return
      cleaned = true
      this.activeSseResponses.delete(res)
      res.off('close', handleClose)
    }
    const handleClose = (): void => {
      cleanup()
      onClose?.()
    }
    res.once('close', handleClose)
    return cleanup
  }

  async stop(): Promise<void> {
    const srv = this.server
    this.server = null
    this.listeningHost = null
    this.listeningPort = null
    this.generation += 1
    this.removeDiscoveryFile()
    // 主动结束进行中的 SSE / 排队运行，避免旧 run 继续消耗模型或阻塞关闭。
    for (const res of [...this.activeSseResponses]) {
      try { res.destroy() } catch { /* ignore */ }
    }
    this.activeSseResponses.clear()
    const activeSessions = new Set<string>()
    for (const record of this.trackedRuns.values()) {
      if (record.status === 'running' || record.status === 'queued') activeSessions.add(record.sessionId)
    }
    for (const sessionId of activeSessions) {
      try { this.deps.stopSession(sessionId) } catch { /* ignore */ }
    }
    this.trackedRuns.clear()
    for (const socket of [...this.activeSockets]) {
      try { socket.destroy() } catch { /* ignore */ }
    }
    this.activeSockets.clear()
    if (!srv) return

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try { srv.closeAllConnections?.() } catch { /* ignore */ }
        resolve()
      }, 500)
      timer.unref?.()
      srv.close(() => {
        clearTimeout(timer)
        resolve()
      })
    })
    console.log('[ExternalAPI] 本地外部 API 服务已停止')
  }

  private authenticate(req: IncomingMessage, res: ServerResponse, expectedSessionId?: string): SessionApiTokenRecord | null {
    const rawToken = extractBearerToken(req)
    if (!rawToken) {
      sendError(res, 401, 'unauthorized', '缺少 Authorization: Bearer <token> 请求头')
      return null
    }
    const verified = this.deps.verifyToken(rawToken, expectedSessionId)
    if (!verified) {
      sendError(res, 401, 'invalid_token', '无效或已吊销的 API Token')
      return null
    }
    if (verified.scopeMismatch) {
      sendError(res, 403, 'token_scope_mismatch', '该 Token 仅限访问其绑定的会话')
      return null
    }
    return verified.record
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const requestHostname = extractRequestHostname(req.headers.host ?? '')
    if (!isLoopbackHostname(requestHostname)) {
      sendError(res, 403, 'invalid_host', '外部 API 仅允许通过本机回环地址访问')
      return
    }
    const method = (req.method ?? 'GET').toUpperCase()
    if (method === 'OPTIONS') {
      setCorsHeaders(res)
      res.writeHead(204)
      res.end()
      return
    }

    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
    const pathname = url.pathname

    if (method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { ok: true, service: 'proma-external-api' })
      return
    }

    if (method === 'GET' && pathname === '/v1/models') {
      const token = this.authenticate(req, res)
      if (!token) return
      if (token.scope === 'global') {
        const sessions = [...this.deps.listSessions()].sort((a, b) => b.updatedAt - a.updatedAt)
        sendJson(res, 200, {
          object: 'list',
          proma_scope: token.scope,
          data: sessions.map((meta) => ({
            id: `proma-session:${meta.id}`,
            object: 'model',
            created: Math.floor(meta.createdAt / 1000),
            owned_by: 'proma',
            proma_session: this.buildPromaSessionModelMetadata(meta),
          })),
        })
        return
      }
      const meta = this.deps.getSessionMeta(token.sessionId)
      sendJson(res, 200, {
        object: 'list',
        proma_scope: token.scope,
        data: [
          {
            id: `proma-session:${token.sessionId}`,
            object: 'model',
            created: Math.floor((meta?.createdAt ?? token.createdAt) / 1000),
            owned_by: 'proma',
            ...(meta ? { proma_session: this.buildPromaSessionModelMetadata(meta) } : {}),
          },
        ],
      })
      return
    }

    if (method === 'POST' && pathname === '/v1/chat/completions') {
      await this.handleOpenAiChatCompletions(req, res)
      return
    }

    if (pathname === '/v1/sessions' && method === 'GET') {
      const token = this.authenticate(req, res)
      if (!token) return
      const rawLimit = Number(url.searchParams.get('limit') ?? '50')
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 50
      const workspaceIdFilter = url.searchParams.get('workspaceId')?.trim()

      let sessions: AgentSessionMeta[]
      if (token.scope === 'global') {
        sessions = [...this.deps.listSessions()].sort((a, b) => b.updatedAt - a.updatedAt)
      } else {
        const single = this.deps.getSessionMeta(token.sessionId)
        sessions = single ? [single] : []
      }
      if (workspaceIdFilter) {
        sessions = sessions.filter((s) => s.workspaceId === workspaceIdFilter)
      }

      sendJson(res, 200, {
        sessions: sessions.slice(0, limit).map((meta) => ({
          id: meta.id,
          title: meta.title,
          workspaceId: meta.workspaceId ?? null,
          modelId: meta.modelId ?? null,
          busy: this.deps.isSessionBusy(meta.id),
          createdAt: meta.createdAt,
          updatedAt: meta.updatedAt,
          ...this.buildSessionCapabilityFields(meta),
        })),
      })
      return
    }

    if (pathname === '/v1/sessions' && method === 'POST') {
      const token = this.authenticate(req, res)
      if (!token) return
      if (token.scope !== 'global') {
        sendError(res, 403, 'global_scope_required', '创建新会话需要全局编排 API Key')
        return
      }
      let body: Record<string, unknown>
      try {
        body = await readJsonBody(req)
      } catch (error) {
        const code = error instanceof Error ? error.message : 'INVALID_JSON'
        sendError(res, code === 'BODY_TOO_LARGE' ? 413 : 400, 'invalid_request', '请求体必须是合法 JSON 对象')
        return
      }
      const created = this.deps.createSession({
        title: typeof body.title === 'string' && body.title.trim() ? body.title.trim() : undefined,
        channelId: typeof body.channelId === 'string' && body.channelId.trim() ? body.channelId.trim() : undefined,
        workspaceId: typeof body.workspaceId === 'string' && body.workspaceId.trim() ? body.workspaceId.trim() : undefined,
        modelId: typeof body.modelId === 'string' && body.modelId.trim() ? body.modelId.trim() : undefined,
      })
      sendJson(res, 201, {
        id: created.id,
        title: created.title,
        workspaceId: created.workspaceId ?? null,
        modelId: created.modelId ?? null,
        busy: false,
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
      })
      return
    }

    const runMatch = pathname.match(/^\/v1\/runs\/([^/]+)$/)
    if (runMatch && method === 'GET') {
      const token = this.authenticate(req, res)
      if (!token) return
      const runId = decodePathSegment(runMatch[1]!)
      if (!runId) {
        sendError(res, 400, 'invalid_request', 'runId 编码无效')
        return
      }
      const record = this.trackedRuns.get(runId)
      if (!record) {
        sendError(res, 404, 'run_not_found', `未找到运行记录: ${runId}`)
        return
      }
      if (token.scope !== 'global' && record.sessionId !== token.sessionId) {
        sendError(res, 403, 'token_scope_mismatch', '该 Token 仅限查询其绑定会话的运行状态')
        return
      }
      sendJson(res, 200, record)
      return
    }

    if (pathname.startsWith('/v1/channels/wechat/')) {
      await this.handleWeChatChannelRequest(req, res, method, pathname)
      return
    }

    if (pathname.startsWith('/v1/memory/')) {
      await this.handleMemoryRequest(req, res, method, pathname, url)
      return
    }

    const stewardRelaysMatch = pathname.match(/^\/v1\/sessions\/([^/]+)\/steward\/relays$/)
    if (stewardRelaysMatch && method === 'GET') {
      const sessionId = decodePathSegment(stewardRelaysMatch[1]!)
      if (!sessionId) {
        sendError(res, 400, 'invalid_request', 'sessionId 编码无效')
        return
      }
      await this.handleStewardRelaysList(req, res, sessionId, url)
      return
    }

    const stewardRelayCancelMatch = pathname.match(/^\/v1\/sessions\/([^/]+)\/steward\/relays\/([^/]+)\/cancel$/)
    if (stewardRelayCancelMatch && method === 'POST') {
      const sessionId = decodePathSegment(stewardRelayCancelMatch[1]!)
      const relayId = decodePathSegment(stewardRelayCancelMatch[2]!)
      if (!sessionId || !relayId) {
        sendError(res, 400, 'invalid_request', 'sessionId 或 relayId 编码无效')
        return
      }
      await this.handleStewardRelayCancel(req, res, sessionId, relayId)
      return
    }

    const stewardExecutionModeMatch = pathname.match(/^\/v1\/sessions\/([^/]+)\/steward\/execution-mode$/)
    if (stewardExecutionModeMatch && method === 'PATCH') {
      const sessionId = decodePathSegment(stewardExecutionModeMatch[1]!)
      if (!sessionId) {
        sendError(res, 400, 'invalid_request', 'sessionId 编码无效')
        return
      }
      await this.handleStewardExecutionModeUpdate(req, res, sessionId)
      return
    }

    const sessionMatch = pathname.match(/^\/v1\/sessions\/([^/]+)(?:\/(messages|runs|stop))?$/)
    if (sessionMatch) {
      const sessionId = decodePathSegment(sessionMatch[1]!)
      if (!sessionId) {
        sendError(res, 400, 'invalid_request', 'sessionId 编码无效')
        return
      }
      const action = sessionMatch[2]
      const token = this.authenticate(req, res, sessionId)
      if (!token) return

      const meta = this.deps.getSessionMeta(sessionId)
      if (!meta) {
        sendError(res, 404, 'session_not_found', `会话不存在: ${sessionId}`)
        return
      }

      if (!action && method === 'GET') {
        sendJson(res, 200, {
          id: meta.id,
          title: meta.title,
          workspaceId: meta.workspaceId ?? null,
          modelId: meta.modelId ?? null,
          busy: this.deps.isSessionBusy(sessionId),
          createdAt: meta.createdAt,
          updatedAt: meta.updatedAt,
          ...this.buildSessionCapabilityFields(meta),
        })
        return
      }

      if (!action && method === 'DELETE') {
        if (token.scope !== 'global') {
          sendError(res, 403, 'global_scope_required', '删除会话需要全局编排 API Key')
          return
        }
        try {
          await this.deps.deleteSession(sessionId)
          sendJson(res, 200, { ok: true, sessionId })
        } catch (error) {
          sendError(res, 500, 'session_delete_failed', error instanceof Error ? error.message : '删除会话失败')
        }
        return
      }

      if (action === 'messages' && method === 'GET') {
        const rawLimit = Number(url.searchParams.get('limit') ?? '50')
        const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.floor(rawLimit))) : 50
        const messages = summarizeSdkMessages(this.deps.getSessionMessages(sessionId), limit)
        sendJson(res, 200, { sessionId, messages })
        return
      }

      if (action === 'stop' && method === 'POST') {
        this.deps.stopSession(sessionId)
        sendJson(res, 200, { ok: true, sessionId })
        return
      }

      if (action === 'runs' && method === 'POST') {
        await this.handleNativeRun(req, res, token, meta)
        return
      }
    }

    sendError(res, 404, 'not_found', `未知路由: ${method} ${pathname}`)
  }

  private loadScopedSession(
    req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
  ): { token: SessionApiTokenRecord; meta: AgentSessionMeta } | null {
    const token = this.authenticate(req, res, sessionId)
    if (!token) return null
    const meta = this.deps.getSessionMeta(sessionId)
    if (!meta) {
      sendError(res, 404, 'session_not_found', `会话不存在: ${sessionId}`)
      return null
    }
    return { token, meta }
  }

  private async handleStewardRelaysList(
    req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
    url: URL,
  ): Promise<void> {
    const scoped = this.loadScopedSession(req, res, sessionId)
    if (!scoped) return
    const ready = this.requireStewardSession(res, scoped.meta)
    if (!ready) return

    const rawStatus = url.searchParams.get('status')?.trim() ?? ''
    let status: StewardRelayStatus | undefined
    if (rawStatus) {
      if (rawStatus !== 'running' && rawStatus !== 'completed' && rawStatus !== 'failed' && rawStatus !== 'cancelled') {
        sendError(res, 400, 'invalid_request', 'status 仅支持 running / completed / failed / cancelled')
        return
      }
      status = rawStatus
    }
    const workspaceId = url.searchParams.get('workspaceId')?.trim() || undefined
    const rawLimit = Number(url.searchParams.get('limit') ?? '50')
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 50
    try {
      const relays = ready.steward.listRelays(sessionId, {
        ...(status ? { status } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        limit,
      })
      sendJson(res, 200, { sessionId, relays })
    } catch (error) {
      sendError(res, 500, 'relay_list_failed', error instanceof Error ? error.message : String(error))
    }
  }

  private async handleStewardRelayCancel(
    req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
    relayId: string,
  ): Promise<void> {
    const scoped = this.loadScopedSession(req, res, sessionId)
    if (!scoped) return
    const ready = this.requireStewardSession(res, scoped.meta)
    if (!ready) return
    if (scoped.token.permissionPolicy === 'plan') {
      sendError(res, 403, 'permission_denied', 'plan 权限策略仅允许只读操作，不能中止派发任务')
      return
    }
    let body: Record<string, unknown>
    try {
      body = await readJsonBody(req)
    } catch (error) {
      const code = error instanceof Error ? error.message : 'INVALID_JSON'
      sendError(res, code === 'BODY_TOO_LARGE' ? 413 : 400, 'invalid_request', '请求体必须是合法 JSON 对象')
      return
    }
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : undefined
    try {
      const result = ready.steward.cancelRelay(sessionId, relayId, reason)
      sendJson(res, 200, { ok: true, relay: result.relay, alreadySettled: result.alreadySettled })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('不存在')) {
        sendError(res, 404, 'relay_not_found', message)
      } else {
        sendError(res, 400, 'relay_cancel_failed', message)
      }
    }
  }

  private async handleStewardExecutionModeUpdate(
    req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
  ): Promise<void> {
    const scoped = this.loadScopedSession(req, res, sessionId)
    if (!scoped) return
    const ready = this.requireStewardSession(res, scoped.meta)
    if (!ready) return
    if (scoped.token.permissionPolicy === 'plan') {
      sendError(res, 403, 'permission_denied', 'plan 权限策略仅允许只读操作，不能修改派出执行模式')
      return
    }
    let body: Record<string, unknown>
    try {
      body = await readJsonBody(req)
    } catch (error) {
      const code = error instanceof Error ? error.message : 'INVALID_JSON'
      sendError(res, code === 'BODY_TOO_LARGE' ? 413 : 400, 'invalid_request', '请求体必须是合法 JSON 对象')
      return
    }
    const parsed = parseStewardPolicyUpdate(body)
    if (!parsed.ok) {
      sendError(res, 400, 'invalid_delegation_policy', parsed.message)
      return
    }
    try {
      const updated = ready.steward.updateDispatchedExecutionMode(sessionId, parsed.policy)
      sendJson(res, 200, {
        ok: true,
        sessionId,
        dispatchedExecutionMode: updated.dispatchedExecutionMode,
        dispatchedDelegationPolicy: updated.dispatchedDelegationPolicy ?? null,
      })
    } catch (error) {
      sendError(res, 400, 'execution_mode_update_failed', error instanceof Error ? error.message : String(error))
    }
  }

  private async handleNativeRun(
    req: IncomingMessage,
    res: ServerResponse,
    token: SessionApiTokenRecord,
    meta: AgentSessionMeta,
  ): Promise<void> {
    let body: Record<string, unknown>
    try {
      body = await readJsonBody(req)
    } catch (error) {
      const code = error instanceof Error ? error.message : 'INVALID_JSON'
      sendError(res, code === 'BODY_TOO_LARGE' ? 413 : 400, 'invalid_request', '请求体必须是合法 JSON 对象')
      return
    }

    const message = typeof body.message === 'string' ? body.message.trim() : ''
    if (!message) {
      sendError(res, 400, 'invalid_request', 'message 字段不能为空')
      return
    }

    const wantAsync = body.mode === 'async'
    const wantSse = !wantAsync && (body.stream === true || body.mode === 'sse')
    const notifyWeChat = body.notifyWeChat === true
    const notifyWeChatChatId = typeof body.notifyWeChatChatId === 'string' && body.notifyWeChatChatId.trim()
      ? body.notifyWeChatChatId.trim()
      : undefined
    const webhookUrl = body.webhookUrl !== undefined ? body.webhookUrl : undefined
    const webhookSecret = typeof body.webhookSecret === 'string' && body.webhookSecret.trim()
      ? body.webhookSecret.trim()
      : undefined
    if (webhookUrl !== undefined && !isValidWebhookUrl(webhookUrl)) {
      sendError(res, 400, 'invalid_webhook_url', 'webhookUrl 必须是合法的 https:// 公网地址（禁止内网/回环/本地域名）')
      return
    }
    if (notifyWeChat && !wantAsync) {
      sendError(res, 400, 'invalid_request', 'notifyWeChat 仅支持 mode: "async"')
      return
    }
    // 会话级 Key 推送微信必须限制在自己绑定会话的聊天，防止通过 notifyWeChatChatId 越权外发。
    let effectiveNotifyWeChatChatId = notifyWeChatChatId
    if (notifyWeChat && token.scope !== 'global') {
      const bound = this.deps.wechat.listBindings().find((b) => b.sessionId === meta.id)
      if (!bound) {
        sendError(res, 404, 'wechat_not_bound', '当前会话未绑定任何微信聊天')
        return
      }
      if (notifyWeChatChatId && notifyWeChatChatId !== bound.chatId) {
        sendError(res, 403, 'token_scope_mismatch', '该 Token 只能向绑定会话对应的微信聊天推送消息')
        return
      }
      effectiveNotifyWeChatChatId = bound.chatId
    }
    const timeoutMs = typeof body.timeoutMs === 'number' && body.timeoutMs > 0
      ? Math.min(body.timeoutMs, MAX_RUN_TIMEOUT_MS)
      : DEFAULT_RUN_TIMEOUT_MS
    // 请求层只能把并发策略收紧（queue → reject），不能把 Token 的 reject 放宽为 queue。
    const requestedConcurrency = body.concurrency === 'reject' || body.concurrency === 'queue'
      ? body.concurrency
      : undefined
    const concurrency = token.concurrencyPolicy === 'reject' || requestedConcurrency === 'reject'
      ? 'reject'
      : 'queue'

    if (meta.legacyTranscript?.continuationRequired) {
      sendError(res, 409, 'session_readonly', '该会话为只读历史记录，无法继续调用')
      return
    }

    const modelTarget = this.deps.resolveModelTarget(meta)
    if (!modelTarget) {
      sendError(res, 400, 'no_channel_configured', '会话未配置可用模型渠道，请先在 Proma 设置模型渠道')
      return
    }

    if (concurrency === 'reject' && (this.deps.isSessionBusy(meta.id) || this.sessionQueues.has(meta.id))) {
      sendError(res, 409, 'session_busy', '该会话当前正在运行中')
      return
    }
    if (!this.hasRunCapacity(meta.id)) {
      sendError(res, 429, 'queue_full', '该会话排队运行数已达上限，请稍后重试')
      return
    }

    if (wantAsync) {
      const runId = randomUUID()
      const createdAt = Date.now()
      const tracked: TrackedRunRecord = {
        runId,
        sessionId: meta.id,
        status: 'queued',
        createdAt,
        ...(typeof webhookUrl === 'string' ? { webhookUrl: webhookUrl.trim() } : {}),
      }
      this.trackRun(tracked)

      sendJson(res, 202, {
        runId,
        sessionId: meta.id,
        status: 'queued',
        createdAt,
      })

      void this.enqueueOrExecuteRun(meta, token, modelTarget, message, timeoutMs, {
        runId,
        onStarted: () => {
          tracked.status = 'running'
          tracked.startedAt = Date.now()
        },
      }).then(async (result) => {
        tracked.status = result.status
        tracked.text = result.text
        if (result.error) tracked.error = result.error
        tracked.durationMs = result.durationMs
        tracked.finishedAt = Date.now()

        if (tracked.webhookUrl) {
          const dispatcher = this.deps.dispatchWebhook ?? defaultDispatchWebhook
          try {
            await dispatcher(tracked.webhookUrl, {
              event: result.status === 'completed' ? 'run.completed' : 'run.failed',
              runId: result.runId,
              sessionId: result.sessionId,
              status: result.status,
              text: result.text,
              ...(result.error ? { error: result.error } : {}),
              durationMs: result.durationMs,
              finishedAt: tracked.finishedAt,
            }, webhookSecret)
            tracked.webhookDelivered = true
          } catch (error) {
            tracked.webhookDelivered = false
            console.warn(`[ExternalAPI] Webhook 回调投递失败 (${tracked.webhookUrl}):`, error)
          }
        }

        if (notifyWeChat) {
          const rawSummaryText = result.status === 'completed'
            ? (result.text || '任务已完成（无文本输出）')
            : `❌ 异步任务执行失败 (${result.status}): ${result.error ?? '未知错误'}`
          const summaryText = rawSummaryText.length > MAX_WECHAT_NOTIFY_TEXT_CHARS
            ? `${rawSummaryText.slice(0, MAX_WECHAT_NOTIFY_TEXT_CHARS)}…（内容过长已截断）`
            : rawSummaryText
          try {
            await this.deps.wechat.sendText({
              chatId: effectiveNotifyWeChatChatId,
              sessionId: result.sessionId,
              text: summaryText,
            })
            tracked.wechatNotified = true
            tracked.wechatError = undefined
          } catch (error) {
            tracked.wechatNotified = false
            tracked.wechatError = error instanceof Error ? error.message : String(error)
            console.warn(`[ExternalAPI] 异步任务完成后推送微信失败 (${result.sessionId}):`, error)
          }
        }
      }).catch((error) => {
        const message = error instanceof Error ? error.message : String(error)
        if (!tracked.error) tracked.error = message
        if (tracked.status === 'queued' || tracked.status === 'running') {
          tracked.status = 'failed'
        }
        tracked.finishedAt = Date.now()
        console.warn(`[ExternalAPI] 异步运行处理异常 (${runId}):`, error)
      })
      return
    }

    if (wantSse) {
      setCorsHeaders(res)
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      })
      res.flushHeaders?.()

      const abortController = new AbortController()
      const untrackSse = this.trackSseResponse(res, () => abortController.abort())

      // 智能会话 SSE：透传与当前会话匹配的 Worker 群聊消息与派发终态事件。
      const stewardSubscriptions: Array<() => void> = []
      const stewardDeps = this.deps.steward
      const stewardCapability = this.resolveSessionCapability(meta)
      if (stewardDeps && stewardCapability.workspaceKind === 'steward' && stewardCapability.steward?.enabled) {
        const knownRelayIds = new Set<string>()
        try {
          for (const relay of stewardDeps.listRelays(meta.id, { limit: 200 })) knownRelayIds.add(relay.relayId)
        } catch (error) {
          console.warn('[ExternalAPI] 初始化智能会话转发订阅失败:', error)
        }
        const unsubscribeWorker = stewardDeps.onWorkerMessage?.((event) => {
          if (event.originSessionId !== meta.id) return
          const relayId = event.message.stewardWorker?.relayId
          if (relayId) knownRelayIds.add(relayId)
          writeSseEvent(res, 'steward.worker_message', event)
        })
        if (unsubscribeWorker) stewardSubscriptions.push(unsubscribeWorker)
        const unsubscribeSettled = stewardDeps.onRelaySettled?.((relay) => {
          if (!knownRelayIds.has(relay.relayId)) {
            try {
              for (const item of stewardDeps.listRelays(meta.id, { limit: 200 })) knownRelayIds.add(item.relayId)
            } catch {
              /* 查询失败时无法确认归属，不透传 */
            }
          }
          if (!knownRelayIds.has(relay.relayId)) return
          writeSseEvent(res, 'steward.relay_settled', relay)
        })
        if (unsubscribeSettled) stewardSubscriptions.push(unsubscribeSettled)
      }
      const cleanupStewardSubscriptions = (): void => {
        for (const unsubscribe of stewardSubscriptions.splice(0)) {
          try {
            unsubscribe()
          } catch {
            /* ignore */
          }
        }
      }

      let result: RunExecutionResult
      try {
        result = await this.enqueueOrExecuteRun(meta, token, modelTarget, message, timeoutMs, {
          signal: abortController.signal,
          onStarted: (runId) => writeSseEvent(res, 'run.started', { runId, sessionId: meta.id }),
          onTextDelta: (runId, delta) => writeSseEvent(res, 'text.delta', { runId, delta }),
          onThinkingDelta: (runId, delta) => writeSseEvent(res, 'thinking.delta', { runId, delta }),
          onToolStart: (runId, id, name) => writeSseEvent(res, 'tool.start', { runId, id, name }),
          onToolEnd: (runId, id, name) => writeSseEvent(res, 'tool.end', { runId, id, name }),
        })
      } finally {
        cleanupStewardSubscriptions()
      }

      if (result.status === 'completed') {
        writeSseEvent(res, 'run.completed', result)
      } else {
        writeSseEvent(res, 'run.error', result)
      }
      untrackSse()
      if (!res.writableEnded) res.end()
      return
    }

    // 同步响应客户端断开时同样中止运行，避免断开后继续消耗模型/工具额度。
    const syncAbort = new AbortController()
    const onSyncClose = (): void => { if (!res.writableEnded) syncAbort.abort() }
    res.once('close', onSyncClose)
    let result: RunExecutionResult
    try {
      result = await this.enqueueOrExecuteRun(meta, token, modelTarget, message, timeoutMs, { signal: syncAbort.signal })
    } finally {
      res.off('close', onSyncClose)
    }
    if (result.status === 'completed') {
      sendJson(res, 200, result)
    } else if (result.status === 'timeout') {
      sendError(res, 504, 'run_timeout', result.error ?? '会话响应超时')
    } else {
      sendError(res, 500, 'run_failed', result.error ?? '会话运行失败')
    }
  }

  private async handleWeChatChannelRequest(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
  ): Promise<void> {
    const token = this.authenticate(req, res)
    if (!token) return

    if (pathname === '/v1/channels/wechat/status' && method === 'GET') {
      const rawStatus = this.deps.wechat.getStatus()
      const allBindings = this.deps.wechat.listBindings()
      const bindings = token.scope === 'global'
        ? allBindings
        : allBindings.filter((b) => b.sessionId === token.sessionId)
      sendJson(res, 200, {
        status: rawStatus.status,
        ...(rawStatus.connectedAt ? { connectedAt: rawStatus.connectedAt } : {}),
        ...(rawStatus.errorMessage ? { errorMessage: rawStatus.errorMessage } : {}),
        hasQrCode: Boolean(rawStatus.qrCodeData),
        bindings,
      })
      return
    }

    if (pathname === '/v1/channels/wechat/start' && method === 'POST') {
      if (token.scope !== 'global') {
        sendError(res, 403, 'global_scope_required', '启停微信远程控制需要全局编排 API Key')
        return
      }
      try {
        await this.deps.wechat.start()
        const st = this.deps.wechat.getStatus()
        sendJson(res, 200, { ok: true, status: st.status })
      } catch (error) {
        sendError(res, 400, 'wechat_start_failed', error instanceof Error ? error.message : String(error))
      }
      return
    }

    if (pathname === '/v1/channels/wechat/stop' && method === 'POST') {
      if (token.scope !== 'global') {
        sendError(res, 403, 'global_scope_required', '启停微信远程控制需要全局编排 API Key')
        return
      }
      this.deps.wechat.stop()
      sendJson(res, 200, { ok: true, status: this.deps.wechat.getStatus().status })
      return
    }

    if (pathname === '/v1/channels/wechat/bind' && method === 'POST') {
      if (token.scope !== 'global') {
        sendError(res, 403, 'global_scope_required', '修改微信聊天绑定需要全局编排 API Key')
        return
      }
      let body: Record<string, unknown>
      try {
        body = await readJsonBody(req)
      } catch (error) {
        const code = error instanceof Error ? error.message : 'INVALID_JSON'
        sendError(res, code === 'BODY_TOO_LARGE' ? 413 : 400, 'invalid_request', '请求体必须是合法 JSON 对象')
        return
      }
      const chatId = typeof body.chatId === 'string' ? body.chatId.trim() : ''
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
      if (!chatId || !sessionId) {
        sendError(res, 400, 'invalid_request', 'chatId 与 sessionId 均不能为空')
        return
      }
      try {
        const binding = this.deps.wechat.bindChatToSession(chatId, sessionId)
        sendJson(res, 200, { ok: true, binding })
      } catch (error) {
        sendError(res, 404, 'bind_failed', error instanceof Error ? error.message : String(error))
      }
      return
    }

    if (pathname === '/v1/channels/wechat/send' && method === 'POST') {
      let body: Record<string, unknown>
      try {
        body = await readJsonBody(req)
      } catch (error) {
        const code = error instanceof Error ? error.message : 'INVALID_JSON'
        sendError(res, code === 'BODY_TOO_LARGE' ? 413 : 400, 'invalid_request', '请求体必须是合法 JSON 对象')
        return
      }
      const text = typeof body.text === 'string' ? body.text.trim() : ''
      if (!text) {
        sendError(res, 400, 'invalid_request', 'text 字段不能为空')
        return
      }
      const requestedChatId = typeof body.chatId === 'string' && body.chatId.trim() ? body.chatId.trim() : undefined
      const requestedSessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined
      // 仅全局 Key 允许显式覆盖 contextToken；会话级 Key 只能使用服务端缓存的本聊天上下文令牌。
      const contextToken = token.scope === 'global' && typeof body.contextToken === 'string' && body.contextToken.trim()
        ? body.contextToken.trim()
        : undefined

      let effectiveSessionId = requestedSessionId
      if (token.scope !== 'global') {
        if (requestedSessionId && requestedSessionId !== token.sessionId) {
          sendError(res, 403, 'token_scope_mismatch', '该 Token 仅限向其绑定会话关联的微信聊天发送消息')
          return
        }
        effectiveSessionId = token.sessionId
        const bound = this.deps.wechat.listBindings().find((b) => b.sessionId === token.sessionId)
        if (requestedChatId && bound && bound.chatId !== requestedChatId) {
          sendError(res, 403, 'token_scope_mismatch', '该 Token 无权向其他微信 chatId 发送消息')
          return
        }
        if (!bound) {
          sendError(res, 404, 'wechat_not_bound', '当前会话未绑定任何微信聊天')
          return
        }
      }

      if (this.deps.wechat.getStatus().status !== 'connected') {
        sendError(res, 503, 'wechat_not_connected', '微信 Bridge 未连接，请先在 Proma 连接微信')
        return
      }

      try {
        const sent = await this.deps.wechat.sendText({
          chatId: requestedChatId,
          sessionId: effectiveSessionId,
          text,
          contextToken,
        })
        sendJson(res, 200, { ok: true, ...sent })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const status = message.includes('不一致') ? 409 : 400
        sendError(res, status, 'wechat_send_failed', message)
      }
      return
    }

    sendError(res, 404, 'not_found', `未知微信通道路由: ${method} ${pathname}`)
  }

  private resolveAllowedMemoryWorkspaceSlug(token: SessionApiTokenRecord): {
    isGlobal: boolean
    allowedSlug?: string
  } {
    if (token.scope === 'global') return { isGlobal: true }
    const meta = this.deps.getSessionMeta(token.sessionId)
    if (!meta?.workspaceId) return { isGlobal: false }
    const ws = this.deps.memory.getWorkspaceById(meta.workspaceId)
    return { isGlobal: false, allowedSlug: ws?.slug }
  }

  private async handleMemoryRequest(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
    url: URL,
  ): Promise<void> {
    const token = this.authenticate(req, res)
    if (!token) return

    const scope = this.resolveAllowedMemoryWorkspaceSlug(token)
    const enforceWorkspaceAccess = (requestedSlug: string | undefined): boolean => {
      if (scope.isGlobal || !requestedSlug) return true
      if (!scope.allowedSlug || requestedSlug !== scope.allowedSlug) {
        sendError(res, 403, 'forbidden', '该 Token 仅限访问其绑定会话所属的工作区与全局画像')
        return false
      }
      return true
    }

    if (pathname === '/v1/memory/workspaces' && method === 'GET') {
      const all = this.deps.memory.listWorkspaces()
      const workspaces = scope.isGlobal
        ? all
        : (scope.allowedSlug ? all.filter((ws) => ws.slug === scope.allowedSlug) : [])
      sendJson(res, 200, { workspaces })
      return
    }

    if (pathname === '/v1/memory/context' && method === 'GET') {
      const rawTier = (url.searchParams.get('tier') ?? 'main').trim()
      if (rawTier !== 'main' && rawTier !== 'subagent' && rawTier !== 'headless') {
        sendError(res, 400, 'invalid_request', 'tier 仅支持 main / subagent / headless')
        return
      }
      const requestedSlug = url.searchParams.get('workspaceSlug')?.trim() || undefined
      if (!enforceWorkspaceAccess(requestedSlug)) return
      const effectiveSlug = requestedSlug ?? (scope.isGlobal ? undefined : scope.allowedSlug)
      const snapshot = this.deps.memory.buildContext(effectiveSlug, rawTier)
      sendJson(res, 200, {
        workspaceSlug: effectiveSlug ?? null,
        ...snapshot,
      })
      return
    }

    if (pathname === '/v1/memory/search' && method === 'GET') {
      const q = (url.searchParams.get('q') ?? '').trim()
      if (!q) {
        sendError(res, 400, 'invalid_request', '参数 q 不能为空')
        return
      }
      const rawLimit = Number(url.searchParams.get('limit') ?? '20')
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, Math.floor(rawLimit))) : 20
      const requestedSlug = url.searchParams.get('workspaceSlug')?.trim() || undefined
      if (!enforceWorkspaceAccess(requestedSlug)) return

      const effectiveSlug = requestedSlug ?? (scope.isGlobal ? undefined : scope.allowedSlug)
      const results = effectiveSlug
        ? this.deps.memory.searchWorkspace(q, effectiveSlug, limit)
        : (scope.isGlobal
          ? this.deps.memory.searchAll(q, limit)
          : this.deps.memory.searchWorkspace(q, undefined, limit))

      sendJson(res, 200, {
        query: q,
        workspaceSlug: effectiveSlug ?? null,
        results,
      })
      return
    }

    if (pathname === '/v1/memory/inspect' && method === 'GET') {
      const target = (url.searchParams.get('target') ?? '').trim()
      if (!target) {
        sendError(res, 400, 'invalid_request', '参数 target 不能为空')
        return
      }
      const requestedSlug = url.searchParams.get('workspaceSlug')?.trim() || undefined
      if (!enforceWorkspaceAccess(requestedSlug)) return
      const effectiveSlug = target === 'global-profile'
        ? undefined
        : (requestedSlug ?? (scope.isGlobal ? undefined : scope.allowedSlug))
      try {
        const doc = this.deps.memory.inspect(target, effectiveSlug)
        sendJson(res, 200, doc)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const status = error instanceof MemoryError ? 400 : 500
        sendError(res, status, 'invalid_memory_target', message)
      }
      return
    }

    if (pathname === '/v1/memory/propose' && method === 'POST') {
      let body: Record<string, unknown>
      try {
        body = await readJsonBody(req)
      } catch (error) {
        const code = error instanceof Error ? error.message : 'INVALID_JSON'
        sendError(res, code === 'BODY_TOO_LARGE' ? 413 : 400, 'invalid_request', '请求体必须是合法 JSON 对象')
        return
      }
      const workspaceSlug = typeof body.workspaceSlug === 'string' ? body.workspaceSlug.trim() : ''
      const rule = typeof body.rule === 'string' ? body.rule.trim() : ''
      const evidence = typeof body.evidence === 'string' ? body.evidence.trim() : ''
      if (!workspaceSlug || !rule || !evidence) {
        sendError(res, 400, 'invalid_request', 'workspaceSlug、rule 与 evidence 均不能为空')
        return
      }
      if (!enforceWorkspaceAccess(workspaceSlug)) return
      const pitfall = typeof body.pitfall === 'string' && body.pitfall.trim() ? body.pitfall.trim() : undefined
      const target = typeof body.target === 'string' && body.target.trim() ? body.target.trim() : undefined
      const source = typeof body.source === 'string' && body.source.trim() ? body.source.trim() : 'external-mcp'
      try {
        const candidate = this.deps.memory.propose({
          workspaceSlug,
          parentSessionId: 'external-mcp',
          childSessionId: source,
          ...(target ? { target } : {}),
          rule,
          evidence,
          ...(pitfall ? { pitfall } : {}),
        })
        sendJson(res, 201, { ok: true, candidate })
      } catch (error) {
        sendError(res, 400, 'memory_propose_failed', error instanceof Error ? error.message : String(error))
      }
      return
    }

    if (pathname === '/v1/memory/update' && method === 'POST') {
      let body: Record<string, unknown>
      try {
        body = await readJsonBody(req)
      } catch (error) {
        const code = error instanceof Error ? error.message : 'INVALID_JSON'
        sendError(res, code === 'BODY_TOO_LARGE' ? 413 : 400, 'invalid_request', '请求体必须是合法 JSON 对象')
        return
      }
      if (body.content !== undefined) {
        sendError(res, 400, 'content_not_allowed', '外部 API 仅支持 operations 增量操作，拒绝整篇 content 覆盖')
        return
      }
      const target = typeof body.target === 'string' ? body.target.trim() : ''
      const revision = typeof body.revision === 'string' ? body.revision.trim() : ''
      const summary = typeof body.summary === 'string' ? body.summary.trim() : ''
      const operations = body.operations
      if (!target || !revision || !summary) {
        sendError(res, 400, 'invalid_request', 'target、revision 与 summary 均不能为空')
        return
      }
      if (!/^[0-9a-f]{64}$/i.test(revision)) {
        sendError(res, 400, 'invalid_revision', 'revision 必须是 64 位 sha256 十六进制字符串')
        return
      }
      if (!Array.isArray(operations) || operations.length === 0) {
        sendError(res, 400, 'invalid_request', 'operations 必须是非空数组')
        return
      }
      const allowedOps = new Set(['add', 'update', 'remove', 'upsert-section', 'remove-section'])
      for (const item of operations) {
        if (!item || typeof item !== 'object' || !allowedOps.has(String((item as { op?: unknown }).op))) {
          sendError(res, 400, 'invalid_request', 'operations 包含非法的 op 类型')
          return
        }
      }
      const requestedSlug = typeof body.workspaceSlug === 'string' && body.workspaceSlug.trim()
        ? body.workspaceSlug.trim()
        : undefined
      if (!enforceWorkspaceAccess(requestedSlug)) return
      const effectiveSlug = target === 'global-profile'
        ? undefined
        : (requestedSlug ?? (scope.isGlobal ? undefined : scope.allowedSlug))

      try {
        const result = await this.deps.memory.update(
          {
            target,
            revision,
            summary,
            operations: operations as MemoryFactOperationPayload[],
          },
          effectiveSlug,
        )
        sendJson(res, 200, { ok: true, ...result })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (message.includes('记忆已被修改')) {
          sendError(res, 409, 'revision_conflict', message)
          return
        }
        sendError(res, 400, 'memory_update_failed', message)
      }
      return
    }

    sendError(res, 404, 'not_found', `未知记忆路由: ${method} ${pathname}`)
  }

  private async handleOpenAiChatCompletions(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const token = this.authenticate(req, res)
    if (!token) return

    let body: Record<string, unknown>
    try {
      body = await readJsonBody(req)
    } catch (error) {
      const code = error instanceof Error ? error.message : 'INVALID_JSON'
      sendError(res, code === 'BODY_TOO_LARGE' ? 413 : 400, 'invalid_request', '请求体必须是合法 JSON 对象')
      return
    }

    // 解析目标会话 ID：全局 Token 必须通过 model="proma-session:<id>" 指定；单会话 Token 校验一致性
    const requestedModel = typeof body.model === 'string' ? body.model.trim() : ''
    let targetSessionId = token.sessionId
    if (token.scope === 'global') {
      if (!requestedModel.startsWith('proma-session:')) {
        sendError(res, 400, 'missing_session_id', '使用全局 Key 调用 /v1/chat/completions 时，请在 model 中指定 proma-session:<sessionId>')
        return
      }
      const parsedId = requestedModel.slice('proma-session:'.length).trim()
      if (!parsedId) {
        sendError(res, 400, 'missing_session_id', 'model 中的 sessionId 不能为空')
        return
      }
      targetSessionId = parsedId
    } else if (requestedModel.startsWith('proma-session:')) {
      const targetId = requestedModel.slice('proma-session:'.length).trim()
      if (targetId && targetId !== token.sessionId) {
        sendError(res, 403, 'token_scope_mismatch', 'Token 仅限调用其绑定的会话')
        return
      }
    }

    const meta = this.deps.getSessionMeta(targetSessionId)
    if (!meta) {
      sendError(res, 404, 'session_not_found', `会话不存在: ${targetSessionId}`)
      return
    }
    if (meta.legacyTranscript?.continuationRequired) {
      sendError(res, 409, 'session_readonly', '该会话为只读历史记录，无法继续调用')
      return
    }

    const prompt = extractOpenAiPrompt(body.messages)
    if (!prompt) {
      sendError(res, 400, 'invalid_request', 'messages 中缺少有效的 user 消息')
      return
    }

    const modelTarget = this.deps.resolveModelTarget(meta)
    if (!modelTarget) {
      sendError(res, 400, 'no_channel_configured', '会话未配置可用模型渠道，请先在 Proma 设置模型渠道')
      return
    }

    if (token.concurrencyPolicy === 'reject' && (this.deps.isSessionBusy(meta.id) || this.sessionQueues.has(meta.id))) {
      sendError(res, 409, 'session_busy', '该会话当前正在运行中')
      return
    }
    if (!this.hasRunCapacity(meta.id)) {
      sendError(res, 429, 'queue_full', '该会话排队运行数已达上限，请稍后重试')
      return
    }

    const responseModel = requestedModel || `proma-session:${meta.id}`
    const stream = body.stream === true
    const created = Math.floor(Date.now() / 1000)

    if (stream) {
      setCorsHeaders(res)
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      })
      res.flushHeaders?.()

      let completionId = `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`
      let emittedText = false
      const abortController = new AbortController()
      const untrackSse = this.trackSseResponse(res, () => abortController.abort())

      const result = await this.enqueueOrExecuteRun(meta, token, modelTarget, prompt, DEFAULT_RUN_TIMEOUT_MS, {
        signal: abortController.signal,
        onStarted: (runId) => {
          completionId = `chatcmpl-${runId.replace(/-/g, '').slice(0, 24)}`
          writeOpenAiSseChunk(res, {
            id: completionId,
            object: 'chat.completion.chunk',
            created,
            model: responseModel,
            choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
          })
        },
        onTextDelta: (_runId, delta) => {
          emittedText = true
          writeOpenAiSseChunk(res, {
            id: completionId,
            object: 'chat.completion.chunk',
            created,
            model: responseModel,
            choices: [{ index: 0, delta: { content: delta }, finish_reason: null }],
          })
        },
      })

      untrackSse()
      if (result.status !== 'completed') {
        // 流已开始，无法再改 HTTP 状态码；用 OpenAI 兼容 error chunk 明确告知失败。
        writeOpenAiSseChunk(res, {
          error: {
            message: result.error ?? '会话运行失败',
            type: 'run_error',
            code: result.status,
          },
        })
        if (!res.writableEnded) res.end()
        return
      }

      if (!emittedText && result.text) {
        writeOpenAiSseChunk(res, {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model: responseModel,
          choices: [{ index: 0, delta: { content: result.text }, finish_reason: null }],
        })
      }

      writeOpenAiSseChunk(res, {
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model: responseModel,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      })
      writeSseRaw(res, 'data: [DONE]\n\n')
      if (!res.writableEnded) res.end()
      return
    }

    const syncAbort = new AbortController()
    const onSyncClose = (): void => { if (!res.writableEnded) syncAbort.abort() }
    res.once('close', onSyncClose)
    let result: RunExecutionResult
    try {
      result = await this.enqueueOrExecuteRun(meta, token, modelTarget, prompt, DEFAULT_RUN_TIMEOUT_MS, { signal: syncAbort.signal })
    } finally {
      res.off('close', onSyncClose)
    }
    if (result.status !== 'completed') {
      sendError(res, result.status === 'timeout' ? 504 : 500, result.status === 'timeout' ? 'run_timeout' : 'run_failed', result.error ?? '会话运行失败')
      return
    }

    sendJson(res, 200, {
      id: `chatcmpl-${result.runId.replace(/-/g, '').slice(0, 24)}`,
      object: 'chat.completion',
      created,
      model: responseModel,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: result.text,
          },
          finish_reason: 'stop',
        },
      ],
    })
  }

  private enqueueOrExecuteRun(
    meta: AgentSessionMeta,
    token: SessionApiTokenRecord,
    modelTarget: { channelId: string; modelId?: string },
    message: string,
    timeoutMs: number,
    hooks?: ExternalRunHooks,
  ): Promise<RunExecutionResult> {
    const generation = this.generation
    const queuedAt = Date.now()
    this.inFlightTotal += 1
    this.inFlightBySession.set(meta.id, (this.inFlightBySession.get(meta.id) ?? 0) + 1)
    const prev = this.sessionQueues.get(meta.id) ?? Promise.resolve()
    let release!: () => void
    const currentGate = new Promise<void>((resolve) => { release = resolve })
    const chained = prev.catch(() => {}).then(() => currentGate)
    this.sessionQueues.set(meta.id, chained)

    return prev
      .catch(() => {})
      .then(() => {
        if (generation !== this.generation) {
          return {
            runId: hooks?.runId ?? randomUUID(),
            sessionId: meta.id,
            status: 'failed' as const,
            text: '',
            error: '外部 API 服务已停止',
            durationMs: 0,
          }
        }
        const waitedMs = Date.now() - queuedAt
        if (waitedMs >= timeoutMs) {
          return {
            runId: hooks?.runId ?? randomUUID(),
            sessionId: meta.id,
            status: 'timeout' as const,
            text: '',
            error: `排队等待超时（>${Math.round(timeoutMs / 1000)}s）`,
            durationMs: waitedMs,
          }
        }
        return this.executeRun(meta, token, modelTarget, message, timeoutMs - waitedMs, hooks)
      })
      .finally(() => {
        release()
        this.inFlightTotal = Math.max(0, this.inFlightTotal - 1)
        const sessionCount = Math.max(0, (this.inFlightBySession.get(meta.id) ?? 0) - 1)
        if (sessionCount === 0) this.inFlightBySession.delete(meta.id)
        else this.inFlightBySession.set(meta.id, sessionCount)
        if (this.sessionQueues.get(meta.id) === chained) {
          this.sessionQueues.delete(meta.id)
        }
      })
  }

  private executeRun(
    meta: AgentSessionMeta,
    token: SessionApiTokenRecord,
    modelTarget: { channelId: string; modelId?: string },
    message: string,
    timeoutMs: number,
    hooks?: ExternalRunHooks,
  ): Promise<RunExecutionResult> {
    const runId = hooks?.runId ?? randomUUID()
    const startedAt = Date.now()
    if (hooks?.signal?.aborted) {
      return Promise.resolve({
        runId,
        sessionId: meta.id,
        status: 'failed' as const,
        text: '',
        error: '客户端已断开',
        durationMs: 0,
      })
    }
    if (!this.trackedRuns.has(runId)) {
      this.trackRun({
        runId,
        sessionId: meta.id,
        status: 'running',
        createdAt: startedAt,
        startedAt,
      })
    }
    hooks?.onStarted?.(runId)

    return new Promise<RunExecutionResult>((resolve) => {
      let settled = false
      let streamedText = ''
      let finalMessageText = ''
      let runError: string | undefined
      const signal = hooks?.signal
      let abortListener: (() => void) | undefined

      const finish = (status: RunExecutionResult['status'], error?: string): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        unsubscribe()
        if (signal && abortListener) signal.removeEventListener('abort', abortListener)
        const text = finalMessageText || streamedText
        const durationMs = Date.now() - startedAt
        const pendingRelays = this.collectPendingRelays(meta)
        const existing = this.trackedRuns.get(runId)
        if (existing) {
          existing.status = status
          existing.text = text
          if (error) existing.error = error
          existing.durationMs = durationMs
          existing.finishedAt = Date.now()
          if (pendingRelays) existing.pendingRelays = pendingRelays
        }
        resolve({
          runId,
          sessionId: meta.id,
          status,
          text,
          ...(error ? { error } : {}),
          durationMs,
          ...(pendingRelays ? { pendingRelays } : {}),
        })
      }

      const timer = setTimeout(() => {
        try {
          this.deps.stopSession(meta.id)
        } catch {
          /* ignore */
        }
        finish('timeout', `外部 API 调用超时（>${Math.round(timeoutMs / 1000)}s）`)
      }, timeoutMs)

      const unsubscribe = this.deps.subscribeEvents((eventSessionId, payload) => {
        if (eventSessionId !== meta.id || settled) return

        if (payload.kind === 'sdk_delta') {
          for (const delta of payload.delta.deltas) {
            if (delta.type === 'text_delta') {
              streamedText += delta.delta
              hooks?.onTextDelta?.(runId, delta.delta)
            } else if (delta.type === 'thinking_delta') {
              hooks?.onThinkingDelta?.(runId, delta.delta)
            } else if (delta.type === 'toolcall_start' && delta.toolCall) {
              hooks?.onToolStart?.(runId, delta.toolCall.id, delta.toolCall.name)
            } else if (delta.type === 'toolcall_end') {
              hooks?.onToolEnd?.(runId, delta.toolCall.id, delta.toolCall.name)
            }
          }
          return
        }

        if (payload.kind === 'sdk_message' && payload.message.type === 'assistant' && !isPartialSDKMessage(payload.message)) {
          const text = extractFinalAssistantText(payload.message)
          if (text) finalMessageText += text
        }
      })

      if (signal) {
        abortListener = () => {
          try { this.deps.stopSession(meta.id) } catch { /* ignore */ }
          finish('failed', '客户端已断开')
        }
        if (signal.aborted) abortListener()
        else signal.addEventListener('abort', abortListener, { once: true })
      }

      if (settled) return

      const permissionModeOverride: PromaPermissionMode | undefined = token.permissionPolicy === 'inherit'
        ? undefined
        : token.permissionPolicy

      void this.deps.runHeadless({
        sessionId: meta.id,
        userMessage: message,
        channelId: modelTarget.channelId,
        modelId: modelTarget.modelId,
        workspaceId: meta.workspaceId,
        ...(permissionModeOverride ? { permissionModeOverride } : {}),
      }, {
        source: 'api',
        onError: (err) => {
          runError = err
        },
        onComplete: (_messages, opts) => {
          if (runError) {
            finish('failed', runError)
            return
          }
          if (opts?.stoppedByUser) {
            finish('failed', '运行已被停止')
            return
          }
          const resultErrors = (opts?.resultErrors ?? []).filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          if (resultErrors.length > 0) {
            finish('failed', resultErrors.join('; '))
            return
          }
          if (opts?.resultSubtype && opts.resultSubtype !== 'success') {
            finish('failed', `运行未成功完成（${opts.resultSubtype}）`)
            return
          }
          finish('completed')
        },
        onTitleUpdated: () => {},
      }).catch((error) => {
        finish('failed', error instanceof Error ? error.message : String(error))
      })
    })
  }
}

// ===== 单例生命周期管理 =====

const externalApiServer = new ExternalApiServer()

export function getExternalApiServerStatus(): ExternalApiServerStatus {
  return externalApiServer.getStatus()
}

/**
 * 启动期按需初始化：仅当服务启用且存在至少一个已签发 Token 时自动监听，
 * 避免未使用外部 API 的用户占用本地端口。
 */
export async function initExternalApiServer(): Promise<ExternalApiServerStatus> {
  const config = getExternalApiConfig()
  if (config.enabled && hasAnyExternalApiTokens()) {
    return externalApiServer.start()
  }
  return externalApiServer.getStatus()
}

/** 确保外部 API 服务已开启并监听（创建新 Token 时自动调用） */
export async function ensureExternalApiServerRunning(): Promise<ExternalApiServerStatus> {
  const config = getExternalApiConfig()
  // 尊重用户显式关闭的服务开关：创建 Key 不静默把 enabled 改回 true 或偷偷启动监听。
  if (!config.enabled) return externalApiServer.getStatus()
  return externalApiServer.start()
}

export async function applyExternalApiConfigUpdate(
  updates: UpdateExternalApiConfigInput,
): Promise<ExternalApiServerStatus> {
  const prev = getExternalApiConfig()
  const next = updateExternalApiConfig(updates)

  if (!next.enabled) {
    await externalApiServer.stop()
    return externalApiServer.getStatus()
  }

  const needsRestart = prev.host !== next.host || prev.port !== next.port
  if (needsRestart) {
    await externalApiServer.stop()
  }
  return externalApiServer.start({ host: next.host, port: next.port })
}

export async function stopExternalApiServer(): Promise<void> {
  await externalApiServer.stop()
}
