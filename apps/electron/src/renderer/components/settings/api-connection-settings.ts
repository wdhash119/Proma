/**
 * 「远程连接 → API」设置页的纯逻辑。
 *
 * 负责把已签发的会话/全局 API Token 按会话分组、生成连接方式说明与调用片段，
 * 便于单测覆盖而不依赖 React 或 Electron 运行时。
 */

import {
  GLOBAL_EXTERNAL_API_SESSION_ID,
  type ExternalApiConcurrencyPolicy,
  type ExternalApiPermissionPolicy,
  type ExternalApiTokenScope,
  type SessionApiTokenSummary,
} from '@proma/shared'

/** 密钥权限策略展示名 */
export const API_PERMISSION_LABELS: Record<ExternalApiPermissionPolicy, string> = {
  bypassPermissions: '自动放行工具',
  plan: '仅规划只读',
  inherit: '继承会话权限',
}

/** 密钥并发策略展示名 */
export const API_CONCURRENCY_LABELS: Record<ExternalApiConcurrencyPolicy, string> = {
  queue: '忙碌时排队',
  reject: '忙碌时返回 409',
}

/** 生成分组所需的最小会话信息 */
export interface ApiSessionLike {
  id: string
  title: string
}

/** 一个会话（或全局编排）及其名下的 API Key */
export interface ApiConnectionSessionGroup {
  sessionId: string
  scope: ExternalApiTokenScope
  title: string
  /** 会话级 Key 但当前会话列表中找不到对应会话（已删除或索引缺失） */
  sessionMissing: boolean
  tokens: SessionApiTokenSummary[]
}

/** 按会话聚合 API Key：会话级在前（按最近创建时间倒序），全局编排固定排最后 */
export function groupApiTokensBySession(
  tokens: readonly SessionApiTokenSummary[],
  sessions: readonly ApiSessionLike[],
): ApiConnectionSessionGroup[] {
  const sessionTitles = new Map(sessions.map((item) => [item.id, item.title]))
  const groups = new Map<string, ApiConnectionSessionGroup>()

  for (const token of tokens) {
    const isGlobal = token.scope === 'global' || token.sessionId === GLOBAL_EXTERNAL_API_SESSION_ID
    const key = isGlobal ? GLOBAL_EXTERNAL_API_SESSION_ID : token.sessionId
    let group = groups.get(key)
    if (!group) {
      const sessionTitle = isGlobal ? undefined : sessionTitles.get(token.sessionId)?.trim()
      group = {
        sessionId: isGlobal ? GLOBAL_EXTERNAL_API_SESSION_ID : token.sessionId,
        scope: isGlobal ? 'global' : 'session',
        title: isGlobal ? '全局编排（跨会话）' : (sessionTitle || '未找到的会话'),
        sessionMissing: !isGlobal && !sessionTitles.has(token.sessionId),
        tokens: [],
      }
      groups.set(key, group)
    }
    group.tokens.push(token)
  }

  const result = [...groups.values()]
  for (const group of result) {
    group.tokens = group.tokens.slice().sort((a, b) => b.createdAt - a.createdAt)
  }
  return result.sort((a, b) => {
    if (a.scope !== b.scope) return a.scope === 'session' ? -1 : 1
    const aLatest = a.tokens[0]?.createdAt ?? 0
    const bLatest = b.tokens[0]?.createdAt ?? 0
    return bLatest - aLatest
  })
}

/** 最近调用时间展示 */
export function formatApiTokenTime(timestamp?: number): string {
  if (!timestamp) return '尚未使用'
  try {
    return new Date(timestamp).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return ''
  }
}

/** 支持的连接方式 */
export type ApiConnectionMethodId = 'openai' | 'rest' | 'cli' | 'mcp'

export interface ApiConnectionMethod {
  id: ApiConnectionMethodId
  label: string
  description: string
  /** 端点或命令摘要（不含密钥） */
  endpoint: string
}

/** 调用片段里的会话占位：全局编排 Key 可调用任意会话 */
function resolveSnippetSessionId(sessionId: string): string {
  return sessionId === GLOBAL_EXTERNAL_API_SESSION_ID ? '<SESSION_ID>' : sessionId
}

/** 描述某会话/全局编排 Key 支持的连接方式 */
export function describeApiConnectionMethods(sessionId: string, baseUrl: string): ApiConnectionMethod[] {
  const id = resolveSnippetSessionId(sessionId)
  return [
    {
      id: 'openai',
      label: 'OpenAI 兼容',
      description: '通过 Chat Completions 调用，支持流式 SSE',
      endpoint: `POST ${baseUrl}/v1/chat/completions · 模型 proma-session:${id}`,
    },
    {
      id: 'rest',
      label: '原生 REST / SSE',
      description: '直接向会话发起一轮运行',
      endpoint: `POST ${baseUrl}/v1/sessions/${id}/runs`,
    },
    {
      id: 'cli',
      label: 'proma CLI',
      description: '使用命令行工具调用',
      endpoint: `proma api ask ${id} "..." --stream`,
    },
    {
      id: 'mcp',
      label: 'MCP',
      description: '作为 MCP Server 接入其他 Agent',
      endpoint: 'proma mcp（环境变量 PROMA_API_TOKEN / PROMA_API_URL）',
    },
  ]
}

/** 生成对应连接方式的可复制调用片段 */
export function buildApiConnectionSnippet(
  method: ApiConnectionMethodId,
  input: { sessionId: string; baseUrl: string; token?: string },
): string {
  const { baseUrl, token } = input
  const sessionId = resolveSnippetSessionId(input.sessionId)
  const displayToken = token || '<YOUR_API_KEY>'

  switch (method) {
    case 'openai':
      return `from openai import OpenAI

client = OpenAI(
    base_url="${baseUrl}/v1",
    api_key="${displayToken}",
)

resp = client.chat.completions.create(
    model="proma-session:${sessionId}",
    messages=[{"role": "user", "content": "请汇报当前工作区进展"}],
)
print(resp.choices[0].message.content)`
    case 'rest':
      return `curl -X POST "${baseUrl}/v1/sessions/${sessionId}/runs" \\
  -H "Authorization: Bearer ${displayToken}" \\
  -H "Content-Type: application/json" \\
  -d '{"message":"请汇报当前工作区进展","mode":"sync"}'`
    case 'cli':
      return `PROMA_API_TOKEN="${displayToken}" proma api ask ${sessionId} "请汇报当前工作区进展" --stream`
    case 'mcp': {
      const serverKey = input.sessionId === GLOBAL_EXTERNAL_API_SESSION_ID
        ? 'proma-global'
        : `proma-${input.sessionId.slice(0, 8)}`
      return JSON.stringify({
        mcpServers: {
          [serverKey]: {
            command: 'proma',
            args: ['mcp'],
            env: {
              PROMA_API_TOKEN: displayToken,
              PROMA_API_URL: baseUrl,
            },
          },
        },
      }, null, 2)
    }
  }
}
