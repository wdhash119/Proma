/**
 * Proma External API HTTP/SSE 客户端（electron-free，零外部依赖）。
 *
 * 自动发现规则（优先级由高到低）：
 *   1. 显式传入 baseUrl（--base-url）
 *   2. 环境变量 PROMA_API_URL
 *   3. 发现文件 <configDir>/api-server.json
 *
 * Token 解析规则：
 *   1. 显式传入 token（--token）
 *   2. 环境变量 PROMA_API_TOKEN
 */

import { existsSync, readFileSync } from 'node:fs'
import type { AgentDelegationPolicy, AgentExecutionMode } from '@proma/shared'
import { getApiServerDiscoveryPath, type PathOptions } from './paths'

interface ApiDiscoveryInfo {
  pid: number
  host: string
  port: number
  baseUrl: string
  startedAt: number
}

interface ApiClientOptions {
  baseUrl?: string
  token?: string
  pathOpts?: PathOptions
}

interface ApiHealthResult {
  ok: boolean
  service: string
}

export interface ApiStewardManagedProject {
  id: string
  name: string
  runningSessionCount: number
}

/** 外部 API 返回的智能会话能力画像（与主进程 external-api-server.ts 保持对齐）。 */
export interface ApiStewardCapabilityInfo {
  role: 'cross_project_router'
  enabled: boolean
  scope: 'all' | 'selected'
  selfExecutionMode: 'standard'
  dispatchedExecutionMode: AgentExecutionMode
  dispatchedDelegationPolicy?: AgentDelegationPolicy
  managedProjects: ApiStewardManagedProject[]
  runningRelaysCount: number
  capabilities: string[]
  usageGuide: string
}

export interface ApiSessionInfo {
  id: string
  title: string
  workspaceId: string | null
  modelId: string | null
  busy: boolean
  createdAt: number
  updatedAt: number
  workspaceKind?: 'project' | 'steward'
  steward?: ApiStewardCapabilityInfo
}

export interface ApiWorkerMessageInfo {
  relayId: string
  assignmentId: string
  workspaceId: string
  workspaceName: string
  sessionId: string
  sessionTitle: string
  messageKind: string
  executionMode?: AgentExecutionMode
}

export interface ApiMessageItem {
  uuid?: string
  role: 'user' | 'assistant' | 'worker'
  text: string
  createdAt?: number
  worker?: ApiWorkerMessageInfo
}

export interface ApiStewardRelay {
  relayId: string
  assignmentId: string
  workspaceId: string
  sessionId: string
  sessionTitle: string
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  channelId?: string
  modelId?: string
  executionMode?: AgentExecutionMode
  createdAt: number
  updatedAt: number
  completedAt?: number
  elapsedMs?: number
  health?: 'healthy' | 'slow' | 'stalled'
  result?: Record<string, unknown>
  delivery?: Record<string, unknown>
  note?: string
}

export interface ApiStewardRelayListResult {
  sessionId: string
  relays: ApiStewardRelay[]
}

export interface ApiStewardCancelResult {
  ok: boolean
  relay: ApiStewardRelay
  alreadySettled: boolean
}

export interface ApiStewardExecutionModeResult {
  ok: boolean
  sessionId: string
  dispatchedExecutionMode: AgentExecutionMode
  dispatchedDelegationPolicy: AgentDelegationPolicy | null
}

export interface ApiStewardPendingRelay {
  relayId: string
  assignmentId: string
  workspaceId: string
  sessionId: string
  sessionTitle: string
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  executionMode?: AgentExecutionMode
  modelId?: string
  createdAt: number
  updatedAt: number
  elapsedMs?: number
  health?: 'healthy' | 'slow' | 'stalled'
  note?: string
}

interface ApiMessagesResult {
  sessionId: string
  messages: ApiMessageItem[]
}

