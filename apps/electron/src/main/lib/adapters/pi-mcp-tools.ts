/**
 * Pi Runtime 用户 MCP 工具桥接层
 *
 * Claude runtime 继续使用 Claude Agent SDK 原生 mcpServers；Pi SDK 当前没有等价
 * mcpServers 参数，因此 Proma 在主进程连接用户配置的 MCP server，并把 MCP tools
 * 映射成 Pi customTools。
 */

import { createHash } from 'node:crypto'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { AgentToolResult } from '@earendil-works/pi-agent-core'
import type { TextContent, ImageContent } from '@earendil-works/pi-ai'
import type { TSchema } from 'typebox'
import { Type } from 'typebox'
import { createManagedProxyFetch, type ManagedProxyFetch } from '../proxy-fetch'
import { sanitizeToolResultImageContent } from '../image-content-validation'

const DEFAULT_MCP_REQUEST_TIMEOUT_MS = 60_000
const DEFAULT_MCP_STARTUP_TIMEOUT_MS = 30_000
const OPTIONAL_MCP_BOOTSTRAP_TIMEOUT_MS = 500
/**
 * required MCP 连接失败后的冷却窗口。冷却期内按可选服务器处理（本回合最多等
 * bootstrap 窗口，后台继续重连），避免失效服务器让每轮 Agent 请求都阻塞完整的
 * 握手超时（默认 30s connect + 60s listTools）。
 */
const REQUIRED_MCP_FAILURE_COOLDOWN_MS = 2 * 60_000
/** 失败冷却表的防御性上限；超出时淘汰最旧记录，避免配置频繁变更导致无限增长。 */
const REQUIRED_MCP_FAILURE_CACHE_LIMIT = 64
const HTTP_SESSION_REJECTION_PATTERN = /missing session id|no valid session id provided|mcp-session-id header is required/i
const transportProxyFetches = new WeakMap<Transport, ManagedProxyFetch>()

/** required MCP 最近一次工具发现失败的时间（key: serverName + 配置摘要）。 */
const requiredMcpFailureTimestamps = new Map<string, number>()

function markRequiredMcpFailure(key: string): void {
  if (requiredMcpFailureTimestamps.size >= REQUIRED_MCP_FAILURE_CACHE_LIMIT) {
    const oldestKey = requiredMcpFailureTimestamps.keys().next().value
    if (oldestKey !== undefined) requiredMcpFailureTimestamps.delete(oldestKey)
  }
  requiredMcpFailureTimestamps.set(key, Date.now())
}

interface PiMcpServerConfig {
  type?: unknown
  command?: unknown
  args?: unknown
  env?: unknown
  url?: unknown
  headers?: unknown
  startup_timeout_sec?: unknown
  timeout?: unknown
  proxyUrl?: unknown
  required?: unknown
}

type PiMcpServers = Record<string, Record<string, unknown>>

type McpToolInfo = Awaited<ReturnType<Client['listTools']>>['tools'][number]

type McpCallToolResult = Awaited<ReturnType<Client['callTool']>>

interface McpConnection {
  client: Client
  transport: Transport
  close: () => Promise<void>
  proxyFetch?: ManagedProxyFetch
  tools?: McpToolInfo[]
  toolsPromise?: Promise<McpToolInfo[]>
}

interface McpConnectionEntry {
  promise: Promise<McpConnection>
  activeLeases: number
  stale: boolean
  closed: boolean
}

interface McpConnectionLease {
  key: string
  entry: McpConnectionEntry
  connection: McpConnection
}

interface McpToolBinding {
  serverName: string
  originalToolName: string
  tool: McpToolInfo
  manager: PiMcpClientManager
  managerConfig: PiMcpServerConfig
}

