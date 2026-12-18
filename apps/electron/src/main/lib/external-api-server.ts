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
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type {
  AgentSendInput,
  AgentSessionMeta,
  AgentStreamPayload,
  ExternalApiServerConfig,
  ExternalApiServerStatus,
  PromaPermissionMode,
  SDKMessage,
  SessionApiTokenRecord,
  UpdateExternalApiConfigInput,
  WeChatBridgeState,
} from '@proma/shared'
import { getConfigDir } from './config-paths'
import { agentEventBus, isAgentSessionBusy, runAgentHeadless, stopAgent } from './agent-service'
import {
  createAgentSession,
  deleteAgentSession,
  getAgentSessionMeta,
  getAgentSessionSDKMessages,
  listAgentSessions,
} from './agent-session-manager'
import { extractFinalAssistantText, isPartialSDKMessage } from './bridge-agent-message-utils'
import { getSettings } from './settings-service'
import { getEnabledModels, listSwitchableChannels } from './bridge-model-utils'
import { wechatBridge } from './wechat-bridge'
import {
  getExternalApiConfig,
  hasAnyExternalApiTokens,
  updateExternalApiConfig,
  verifySessionApiToken,
  type VerifyTokenResult,
} from './external-api-token-store'

const MAX_BODY_BYTES = 4 * 1024 * 1024 // 4 MiB
const DEFAULT_RUN_TIMEOUT_MS = 10 * 60 * 1000 // 10 min
const MAX_PORT_PROBE_ATTEMPTS = 20
const MAX_TRACKED_RUNS = 200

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
  deleteSession: (sessionId: string) => void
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
      onComplete: () => void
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
}

interface RunExecutionResult {
  runId: string
  sessionId: string
  status: 'completed' | 'failed' | 'timeout'
  text: string
  error?: string
  durationMs: number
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
}

function isValidWebhookUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim()) return false
  try {
    const parsed = new URL(value.trim())
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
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
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 10_000)
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers,
          body,
          signal: controller.signal,
        })
        if (res.ok) return
        lastErr = new Error(`Webhook HTTP ${res.status}`)
      } finally {
        clearTimeout(timer)
      }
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

function createDefaultDeps(): ExternalApiServerDeps {
  return {
    getConfigDir,
    getConfig: () => getExternalApiConfig(),
    verifyToken: (rawToken, expectedSessionId) => verifySessionApiToken(rawToken, expectedSessionId),
    listSessions: listAgentSessions,
    createSession: (input) => createAgentSession(input.title, input.channelId, input.workspaceId, input.modelId),
    deleteSession: deleteAgentSession,
    getSessionMeta: getAgentSessionMeta,
    getSessionMessages: getAgentSessionSDKMessages,
    isSessionBusy: isAgentSessionBusy,
    stopSession: stopAgent,
    resolveModelTarget: defaultResolveModelTarget,
    subscribeEvents: (handler) => agentEventBus.on(handler),
    runHeadless: (input, callbacks) => runAgentHeadless(input, callbacks),
    dispatchWebhook: defaultDispatchWebhook,
    wechat: {
      getStatus: () => wechatBridge.getStatus(),
      listBindings: () => wechatBridge.listBindings(),
      start: () => wechatBridge.start(),
      stop: () => wechatBridge.stop(),
      bindChatToSession: (chatId, sessionId) => wechatBridge.bindChatToSession(chatId, sessionId),
      sendText: (params) => wechatBridge.sendExternalText(params),
    },
  }
}

