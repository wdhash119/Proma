/**
 * 「从此处重新问」的锚点解析（纯函数，浏览器安全）。
 *
 * 交互语义：用户在历史里某条自己的消息上点「从此处重新问」，Proma 以该消息
 * 之前的对话为上下文新建分支会话。Pi 的 fork 截断点必须是主线 assistant 消息的
 * uuid（`piEntryBindings` 只为主线 assistant 建立），因此需要把「目标 user 消息」
 * 换算成「它之前最后一条主线 assistant」。
 *
 * 规则与 SDKMessageRenderer 的 fork/rewind 一致：sidechain（`parent_tool_use_id`
 * 非空）属于子代理执行过程，不能作为截断点；compaction / spine_cut 等 system
 * 消息不是 assistant，自然被跳过。
 *
 * 失败回复（`error` 非空）与被用户中止的回复（`stop_reason === 'aborted'`）同样被跳过：
 * 它们不承载有效上下文，以它们为截断点会把错误内容带进新分支，也会让重问接在一次失败
 * 的轮次之后。跳过后退回上一个成功回复，「从提问之前的对话继续」的语义不变。
 */

import type { SDKAssistantMessage, SDKMessage, SDKUserMessage } from '@proma/shared'

/** 是否是失败或被用户中止的 assistant 回复（这类回复不作为分支起点）。 */
function isFailedOrAbortedAssistant(message: SDKMessage): boolean {
  if (message.type !== 'assistant') return false
  // SDKMessage 联合包含开放的兜底成员，type 判别不能自动收窄到 assistant 形态。
  const assistant = message as SDKAssistantMessage
  // Pi 只在 stopReason 为 error 时才写入 error 字段，因此 error 非空即代表终态失败。
  if (assistant.error) return true
  return assistant.message.stop_reason === 'aborted'
}

/** 是否是可用于 fork 截断的主线 assistant 消息（有 uuid、不属于子代理调用链且不是失败/中止回复）。 */
function isMainlineAssistantWithUuid(message: SDKMessage): message is SDKAssistantMessage & { uuid: string } {
  return message.type === 'assistant'
    && !message.parent_tool_use_id
    && typeof message.uuid === 'string'
    && message.uuid.length > 0
    && !isFailedOrAbortedAssistant(message)
}

/**
 * 在消息列表中定位目标 user 消息的下标。
 *
 * 先按对象引用匹配（渲染层传入的就是列表里的同一对象），再退回 uuid 匹配。
 * 都找不到返回 -1。
 */
function indexOfUserMessage(
  allMessages: readonly SDKMessage[],
  userMessage: SDKUserMessage,
): number {
  const byReference = allMessages.indexOf(userMessage)
  if (byReference >= 0) return byReference
  if (!userMessage.uuid) return -1
  const uuid = userMessage.uuid
  return allMessages.findIndex((message) => message.type === 'user' && message.uuid === uuid)
}

/**
 * 求「某条 user 消息之前最后一条主线 assistant 消息」的 uuid。
 *
 * - 正常路径：返回该 assistant 的 uuid，可作为 `forkAgentSession({ upToMessageUuid })` 的截断点。
 * - 首条 user 消息（此前没有任何 assistant）：返回 undefined，调用方应改为新建空会话。
 * - 目标 user 消息不在列表中（数据不一致）：同样返回 undefined，调用方按首条消息处理。
 *
 * @param allMessages 会话完整消息列表（含 system 组与 sidechain 消息）
 * @param userMessage 目标 user 消息对象
 */
export function findRetryAnchorUuid(
  allMessages: readonly SDKMessage[],
  userMessage: SDKUserMessage | undefined,
): string | undefined {
  if (!userMessage) return undefined

  const userIndex = indexOfUserMessage(allMessages, userMessage)
  if (userIndex <= 0) {
    // 找不到目标消息，或它已经是列表首条：没有可继承的上下文。
    return undefined
  }

  for (let index = userIndex - 1; index >= 0; index -= 1) {
    const candidate = allMessages[index]
    if (candidate && isMainlineAssistantWithUuid(candidate)) {
      return candidate.uuid
    }
  }
  return undefined
}
