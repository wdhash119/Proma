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
import { PromaApiClient } from '../api-client'
import { EXIT_OK } from '../output'
import { register } from '../registry'

export interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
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
  }>
  stopSession: (sessionId: string) => Promise<unknown>
  getWeChatStatus?: () => Promise<unknown>
  sendWeChat?: (params: { text: string; chatId?: string; sessionId?: string }) => Promise<unknown>
  /** 可选：当前 Token 作用域，用于对单会话 Key 隐藏全局专属工具。 */
  getTokenScope?: () => Promise<'session' | 'global' | undefined>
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
] as const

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
          version: '0.1.5',
        },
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
    const tools = scope === 'session'
      ? MCP_TOOLS.filter((tool) => tool.name !== 'proma_create_session')
      : MCP_TOOLS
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
        const text = isError
          ? (res.error ? `执行失败 (${res.status}): ${res.error}` : `执行失败 (${res.status})`)
          : res.text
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

    const getClient = (): PromaApiClient => {
      if (!cachedClient) {
        cachedClient = new PromaApiClient({ baseUrl, token, pathOpts })
      }
      return cachedClient
    }

    const bridge: McpSessionBridge = {
      async resolveSessionId() {
        if (cachedSessionId) return cachedSessionId
        cachedSessionId = await getClient().resolveBoundSessionId()
        return cachedSessionId
      },
      listSessions: (limit, workspaceId) => getClient().listSessions({ limit, workspaceId }),
      createSession: (input) => getClient().createSession(input),
      getSession: (sessionId) => getClient().getSession(sessionId),
      getMessages: (sessionId, limit) => getClient().getMessages(sessionId, limit),
      sendMessage: (sessionId, message, timeoutMs, signal) => getClient().runSync(sessionId, message, timeoutMs, signal),
      stopSession: (sessionId) => getClient().stopSession(sessionId),
      getWeChatStatus: () => getClient().getWeChatStatus(),
      sendWeChat: (params) => getClient().sendWeChat(params),
      async getTokenScope() {
        if (!tokenScopeResolved) {
          cachedTokenScope = await getClient().getTokenScope()
          tokenScopeResolved = true
        }
        return cachedTokenScope
      },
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
