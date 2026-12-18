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
  getSession: (sessionId: string) => Promise<unknown>
  getMessages: (sessionId: string, limit: number) => Promise<unknown>
  sendMessage: (sessionId: string, message: string, timeoutMs?: number) => Promise<{
    runId: string
    sessionId: string
    status: string
    text: string
    error?: string
    durationMs: number
  }>
  stopSession: (sessionId: string) => Promise<unknown>
}

const MCP_PROTOCOL_VERSION = '2024-11-05'

const MCP_TOOLS = [
  {
    name: 'proma_send_message',
    description: '向绑定的 Proma 会话发送一条消息或任务指令，等待该会话完成本轮执行并返回回复内容。',
    inputSchema: {
      type: 'object',
      properties: {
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
    description: '获取当前绑定的 Proma 会话元信息（标题、模型、工作区、是否忙碌）。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'proma_get_messages',
    description: '读取当前绑定的 Proma 会话最近的消息摘要。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'number',
          description: '返回最近的消息条数（默认 20，最大 200）',
        },
      },
    },
  },
  {
    name: 'proma_stop_session',
    description: '中止当前绑定的 Proma 会话中正在运行的任务。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
] as const

export async function handleMcpRequest(
  req: JsonRpcRequest,
  bridge: McpSessionBridge,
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
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: clientVersion,
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: 'proma-session-mcp',
          version: '0.1.3',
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
        tools: MCP_TOOLS,
      },
    }
  }

  if (req.method === 'tools/call') {
    const toolName = typeof req.params?.name === 'string' ? req.params.name : ''
    const toolArgs = (req.params?.arguments && typeof req.params.arguments === 'object')
      ? (req.params.arguments as Record<string, unknown>)
      : {}

    try {
      const sessionId = await bridge.resolveSessionId()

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
        const res = await bridge.sendMessage(
          sessionId,
          message,
          timeoutSeconds !== undefined ? Math.round(timeoutSeconds * 1000) : undefined,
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
      getSession: (sessionId) => getClient().getSession(sessionId),
      getMessages: (sessionId, limit) => getClient().getMessages(sessionId, limit),
      sendMessage: (sessionId, message, timeoutMs) => getClient().runSync(sessionId, message, timeoutMs),
      stopSession: (sessionId) => getClient().stopSession(sessionId),
    }

    const rl = createInterface({
      input: process.stdin,
      crlfDelay: Infinity,
    })

    for await (const rawLine of rl) {
      const line = rawLine.trim()
      if (!line) continue

      let req: JsonRpcRequest
      try {
        req = JSON.parse(line) as JsonRpcRequest
      } catch {
        const parseErr: JsonRpcResponse = {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        }
        process.stdout.write(`${JSON.stringify(parseErr)}\n`)
        continue
      }

      const resp = await handleMcpRequest(req, bridge)
      if (resp) {
        process.stdout.write(`${JSON.stringify(resp)}\n`)
      }
    }

    return EXIT_OK
  },
})
