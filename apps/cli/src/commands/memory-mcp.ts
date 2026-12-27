/**
 * `proma memory-mcp` — 面向跨工具外部 Agent（Claude Code / Codex CLI / Cursor / Antigravity）
 * 的独立 Stdio Memory MCP Server。
 *
 * 协议：JSON-RPC 2.0 over newline-delimited stdin/stdout（零外部依赖、零 Electron 依赖）。
 * 策略：
 * - 默认最小权限仅暴露 4 个只读工具：list_workspaces / context / search / inspect；
 * - 显式传入 `--allow-propose` 才追加 `proma_memory_propose`（候选队列，不改主记忆）；
 * - 显式传入 `--allow-write` 才追加 `proma_memory_update`（仅在线 API + Token 可用，绝不绕过主进程写盘）；
 * - Online 优先（Proma 正在运行且具备 Token 时走 `/v1/memory/*`），连接不可达或无 Token 时
 *   对只读 4 工具与 `propose` 自动平滑降级到 `memory-offline.ts`，返回 `mode: 'online' | 'offline'`。
 * - HTTP 业务错误（400/401/403/404/409）绝不降级，严守 Token 作用域与安全边界。
 */

import { createInterface } from 'node:readline'
import { boolFlag, strFlag } from '../args'
import {
  PromaApiClient,
  PromaApiError,
  readApiDiscoveryFile,
  type ApiMemoryFactOperation,
} from '../api-client'
import {
  getOfflineMemoryContext,
  inspectOfflineMemory,
  listOfflineMemoryWorkspaces,
  proposeOfflineMemory,
  resolveWorkspaceSlugByProjectRoot,
  searchOfflineMemory,
  type OfflineMemoryTier,
} from '../memory-offline'
import { EXIT_OK } from '../output'
import type { PathOptions } from '../paths'
import { register } from '../registry'

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

interface MemoryMcpToolDef {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface MemoryMcpBridge {
  allowPropose: boolean
  allowWrite: boolean
  defaultWorkspaceSlug?: string
  listWorkspaces: () => Promise<Record<string, unknown>>
  getContext: (opts: { workspaceSlug?: string; tier: OfflineMemoryTier }) => Promise<Record<string, unknown>>
  search: (opts: { query: string; workspaceSlug?: string; limit: number }) => Promise<Record<string, unknown>>
  inspect: (opts: { target: string; workspaceSlug?: string }) => Promise<Record<string, unknown>>
  propose: (input: {
    workspaceSlug: string
    rule: string
    evidence: string
    pitfall?: string
    target?: string
    source?: string
  }) => Promise<Record<string, unknown>>
  update: (input: {
    workspaceSlug?: string
    target: string
    revision: string
    operations: ApiMemoryFactOperation[]
    summary: string
  }) => Promise<Record<string, unknown>>
}

const MCP_PROTOCOL_VERSION = '2024-11-05'
const SUPPORTED_PROTOCOL_VERSIONS = new Set([MCP_PROTOCOL_VERSION, '2025-03-26', '2025-06-18'])
const VALID_TIERS = new Set<OfflineMemoryTier>(['main', 'subagent', 'headless'])
const VALID_OPS = new Set<ApiMemoryFactOperation['op']>([
  'add',
  'update',
  'remove',
  'upsert-section',
  'remove-section',
])

const READ_TOOLS: readonly MemoryMcpToolDef[] = [
  {
    name: 'proma_memory_list_workspaces',
    description: '列出当前可访问的 Proma 工作区记忆概况（slug、名称、绑定项目路径、主题数与字符数）。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'proma_memory_context',
    description: '获取分档有界记忆快照（全局画像 + 项目 MEMORY.md 路由索引）。未传 workspaceSlug 时自动按启动工作区匹配。',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceSlug: {
          type: 'string',
          description: '可选工作区 slug；省略时优先使用 --workspace 或 --project-root 自动匹配结果',
        },
        tier: {
          type: 'string',
          enum: ['main', 'subagent', 'headless'],
          description: '预算档位（默认 main：画像 1200 / 索引 1500；subagent：0 / 600；headless：400 / 600）',
        },
      },
    },
  },
  {
    name: 'proma_memory_search',
    description: '检索全局画像与项目记忆。在线模式优先使用 FTS5 混合检索（含小节标题与 1-hop 关联主题）；离线模式使用轻量词法检索。',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '检索关键词（中英文、版本号、文件路径等）',
        },
        workspaceSlug: {
          type: 'string',
          description: '可选工作区 slug；省略时优先使用默认/自动匹配的工作区',
        },
        limit: {
          type: 'number',
          description: '返回命中数上限（默认 20，最大 50）',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'proma_memory_inspect',
    description: '读取单个记忆目标的完整正文与 64 位 sha256 revision（支持 global-profile、MEMORY.md 或主题文件名如 architecture.md）。',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: '目标名称：global-profile、MEMORY.md 或具体主题文件名（如 notes.md）',
        },
        workspaceSlug: {
          type: 'string',
          description: '可选工作区 slug；target 为 global-profile 时无需传入',
        },
      },
      required: ['target'],
    },
  },
]

