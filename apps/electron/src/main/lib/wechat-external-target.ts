/**
 * 外部 API 主动发送微信消息时的目标解析（纯函数，便于单测）。
 *
 * 规则：
 * - 同时指定 chatId 与 sessionId：必须对应当前一对一绑定，否则拒绝；
 * - 只指定 sessionId：必须存在有效绑定，否则抛错，不得回退到其它聊天或账号本人；
 * - 只指定 chatId：直接使用；
 * - 二者均未指定：单绑定则用该绑定，否则回落登录用户 ilinkUserId（调用方需自行确认）。
 */

export interface WeChatBindingLike {
  chatId: string
  sessionId?: string
}

export interface ResolveExternalWeChatTargetInput {
  chatId?: string
  sessionId?: string
  getBindingBySessionId: (sessionId: string) => WeChatBindingLike | undefined
  listBindings: () => WeChatBindingLike[]
  getFallbackUserId: () => string | undefined
}

export interface ResolvedExternalWeChatTarget {
  chatId: string
  sessionId?: string
}

export function resolveExternalWeChatTarget(
  input: ResolveExternalWeChatTargetInput,
): ResolvedExternalWeChatTarget {
  let targetChatId = input.chatId?.trim() || undefined
  const explicitSessionId = input.sessionId?.trim() || undefined
  let resolvedSessionId = explicitSessionId

  if (targetChatId && resolvedSessionId) {
    const binding = input.getBindingBySessionId(resolvedSessionId)
    if (!binding || binding.chatId !== targetChatId) {
      throw new Error('目标 chatId 与该会话的微信绑定不一致')
    }
  }

  if (!targetChatId && resolvedSessionId) {
    const binding = input.getBindingBySessionId(resolvedSessionId)
    if (!binding) {
      throw new Error(`会话未绑定微信聊天: ${resolvedSessionId}`)
    }
    targetChatId = binding.chatId
  }

  if (!targetChatId) {
    const bindings = input.listBindings()
    if (bindings.length === 1) {
      targetChatId = bindings[0]!.chatId
      resolvedSessionId = resolvedSessionId ?? bindings[0]!.sessionId
    } else {
      const fallback = input.getFallbackUserId()
      if (fallback) targetChatId = fallback
    }
  }

  if (!targetChatId) {
    throw new Error('无法确定目标微信 chatId，请显式传入 chatId 或先从微信发一条消息建立会话绑定')
  }

  return {
    chatId: targetChatId,
    ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
  }
}