function stableStringify(value: unknown): string {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const obj = value as Record<string, unknown>
  return `{${Object.keys(obj).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`).join(',')}}`
}

function configHash(config: unknown): string {
  return createHash('sha256').update(stableStringify(config)).digest('hex').slice(0, 16)
}

function normalizeToolSegment(segment: string): string {
  const normalized = segment.replace(/[^A-Za-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '')
  if (!normalized) return 'unnamed'
  return /^[A-Za-z_]/.test(normalized) ? normalized : `_${normalized}`
}

function mcpToolName(serverName: string, toolName: string): string {
  return `mcp__${normalizeToolSegment(serverName)}__${normalizeToolSegment(toolName)}`
}

function getHeaders(config: PiMcpServerConfig): Record<string, string> | undefined {
  if (!config.headers || typeof config.headers !== 'object') return undefined
  const headers: Record<string, string> = {}
  for (const [key, value] of Object.entries(config.headers as Record<string, unknown>)) {
    if (typeof value === 'string') headers[key] = value
  }
  return Object.keys(headers).length > 0 ? headers : undefined
}

function getTimeoutMs(config: PiMcpServerConfig): number {
  const timeoutSec = typeof config.startup_timeout_sec === 'number'
    ? config.startup_timeout_sec
    : typeof config.timeout === 'number'
      ? config.timeout
      : undefined
  if (!timeoutSec || !Number.isFinite(timeoutSec) || timeoutSec <= 0) return DEFAULT_MCP_STARTUP_TIMEOUT_MS
  return timeoutSec * 1000
}

function getProxyFetch(config: PiMcpServerConfig): ManagedProxyFetch | undefined {
  return typeof config.proxyUrl === 'string' && config.proxyUrl.trim()
    ? createManagedProxyFetch(config.proxyUrl)
    : undefined
}

function createTransport(name: string, config: PiMcpServerConfig): Transport | undefined {
  const type = config.type
  if (type === 'stdio') {
    if (typeof config.command !== 'string' || !config.command.trim()) {
      console.warn(`[Pi MCP] MCP 服务器 ${name} 缺少 command，已跳过`)
      return undefined
    }
    const env = typeof config.env === 'object' && config.env
      ? Object.fromEntries(Object.entries(config.env as Record<string, unknown>).filter(([, value]) => typeof value === 'string')) as Record<string, string>
      : undefined
    return new StdioClientTransport({
      command: config.command,
      args: Array.isArray(config.args) ? config.args.filter((arg): arg is string => typeof arg === 'string') : undefined,
      env,
      stderr: 'inherit',
    })
  }

  if (type === 'http') {
    if (typeof config.url !== 'string' || !config.url.trim()) {
      console.warn(`[Pi MCP] MCP 服务器 ${name} 缺少 url，已跳过`)
      return undefined
    }
    const headers = getHeaders(config)
    const proxyFetch = getProxyFetch(config)
    const transport = new StreamableHTTPClientTransport(new URL(config.url), {
      requestInit: headers ? { headers } : undefined,
      fetch: proxyFetch?.fetch,
    })
    if (proxyFetch) transportProxyFetches.set(transport, proxyFetch)
    return transport
  }

  if (type === 'sse') {
    if (typeof config.url !== 'string' || !config.url.trim()) {
      console.warn(`[Pi MCP] MCP 服务器 ${name} 缺少 url，已跳过`)
      return undefined
    }
    const headers = getHeaders(config)
    const proxyFetch = getProxyFetch(config)
    const transport = new SSEClientTransport(new URL(config.url), {
      requestInit: headers ? { headers } : undefined,
      fetch: proxyFetch?.fetch,
      eventSourceInit: headers || proxyFetch
        ? ({
          fetch: (input: RequestInfo | URL, init?: RequestInit) => {
            const mergedHeaders = new Headers(init?.headers)
            for (const [key, value] of Object.entries(headers ?? {})) mergedHeaders.set(key, value)
            return (proxyFetch?.fetch ?? fetch)(input, { ...init, headers: mergedHeaders })
          },
        } as any)
        : undefined,
    })
    if (proxyFetch) transportProxyFetches.set(transport, proxyFetch)
    return transport
  }

  console.warn(`[Pi MCP] MCP 服务器 ${name} 使用暂不支持的类型 ${String(type)}，已跳过`)
  return undefined
}

function isObjectSchema(schema: unknown): schema is Record<string, unknown> {
  return !!schema && typeof schema === 'object' && !Array.isArray(schema)
}

function toTypeBoxSchema(schema: unknown): TSchema {
  if (!isObjectSchema(schema)) return Type.Object({})
  if (schema.type !== 'object') return Type.Object({})
  return Type.Unsafe(schema)
}

function stringifyForTool(content: unknown): string {
  if (typeof content === 'string') return content
  try {
    return JSON.stringify(content, null, 2)
  } catch {
    return String(content)
  }
}

function convertMcpResult(result: McpCallToolResult): AgentToolResult<unknown> {
  const content: Array<TextContent | ImageContent> = []

  if ('content' in result && Array.isArray(result.content)) {
    for (const block of result.content) {
      if (block.type === 'text') {
        content.push({ type: 'text', text: block.text })
      } else if (block.type === 'image') {
        content.push({ type: 'image', data: block.data, mimeType: block.mimeType })
      } else {
        content.push({ type: 'text', text: stringifyForTool(block) })
      }
    }
  } else if ('toolResult' in result) {
    content.push({ type: 'text', text: stringifyForTool(result.toolResult) })
  }

  if ('structuredContent' in result && result.structuredContent !== undefined) {
    content.push({ type: 'text', text: `structuredContent:\n${stringifyForTool(result.structuredContent)}` })
  }

  if (content.length === 0) {
    content.push({ type: 'text', text: stringifyForTool(result) })
  }

  if ('isError' in result && result.isError) {
    content.unshift({ type: 'text', text: 'MCP tool returned isError=true.' })
  }

  return {
    content: sanitizeToolResultImageContent(content),
    details: result,
  } as AgentToolResult<unknown>
}

/**
 * Optional MCP 服务首次连接在后台继续；首轮消息最多为它等待短暂的 bootstrap 窗口。
 * 连接完成后，manager 会缓存 tools，后续回合直接复用，不会重复冷启动 stdio 进程。
 */
async function listOptionalMcpTools(
  manager: PiMcpClientManager,
  serverName: string,
  config: PiMcpServerConfig,
): Promise<McpToolInfo[] | undefined> {
  const toolsPromise = manager.listTools(serverName, config)
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      toolsPromise,
      new Promise<undefined>((resolve) => {
        timeout = setTimeout(() => resolve(undefined), OPTIONAL_MCP_BOOTSTRAP_TIMEOUT_MS)
      }),
    ])
  } finally {
    if (timeout) clearTimeout(timeout)
  }
}

/**
 * Required MCP 需要等待真实握手结果，保证刚连接/刚变更配置的服务器在本回合即可用。
 * 但一旦最近一次工具发现失败过，冷却期内回落到 optional 竞态（后台继续重连），
 * 避免断网、失效凭据或异常服务器反复阻塞后续每一轮消息。冷却期内的后台重连一旦
 * 成功，立即退出冷却并恢复 required 语义。
 */
async function listRequiredMcpTools(
  manager: PiMcpClientManager,
  serverName: string,
  config: PiMcpServerConfig,
): Promise<McpToolInfo[] | undefined> {
  const failureKey = `${serverName}:${configHash(config)}`
  const failedAt = requiredMcpFailureTimestamps.get(failureKey)
  if (failedAt !== undefined && Date.now() - failedAt < REQUIRED_MCP_FAILURE_COOLDOWN_MS) {
    const tools = await listOptionalMcpTools(manager, serverName, config)
    if (tools) requiredMcpFailureTimestamps.delete(failureKey)
    return tools
  }
  try {
    const tools = await manager.listTools(serverName, config)
    requiredMcpFailureTimestamps.delete(failureKey)
    return tools
  } catch (error) {
    markRequiredMcpFailure(failureKey)
    console.warn(
      `[Pi MCP] required MCP 服务器 ${serverName} 连接失败，${REQUIRED_MCP_FAILURE_COOLDOWN_MS / 1000}s 冷却期内将按可选服务器处理`,
      error,
    )
    throw error
  }
}

class PiMcpClientManager {
  private readonly connections = new Map<string, McpConnectionEntry>()
  private lifecycleGeneration = 0

  /**
   * 关闭所有活跃的 MCP 连接，释放 stdio 子进程和网络资源。
   * 应在 app quit 或 agent session 结束时调用。
   */
  async dispose(): Promise<void> {
    this.lifecycleGeneration += 1
    const entries = [...this.connections.values()]
    this.connections.clear()
    requiredMcpFailureTimestamps.clear()
    await Promise.allSettled(
      entries.map(async (entry) => {
        try {
          const conn = await entry.promise
          await conn.close()
        } catch {
          // 连接本身就失败了，忽略
        }
      }),
    )
  }

  async listTools(serverName: string, config: PiMcpServerConfig): Promise<McpToolInfo[]> {
    return this.executeWithSessionRecovery(serverName, config, undefined, async (connection) => {
      if (connection.tools) return connection.tools
      if (!connection.toolsPromise) {
        connection.toolsPromise = connection.client.listTools(undefined, { timeout: DEFAULT_MCP_REQUEST_TIMEOUT_MS })
          .then((result) => {
            connection.tools = result.tools
            return result.tools
          })
          .catch((error) => {
            connection.toolsPromise = undefined
            throw error
          })
      }
      return connection.toolsPromise
    })
  }

  async callTool(serverName: string, config: PiMcpServerConfig, toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallToolResult> {
    return this.executeWithSessionRecovery(serverName, config, signal, (connection) =>
      connection.client.callTool(
        { name: toolName, arguments: args },
        undefined,
        { signal, timeout: DEFAULT_MCP_REQUEST_TIMEOUT_MS, resetTimeoutOnProgress: true },
      ))
  }

  private async executeWithSessionRecovery<T>(
    serverName: string,
    config: PiMcpServerConfig,
    signal: AbortSignal | undefined,
    operation: (connection: McpConnection) => Promise<T>,
  ): Promise<T> {
    const lifecycleGeneration = this.lifecycleGeneration
    const lease = await this.acquireConnection(serverName, config)
    let leaseReleased = false
    try {
      try {
        return await operation(lease.connection)
      } catch (error) {
        if (!this.isRejectedHttpSession(error, lease.connection)) {
          throw error
        }

        this.markConnectionStale(lease)
        await this.releaseConnection(lease)
        leaseReleased = true
        if (signal?.aborted || this.lifecycleGeneration !== lifecycleGeneration) throw error

        console.info(`[Pi MCP] MCP 服务器 ${serverName} Session 已失效，正在重新握手`)

        const replacement = await this.acquireConnection(serverName, config)
        try {
          try {
            return await operation(replacement.connection)
          } catch (retryError) {
            if (this.isRejectedHttpSession(retryError, replacement.connection)) {
              this.markConnectionStale(replacement)
            }
            throw retryError
          }
        } finally {
          await this.releaseConnection(replacement)
        }
      }
    } finally {
      if (!leaseReleased) {
        await this.releaseConnection(lease)
      }
    }
  }

  private isRejectedHttpSession(error: unknown, connection: McpConnection): boolean {
    if (!(connection.transport instanceof StreamableHTTPClientTransport)) return false
    if (connection.transport.sessionId === undefined) return false
    if (!(error instanceof StreamableHTTPError)) return false
    if (error.code === 404) return true
    return error.code === 400 && HTTP_SESSION_REJECTION_PATTERN.test(error.message)
  }

  private async acquireConnection(serverName: string, config: PiMcpServerConfig): Promise<McpConnectionLease> {
    const key = `${serverName}:${configHash(config)}`
    let entry = this.connections.get(key)

    if (!entry) {
      let createdEntry!: McpConnectionEntry
      const promise = this.createConnection(serverName, config, () => {
        createdEntry.stale = true
        createdEntry.closed = true
        if (this.connections.get(key) === createdEntry) {
          this.connections.delete(key)
        }
      }).catch((error) => {
        createdEntry.stale = true
        if (this.connections.get(key) === createdEntry) {
          this.connections.delete(key)
        }
        throw error
      })
      createdEntry = {
        promise,
        activeLeases: 0,
        stale: false,
        closed: false,
      }
      entry = createdEntry
      this.connections.set(key, entry)
    }

    entry.activeLeases += 1
    try {
      return {
        key,
        entry,
        connection: await entry.promise,
      }
    } catch (error) {
      entry.activeLeases -= 1
      throw error
    }
  }

  private markConnectionStale(lease: McpConnectionLease): void {
    lease.entry.stale = true
    if (this.connections.get(lease.key) === lease.entry) {
      this.connections.delete(lease.key)
    }
  }

  private async releaseConnection(lease: McpConnectionLease): Promise<void> {
    lease.entry.activeLeases -= 1
    if (!lease.entry.stale || lease.entry.closed || lease.entry.activeLeases > 0) return
    try {
      await lease.connection.close()
    } catch {
      // Session 已由服务端终止，关闭旧 transport 失败不影响重新握手。
    }
  }

  private async createConnection(
    serverName: string,
    config: PiMcpServerConfig,
    onClose: () => void,
  ): Promise<McpConnection> {
    const transport = createTransport(serverName, config)
    if (!transport) throw new Error(`无法创建 MCP transport: ${serverName}`)
    const proxyFetch = transportProxyFetches.get(transport)

    const client = new Client({ name: 'proma-pi-agent-mcp-bridge', version: '0.1.0' }, { capabilities: {} })
    try {
      await client.connect(transport, { timeout: getTimeoutMs(config) })
    } catch (error) {
      try { await transport.close() } catch { /* connection setup already failed */ }
      await proxyFetch?.close()
      throw error
    }

    let closing = false

    const previousOnError = transport.onerror
    transport.onerror = (error) => {
      previousOnError?.(error)
      if (!closing) {
        console.warn(`[Pi MCP] MCP 服务器 ${serverName} transport error:`, error)
      }
    }
    const previousOnClose = transport.onclose
    transport.onclose = () => {
      closing = true
      previousOnClose?.()
      onClose()
    }

    return {
      client,
      transport,
      close: async () => {
        closing = true
        try {
          await transport.close()
        } finally {
          await proxyFetch?.close()
        }
      },
    }
  }
}

const manager = new PiMcpClientManager()

/**
 * 把 MCP `Tool.annotations` 转成 Pi `ToolDefinition.annotations`。
 *
 * Pi 的注解结构没有 MCP 的 `title` 字段，因此只搬运四个布尔提示；
 * 全部缺省时返回 undefined，保持“无注解工具”与旧行为完全一致。
 */
export function toPiToolAnnotations(
  annotations: McpToolInfo['annotations'],
): ToolDefinition['annotations'] | undefined {
  if (!annotations || typeof annotations !== 'object') return undefined

  const hints: NonNullable<ToolDefinition['annotations']> = {}
  if (typeof annotations.readOnlyHint === 'boolean') hints.readOnlyHint = annotations.readOnlyHint
  if (typeof annotations.destructiveHint === 'boolean') hints.destructiveHint = annotations.destructiveHint
  if (typeof annotations.idempotentHint === 'boolean') hints.idempotentHint = annotations.idempotentHint
  if (typeof annotations.openWorldHint === 'boolean') hints.openWorldHint = annotations.openWorldHint

  return Object.keys(hints).length > 0 ? hints : undefined
}

/** namespace 描述里最多列出的工具数：足够描述服务器用途，又不让检索文本被单个大服务器淹没。 */
const MCP_NAMESPACE_DESCRIPTION_MAX_TOOLS = 8
/** 单个工具在 namespace 描述里的用途片段上限（字符）。 */
const MCP_NAMESPACE_TOOL_PURPOSE_MAX_CHARS = 80

/** 把多行描述压成一行并截断，避免 namespace 描述携带整段 MCP 文档。 */
function toOneLineSummary(text: string, maxChars: number): string {
  const singleLine = text.replace(/\s+/g, ' ').trim()
  if (singleLine.length <= maxChars) return singleLine
  return `${singleLine.slice(0, maxChars - 1).trimEnd()}…`
}

/**
 * 生成 MCP 服务器的 namespace 描述：服务器名 + 各工具用途。
 *
 * `tool_search` 的 BM25 把 namespace 的 name/description/instructions 单独作为一个字段，
 * 因此这里的内容用来帮模型按“服务器/领域”找到工具，工具自身的用途仍由工具 description 承担。
 */
export function describePiMcpNamespace(
  serverName: string,
  serverTools: readonly { name: string; description?: string }[],
): string {
  const purposes = serverTools.slice(0, MCP_NAMESPACE_DESCRIPTION_MAX_TOOLS).map((tool) => {
    const rawDescription = typeof tool.description === 'string' ? tool.description : ''
    const purpose = rawDescription ? toOneLineSummary(rawDescription, MCP_NAMESPACE_TOOL_PURPOSE_MAX_CHARS) : ''
    return purpose ? `${tool.name}: ${purpose}` : tool.name
  })
  const omitted = serverTools.length - purposes.length
  const omittedSuffix = omitted > 0 ? `; +${omitted} more tools` : ''
  const toolText = purposes.length > 0 ? purposes.join('; ') : 'no tools listed'
  return `MCP server ${serverName}: ${toolText}${omittedSuffix}`
}

/**
 * MCP 工具的 tool_search 声明字段。
 *
 * - `deferForToolSearch !== true`：返回空对象，调用方展开后不带 `exposure` / `namespace`，
 *   与启用按需声明之前的行为完全一致（工具按 `direct` 默认曝光直接声明）。
 * - `deferForToolSearch === true`：工具注册但不声明（`exposure: 'deferred'`），
 *   由 `tool_search` 检索后通过激活进入声明列表；`namespace` 的 name 与工具名前缀
 *   `mcp__<server>` 一致，使 namespace 名与工具名共享词元。
 */
export function buildPiMcpToolSearchFields(
  serverName: string,
  namespaceDescription: string | undefined,
  deferForToolSearch?: boolean,
): Pick<ToolDefinition, 'exposure' | 'namespace'> {
  if (deferForToolSearch !== true) return {}
  return {
    exposure: 'deferred',
    namespace: {
      name: `mcp__${normalizeToolSegment(serverName)}`,
      ...(namespaceDescription ? { description: namespaceDescription } : {}),
    },
  }
}

/**
 * 在 adapter 内给**用户 MCP 工具**补 deferred 曝光（任意模型）。
 *
 * tool_search 检索对任意模型可用：SDK 的 deferred 排除与 setActiveTools 激活都不受
 * compat 门控，supportsToolSearch 只优化 provider 层增量声明。defer 必须与 tool_search
 * 注册绑定，否则工具既不声明也无法检索。
 *
 * `allowed` 是 orchestrator 传入的用户 MCP 工具名白名单：只有白名单内的工具才 defer。
 * 内置 planning/automation 产品工具也用 mcp__ 前缀，但不在白名单里，故永不裁剪。
 * 非 `mcp__` 工具、不在白名单的工具、已带 exposure 的工具都原样返回。
 */
export function deferMcpToolsForToolSearch(tools: readonly ToolDefinition[], allowed: ReadonlySet<string>): ToolDefinition[] {
  const serverOf = (tool: ToolDefinition): string | undefined => {
    if (!tool.name.startsWith('mcp__')) return undefined
    const rest = tool.name.slice(5)
    const separator = rest.indexOf('__')
    return separator > 0 ? rest.slice(0, separator) : undefined
  }
  const isDeferrable = (tool: ToolDefinition): boolean =>
    allowed.has(tool.name) && serverOf(tool) !== undefined && tool.exposure === undefined
  const byServer = new Map<string, { name: string; description?: string }[]>()
  for (const tool of tools) {
    if (!isDeferrable(tool)) continue
    const serverName = serverOf(tool)!
    const entry = { name: tool.name.slice(5 + serverName.length + 2), description: tool.description }
    byServer.set(serverName, [...(byServer.get(serverName) ?? []), entry])
  }
  return tools.map((tool) => {
    if (!isDeferrable(tool)) return tool
    const serverName = serverOf(tool)!
    return {
      ...tool,
      exposure: 'deferred' as const,
      namespace: {
        name: `mcp__${serverName}`,
        description: describePiMcpNamespace(serverName, byServer.get(serverName) ?? []),
      },
    }
  })
}

/**
 * 防御性兜底：剥掉 MCP 工具上任何 deferred 曝光与 namespace。
 *
 * defer 的唯一合法入口是 adapter 的 useToolSearch（会话配了 MCP 工具）判定，且必须
 * 同时注册 tool_search。若未来有调用方误对 buildPiMcpTools 传 deferForToolSearch，
 * 而 adapter 又未注册 tool_search，工具会既不声明也无法检索。这里把该组合拦下。
 */
export function stripMcpToolSearchFields(tools: readonly ToolDefinition[]): ToolDefinition[] {
  return tools.map((tool) => {
    if (!tool.name.startsWith('mcp__')) return tool
    if (tool.exposure === undefined && tool.namespace === undefined) return tool
    const { exposure: _exposure, namespace: _namespace, ...rest } = tool
    return rest as ToolDefinition
  })
}

interface PiMcpToolDefinitionOptions {
  /** 见 {@link buildPiMcpToolSearchFields}。 */
  deferForToolSearch?: boolean
  /** 仅 `deferForToolSearch` 生效时使用，来自 {@link describePiMcpNamespace}。 */
  namespaceDescription?: string
}

function createPiMcpToolDefinition(binding: McpToolBinding, options?: PiMcpToolDefinitionOptions): ToolDefinition {
  const toolName = mcpToolName(binding.serverName, binding.originalToolName)
  const description = binding.tool.description || `Call MCP tool ${binding.originalToolName} from server ${binding.serverName}`
  const annotations = toPiToolAnnotations(binding.tool.annotations)
  const toolSearchFields = buildPiMcpToolSearchFields(
    binding.serverName,
    options?.namespaceDescription,
    options?.deferForToolSearch,
  )

  return {
    name: toolName,
    label: toolName,
    description,
    promptSnippet: `${toolName}: ${description}`,
    parameters: toTypeBoxSchema(binding.tool.inputSchema),
    ...(annotations ? { annotations } : {}),
    ...toolSearchFields,
    async execute(_toolCallId, params, signal) {
      const args = isObjectSchema(params) ? params as Record<string, unknown> : {}
      const result = await binding.manager.callTool(binding.serverName, binding.managerConfig, binding.originalToolName, args, signal)
      return convertMcpResult(result)
    },
  } as ToolDefinition
}

export interface BuildPiMcpToolsOptions {
  /**
   * 为 true 时把每个 MCP 工具标成 `deferred` 并挂上服务器 namespace，交给 `tool_search`
   * 按需激活（见 {@link buildPiMcpToolSearchFields}）。默认关闭，行为与之前一致。
   *
   * @deprecated 不要在 orchestrator 用这个开关。defer 的唯一合法入口是 adapter 的
   * `deferMcpToolsForToolSearch`（按会话是否配了 MCP 工具判定，任意模型可用）。
   * 在这里打开而 adapter 又未注册 tool_search 时，MCP 工具会既不声明也无法检索。
   * 保留参数仅为兼容，新代码不要传。
   */
  deferForToolSearch?: boolean
}

/**
 * 将 Proma 已构建的 MCP server 配置转换为 Pi customTools。
 *
 * 注意：本函数仅供 Pi runtime 使用；Claude runtime 仍直接把 mcpServers 交给
 * Claude Agent SDK，不经过这里。
 */
export async function buildPiMcpTools(
  mcpServers: PiMcpServers,
  proxyUrl?: string,
  options?: BuildPiMcpToolsOptions,
): Promise<ToolDefinition[]> {
  const tools: ToolDefinition[] = []
  const proxiedServers = proxyUrl
    ? Object.fromEntries(Object.entries(mcpServers).map(([name, config]) => {
      const type = (config as PiMcpServerConfig).type
      return [name, {
        ...config,
        ...(type === 'http' || type === 'sse' ? { proxyUrl } : {}),
      }]
    })) as PiMcpServers
    : mcpServers
  const seenToolNames = new Set<string>()

  // 并行连接所有 MCP 服务器，避免串行等待导致启动慢
  const entries = Object.entries(proxiedServers).filter(([, rawConfig]) => {
    const type = (rawConfig as PiMcpServerConfig).type
    return type === 'stdio' || type === 'http' || type === 'sse'
  })

  const results = await Promise.allSettled(
    entries.map(async ([serverName, rawConfig]) => {
      const config = rawConfig as PiMcpServerConfig
      const mcpTools = config.required === false
        ? await listOptionalMcpTools(manager, serverName, config)
        : await listRequiredMcpTools(manager, serverName, config)
      if (!mcpTools) {
        console.info(`[Pi MCP] 可选 MCP 服务器 ${serverName} 尚在后台启动，本回合跳过`)
        return { serverName, config, mcpTools: [] }
      }
      return { serverName, config, mcpTools }
    }),
  )

  for (const result of results) {
    if (result.status === 'rejected') {
      console.warn('[Pi MCP] 连接或列出 MCP 服务器工具失败，已跳过:', result.reason)
      continue
    }
    const { serverName, config, mcpTools } = result.value
    const deferForToolSearch = options?.deferForToolSearch === true
    const namespaceDescription = deferForToolSearch ? describePiMcpNamespace(serverName, mcpTools) : undefined
    for (const tool of mcpTools) {
      const piToolName = mcpToolName(serverName, tool.name)
      if (seenToolNames.has(piToolName)) {
        console.warn(`[Pi MCP] 工具名冲突 ${piToolName}，已跳过 ${serverName}/${tool.name}`)
        continue
      }
      seenToolNames.add(piToolName)
      tools.push(createPiMcpToolDefinition({
        serverName,
        originalToolName: tool.name,
        tool,
        manager,
        managerConfig: config,
      }, { deferForToolSearch, namespaceDescription }))
    }
  }

  if (tools.length > 0) {
    const deferNote = options?.deferForToolSearch === true ? '（deferred，由 tool_search 按需激活）' : ''
    console.log(`[Pi MCP] 已桥接 ${tools.length} 个用户 MCP 工具到 Pi customTools${deferNote}`)
  }

  return tools
}

/**
 * 关闭所有 MCP 连接。应在 app quit 时调用以清理 stdio 子进程。
 */
export async function disposePiMcpConnections(): Promise<void> {
  await manager.dispose()
}