export interface ApiRunResult {
  runId: string
  sessionId: string
  status: 'completed' | 'failed' | 'timeout'
  text: string
  error?: string
  durationMs: number
  pendingRelays?: ApiStewardPendingRelay[]
}

interface ApiAsyncRunAccepted {
  runId: string
  sessionId: string
  status: 'queued'
  createdAt: number
}

interface ApiTrackedRunStatus {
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
  pendingRelays?: ApiStewardPendingRelay[]
}

interface ApiWeChatBinding {
  chatId: string
  sessionId: string
  workspaceId: string
  channelId: string
  modelId?: string
  hasContextToken: boolean
}

interface ApiWeChatStatus {
  status: string
  connectedAt?: number
  errorMessage?: string
  hasQrCode: boolean
  bindings: ApiWeChatBinding[]
}

interface ApiSseEvent {
  event: string
  data: unknown
}

export interface ApiMemoryWorkspaceSummary {
  slug: string
  name: string
  projectRootPath?: string
  themeCount: number
  totalChars: number
  updatedAt?: number
}

export interface ApiMemoryContextResult {
  workspaceSlug: string | null
  tier: 'main' | 'subagent' | 'headless'
  profileBlock?: string
  indexBlock?: string
  profileTruncated: boolean
  indexTruncated: boolean
  themeCount: number
}

export interface ApiMemorySearchHit {
  source: string
  target: string
  line: number
  text: string
  score: number
  workspaceSlug?: string
  projectName?: string
  heading?: string
  linkedTargets?: string[]
  matchRole?: 'primary' | 'bridge'
  bridgedTargets?: string[]
}

export interface ApiMemorySearchResult {
  query: string
  workspaceSlug: string | null
  results: ApiMemorySearchHit[]
}

export interface ApiMemoryDocument {
  target: string
  kind: 'global-profile' | 'project-index' | 'project-theme'
  content: string
  revision: string
  chars: number
  path: string
  budgetChars?: number
}

export interface ApiMemoryProposeInput {
  workspaceSlug: string
  rule: string
  evidence: string
  pitfall?: string
  target?: string
  source?: string
}

export interface ApiMemoryFactOperation {
  op: 'add' | 'update' | 'remove' | 'upsert-section' | 'remove-section'
  entry?: string
  match?: string
  after?: string
  heading?: string
  body?: string
  source?: string
  occurredAt?: string
}

export interface ApiMemoryUpdateInput {
  workspaceSlug?: string
  target: string
  revision: string
  operations: ApiMemoryFactOperation[]
  summary: string
}

export interface ApiMemoryUpdateResult {
  ok: boolean
  target: string
  revision: string
  chars: number
  snapshotId?: string
}

export class PromaApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'PromaApiError'
    this.status = status
    this.code = code
  }
}

export function readApiDiscoveryFile(pathOpts: PathOptions = {}): ApiDiscoveryInfo | null {
  const filePath = getApiServerDiscoveryPath(pathOpts)
  if (!existsSync(filePath)) return null
  try {
    const raw = readFileSync(filePath, 'utf-8')
    const parsed = JSON.parse(raw) as Partial<ApiDiscoveryInfo> | null
    if (!parsed || typeof parsed.baseUrl !== 'string' || !parsed.baseUrl) return null
    return {
      pid: typeof parsed.pid === 'number' ? parsed.pid : 0,
      host: typeof parsed.host === 'string' ? parsed.host : '127.0.0.1',
      port: typeof parsed.port === 'number' ? parsed.port : 0,
      baseUrl: parsed.baseUrl.replace(/\/+$/, ''),
      startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : 0,
    }
  } catch {
    return null
  }
}

