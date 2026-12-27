/**
 * `session.compact` 控制面 RPC 的参数校验与输入构造（纯逻辑，无运行期依赖）。
 *
 * 仓库没有独立的会话压缩 API：手动压缩只能通过 Agent 运行入口发送 `/compact` 触发。
 * 本模块只负责把 RPC 参数与持久化会话元数据整理成 `AgentSendInput`，实际的
 * headless 运行与异步压缩由控制面处理器调用 `runAgentHeadless` 完成。
 *
 * 单独成文件是为了能在不加载 agent-service（会拉起 Pi 运行时与 Electron 依赖）的
 * 前提下做单元测试；同时通过显式白名单构造输入，避免把隐藏回合标记透传给运行时。
 */

import type { AgentSendInput, AgentSessionMeta } from '@proma/shared'

/** session.compact 校验/构造所需的最小依赖，便于测试注入。 */
export interface SessionCompactDeps {
  getSessionMeta: (sessionId: string) => AgentSessionMeta | undefined
  isSessionBusy: (sessionId: string) => boolean
}

/** 会话压缩请求已被接受（异步通过 headless run 执行，不代表已压缩完成）。 */
export interface SessionCompactAccepted {
  accepted: true
  sessionId: string
  compacting: true
}

const COMPACT_COMMAND = '/compact'

function requireCompactParams(params: unknown): Record<string, unknown> {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw new Error('session.compact 缺少对象参数（需要 { sessionId }）')
  }
  return params as Record<string, unknown>
}

function requireCompactSessionId(obj: Record<string, unknown>): string {
  const value = obj.sessionId
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error('session.compact 参数 "sessionId" 必须为非空字符串')
  }
  return value
}

function optionalNonEmptyString(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key]
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

/**
 * 把 `session.compact` 的 RPC 参数与会话元数据整理成 headless `/compact` 运行的输入。
 *
 * 校验顺序：参数形状 → `sessionId` → 会话存在 → 会话不忙（避免并发 run 冲突）→ `channelId` 可用。
 * 只透传白名单字段（sessionId / userMessage / channelId / modelId / workspaceId），
 * 不接受调用方伪造 internalTurn、memoryDreamMode、projectMapProposalMode 等主进程内部标记。
 */
export function buildSessionCompactInput(params: unknown, deps: SessionCompactDeps): AgentSendInput {
  const obj = requireCompactParams(params)
  const sessionId = requireCompactSessionId(obj)

  const meta = deps.getSessionMeta(sessionId)
  if (!meta) {
    throw new Error(`session.compact 找不到会话：${sessionId}`)
  }
  if (deps.isSessionBusy(sessionId)) {
    throw new Error(`session.compact 会话正在运行或排队中，无法压缩：${sessionId}（请等待当前 run 结束后重试）`)
  }

  // 显式参数优先，其次取会话持久化的渠道/模型；两者都没有则无法构造 AgentSendInput。
  const channelId = optionalNonEmptyString(obj, 'channelId') ?? meta.channelId
  if (!channelId) {
    throw new Error(`session.compact 会话缺少 channelId：${sessionId}（请在参数中提供 channelId，或先在会话中设置渠道）`)
  }
  const modelId = optionalNonEmptyString(obj, 'modelId') ?? meta.modelId

  // AgentSendInput 当前没有 sdkSessionId / piSessionFile 字段，运行链路直接从会话 meta 恢复，
  // 这里不再透传，避免伪造未声明字段。
  return {
    sessionId,
    userMessage: COMPACT_COMMAND,
    channelId,
    ...(modelId ? { modelId } : {}),
    ...(meta.workspaceId ? { workspaceId: meta.workspaceId } : {}),
  }
}
