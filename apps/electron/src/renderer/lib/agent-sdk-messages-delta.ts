/**
 * 版本化消息响应的纯合并逻辑：notModified / 增量 delta / 完整快照。
 *
 * 本地不变量：persistedSDKMessages = 某个服务器快照 state.revision 的前
 * state.messageCount 条前缀 + 0~N 条本地乐观后缀（发送后乐观插入的临时消息，
 * 或重试清理错误消息导致数组临时短于基线）。
 *
 * - unchanged（notModified）：本地数组不变，仅更新 revision；
 * - replace（delta）：裁掉基线之后的本地乐观后缀，再拼接服务器追加尾部；
 * - replace（快照）：整数组替换（rewind/删除/外部改写/缓存淘汰/进程重启等回退路径）；
 * - reload-full：任何前置条件不满足时返回，由调用方用不带基线的完整快照兜底。
 */
import type { AgentSdkMessagesResponse, SDKMessage } from '@proma/shared'
import type { AgentMessagesSnapshotState } from '../atoms/agent-messages-revision'

export interface AgentSdkMessagesLocalView {
  /** 本地当前展示/缓存的持久化消息数组。 */
  messages: SDKMessage[]
  /** 本地数组对应的服务器快照状态；缺失表示无法验证基线。 */
  state?: AgentMessagesSnapshotState
}

export type AgentSdkMessagesApplyResult =
  | { kind: 'unchanged'; revision: string; messageCount: number }
  | { kind: 'replace'; messages: SDKMessage[]; revision: string; messageCount: number }
  | { kind: 'reload-full' }

export function applyAgentSdkMessagesResponse(
  local: AgentSdkMessagesLocalView,
  response: AgentSdkMessagesResponse,
): AgentSdkMessagesApplyResult {
  const state = local.state

  if (response.notModified) {
    // 没有基线记录却收到 notModified（正常情况下不会发生，请求未带基线时主进程不会返回它）：
    // 无法确认本地数组对应哪个服务器快照，回退完整快照。
    if (!state) return { kind: 'reload-full' }
    return { kind: 'unchanged', revision: response.revision, messageCount: state.messageCount }
  }

  const delta = response.delta
  if (delta) {
    // delta 前置条件全部满足才合并，任一项不满足就整体回退完整快照，不做部分合并。
    if (
      !state
      || state.revision !== delta.baseRevision
      || state.messageCount !== delta.baseMessageCount
      || !Array.isArray(response.messages)
      || local.messages.length < delta.baseMessageCount
      || delta.baseMessageCount + response.messages.length !== delta.totalMessageCount
    ) {
      return { kind: 'reload-full' }
    }
    // 裁剪本地到服务器基线：被裁掉的是基线之后乐观插入的本地后缀，
    // 与完整快照替换语义一致，避免乐观临时消息与服务器真实消息重复出现。
    const base = local.messages.length === delta.baseMessageCount
      ? local.messages
      : local.messages.slice(0, delta.baseMessageCount)
    const messages = base.concat(response.messages)
    if (messages.length !== delta.totalMessageCount) {
      return { kind: 'reload-full' }
    }
    return {
      kind: 'replace',
      messages,
      revision: response.revision,
      messageCount: delta.totalMessageCount,
    }
  }

  // 完整快照：缺失 messages 按空数组处理（与旧调用方语义一致）。
  const messages = response.messages ?? []
  return {
    kind: 'replace',
    messages,
    revision: response.revision,
    messageCount: messages.length,
  }
}