const PROPOSE_TOOL: MemoryMcpToolDef = {
  name: 'proma_memory_propose',
  description: '提交一条候选记忆到工作区持久化候选队列（.candidates/external-mcp.jsonl），不直接改动主记忆文件。',
  inputSchema: {
    type: 'object',
    properties: {
      workspaceSlug: {
        type: 'string',
        description: '目标工作区 slug；省略时使用默认/自动匹配工作区',
      },
      rule: {
        type: 'string',
        description: '提炼出的稳定事实、规则或经验结论',
      },
      evidence: {
        type: 'string',
        description: '支持该规则的具体证据、文件路径、命令或对话摘录',
      },
      pitfall: {
        type: 'string',
        description: '可选避坑说明或反例提醒',
      },
      target: {
        type: 'string',
        description: '可选建议写入的目标主题文件名（如 architecture.md）',
      },
      source: {
        type: 'string',
        description: '可选来源客户端标识（如 claude-code / codex / cursor）',
      },
    },
    required: ['rule', 'evidence'],
  },
}

const UPDATE_TOOL: MemoryMcpToolDef = {
  name: 'proma_memory_update',
  description: '通过增量 operations 更新指定记忆目标（必须提供 64 位 revision；拒绝整篇覆盖；仅在线模式 + Token 可用）。',
  inputSchema: {
    type: 'object',
    properties: {
      workspaceSlug: {
        type: 'string',
        description: '可选工作区 slug；target 为 global-profile 时无需传入',
      },
      target: {
        type: 'string',
        description: '目标名称：global-profile、MEMORY.md 或主题文件名',
      },
      revision: {
        type: 'string',
        description: '最近一次 inspect 返回的 64 位 sha256 revision',
      },
      operations: {
        type: 'array',
        description: '增量操作列表（add / update / remove / upsert-section / remove-section）',
        items: { type: 'object' },
      },
      summary: {
        type: 'string',
        description: '本次变更的简短中文说明（用于历史快照记录）',
      },
    },
    required: ['target', 'revision', 'operations', 'summary'],
  },
}

export function listMemoryMcpTools(bridge: Pick<MemoryMcpBridge, 'allowPropose' | 'allowWrite'>): MemoryMcpToolDef[] {
  const tools: MemoryMcpToolDef[] = [...READ_TOOLS]
  if (bridge.allowPropose) tools.push(PROPOSE_TOOL)
  if (bridge.allowWrite) tools.push(UPDATE_TOOL)
  return tools
}

function makeTextResult(data: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] }
}

