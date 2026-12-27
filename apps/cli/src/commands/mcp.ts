/**
 * `proma mcp` — 面向外部 Agent（Claude Code / Cursor / Codex / Gemini CLI）的 Stdio MCP Server。
 *
 * 协议：JSON-RPC 2.0 over newline-delimited stdin/stdout（标准 MCP stdio 传输，零外部依赖）。
 * 鉴权：通过 --token 或环境变量 PROMA_API_TOKEN 绑定单一 Proma 会话；
 *       若未指定 --session / PROMA_SESSION_ID，自动通过 /v1/models 推断绑定的 sessionId。
 *
 * 暴露工具：
 *   - proma_send_message  向绑定的 Proma 会话发送消息/任务并返回完整回复
 *   - proma_get_session   查看会话元信息与忙碌状态
 *   - proma_get_messages  读取会话最近消息记录
 *   - proma_stop_session  中止当前会话正在执行的任务
 */

import { createInterface } from 'node:readline'
import { strFlag } from '../args'
import {
  PromaApiClient,
  type ApiStewardCapabilityInfo,
  type ApiStewardPendingRelay,
} from '../api-client'
import { EXIT_OK } from '../output'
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

export interface McpStewardCapability {
  isSteward: boolean
  sessionId?: string
  steward?: ApiStewardCapabilityInfo
}

export interface McpSessionBridge {
  resolveSessionId: () => Promise<string>
  listSessions?: (limit: number, workspaceId?: string) => Promise<unknown>
  createSession?: (input: { title?: string; workspaceId?: string }) => Promise<unknown>
  getSession: (sessionId: string) => Promise<unknown>
  getMessages: (sessionId: string, limit: number) => Promise<unknown>
  sendMessage: (sessionId: string, message: string, timeoutMs?: number, signal?: AbortSignal) => Promise<{
    runId: string
    sessionId: string
    status: string
    text: string
    error?: string
    durationMs: number
    pendingRelays?: ApiStewardPendingRelay[]
  }>
  stopSession: (sessionId: string) => Promise<unknown>
  getWeChatStatus?: () => Promise<unknown>
  sendWeChat?: (params: { text: string; chatId?: string; sessionId?: string }) => Promise<unknown>
  /** 可选：当前 Token 作用域，用于对单会话 Key 隐藏全局专属工具。 */
  getTokenScope?: () => Promise<'session' | 'global' | undefined>
  /** 可选：智能会话派发监控与管理能力。 */
  listStewardRelays?: (
    sessionId: string,
    opts?: { status?: string; workspaceId?: string; limit?: number },
  ) => Promise<unknown>
  cancelStewardRelay?: (sessionId: string, relayId: string, reason?: string) => Promise<unknown>
  setStewardExecutionMode?: (sessionId: string, body: Record<string, unknown>) => Promise<unknown>
  /** 可选：尽力查询当前连接是否智能会话（应缓存并在网络异常时返回 undefined）。 */
  getStewardCapability?: () => Promise<McpStewardCapability | undefined>
}

const MCP_PROTOCOL_VERSION = '2024-11-05'

