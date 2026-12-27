/**
 * 工具参数校验与上下文溢出判定的导出封装。
 */
import type { KernelAssistantMessage } from '../types/message.ts'
import type { KernelToolCallBlock } from '../types/content.ts'
import type { KernelToolSpec } from '../types/tool.ts'
import { loadPiAiCore } from './pi-ai-loader.ts'

/**
 * 校验工具调用参数并按 JSON Schema 强制转换（复用 pi-ai 实现）。
 * 校验失败会抛出包含路径与原始参数的 Error。
 */
export async function validateToolArguments(
  tool: KernelToolSpec,
  toolCall: KernelToolCallBlock,
): Promise<unknown> {
  const { validateToolArguments: piValidateToolArguments } = await loadPiAiCore()
  const validated: unknown = piValidateToolArguments(tool, toolCall)
  return validated
}

/** 判断助手消息是否表示上下文溢出（复用 pi-ai 实现）。 */
export async function isContextOverflow(
  message: KernelAssistantMessage,
  contextWindow?: number,
): Promise<boolean> {
  const { isContextOverflow: piIsContextOverflow } = await loadPiAiCore()
  return piIsContextOverflow(message, contextWindow)
}