export function resolveApiBaseUrl(opts: ApiClientOptions = {}): string {
  const explicit = opts.baseUrl?.trim() || process.env.PROMA_API_URL?.trim()
  if (explicit) return explicit.replace(/\/+$/, '')

  const discovered = readApiDiscoveryFile(opts.pathOpts)
  if (discovered) return discovered.baseUrl

  throw new Error(
    '未发现运行中的 Proma 外部 API 服务。请先启动 Proma 并在会话右上角「API 访问」中生成 Key / 启动服务，或通过 --base-url / PROMA_API_URL 指定地址。',
  )
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_RUN_CLIENT_TIMEOUT_MS = 10 * 60 * 1000
const MAX_RESPONSE_TEXT_BYTES = 10 * 1024 * 1024

function combineAbortSignals(timeoutSignal: AbortSignal, userSignal: AbortSignal): AbortSignal {
  const anyFn = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any
  if (typeof anyFn === 'function') return anyFn([timeoutSignal, userSignal])
  const controller = new AbortController()
  const abort = (): void => controller.abort()
  if (timeoutSignal.aborted || userSignal.aborted) controller.abort()
  else {
    timeoutSignal.addEventListener('abort', abort, { once: true })
    userSignal.addEventListener('abort', abort, { once: true })
  }
  return controller.signal
}

async function readResponseTextLimited(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return ''
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let totalBytes = 0
  let text = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        totalBytes += value.byteLength
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new Error(`响应体超过大小上限（${Math.round(maxBytes / 1024 / 1024)}MB），已拒绝读取`)
        }
        text += decoder.decode(value, { stream: true })
      }
    }
    text += decoder.decode()
    return text
  } finally {
    try { reader.releaseLock() } catch { /* ignore */ }
  }
}

function resolveApiToken(explicitToken?: string): string {
  const token = explicitToken?.trim() || process.env.PROMA_API_TOKEN?.trim()
  if (!token) {
    throw new Error('缺少 API Token。请通过 --token 或环境变量 PROMA_API_TOKEN 提供会话 Key。')
  }
  return token
}

export class PromaApiClient {
  readonly baseUrl: string
  private readonly token?: string

  constructor(opts: ApiClientOptions = {}) {
    this.baseUrl = resolveApiBaseUrl(opts)
    this.token = opts.token?.trim() || process.env.PROMA_API_TOKEN?.trim() || undefined
  }

  private requireToken(): string {
    return resolveApiToken(this.token)
  }

  private async requestJson<T>(
    path: string,
    init: { method?: string; body?: unknown; auth?: boolean; signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {}
    if (init.auth !== false) {
      headers.Authorization = `Bearer ${this.requireToken()}`
    }
    if (init.body !== undefined) {
      headers['Content-Type'] = 'application/json'
    }

    const timeoutSignal = AbortSignal.timeout(init.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS)
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: init.method ?? 'GET',
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: init.signal ? combineAbortSignals(timeoutSignal, init.signal) : timeoutSignal,
      redirect: 'error',
    })