const MCP_TOOLS = [
  {
    name: 'proma_list_sessions',
    description: '列出当前 Token 有权访问的 Proma 会话（单会话 Key 仅返回绑定会话，全局编排 Key 返回全部会话）。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'number',
          description: '返回会话数量上限（默认 20，最大 200）',
        },
        workspaceId: {
          type: 'string',
          description: '可选工作区 ID 过滤',
        },
      },
    },
  },
  {
    name: 'proma_create_session',
    description: '在 Proma 中创建一个新的 Agent 会话（需使用全局编排 API Key）。',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: '新会话标题（可选）',
        },
        workspaceId: {
          type: 'string',
          description: '绑定的工作区 ID（可选）',
        },
      },
    },
  },
  {
    name: 'proma_send_message',
    description: '向 Proma 会话发送一条消息或任务指令，等待该会话完成本轮执行并返回回复内容。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: '目标会话 ID（可选；单会话 Key 可省略，全局 Key 必须显式指定）',
        },
        message: {
          type: 'string',
          description: '要发送给 Proma 会话的用户消息或任务描述',
        },
        timeoutSeconds: {
          type: 'number',
          description: '可选超时时间（秒），默认由 Proma 服务端决定（600 秒）',
        },
      },
      required: ['message'],
    },
  },
  {
    name: 'proma_get_session',
    description: '获取 Proma 会话元信息（标题、模型、工作区、是否忙碌）。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: '目标会话 ID（可选，未传时默认使用 Token 绑定的会话）',
        },
      },
    },
  },
  {
    name: 'proma_get_messages',
    description: '读取 Proma 会话最近的消息摘要。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: '目标会话 ID（可选，未传时默认使用 Token 绑定的会话）',
        },
        limit: {
          type: 'number',
          description: '返回最近的消息条数（默认 20，最大 200）',
        },
      },
    },
  },
  {
    name: 'proma_stop_session',
    description: '中止 Proma 会话中正在运行的任务。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: '目标会话 ID（可选，未传时默认使用 Token 绑定的会话）',
        },
      },
    },
  },
  {
    name: 'proma_wechat_status',
    description: '查询 Proma 微信远程控制 Bridge 的连接状态及微信聊天与 Proma 会话的绑定关系。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'proma_wechat_send',
    description: '通过 Proma 微信远程控制通道主动向用户微信推送文本通知或任务汇报。',
    inputSchema: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: '要发送到微信的文本内容',
        },
        sessionId: {
          type: 'string',
          description: '可选目标会话 ID（将发送至该会话绑定的微信聊天）',
        },
        chatId: {
          type: 'string',
          description: '可选目标微信 chatId（需使用全局编排 Key 或与当前会话绑定一致）',
        },
      },
      required: ['text'],
    },
  },
  {
    name: 'proma_steward_list_relays',
    description: '（智能会话专属）查看当前会话派发到各项目的后台任务（relay）列表与状态，可按状态与项目筛选。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: '目标智能会话 ID（可选；单会话 Key 可省略，全局 Key 需显式指定）',
        },
        status: {
          type: 'string',
          enum: ['running', 'completed', 'failed', 'cancelled'],
          description: '可选：按派发状态筛选',
        },
        workspaceId: {
          type: 'string',
          description: '可选：按目标项目工作区 ID 筛选',
        },
        limit: {
          type: 'number',
          description: '返回数量上限（默认 50，最大 200）',
        },
      },
    },
  },
  {
    name: 'proma_steward_cancel_relay',
    description: '（智能会话专属）中止一条运行中的跨项目派发任务并释放目标会话。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: '目标智能会话 ID（可选；单会话 Key 可省略，全局 Key 需显式指定）',
        },
        relayId: {
          type: 'string',
          description: '要中止的派发任务 relayId（可从 proma_steward_list_relays 获取）',
        },
        reason: {
          type: 'string',
          description: '可选：中止原因',
        },
      },
      required: ['relayId'],
    },
  },
  {
    name: 'proma_steward_set_execution_mode',
    description: '（智能会话专属）修改该智能会话向各项目派出任务时使用的执行模式（标准 / 委派 / 协同 / 深研）。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: '目标智能会话 ID（可选；单会话 Key 可省略，全局 Key 需显式指定）',
        },
        executionMode: {
          type: 'string',
          enum: ['standard', 'delegation', 'collaboration', 'deep_research'],
          description: '派出会话执行模式：standard=标准，delegation=委派，collaboration=协同，deep_research=深研',
        },
        mode: {
          type: 'string',
          enum: ['default', 'inherit', 'specified'],
          description: '可选：子 Agent 模型来源策略',
        },
        channelId: {
          type: 'string',
          description: '可选：mode=specified 时的渠道 ID',
        },
        modelId: {
          type: 'string',
          description: '可选：mode=specified 时的模型 ID',
        },
        maxConcurrent: {
          type: 'number',
          description: '可选：并发上限',
        },
        thinkingLevel: {
          type: 'string',
          enum: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
          description: '可选：子 Agent 思考强度',
        },
        verifierChannelId: {
          type: 'string',
          description: '可选：协同模式独立验证模型渠道 ID',
        },
        verifierModelId: {
          type: 'string',
          description: '可选：协同模式独立验证模型 ID',
        },
        verifierThinkingLevel: {
          type: 'string',
          enum: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
          description: '可选：协同模式验证模型思考强度',
        },
        verifierMaxConcurrent: {
          type: 'number',
          description: '可选：协同模式验证者并发上限',
        },
      },
      required: ['executionMode'],
    },
  },
] as const