function setCorsHeaders(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, x-api-key')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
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

function writeSseEvent(res: ServerResponse, eventName: string, data: unknown): void {
  if (res.writableEnded) return
  res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`)
}

function writeOpenAiSseChunk(res: ServerResponse, chunk: unknown): void {
  if (res.writableEnded) return
  res.write(`data: ${JSON.stringify(chunk)}\n\n`)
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

    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length
      if (totalBytes > MAX_BODY_BYTES) {
        reject(new Error('BODY_TOO_LARGE'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })

    req.on('end', () => {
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

function summarizeSdkMessages(messages: SDKMessage[], limit: number): Array<{
  uuid?: string
  role: 'user' | 'assistant'
  text: string
}> {
  const items: Array<{ uuid?: string; role: 'user' | 'assistant'; text: string }> = []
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

  constructor(deps?: Partial<ExternalApiServerDeps>) {
    this.deps = { ...createDefaultDeps(), ...deps }
  }

  private trackRun(record: TrackedRunRecord): void {
    this.trackedRuns.set(record.runId, record)
    if (this.trackedRuns.size > MAX_TRACKED_RUNS) {
      const oldestKey = this.trackedRuns.keys().next().value
      if (oldestKey) this.trackedRuns.delete(oldestKey)
    }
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
      writeFileSync(filePath, `${JSON.stringify({
        pid: process.pid,
        host,
        port,
        baseUrl: `http://${host}:${port}`,
        startedAt: Date.now(),
      }, null, 2)}\n`, 'utf-8')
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

    const config = this.deps.getConfig()
    const host = override?.host ?? config.host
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

  async stop(): Promise<void> {
    const srv = this.server
    this.server = null
    this.listeningHost = null
    this.listeningPort = null
    this.removeDiscoveryFile()
    if (!srv) return

    await new Promise<void>((resolve) => {
      srv.close(() => resolve())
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
          data: sessions.map((meta) => ({
            id: `proma-session:${meta.id}`,
            object: 'model',
            created: Math.floor(meta.createdAt / 1000),
            owned_by: 'proma',
          })),
        })
        return
      }
      const meta = this.deps.getSessionMeta(token.sessionId)
      sendJson(res, 200, {
        object: 'list',
        data: [
          {
            id: `proma-session:${token.sessionId}`,
            object: 'model',
            created: Math.floor((meta?.createdAt ?? token.createdAt) / 1000),
            owned_by: 'proma',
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
      const runId = decodeURIComponent(runMatch[1]!)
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

    const sessionMatch = pathname.match(/^\/v1\/sessions\/([^/]+)(?:\/(messages|runs|stop))?$/)
    if (sessionMatch) {
      const sessionId = decodeURIComponent(sessionMatch[1]!)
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
        })
        return
      }

      if (!action && method === 'DELETE') {
        if (token.scope !== 'global') {
          sendError(res, 403, 'global_scope_required', '删除会话需要全局编排 API Key')
          return
        }
        this.deps.stopSession(sessionId)
        this.deps.deleteSession(sessionId)
        sendJson(res, 200, { ok: true, sessionId })
        return
      }

      if (action === 'messages' && method === 'GET') {
        const rawLimit = Number(url.searchParams.get('limit') ?? '50')
        const limit = Number.isFinite(rawLimit) ? rawLimit : 50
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
      sendError(res, 400, 'invalid_webhook_url', 'webhookUrl 必须是合法的 http:// 或 https:// 地址')
      return
    }
    const timeoutMs = typeof body.timeoutMs === 'number' && body.timeoutMs > 0
      ? Math.min(body.timeoutMs, 30 * 60 * 1000)
      : DEFAULT_RUN_TIMEOUT_MS
    const concurrency = body.concurrency === 'reject' || body.concurrency === 'queue'
      ? body.concurrency
      : token.concurrencyPolicy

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
          const summaryText = result.status === 'completed'
            ? (result.text || '任务已完成（无文本输出）')
            : `❌ 异步任务执行失败 (${result.status}): ${result.error ?? '未知错误'}`
          try {
            await this.deps.wechat.sendText({
              chatId: notifyWeChatChatId,
              sessionId: result.sessionId,
              text: summaryText,
            })
          } catch (error) {
            console.warn(`[ExternalAPI] 异步任务完成后推送微信失败 (${result.sessionId}):`, error)
          }
        }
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

      const result = await this.enqueueOrExecuteRun(meta, token, modelTarget, message, timeoutMs, {
        onStarted: (runId) => writeSseEvent(res, 'run.started', { runId, sessionId: meta.id }),
        onTextDelta: (runId, delta) => writeSseEvent(res, 'text.delta', { runId, delta }),
        onThinkingDelta: (runId, delta) => writeSseEvent(res, 'thinking.delta', { runId, delta }),
        onToolStart: (runId, id, name) => writeSseEvent(res, 'tool.start', { runId, id, name }),
        onToolEnd: (runId, id, name) => writeSseEvent(res, 'tool.end', { runId, id, name }),
      })

      if (result.status === 'completed') {
        writeSseEvent(res, 'run.completed', result)
      } else {
        writeSseEvent(res, 'run.error', result)
      }
      if (!res.writableEnded) res.end()
      return
    }

    const result = await this.enqueueOrExecuteRun(meta, token, modelTarget, message, timeoutMs)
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
      const contextToken = typeof body.contextToken === 'string' && body.contextToken.trim() ? body.contextToken.trim() : undefined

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

      try {
        const sent = await this.deps.wechat.sendText({
          chatId: requestedChatId,
          sessionId: effectiveSessionId,
          text,
          contextToken,
        })
        sendJson(res, 200, { ok: true, ...sent })
      } catch (error) {
        sendError(res, 400, 'wechat_send_failed', error instanceof Error ? error.message : String(error))
      }
      return
    }

    sendError(res, 404, 'not_found', `未知微信通道路由: ${method} ${pathname}`)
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

      const result = await this.enqueueOrExecuteRun(meta, token, modelTarget, prompt, DEFAULT_RUN_TIMEOUT_MS, {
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
        choices: [{ index: 0, delta: {}, finish_reason: result.status === 'completed' ? 'stop' : 'length' }],
      })
      if (!res.writableEnded) {
        res.write('data: [DONE]\n\n')
        res.end()
      }
      return
    }

    const result = await this.enqueueOrExecuteRun(meta, token, modelTarget, prompt, DEFAULT_RUN_TIMEOUT_MS)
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
    hooks?: {
      runId?: string
      onStarted?: (runId: string) => void
      onTextDelta?: (runId: string, delta: string) => void
      onThinkingDelta?: (runId: string, delta: string) => void
      onToolStart?: (runId: string, id: string, name: string) => void
      onToolEnd?: (runId: string, id: string, name: string) => void
    },
  ): Promise<RunExecutionResult> {
    const prev = this.sessionQueues.get(meta.id) ?? Promise.resolve()
    let release!: () => void
    const currentGate = new Promise<void>((resolve) => { release = resolve })
    const chained = prev.catch(() => {}).then(() => currentGate)
    this.sessionQueues.set(meta.id, chained)

    return prev
      .catch(() => {})
      .then(() => this.executeRun(meta, token, modelTarget, message, timeoutMs, hooks))
      .finally(() => {
        release()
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
    hooks?: {
      runId?: string
      onStarted?: (runId: string) => void
      onTextDelta?: (runId: string, delta: string) => void
      onThinkingDelta?: (runId: string, delta: string) => void
      onToolStart?: (runId: string, id: string, name: string) => void
      onToolEnd?: (runId: string, id: string, name: string) => void
    },
  ): Promise<RunExecutionResult> {
    const runId = hooks?.runId ?? randomUUID()
    const startedAt = Date.now()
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

      const finish = (status: RunExecutionResult['status'], error?: string): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        unsubscribe()
        const text = finalMessageText || streamedText
        const durationMs = Date.now() - startedAt
        const existing = this.trackedRuns.get(runId)
        if (existing) {
          existing.status = status
          existing.text = text
          if (error) existing.error = error
          existing.durationMs = durationMs
          existing.finishedAt = Date.now()
        }
        resolve({
          runId,
          sessionId: meta.id,
          status,
          text,
          ...(error ? { error } : {}),
          durationMs,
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
        onComplete: () => {
          if (runError) {
            finish('failed', runError)
          } else {
            finish('completed')
          }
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
  if (!config.enabled) {
    updateExternalApiConfig({ enabled: true })
  }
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
