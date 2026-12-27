/**
 * 内核上下文 → pi-ai 请求上下文的适配。
 *
 * 内核消息与 pi-ai Message 保持结构兼容，因此这里只做两件事：
 * 1. 过滤仅用于展示的 custom 消息；
 * 2. 把内核工具声明收窄为 pi-ai 需要的 name/description/parameters 三元组。
 */
import type {
  Context as PiAiContext,
  Message as PiAiMessage,
  Tool as PiAiTool,
} from '@earendil-works/pi-ai'
import type { KernelContext, KernelMessage } from '../types/message.ts'
import type { KernelToolSpec } from '../types/tool.ts'

/** 把单条内核消息转成 pi-ai 消息；custom 消息不属于模型上下文，返回 undefined。 */
function toPiAiMessage(message: KernelMessage): PiAiMessage | undefined {
  switch (message.role) {
    case 'custom':
      return undefined
    case 'user':
      return message
    case 'assistant':
      return message
    case 'toolResult':
      return message
  }
}

function toPiAiTool(tool: KernelToolSpec): PiAiTool {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }
}

/** 把内核上下文转成 pi-ai 的 Context。 */
export function toPiAiContext(context: KernelContext): PiAiContext {
  const messages: PiAiMessage[] = []
  for (const message of context.messages) {
    const adapted = toPiAiMessage(message)
    if (adapted) {
      messages.push(adapted)
    }
  }
  const tools = context.tools && context.tools.length > 0
    ? context.tools.map(toPiAiTool)
    : undefined
  return {
    ...(context.systemPrompt !== undefined ? { systemPrompt: context.systemPrompt } : {}),
    messages,
    ...(tools ? { tools } : {}),
  }
}