const STEWARD_ONLY_TOOL_NAMES = new Set<string>([
  'proma_steward_list_relays',
  'proma_steward_cancel_relay',
  'proma_steward_set_execution_mode',
])

const EXECUTION_MODE_LABELS: Record<string, string> = {
  standard: '标准（standard）',
  delegation: '委派（delegation）',
  collaboration: '协同（collaboration）',
  deep_research: '深研（deep_research）',
}

async function resolveStewardCapability(bridge: McpSessionBridge): Promise<McpStewardCapability | undefined> {
  if (bridge.getStewardCapability) {
    try {
      return await bridge.getStewardCapability()
    } catch {
      // 网络 / 鉴权临时异常不阻断握手与工具列表。
      return undefined
    }
  }
  // 兜底：自定义桥接未提供 getStewardCapability 时，从作用域与会话信息尽力推断。
  try {
    const scope = bridge.getTokenScope ? await bridge.getTokenScope() : undefined
    if (scope === 'global') {
      if (!bridge.listSessions) return undefined
      const listed = await bridge.listSessions(200) as
        | { sessions?: Array<{ id?: string; workspaceKind?: string; steward?: ApiStewardCapabilityInfo }> }
        | Array<{ id?: string; workspaceKind?: string; steward?: ApiStewardCapabilityInfo }>
      const sessions = Array.isArray(listed) ? listed : (listed.sessions ?? [])
      const stewardSession = sessions.find((session) => (
        session.workspaceKind === 'steward' && session.steward?.enabled === true
      ))
      if (!stewardSession?.id || !stewardSession.steward) return { isSteward: false }
      return { isSteward: true, sessionId: stewardSession.id, steward: stewardSession.steward }
    }
    if (scope === 'session') {
      const sessionId = await bridge.resolveSessionId()
      const info = await bridge.getSession(sessionId) as {
        workspaceKind?: string
        steward?: ApiStewardCapabilityInfo
      }
      if (info.workspaceKind === 'steward' && info.steward?.enabled === true) {
        return { isSteward: true, sessionId, steward: info.steward }
      }
      return { isSteward: false, sessionId }
    }
  } catch {
    return undefined
  }
  return undefined
}

function buildStewardInstructions(capability: McpStewardCapability): string {
  const steward = capability.steward
  const scope = steward?.scope === 'selected' ? '指定项目' : '全部项目'
  const selfMode = steward?.selfExecutionMode ?? 'standard'
  const dispatchMode = steward?.dispatchedExecutionMode ?? 'standard'
  const modeLabel = EXECUTION_MODE_LABELS[dispatchMode] ?? dispatchMode
  const projects = steward?.managedProjects ?? []
  const projectLines = projects.length > 0
    ? projects.map((project) => (
        `- ${project.name}（id=${project.id}）${project.runningSessionCount > 0 ? ` · 运行中会话 ${project.runningSessionCount}` : ''}`
      ))
    : ['- （当前未配置管辖项目）']
  return [
    '当前连接的是 Proma 智能会话（跨项目调度中枢）：自身固定 standard 标准模式，负责跨项目异步调度，不直接修改单个项目文件。',
    `管辖范围：${scope}；当前「派出会话执行模式」：${modeLabel}（self=${selfMode}）；运行中派发：${steward?.runningRelaysCount ?? 0} 项。`,
    '管辖项目：',
    ...projectLines,
    '',
    '使用要点：',
    '1. 通过 proma_send_message 派发任务后，目标项目会话在后台异步执行，并直接以 role: "worker" 在本次智能会话群聊流中回复结果；可用 proma_get_messages 读取群聊回复。',
    '2. 若本轮结束时仍有运行中的派发，proma_send_message 返回末尾会附带 pendingRelays 提示，请勿把「已派发」误判为「已完成」。',
    '3. 可用 proma_send_message 对运行中的派出任务实时纠偏 / 追问；也可用 proma_steward_list_relays 监控派发、proma_steward_cancel_relay 中止任务，或用 proma_steward_set_execution_mode 切换派出会话执行模式。',
  ].join('\n')
}

