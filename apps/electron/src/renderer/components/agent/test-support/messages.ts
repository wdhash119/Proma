/**
 * AgentMessages 渲染测试共用的 SDKMessage 消息夹具（T-2 第3批从 2 个测试文件抽取）。
 *
 * 只构造渲染缓存/合并逻辑关心的最小字段（uuid、type、content / subtype），
 * 其余字段用类型断言补齐，避免每个测试文件重复定义同一份桩。
 */
import type { SDKMessage } from '@proma/shared'

export function userMessage(uuid: string, text: string): SDKMessage {
  return {
    type: 'user',
    uuid,
    message: { content: [{ type: 'text', text }] },
  } as unknown as SDKMessage
}

export function assistantMessage(uuid: string, text: string): SDKMessage {
  return {
    type: 'assistant',
    uuid,
    message: { content: [{ type: 'text', text }] },
  } as unknown as SDKMessage
}

export function taskNotification(uuid: string, toolUseId: string): SDKMessage {
  return {
    type: 'system',
    uuid,
    subtype: 'task_notification',
    tool_use_id: toolUseId,
  } as unknown as SDKMessage
}