    const text = await readResponseTextLimited(res, MAX_RESPONSE_TEXT_BYTES)
    let parsed: unknown = null
    if (text) {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = null
      }
    }

    if (!res.ok) {
      const errObj = (parsed && typeof parsed === 'object' && 'error' in parsed)
        ? (parsed as { error?: { code?: string; message?: string } }).error
        : undefined
      throw new PromaApiError(
        res.status,
        errObj?.code ?? `http_${res.status}`,
        errObj?.message ?? (text || `HTTP ${res.status}`),
      )
    }

    return parsed as T
  }

  async health(): Promise<ApiHealthResult> {
    return this.requestJson<ApiHealthResult>('/health', { auth: false })
  }

  /** 读取当前 Token 作用域（仅服务端返回 proma_scope 时可用）。 */
  async getTokenScope(): Promise<'session' | 'global' | undefined> {
    const res = await this.requestJson<{ proma_scope?: string }>('/v1/models')
    return res.proma_scope === 'session' || res.proma_scope === 'global' ? res.proma_scope : undefined
  }

  /** 通过 /v1/models 推断当前 Scoped Token 绑定的 sessionId（全局 Key 必须显式指定会话） */
  async resolveBoundSessionId(): Promise<string> {
    const res = await this.requestJson<{ data?: Array<{ id?: string }>; proma_scope?: string }>('/v1/models')
    if (res.proma_scope === 'global') {
      throw new Error('全局编排 Key 必须显式指定会话 ID（--session 或 PROMA_SESSION_ID），不会自动推断目标会话。')
    }
    const firstId = res.data?.[0]?.id
    if (firstId && firstId.startsWith('proma-session:')) {
      return firstId.slice('proma-session:'.length)
    }
    throw new Error('无法从当前 Token 推断绑定的会话 ID，请显式指定 sessionId。')
  }

  async listSessions(opts?: { limit?: number; workspaceId?: string }): Promise<{ sessions: ApiSessionInfo[] }> {
    const params = new URLSearchParams()
    if (opts?.limit !== undefined) params.set('limit', String(opts.limit))
    if (opts?.workspaceId) params.set('workspaceId', opts.workspaceId)
    const qs = params.toString()
    return this.requestJson<{ sessions: ApiSessionInfo[] }>(`/v1/sessions${qs ? `?${qs}` : ''}`)
  }

  async createSession(input: {
    title?: string
    workspaceId?: string
    channelId?: string
    modelId?: string
  } = {}): Promise<ApiSessionInfo> {
    return this.requestJson<ApiSessionInfo>('/v1/sessions', {
      method: 'POST',
      body: input,
    })
  }

  async deleteSession(sessionId: string): Promise<{ ok: boolean; sessionId: string }> {
    return this.requestJson<{ ok: boolean; sessionId: string }>(
      `/v1/sessions/${encodeURIComponent(sessionId)}`,
      { method: 'DELETE' },
    )
  }

  async getSession(sessionId: string): Promise<ApiSessionInfo> {
    return this.requestJson<ApiSessionInfo>(`/v1/sessions/${encodeURIComponent(sessionId)}`)
  }

  async getMessages(sessionId: string, limit = 50): Promise<ApiMessagesResult> {
    const qs = `?limit=${encodeURIComponent(String(limit))}`
    return this.requestJson<ApiMessagesResult>(`/v1/sessions/${encodeURIComponent(sessionId)}/messages${qs}`)
  }

  async stopSession(sessionId: string): Promise<{ ok: boolean; sessionId: string }> {
    return this.requestJson<{ ok: boolean; sessionId: string }>(
      `/v1/sessions/${encodeURIComponent(sessionId)}/stop`,
      { method: 'POST' },
    )
  }

  async runSync(sessionId: string, message: string, timeoutMs?: number, signal?: AbortSignal): Promise<ApiRunResult> {
    return this.requestJson<ApiRunResult>(
      `/v1/sessions/${encodeURIComponent(sessionId)}/runs`,
      {
        method: 'POST',
        body: {
          message,
          mode: 'sync',
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        },
        timeoutMs: (timeoutMs ?? DEFAULT_RUN_CLIENT_TIMEOUT_MS) + 15_000,
        ...(signal ? { signal } : {}),
      },
    )
  }

  async runAsync(
    sessionId: string,
    message: string,
    opts?: {
      timeoutMs?: number
      webhookUrl?: string
      webhookSecret?: string
      notifyWeChat?: boolean
      notifyWeChatChatId?: string
    },
  ): Promise<ApiAsyncRunAccepted> {
    return this.requestJson<ApiAsyncRunAccepted>(
      `/v1/sessions/${encodeURIComponent(sessionId)}/runs`,
      {
        method: 'POST',
        body: {
          message,
          mode: 'async',
          ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
          ...(opts?.webhookUrl ? { webhookUrl: opts.webhookUrl } : {}),
          ...(opts?.webhookSecret ? { webhookSecret: opts.webhookSecret } : {}),
          ...(opts?.notifyWeChat ? { notifyWeChat: true } : {}),
          ...(opts?.notifyWeChatChatId ? { notifyWeChatChatId: opts.notifyWeChatChatId } : {}),
        },
      },
    )
  }

  async getRunStatus(runId: string): Promise<ApiTrackedRunStatus> {
    return this.requestJson<ApiTrackedRunStatus>(`/v1/runs/${encodeURIComponent(runId)}`)
  }

  async listStewardRelays(
    sessionId: string,
    opts: { status?: string; workspaceId?: string; limit?: number } = {},
  ): Promise<ApiStewardRelayListResult> {
    const params = new URLSearchParams()
    if (opts.status) params.set('status', opts.status)
    if (opts.workspaceId) params.set('workspaceId', opts.workspaceId)
    if (opts.limit !== undefined) params.set('limit', String(opts.limit))
    const qs = params.toString()
    return this.requestJson<ApiStewardRelayListResult>(
      `/v1/sessions/${encodeURIComponent(sessionId)}/steward/relays${qs ? `?${qs}` : ''}`,
    )
  }

  async cancelStewardRelay(sessionId: string, relayId: string, reason?: string): Promise<ApiStewardCancelResult> {
    const trimmedReason = reason?.trim()
    return this.requestJson<ApiStewardCancelResult>(
      `/v1/sessions/${encodeURIComponent(sessionId)}/steward/relays/${encodeURIComponent(relayId)}/cancel`,
      {
        method: 'POST',
        body: trimmedReason ? { reason: trimmedReason } : {},
      },
    )
  }

  async setStewardExecutionMode(
    sessionId: string,
    body: Record<string, unknown>,
  ): Promise<ApiStewardExecutionModeResult> {
    return this.requestJson<ApiStewardExecutionModeResult>(
      `/v1/sessions/${encodeURIComponent(sessionId)}/steward/execution-mode`,
      { method: 'PATCH', body },
    )
  }

  async getWeChatStatus(): Promise<ApiWeChatStatus> {
    return this.requestJson<ApiWeChatStatus>('/v1/channels/wechat/status')
  }

  async startWeChat(): Promise<{ ok: boolean; status: string }> {
    return this.requestJson<{ ok: boolean; status: string }>('/v1/channels/wechat/start', { method: 'POST' })
  }

  async stopWeChat(): Promise<{ ok: boolean; status: string }> {
    return this.requestJson<{ ok: boolean; status: string }>('/v1/channels/wechat/stop', { method: 'POST' })
  }

  async bindWeChat(chatId: string, sessionId: string): Promise<{
    ok: boolean
    binding: { chatId: string; sessionId: string; workspaceId: string }
  }> {
    return this.requestJson('/v1/channels/wechat/bind', {
      method: 'POST',
      body: { chatId, sessionId },
    })
  }

  async sendWeChat(params: {
    text: string
    chatId?: string
    sessionId?: string
    contextToken?: string
  }): Promise<{ ok: boolean; chatId: string; sessionId?: string }> {
    return this.requestJson('/v1/channels/wechat/send', {
      method: 'POST',
      body: params,
    })
  }

  async listMemoryWorkspaces(): Promise<{ workspaces: ApiMemoryWorkspaceSummary[] }> {
    return this.requestJson<{ workspaces: ApiMemoryWorkspaceSummary[] }>('/v1/memory/workspaces')
  }

  async getMemoryContext(opts: {
    workspaceSlug?: string
    tier?: 'main' | 'subagent' | 'headless'
  } = {}): Promise<ApiMemoryContextResult> {
    const params = new URLSearchParams()
    if (opts.workspaceSlug) params.set('workspaceSlug', opts.workspaceSlug)
    if (opts.tier) params.set('tier', opts.tier)
    const qs = params.toString()
    return this.requestJson<ApiMemoryContextResult>(`/v1/memory/context${qs ? `?${qs}` : ''}`)
  }

  async searchMemory(opts: {
    query: string
    workspaceSlug?: string
    limit?: number
  }): Promise<ApiMemorySearchResult> {
    const params = new URLSearchParams()
    params.set('q', opts.query)
    if (opts.workspaceSlug) params.set('workspaceSlug', opts.workspaceSlug)
    if (opts.limit !== undefined) params.set('limit', String(opts.limit))
    return this.requestJson<ApiMemorySearchResult>(`/v1/memory/search?${params.toString()}`)
  }

  async inspectMemory(opts: {
    target: string
    workspaceSlug?: string
  }): Promise<ApiMemoryDocument> {
    const params = new URLSearchParams()
    params.set('target', opts.target)
    if (opts.workspaceSlug) params.set('workspaceSlug', opts.workspaceSlug)
    return this.requestJson<ApiMemoryDocument>(`/v1/memory/inspect?${params.toString()}`)
  }

  async proposeMemory(input: ApiMemoryProposeInput): Promise<{ ok: boolean; candidate: Record<string, unknown> }> {
    return this.requestJson<{ ok: boolean; candidate: Record<string, unknown> }>('/v1/memory/propose', {
      method: 'POST',
      body: input,
    })
  }

  async updateMemory(input: ApiMemoryUpdateInput): Promise<ApiMemoryUpdateResult> {
    return this.requestJson<ApiMemoryUpdateResult>('/v1/memory/update', {
      method: 'POST',
      body: input,
    })
  }

  async runStream(
    sessionId: string,
    message: string,
    onEvent: (ev: ApiSseEvent) => void,
    timeoutMs?: number,
  ): Promise<ApiRunResult | null> {
    const res = await fetch(`${this.baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/runs`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.requireToken()}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify({
        message,
        stream: true,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      }),
      signal: AbortSignal.timeout((timeoutMs ?? DEFAULT_RUN_CLIENT_TIMEOUT_MS) + 15_000),
      redirect: 'error',
    })

    if (!res.ok) {
      const text = await res.text()
      let errCode = `http_${res.status}`
      let errMsg = text || `HTTP ${res.status}`
      try {
        const parsed = JSON.parse(text) as { error?: { code?: string; message?: string } }
        if (parsed.error?.code) errCode = parsed.error.code
        if (parsed.error?.message) errMsg = parsed.error.message
      } catch {
        /* ignore */
      }
      throw new PromaApiError(res.status, errCode, errMsg)
    }

    if (!res.body) return null

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let finalResult: ApiRunResult | null = null

    const dispatchBlock = (block: string): void => {
      let eventName = 'message'
      const dataLines: string[] = []
      for (const rawLine of block.split(/\r?\n/)) {
        if (!rawLine || rawLine.startsWith(':')) continue
        if (rawLine.startsWith('event:')) {
          eventName = rawLine.slice(6).trim()
        } else if (rawLine.startsWith('data:')) {
          dataLines.push(rawLine.slice(5).trim())
        }
      }
      if (dataLines.length === 0) return
      const dataStr = dataLines.join('\n')
      let data: unknown = dataStr
      try {
        data = JSON.parse(dataStr)
      } catch {
        /* keep string */
      }
      onEvent({ event: eventName, data })
      if ((eventName === 'run.completed' || eventName === 'run.error' || eventName === 'run.failed') && data && typeof data === 'object') {
        finalResult = data as ApiRunResult
      }
    }

    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      // SSE 允许 CRLF；先归一化换行，避免服务端或代理返回 \r\n\r\n 时无法切分事件块。
      buffer = buffer.replace(/\r\n/g, '\n')

      let sepIndex = buffer.indexOf('\n\n')
      while (sepIndex !== -1) {
        const block = buffer.slice(0, sepIndex)
        buffer = buffer.slice(sepIndex + 2)
        dispatchBlock(block)
        sepIndex = buffer.indexOf('\n\n')
      }
    }

    if (buffer.trim()) {
      dispatchBlock(buffer)
    }

    return finalResult
  }
}