function formatPendingRelaysNotice(pendingRelays: ApiStewardPendingRelay[]): string {
  const lines = pendingRelays.map((relay) => (
    `- relayId=${relay.relayId} · assignmentId=${relay.assignmentId} · ${relay.sessionTitle}`
  ))
  return [
    '',
    '',
    '---',
    `后台仍有 ${pendingRelays.length} 项派发任务正在运行（pendingRelays）：`,
    ...lines,
    '这些任务尚未完成；结果稍后会以 role="worker" 出现在本会话群聊流中，可用 proma_get_messages 读取，或用 proma_steward_list_relays / proma_steward_cancel_relay 管理。',
  ].join('\n')
}

export async function handleMcpRequest(
  req: JsonRpcRequest,
  bridge: McpSessionBridge,
  options?: { signal?: AbortSignal },
): Promise<JsonRpcResponse | null> {
  // JSON-RPC Notification（无 id）不需要响应
  const isNotification = req.id === undefined
  const id = req.id ?? null

  if (req.method === 'notifications/initialized' || req.method === 'notifications/cancelled') {
    return null
  }

  if (req.method === 'initialize') {
    const clientVersion = typeof req.params?.protocolVersion === 'string'
      ? req.params.protocolVersion
      : MCP_PROTOCOL_VERSION
    const supportedVersions = new Set([MCP_PROTOCOL_VERSION, '2025-03-26', '2025-06-18'])
    const negotiatedVersion = supportedVersions.has(clientVersion) ? clientVersion : MCP_PROTOCOL_VERSION
    const capability = await resolveStewardCapability(bridge)
    const instructions = capability?.isSteward ? buildStewardInstructions(capability) : undefined
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: negotiatedVersion,
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: 'proma-session-mcp',
          version: '0.1.7',
        },
        ...(instructions ? { instructions } : {}),
      },
    }
  }

  if (req.method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} }
  }

  if (req.method === 'tools/list') {
    let scope: 'session' | 'global' | undefined
    try {
      scope = bridge.getTokenScope ? await bridge.getTokenScope() : undefined
    } catch {
      // 无法读取作用域时保持完整工具列表，具体调用仍由服务端权限校验。
      scope = undefined
    }
    const capability = scope === 'global' ? undefined : await resolveStewardCapability(bridge)
    const showStewardTools = scope === 'global' || capability?.isSteward === true
    const filteredTools = MCP_TOOLS.filter((tool) => {
      if (scope === 'session' && tool.name === 'proma_create_session') return false
      if (!showStewardTools && STEWARD_ONLY_TOOL_NAMES.has(tool.name)) return false
      return true
    })
    const tools = filteredTools.map((tool) => {
      if (!showStewardTools) return tool
      if (tool.name === 'proma_send_message') {
        return {
          ...tool,
          description: `${tool.description} 在智能会话场景下，可用于跨项目派发任务，以及对运行中的派出会话实时纠偏或追问；若本轮结束仍有后台派发，结果末尾会附带 pendingRelays 提示。`,
        }
      }
      if (tool.name === 'proma_get_messages') {
        return {
          ...tool,
          description: `${tool.description} 在智能会话场景下会包含派出会话以 role: "worker" 提交的群聊回复。`,
        }
      }
      return tool
    })
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools,
      },
    }
  }

  if (req.method === 'tools/call') {
    const toolName = typeof req.params?.name === 'string' ? req.params.name : ''
    const toolArgs = (req.params?.arguments && typeof req.params.arguments === 'object')
      ? (req.params.arguments as Record<string, unknown>)
      : {}

    try {
      if (toolName === 'proma_list_sessions') {
        if (!bridge.listSessions) {
          return {
            jsonrpc: '2.0',
            id,
            result: { isError: true, content: [{ type: 'text', text: '当前桥接不支持列出多会话' }] },
          }
        }
        const rawLimit = typeof toolArgs.limit === 'number' && Number.isFinite(toolArgs.limit)
          ? Math.max(1, Math.min(200, Math.floor(toolArgs.limit)))
          : 20
        const workspaceId = typeof toolArgs.workspaceId === 'string' && toolArgs.workspaceId.trim()
          ? toolArgs.workspaceId.trim()
          : undefined
        const data = await bridge.listSessions(rawLimit, workspaceId)
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] },
        }
      }

      if (toolName === 'proma_create_session') {
        if (!bridge.createSession) {
          return {
            jsonrpc: '2.0',
            id,
            result: { isError: true, content: [{ type: 'text', text: '当前桥接不支持创建会话' }] },
          }
        }
        const title = typeof toolArgs.title === 'string' && toolArgs.title.trim() ? toolArgs.title.trim() : undefined
        const workspaceId = typeof toolArgs.workspaceId === 'string' && toolArgs.workspaceId.trim()
          ? toolArgs.workspaceId.trim()
          : undefined
        const data = await bridge.createSession({ title, workspaceId })
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] },
        }
      }

      if (toolName === 'proma_wechat_status') {
        if (!bridge.getWeChatStatus) {
          return {
            jsonrpc: '2.0',
            id,
            result: { isError: true, content: [{ type: 'text', text: '当前桥接不支持微信通道查询' }] },
          }
        }
        const data = await bridge.getWeChatStatus()
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] },
        }
      }

      if (toolName === 'proma_wechat_send') {
        if (!bridge.sendWeChat) {
          return {
            jsonrpc: '2.0',
            id,
            result: { isError: true, content: [{ type: 'text', text: '当前桥接不支持微信消息推送' }] },
          }
        }
        const text = typeof toolArgs.text === 'string' ? toolArgs.text.trim() : ''
        if (!text) {
          return {
            jsonrpc: '2.0',
            id,
            result: { isError: true, content: [{ type: 'text', text: '参数 text 不能为空' }] },
          }
        }
        const chatId = typeof toolArgs.chatId === 'string' && toolArgs.chatId.trim() ? toolArgs.chatId.trim() : undefined
        const targetSessionId = typeof toolArgs.sessionId === 'string' && toolArgs.sessionId.trim()
          ? toolArgs.sessionId.trim()
          : undefined
        const data = await bridge.sendWeChat({ text, chatId, sessionId: targetSessionId })
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] },
        }
      }

      const explicitSessionId = typeof toolArgs.sessionId === 'string' && toolArgs.sessionId.trim()
        ? toolArgs.sessionId.trim()
        : undefined
      const sessionId = explicitSessionId ?? await bridge.resolveSessionId()

      if (toolName === 'proma_steward_list_relays') {
        if (!bridge.listStewardRelays) {
          return {
            jsonrpc: '2.0',
            id,
            result: { isError: true, content: [{ type: 'text', text: '当前桥接不支持智能会话派发列表' }] },
          }
        }
        const opts: { status?: string; workspaceId?: string; limit?: number } = {}
        if (typeof toolArgs.status === 'string' && toolArgs.status.trim()) opts.status = toolArgs.status.trim()
        if (typeof toolArgs.workspaceId === 'string' && toolArgs.workspaceId.trim()) opts.workspaceId = toolArgs.workspaceId.trim()
        if (typeof toolArgs.limit === 'number' && Number.isFinite(toolArgs.limit)) {
          opts.limit = Math.max(1, Math.min(200, Math.floor(toolArgs.limit)))
        }
        const data = await bridge.listStewardRelays(sessionId, opts)
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] },
        }
      }

      if (toolName === 'proma_steward_cancel_relay') {
        if (!bridge.cancelStewardRelay) {
          return {
            jsonrpc: '2.0',
            id,
            result: { isError: true, content: [{ type: 'text', text: '当前桥接不支持中止智能会话派发' }] },
          }
        }
        const relayId = typeof toolArgs.relayId === 'string' ? toolArgs.relayId.trim() : ''
        if (!relayId) {
          return {
            jsonrpc: '2.0',
            id,
            result: { isError: true, content: [{ type: 'text', text: '参数 relayId 不能为空' }] },
          }
        }
        const reason = typeof toolArgs.reason === 'string' && toolArgs.reason.trim()
          ? toolArgs.reason.trim()
          : undefined
        const data = await bridge.cancelStewardRelay(sessionId, relayId, reason)
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] },
        }
      }

      if (toolName === 'proma_steward_set_execution_mode') {
        if (!bridge.setStewardExecutionMode) {
          return {
            jsonrpc: '2.0',
            id,
            result: { isError: true, content: [{ type: 'text', text: '当前桥接不支持修改智能会话派出执行模式' }] },
          }
        }
        const executionMode = typeof toolArgs.executionMode === 'string' ? toolArgs.executionMode.trim() : ''
        if (executionMode !== 'standard' && executionMode !== 'delegation'
          && executionMode !== 'collaboration' && executionMode !== 'deep_research') {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: 'executionMode 必须是 standard / delegation / collaboration / deep_research' }],
            },
          }
        }
        const body: Record<string, unknown> = { executionMode }
        const stringFields = ['mode', 'channelId', 'modelId', 'verifierChannelId', 'verifierModelId', 'thinkingLevel', 'verifierThinkingLevel'] as const
        for (const field of stringFields) {
          const value = toolArgs[field]
          if (typeof value === 'string' && value.trim()) body[field] = value.trim()
        }
        if (typeof body.mode === 'string' && body.mode !== 'default' && body.mode !== 'inherit' && body.mode !== 'specified') {
          return {
            jsonrpc: '2.0',
            id,
            result: { isError: true, content: [{ type: 'text', text: 'mode 必须是 default / inherit / specified' }] },
          }
        }
        for (const field of ['maxConcurrent', 'verifierMaxConcurrent'] as const) {
          const value = toolArgs[field]
          if (typeof value === 'number' && Number.isFinite(value)) body[field] = Math.floor(value)
        }
        const data = await bridge.setStewardExecutionMode(sessionId, body)
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] },
        }
      }

      if (toolName === 'proma_get_session') {
        const info = await bridge.getSession(sessionId)
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(info, null, 2) }],
          },
        }
      }

      if (toolName === 'proma_get_messages') {
        const rawLimit = typeof toolArgs.limit === 'number' && Number.isFinite(toolArgs.limit)
          ? Math.max(1, Math.min(200, Math.floor(toolArgs.limit)))
          : 20
        const data = await bridge.getMessages(sessionId, rawLimit)
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          },
        }
      }

      if (toolName === 'proma_stop_session') {
        const data = await bridge.stopSession(sessionId)
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          },
        }
      }

      if (toolName === 'proma_send_message') {
        const message = typeof toolArgs.message === 'string' ? toolArgs.message.trim() : ''
        if (!message) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: '参数 message 不能为空' }],
            },
          }
        }
        const timeoutSeconds = typeof toolArgs.timeoutSeconds === 'number' && toolArgs.timeoutSeconds > 0
          ? toolArgs.timeoutSeconds
          : undefined
        const signal = options?.signal
        if (signal?.aborted) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: '请求已取消' }],
            },
          }
        }
        const res = await bridge.sendMessage(
          sessionId,
          message,
          timeoutSeconds !== undefined ? Math.round(timeoutSeconds * 1000) : undefined,
          signal,
        )
        const isError = res.status !== 'completed'
        const baseText = isError
          ? (res.error ? `执行失败 (${res.status}): ${res.error}` : `执行失败 (${res.status})`)
          : res.text
        const text = res.pendingRelays && res.pendingRelays.length > 0
          ? `${baseText}${formatPendingRelaysNotice(res.pendingRelays)}`
          : baseText
        return {
          jsonrpc: '2.0',
          id,
          result: {
            ...(isError ? { isError: true } : {}),
            content: [{ type: 'text', text }],
          },
        }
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
        result: {
          isError: true,
          content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
        },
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