function makeErrorResult(message: string): { isError: true; content: Array<{ type: 'text'; text: string }> } {
  return { isError: true, content: [{ type: 'text', text: message }] }
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export async function handleMemoryMcpRequest(
  req: JsonRpcRequest,
  bridge: MemoryMcpBridge,
): Promise<JsonRpcResponse | null> {
  const isNotification = req.id === undefined
  const id = req.id ?? null

  if (req.method === 'notifications/initialized' || req.method === 'notifications/cancelled') {
    return null
  }

  if (req.method === 'initialize') {
    const clientVersion = typeof req.params?.protocolVersion === 'string'
      ? req.params.protocolVersion
      : MCP_PROTOCOL_VERSION
    const negotiatedVersion = SUPPORTED_PROTOCOL_VERSIONS.has(clientVersion) ? clientVersion : MCP_PROTOCOL_VERSION
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: negotiatedVersion,
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: 'proma-memory-mcp',
          version: '0.1.0',
        },
      },
    }
  }

  if (req.method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} }
  }

  if (req.method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: listMemoryMcpTools(bridge),
      },
    }
  }

  if (req.method === 'tools/call') {
    const toolName = typeof req.params?.name === 'string' ? req.params.name : ''
    const toolArgs = (req.params?.arguments && typeof req.params.arguments === 'object')
      ? (req.params.arguments as Record<string, unknown>)
      : {}

    try {
      if (toolName === 'proma_memory_list_workspaces') {
        const data = await bridge.listWorkspaces()
        return { jsonrpc: '2.0', id, result: makeTextResult(data) }
      }

      if (toolName === 'proma_memory_context') {
        const workspaceSlug = readOptionalString(toolArgs.workspaceSlug) ?? bridge.defaultWorkspaceSlug
        const rawTier = readOptionalString(toolArgs.tier) ?? 'main'
        if (!VALID_TIERS.has(rawTier as OfflineMemoryTier)) {
          return { jsonrpc: '2.0', id, result: makeErrorResult(`非法的 tier 参数：${rawTier}（仅支持 main / subagent / headless）`) }
        }
        const data = await bridge.getContext({ workspaceSlug, tier: rawTier as OfflineMemoryTier })
        return { jsonrpc: '2.0', id, result: makeTextResult(data) }
      }

      if (toolName === 'proma_memory_search') {
        const query = readOptionalString(toolArgs.query)
        if (!query) {
          return { jsonrpc: '2.0', id, result: makeErrorResult('参数 query 不能为空') }
        }
        const workspaceSlug = readOptionalString(toolArgs.workspaceSlug) ?? bridge.defaultWorkspaceSlug
        const rawLimit = typeof toolArgs.limit === 'number' && Number.isFinite(toolArgs.limit)
          ? Math.max(1, Math.min(50, Math.floor(toolArgs.limit)))
          : 20
        const data = await bridge.search({ query, workspaceSlug, limit: rawLimit })
        return { jsonrpc: '2.0', id, result: makeTextResult(data) }
      }

      if (toolName === 'proma_memory_inspect') {
        const target = readOptionalString(toolArgs.target)
        if (!target) {
          return { jsonrpc: '2.0', id, result: makeErrorResult('参数 target 不能为空') }
        }
        const workspaceSlug = target === 'global-profile'
          ? undefined
          : (readOptionalString(toolArgs.workspaceSlug) ?? bridge.defaultWorkspaceSlug)
        const data = await bridge.inspect({ target, workspaceSlug })
        return { jsonrpc: '2.0', id, result: makeTextResult(data) }
      }

      if (toolName === 'proma_memory_propose') {
        if (!bridge.allowPropose) {
          return {
            jsonrpc: '2.0',
            id,
            result: makeErrorResult('未启用候选提交权限。如需提交候选记忆，请在启动参数中加入 --allow-propose。'),
          }
        }
        const workspaceSlug = readOptionalString(toolArgs.workspaceSlug) ?? bridge.defaultWorkspaceSlug
        if (!workspaceSlug) {
          return { jsonrpc: '2.0', id, result: makeErrorResult('缺少 workspaceSlug（请传参或在启动时指定 --workspace / --project-root）') }
        }
        const rule = readOptionalString(toolArgs.rule)
        const evidence = readOptionalString(toolArgs.evidence)
        if (!rule || !evidence) {
          return { jsonrpc: '2.0', id, result: makeErrorResult('参数 rule 与 evidence 均不能为空') }
        }
        const data = await bridge.propose({
          workspaceSlug,
          rule,
          evidence,
          pitfall: readOptionalString(toolArgs.pitfall),
          target: readOptionalString(toolArgs.target),
          source: readOptionalString(toolArgs.source),
        })
        return { jsonrpc: '2.0', id, result: makeTextResult(data) }
      }

      if (toolName === 'proma_memory_update') {
        if (!bridge.allowWrite) {
          return {
            jsonrpc: '2.0',
            id,
            result: makeErrorResult('未启用受控写入权限。如需调用 proma_memory_update，请在启动参数中加入 --allow-write 并配置在线 API Token。'),
          }
        }
        if (toolArgs.content !== undefined) {
          return {
            jsonrpc: '2.0',
            id,
            result: makeErrorResult('出于安全考虑，proma_memory_update 仅支持增量 operations，禁止传入整篇 content 覆盖。'),
          }
        }
        const target = readOptionalString(toolArgs.target)
        const revision = readOptionalString(toolArgs.revision)
        const summary = readOptionalString(toolArgs.summary)
        const operations = toolArgs.operations
        if (!target || !revision || !summary) {
          return { jsonrpc: '2.0', id, result: makeErrorResult('参数 target、revision、summary 均不能为空') }
        }
        if (!/^[0-9a-f]{64}$/i.test(revision)) {
          return { jsonrpc: '2.0', id, result: makeErrorResult('参数 revision 必须是 64 位 sha256 十六进制字符串') }
        }
        if (!Array.isArray(operations) || operations.length === 0) {
          return { jsonrpc: '2.0', id, result: makeErrorResult('参数 operations 必须是非空数组') }
        }
        for (const op of operations) {
          if (!op || typeof op !== 'object' || !VALID_OPS.has((op as { op?: unknown }).op as ApiMemoryFactOperation['op'])) {
            return { jsonrpc: '2.0', id, result: makeErrorResult('operations 中包含非法的 op 类型') }
          }
        }
        const workspaceSlug = target === 'global-profile'
          ? undefined
          : (readOptionalString(toolArgs.workspaceSlug) ?? bridge.defaultWorkspaceSlug)
        const data = await bridge.update({
          workspaceSlug,
          target,
          revision,
          operations: operations as ApiMemoryFactOperation[],
          summary,
        })
        return { jsonrpc: '2.0', id, result: makeTextResult(data) }
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `未知工具: ${toolName}` },
      }
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        result: makeErrorResult(error instanceof Error ? error.message : String(error)),
      }
    }
  }

  if (isNotification) return null
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${req.method}` },
  }
}

export interface CreateMemoryMcpBridgeOptions {
  baseUrl?: string
  token?: string
  pathOpts?: PathOptions
  workspaceSlug?: string
  projectRoot?: string
  allowPropose?: boolean
  allowWrite?: boolean
  /** 仅供测试注入：自定义构造在线客户端逻辑。 */
  createClient?: (opts: { baseUrl?: string; token?: string; pathOpts?: PathOptions }) => PromaApiClient | null
}

function isNetworkError(error: unknown): boolean {
  if (error instanceof PromaApiError) return false
  if (!(error instanceof Error)) return true
  const msg = error.message.toLowerCase()
  const code = (error as { code?: unknown; cause?: { code?: unknown } }).code
    ?? (error as { cause?: { code?: unknown } }).cause?.code
  return code === 'ECONNREFUSED'
    || code === 'ECONNRESET'
    || code === 'ETIMEDOUT'
    || code === 'ENOTFOUND'
    || code === 'UND_ERR_CONNECT_TIMEOUT'
    || error.name === 'AbortError'
    || error.name === 'TimeoutError'
    || msg.includes('fetch failed')
    || msg.includes('econnrefused')
    || msg.includes('未发现运行中的 proma 外部 api 服务')
}

export function createMemoryMcpBridge(options: CreateMemoryMcpBridgeOptions = {}): MemoryMcpBridge {
  const pathOpts: PathOptions = options.pathOpts ?? {}
  const explicitWorkspace = options.workspaceSlug?.trim() || undefined
  const projectRoot = options.projectRoot?.trim() || process.cwd()
  const defaultWorkspaceSlug = explicitWorkspace ?? resolveWorkspaceSlugByProjectRoot(projectRoot, pathOpts)

  const resolveOnlineClient = (): PromaApiClient | null => {
    if (options.createClient) {
      return options.createClient({ baseUrl: options.baseUrl, token: options.token, pathOpts })
    }
    const token = options.token?.trim() || process.env.PROMA_API_TOKEN?.trim()
    if (!token) return null
    const hasEndpoint = Boolean(
      options.baseUrl?.trim()
      || process.env.PROMA_API_URL?.trim()
      || readApiDiscoveryFile(pathOpts),
    )
    if (!hasEndpoint) return null
    return new PromaApiClient({ baseUrl: options.baseUrl, token, pathOpts })
  }

  async function runOnlineOrOffline(
    onlineFn: (client: PromaApiClient) => Promise<Record<string, unknown>>,
    offlineFn: () => Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const client = resolveOnlineClient()
    if (!client) {
      return offlineFn()
    }
    try {
      const result = await onlineFn(client)
      return { mode: 'online', ...result }
    } catch (error) {
      // HTTP 业务错误（如 401/403/400/409）严禁降级到离线绕过权限边界！
      if (!isNetworkError(error)) {
        throw error
      }
      return offlineFn()
    }
  }

  return {
    allowPropose: Boolean(options.allowPropose),
    allowWrite: Boolean(options.allowWrite),
    defaultWorkspaceSlug,

    listWorkspaces: () =>
      runOnlineOrOffline(
        async (client) => ({ ...(await client.listMemoryWorkspaces()) }),
        () => ({ ...listOfflineMemoryWorkspaces(pathOpts) }),
      ),

    getContext: ({ workspaceSlug, tier }) =>
      runOnlineOrOffline(
        async (client) => ({ ...(await client.getMemoryContext({ workspaceSlug, tier })) }),
        () => ({ ...getOfflineMemoryContext(workspaceSlug, tier, pathOpts) }),
      ),

    search: ({ query, workspaceSlug, limit }) =>
      runOnlineOrOffline(
        async (client) => ({ ...(await client.searchMemory({ query, workspaceSlug, limit })) }),
        () => ({ ...searchOfflineMemory(query, workspaceSlug, limit, pathOpts) }),
      ),

    inspect: ({ target, workspaceSlug }) =>
      runOnlineOrOffline(
        async (client) => ({ ...(await client.inspectMemory({ target, workspaceSlug })) }),
        () => ({ ...inspectOfflineMemory(target, workspaceSlug, pathOpts) }),
      ),

    propose: (input) =>
      runOnlineOrOffline(
        async (client) => ({ ...(await client.proposeMemory(input)) }),
        () => ({ ...proposeOfflineMemory(input, pathOpts) }),
      ),

    update: async (input) => {
      const client = resolveOnlineClient()
      if (!client) {
        throw new Error('proma_memory_update 需要 Proma 正在运行且已配置 --token / PROMA_API_TOKEN；离线模式拒绝直接写入主记忆文件。')
      }
      try {
        const result = await client.updateMemory(input)
        return { mode: 'online', ...result }
      } catch (error) {
        if (isNetworkError(error)) {
          throw new Error('无法连接到运行中的 Proma 外部 API 服务；为保证版本锁与历史快照安全，proma_memory_update 已拒绝离线写盘。')
        }
        throw error
      }
    },
  }
}

function extractWorkspaceFlag(args: { flags: Record<string, string | boolean>; positionals: string[] }): string | undefined {
  const longVal = strFlag(args.flags, 'workspace', 'w')
  if (longVal) return longVal
  // parseArgs 仅解析 `--` 长参数；这里兼容 `-w <slug>` 短参数。
  const idx = args.positionals.indexOf('-w')
  if (idx >= 0 && typeof args.positionals[idx + 1] === 'string') {
    return args.positionals[idx + 1]
  }
  return undefined
}

register({
  name: 'memory-mcp',
  summary: '启动面向跨工具 Agent 的独立 Stdio Memory MCP Server（Online 优先 + Offline 降级）',
  usage: 'memory-mcp [--workspace SLUG] [--project-root DIR] [--allow-propose] [--allow-write] [--token KEY] [--base-url URL]',
  async run({ args, pathOpts }) {
    const bridge = createMemoryMcpBridge({
      workspaceSlug: extractWorkspaceFlag(args),
      projectRoot: strFlag(args.flags, 'project-root') ?? process.cwd(),
      allowPropose: boolFlag(args.flags, 'allow-propose'),
      allowWrite: boolFlag(args.flags, 'allow-write'),
      baseUrl: strFlag(args.flags, 'base-url'),
      token: strFlag(args.flags, 'token'),
      pathOpts,
    })

    const rl = createInterface({
      input: process.stdin,
      crlfDelay: Infinity,
    })

    let writeChain: Promise<void> = Promise.resolve()
    const writeResponse = (payload: JsonRpcResponse): Promise<void> => {
      const line = `${JSON.stringify(payload)}\n`
      const next = writeChain.then(() => new Promise<void>((resolve) => {
        if (process.stdout.write(line)) resolve()
        else process.stdout.once('drain', resolve)
      }))
      writeChain = next.catch(() => {})
      return next
    }

    const activeRequests = new Set<Promise<void>>()
    const processLine = async (line: string): Promise<void> => {
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        await writeResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
        return
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
        || typeof (parsed as { method?: unknown }).method !== 'string') {
        await writeResponse({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } })
        return
      }
      const req = parsed as JsonRpcRequest
      try {
        const resp = await handleMemoryMcpRequest(req, bridge)
        if (resp) await writeResponse(resp)
      } catch (error) {
        const id = typeof req.id === 'string' || typeof req.id === 'number' ? req.id : null
        await writeResponse({
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
        })
      }
    }

    for await (const rawLine of rl) {
      const line = rawLine.trim()
      if (!line) continue
      const task = processLine(line)
      activeRequests.add(task)
      void task.finally(() => { activeRequests.delete(task) })
    }
    await Promise.all([...activeRequests])
    await writeChain

    return EXIT_OK
  },
})
