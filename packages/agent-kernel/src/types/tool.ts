import type {
  TSchema,
  Static,
} from 'typebox'
import type { KernelToolResultContentBlock } from './content.ts'
import type { KernelJsonValue } from './json.ts'
import type { KernelUsage } from './usage.ts'

/** 工具注解（供 UI / 编排层判断工具行为特征）。 */
export interface KernelToolAnnotations {
  title?: string
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

/** 工具执行结果。 */
export interface KernelToolResult {
  content: KernelToolResultContentBlock[]
  details?: KernelJsonValue
  isError?: boolean
  /** 工具执行自身消耗的用量，不计入主模型上下文。 */
  usage?: KernelUsage
  /**
   * 当前 turn 结算后安全终止主循环（例如 CompactContext 完成压缩后需要让上层接管）。
   * 仅在该工具所在的工具批次全部结算后生效。
   */
  terminate?: boolean
}

/** 工具执行期间的进度回调。 */
export type KernelToolUpdateCallback = (partial: KernelToolResult) => void

/** 嵌套工具调用结果（供工具内部调用其它只读/子工具，如 MemoryArchive → MemoryInspect）。 */
export interface KernelNestedToolCallOutcome {
  isError: boolean
  result: KernelToolResult
}

/** 嵌套工具调用选项。 */
export interface KernelNestedToolCallOptions {
  signal?: AbortSignal
}

/** 工具执行上下文。 */
export interface KernelToolExecutionContext {
  toolCallId: string
  signal?: AbortSignal
  /** 执行工具时的有效工作目录（由 ToolRuntime 的 WorkspaceBackend 提供）。 */
  cwd?: string
  onUpdate?: KernelToolUpdateCallback
  /** 由 ToolRuntime 注入：在当前会话内嵌套调用另一个已注册工具。 */
  executeTool?: (
    name: string,
    args: unknown,
    options?: KernelNestedToolCallOptions,
  ) => Promise<KernelNestedToolCallOutcome>
}

/** 声明给模型的工具最小描述（可直接转为 pi-ai Tool）。 */
export interface KernelToolSpec<TParameters extends TSchema = TSchema> {
  name: string
  description: string
  parameters: TParameters
}

/**
 * 内核工具定义：在可调用能力之外附带 UI 标签、提示词摘要与只读/延迟等元信息。
 */
export interface KernelToolDefinition<TParameters extends TSchema = TSchema>
  extends KernelToolSpec<TParameters> {
  /** 展示名称（供 UI 使用）。 */
  label: string
  /** 默认系统提示词 Available tools 段落中的单行摘要。 */
  promptSnippet?: string
  /** 是否只读（不修改外部状态）。 */
  readOnly?: boolean
  /** 是否延迟加载（需要显式检索/激活后才暴露给模型）。 */
  deferred?: boolean
  /** 所属命名空间（例如 MCP 服务名）。 */
  namespace?: string
  /** 工具行为注解。 */
  annotations?: KernelToolAnnotations
  /** 执行工具。参数已由 pi-ai/调用方按 parameters 校验。 */
  execute(
    params: Static<TParameters>,
    context: KernelToolExecutionContext,
  ): Promise<KernelToolResult> | KernelToolResult
}

/** 保留参数类型推断的辅助函数。 */
export function defineKernelTool<TParameters extends TSchema>(
  tool: KernelToolDefinition<TParameters>,
): KernelToolDefinition<TParameters> {
  return tool
}