register({
  name: 'mcp',
  summary: '启动面向外部 Agent 的 Stdio MCP Server（基于会话 API Token）',
  usage: 'mcp [--session ID] [--token KEY] [--base-url URL]',
  async run({ args, pathOpts }) {
    const explicitSession = strFlag(args.flags, 'session', 's') ?? process.env.PROMA_SESSION_ID?.trim()
    const baseUrl = strFlag(args.flags, 'base-url')
    const token = strFlag(args.flags, 'token')

    let cachedClient: PromaApiClient | null = null
    let cachedSessionId: string | null = explicitSession || null
    let cachedTokenScope: 'session' | 'global' | undefined
    let tokenScopeResolved = false
    let cachedStewardCapability: McpStewardCapability | undefined
    let stewardCapabilityResolved = false

    const getClient = (): PromaApiClient => {
      if (!cachedClient) {
        cachedClient = new PromaApiClient({ baseUrl, token, pathOpts })
      }
      return cachedClient
    }

    const resolveSessionId = async (): Promise<string> => {
      if (cachedSessionId) return cachedSessionId
      cachedSessionId = await getClient().resolveBoundSessionId()
      return cachedSessionId
    }

    const getTokenScope = async (): Promise<'session' | 'global' | undefined> => {
      if (!tokenScopeResolved) {
        cachedTokenScope = await getClient().getTokenScope()
        tokenScopeResolved = true
      }
      return cachedTokenScope
    }

    /** 缓存查询当前连接是否为智能会话；异常时优雅降级为 undefined，不阻断 MCP 握手。 */
    const getStewardCapability = async (): Promise<McpStewardCapability | undefined> => {
      if (stewardCapabilityResolved) return cachedStewardCapability
      try {
        const client = getClient()
        const scope = await getTokenScope()
        if (scope === 'global') {
          const listed = await client.listSessions({ limit: 200 })
          const stewardSession = listed.sessions.find((session) => (
            session.workspaceKind === 'steward' && session.steward?.enabled === true
          ))
          cachedStewardCapability = stewardSession?.steward
            ? { isSteward: true, sessionId: stewardSession.id, steward: stewardSession.steward }
            : { isSteward: false }
        } else {
          const sessionId = await resolveSessionId()
          const info = await client.getSession(sessionId)
          cachedStewardCapability = info.workspaceKind === 'steward'
            && info.steward?.enabled === true
            ? { isSteward: true, sessionId, steward: info.steward }
            : { isSteward: false, sessionId }
        }
      } catch {
        cachedStewardCapability = undefined
      } finally {
        stewardCapabilityResolved = true
      }
      return cachedStewardCapability
    }

    const bridge: McpSessionBridge = {
      resolveSessionId,
      listSessions: (limit, workspaceId) => getClient().listSessions({ limit, workspaceId }),
      createSession: (input) => getClient().createSession(input),
      getSession: (sessionId) => getClient().getSession(sessionId),
      getMessages: (sessionId, limit) => getClient().getMessages(sessionId, limit),
      sendMessage: (sessionId, message, timeoutMs, signal) => getClient().runSync(sessionId, message, timeoutMs, signal),
      stopSession: (sessionId) => getClient().stopSession(sessionId),
      getWeChatStatus: () => getClient().getWeChatStatus(),
      sendWeChat: (params) => getClient().sendWeChat(params),
      getTokenScope,
      listStewardRelays: (sessionId, opts) => getClient().listStewardRelays(sessionId, opts),
      cancelStewardRelay: (sessionId, relayId, reason) => getClient().cancelStewardRelay(sessionId, relayId, reason),
      setStewardExecutionMode: (sessionId, body) => getClient().setStewardExecutionMode(sessionId, body),
      getStewardCapability,
    }

    const rl = createInterface({
      input: process.stdin,
      crlfDelay: Infinity,
    })

    // stdout 响应串行写入，防止并发请求的输出互相交错。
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
    const inFlightControllers = new Map<string, AbortController>()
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
      if (req.method === 'notifications/cancelled') {
        const targetId = req.params?.requestId
        if (typeof targetId === 'string' || typeof targetId === 'number') {
          inFlightControllers.get(String(targetId))?.abort()
        }
        return
      }
      const controller = new AbortController()
      const requestKey = typeof req.id === 'string' || typeof req.id === 'number' ? String(req.id) : undefined
      if (requestKey !== undefined) inFlightControllers.set(requestKey, controller)
      try {
        // 并发派发请求，避免长耗时 send_message 阻塞 ping / 其它工具 / stop 请求。
        const resp = await handleMcpRequest(req, bridge, { signal: controller.signal })
        // 已被 notifications/cancelled 取消的请求不再回写响应。
        if (resp && !controller.signal.aborted) await writeResponse(resp)
      } catch (error) {
        if (!controller.signal.aborted) {
          const id = typeof req.id === 'string' || typeof req.id === 'number' ? req.id : null
          await writeResponse({
            jsonrpc: '2.0',
            id,
            error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
          })
        }
      } finally {
        if (requestKey !== undefined) inFlightControllers.delete(requestKey)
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
