/**
 * ToolRuntime：工具注册、参数校验、权限审批、独占规则、按 readOnly 受控并发与文件写锁。
 */
import type { PiAiGateway } from '../types/gateway.ts'
import type { KernelToolCallBlock } from '../types/content.ts'
import type {
  KernelToolDefinition,
  KernelToolExecutionContext,
  KernelToolResult,
  KernelToolSpec,
} from '../types/tool.ts'
import type { WorkspaceBackend } from './backend.ts'
import { FileMutationLock } from './file-mutation-lock.ts'
import { ToolRegistry } from './tool-registry.ts'

export type ToolArgumentValidator = (
  tool: KernelToolSpec,
  toolCall: KernelToolCallBlock,
) => Promise<unknown>

export interface ToolPermissionContext {
  toolCallId: string
  toolName: string
  input: unknown
  turn?: number
  signal?: AbortSignal
}

export type ToolPermissionDecision =
  | { behavior: 'allow'; updatedInput?: Record<string, unknown> }
  | { behavior: 'deny'; message?: string }

export type CanUseTool = (
  toolName: string,
  input: unknown,
  context: ToolPermissionContext,
) => Promise<ToolPermissionDecision> | ToolPermissionDecision

export interface ToolRuntimeOptions {
  /** 用于 gateway.validateToolArguments 的统一参数校验入口。 */
  gateway?: Pick<PiAiGateway, 'validateToolArguments'>
  /** 显式注入校验函数（优先级高于 gateway）。 */
  validator?: ToolArgumentValidator
  tools?: readonly KernelToolDefinition[]
  registry?: ToolRegistry
  backend?: WorkspaceBackend
  canUseTool?: CanUseTool
  maxToolConcurrency?: number
  fileMutationLock?: FileMutationLock
}

export interface ToolBeforeCallInfo {
  turn: number
  toolCall: KernelToolCallBlock
  tool?: KernelToolDefinition
  input: unknown
  signal?: AbortSignal
}

export interface ToolBeforeCallResult {
  allow?: boolean
  reason?: string
  updatedInput?: unknown
}

export interface ToolAfterCallInfo {
  turn: number
  toolCall: KernelToolCallBlock
  tool?: KernelToolDefinition
  input: unknown
  result: KernelToolResult
  isError: boolean
  durationMs: number
  signal?: AbortSignal
}

export interface ToolExecutionObserver {
  onStart?: (info: { turn: number; toolCall: KernelToolCallBlock; input?: unknown }) => void
  onUpdate?: (info: { turn: number; toolCall: KernelToolCallBlock; partial: KernelToolResult }) => void
  onEnd?: (info: { turn: number; outcome: KernelToolCallOutcome }) => void
}

export interface ToolBatchContext {
  turn: number
  signal?: AbortSignal
  observer?: ToolExecutionObserver
  beforeToolCall?: (
    info: ToolBeforeCallInfo,
  ) => Promise<ToolBeforeCallResult | undefined> | ToolBeforeCallResult | undefined
  afterToolCall?: (
    info: ToolAfterCallInfo,
  ) => Promise<KernelToolResult | undefined> | KernelToolResult | undefined
}

export interface KernelToolCallOutcome {
  toolCall: KernelToolCallBlock
  toolName: string
  result: KernelToolResult
  isError: boolean
  durationMs: number
}

/** 必须单独成批执行的独占工具。 */
export const EXCLUSIVE_TOOL_RULES: Readonly<Record<string, string>> = {
  AskUserQuestion: 'AskUserQuestion 必须单独调用，不能与其他工具同批执行',
  CompactContext: 'CompactContext 必须单独调用，不能与其他工具同批执行',
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function errorResult(message: string): KernelToolResult {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  }
}

function normalizeToolResult(result: KernelToolResult): KernelToolResult {
  return {
    ...result,
    content: Array.isArray(result.content) ? result.content : [],
  }
}

function extractMutationPath(input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null) {
    return undefined
  }
  const record = input as Record<string, unknown>
  return typeof record.path === 'string' && record.path.length > 0 ? record.path : undefined
}

type LooseToolExecute = (
  params: unknown,
  context: KernelToolExecutionContext,
) => Promise<KernelToolResult> | KernelToolResult

// 即使工具未主动响应 signal，也在中止时立即返回，避免主循环被挂住。
function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise
  }
  if (signal.aborted) {
    // 已经中止时也要吸收底层 promise 的拒绝，避免未处理拒绝。
    void promise.catch(() => undefined)
    return Promise.reject(new Error('已中止'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener('abort', onAbort)
      reject(new Error('已中止'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

export class ToolRuntime {
  private nestedCallCounter = 0
  readonly registry: ToolRegistry
  readonly backend?: WorkspaceBackend
  readonly fileMutationLock: FileMutationLock
  readonly maxToolConcurrency: number
  private readonly validator: ToolArgumentValidator
  private readonly canUseTool?: CanUseTool

  constructor(options: ToolRuntimeOptions) {
    if (!options.validator && !options.gateway) {
      throw new Error('ToolRuntime 需要 validator 或 gateway（用于参数校验）')
    }
    this.validator = options.validator
      ?? ((tool, toolCall) => {
        if (!options.gateway) {
          throw new Error('缺少参数校验器')
        }
        return options.gateway.validateToolArguments(tool, toolCall)
      })
    this.registry = options.registry ?? new ToolRegistry({ tools: options.tools ?? [] })
    this.backend = options.backend
    this.canUseTool = options.canUseTool
    this.fileMutationLock = options.fileMutationLock ?? new FileMutationLock()
    const concurrency = options.maxToolConcurrency ?? 1
    this.maxToolConcurrency = Number.isFinite(concurrency) && concurrency >= 1
      ? Math.floor(concurrency)
      : 1
  }

  registerTool(tool: KernelToolDefinition): void {
    this.registry.register(tool)
  }

  getActiveTools(): readonly KernelToolDefinition[] {
    return this.registry.getActive()
  }

  getActiveToolSpecs(): KernelToolSpec[] {
    return this.registry.getActiveSpecs()
  }

  /** 执行单个工具调用（内部走一次单元素批次）。 */
  async executeToolCall(
    toolCall: KernelToolCallBlock,
    context: ToolBatchContext,
  ): Promise<KernelToolCallOutcome> {
    const [outcome] = await this.executeBatch([toolCall], context)
    if (!outcome) {
      throw new Error('工具执行未返回结果')
    }
    return outcome
  }

  /** 执行一批工具调用；独占工具规则、参数校验、权限、并发与写锁都在此处统一处理。 */
  async executeBatch(
    toolCalls: readonly KernelToolCallBlock[],
    context: ToolBatchContext,
  ): Promise<KernelToolCallOutcome[]> {
    if (toolCalls.length === 0) {
      return []
    }
    // 独占规则：AskUserQuestion / CompactContext 不允许与其他工具同批
    if (toolCalls.length > 1) {
      const exclusiveCall = toolCalls.find((call) => call.name in EXCLUSIVE_TOOL_RULES)
      if (exclusiveCall) {
        const outcomes: KernelToolCallOutcome[] = []
        for (const call of toolCalls) {
          const ownRule = EXCLUSIVE_TOOL_RULES[call.name]
          const message = ownRule ?? `同批包含独占工具 ${exclusiveCall.name}，整批已拒绝`
          const result = errorResult(message)
          const startedAt = Date.now()
          context.observer?.onStart?.({ turn: context.turn, toolCall: call, input: call.arguments })
          const outcome: KernelToolCallOutcome = {
            toolCall: call,
            toolName: call.name,
            result,
            isError: true,
            durationMs: Date.now() - startedAt,
          }
          context.observer?.onEnd?.({ turn: context.turn, outcome })
          outcomes.push(outcome)
        }
        return outcomes
      }
    }

    const outcomes: KernelToolCallOutcome[] = new Array<KernelToolCallOutcome | undefined>(toolCalls.length) as KernelToolCallOutcome[]
    if (this.maxToolConcurrency <= 1 || toolCalls.length === 1) {
      for (let index = 0; index < toolCalls.length; index++) {
        const call = toolCalls[index]
        if (!call) {
          continue
        }
        outcomes[index] = await this.executeOne(call, context)
      }
    } else {
      let nextIndex = 0
      const workerCount = Math.min(this.maxToolConcurrency, toolCalls.length)
      const worker = async (): Promise<void> => {
        while (true) {
          const index = nextIndex
          nextIndex += 1
          if (index >= toolCalls.length) {
            return
          }
          const call = toolCalls[index]
          if (!call) {
            continue
          }
          outcomes[index] = await this.executeOne(call, context)
        }
      }
      await Promise.all(Array.from({ length: workerCount }, () => worker()))
    }
    return outcomes.map((outcome, index) => {
      if (outcome) {
        return outcome
      }
      const call = toolCalls[index]
      const fallback: KernelToolCallOutcome = {
        toolCall: call ?? { type: 'toolCall', id: 'unknown', name: 'unknown', arguments: {} },
        toolName: call?.name ?? 'unknown',
        result: errorResult('工具执行结果缺失'),
        isError: true,
        durationMs: 0,
      }
      return fallback
    })
  }

  /** 在工具内部嵌套调用另一工具：同样走参数校验与权限审批，失败返回结构化结果而不抛出。 */
  private async executeNestedToolCall(
    name: string,
    args: unknown,
    signal?: AbortSignal,
  ): Promise<{ isError: boolean; result: KernelToolResult }> {
    const tool = this.registry.get(name)
    if (!tool) {
      const result = errorResult(`未注册的工具：${name}`)
      return { isError: true, result }
    }
    const record = typeof args === 'object' && args !== null && !Array.isArray(args)
      ? args as Record<string, import('../types/json.ts').KernelJsonValue>
      : {}
    this.nestedCallCounter += 1
    const toolCall: KernelToolCallBlock = {
      type: 'toolCall',
      id: `nested-${this.nestedCallCounter}`,
      name,
      arguments: record,
    }
    try {
      let input: unknown = await this.validator(tool, toolCall)
      if (this.canUseTool) {
        const decision = await this.canUseTool(tool.name, input, {
          toolCallId: toolCall.id,
          toolName: tool.name,
          input,
          ...(signal ? { signal } : {}),
        })
        if (decision.behavior === 'deny') {
          const result = errorResult(`权限被拒绝${decision.message ? `：${decision.message}` : `：${name}`}`)
          return { isError: true, result }
        }
        if (decision.updatedInput !== undefined) {
          input = decision.updatedInput
        }
      }
      const raw = await awaitWithAbort(
        Promise.resolve(tool.execute(input as never, {
          toolCallId: toolCall.id,
          ...(signal ? { signal } : {}),
          ...(this.backend?.cwd ? { cwd: this.backend.cwd } : {}),
        })),
        signal,
      )
      const result = normalizeToolResult(raw)
      return { isError: result.isError === true, result }
    } catch (error) {
      const result = errorResult(`嵌套工具执行失败（${name}）：${formatError(error)}`)
      return { isError: true, result }
    }
  }

  private async executeOne(
    toolCall: KernelToolCallBlock,
    context: ToolBatchContext,
  ): Promise<KernelToolCallOutcome> {
    const startedAt = Date.now()
    let finalResult: KernelToolResult | undefined
    let observerNotifiedEnd = false
    const emitEnd = (): void => {
      if (observerNotifiedEnd || !finalResult) {
        return
      }
      observerNotifiedEnd = true
      context.observer?.onEnd?.({
        turn: context.turn,
        outcome: {
          toolCall,
          toolName: toolCall.name,
          result: finalResult,
          isError: finalResult.isError === true,
          durationMs: Date.now() - startedAt,
        },
      })
    }

    try {
      context.observer?.onStart?.({
        turn: context.turn,
        toolCall,
        input: toolCall.arguments,
      })
      const tool = this.registry.get(toolCall.name)
      if (!tool) {
        finalResult = errorResult(`未注册的工具：${toolCall.name}`)
        return { toolCall, toolName: toolCall.name, result: finalResult, isError: true, durationMs: Date.now() - startedAt }
      }

      let input: unknown
      try {
        input = await this.validator(tool, toolCall)
      } catch (error) {
        finalResult = errorResult(`工具参数校验失败：${formatError(error)}`)
        return { toolCall, toolName: tool.name, result: finalResult, isError: true, durationMs: Date.now() - startedAt }
      }

      if (context.beforeToolCall) {
        try {
          const decision = await context.beforeToolCall({
            turn: context.turn,
            toolCall,
            tool,
            input,
            ...(context.signal ? { signal: context.signal } : {}),
          })
          if (decision?.updatedInput !== undefined) {
            input = decision.updatedInput
          }
          if (decision?.allow === false) {
            finalResult = errorResult(
              `钩子拒绝执行 ${tool.name}${decision.reason ? `：${decision.reason}` : ''}`,
            )
            return { toolCall, toolName: tool.name, result: finalResult, isError: true, durationMs: Date.now() - startedAt }
          }
        } catch (error) {
          finalResult = errorResult(`beforeToolCall 钩子异常：${formatError(error)}`)
          return { toolCall, toolName: tool.name, result: finalResult, isError: true, durationMs: Date.now() - startedAt }
        }
      }

      if (this.canUseTool) {
        try {
          const decision = await this.canUseTool(tool.name, input, {
            toolCallId: toolCall.id,
            toolName: tool.name,
            input,
            turn: context.turn,
            ...(context.signal ? { signal: context.signal } : {}),
          })
          if (decision.behavior === 'deny') {
            finalResult = errorResult(
              `权限被拒绝${decision.message ? `：${decision.message}` : `：${tool.name}`}`,
            )
            return { toolCall, toolName: tool.name, result: finalResult, isError: true, durationMs: Date.now() - startedAt }
          }
          if (decision.updatedInput !== undefined) {
            input = decision.updatedInput
          }
        } catch (error) {
          finalResult = errorResult(`权限审批异常：${formatError(error)}`)
          return { toolCall, toolName: tool.name, result: finalResult, isError: true, durationMs: Date.now() - startedAt }
        }
      }

      const executeTool = async (): Promise<KernelToolResult> => {
        const looseExecute = tool.execute as LooseToolExecute
        try {
          const execution = Promise.resolve(looseExecute(input, {
            toolCallId: toolCall.id,
            ...(context.signal ? { signal: context.signal } : {}),
            ...(this.backend?.cwd ? { cwd: this.backend.cwd } : {}),
            executeTool: (nestedName, nestedArgs, nestedOptions) => (
              this.executeNestedToolCall(nestedName, nestedArgs, nestedOptions?.signal ?? context.signal)
            ),
            onUpdate: (partial) => {
              if (context.signal?.aborted) {
                return
              }
              context.observer?.onUpdate?.({
                turn: context.turn,
                toolCall,
                partial,
              })
            },
          }))
          const raw = await awaitWithAbort(execution, context.signal)
          return normalizeToolResult(raw)
        } catch (error) {
          const message = context.signal?.aborted
            ? `工具执行已中断：${tool.name}`
            : `工具执行失败（${tool.name}）：${formatError(error)}`
          return errorResult(message)
        }
      }

      if (tool.readOnly === true) {
        finalResult = await executeTool()
      } else {
        const rawPath = extractMutationPath(input)
        if (rawPath && this.backend) {
          const canonical = this.backend.resolvePath(rawPath, this.backend.cwd)
          finalResult = await this.fileMutationLock.withLock(canonical, executeTool)
        } else {
          finalResult = await executeTool()
        }
      }

      if (context.afterToolCall) {
        try {
          const replacement = await context.afterToolCall({
            turn: context.turn,
            toolCall,
            tool,
            input,
            result: finalResult,
            isError: finalResult.isError === true,
            durationMs: Date.now() - startedAt,
            ...(context.signal ? { signal: context.signal } : {}),
          })
          if (replacement) {
            finalResult = normalizeToolResult(replacement)
          }
        } catch (error) {
          // afterToolCall 是管线钩子；异常不吞掉原结果，但将错误暴露在结果中
          finalResult = errorResult(`afterToolCall 钩子异常：${formatError(error)}`)
        }
      }
      const resultWithFlag: KernelToolResult = {
        ...finalResult,
        isError: finalResult.isError === true,
      }
      finalResult = resultWithFlag
      return {
        toolCall,
        toolName: tool.name,
        result: resultWithFlag,
        isError: resultWithFlag.isError === true,
        durationMs: Date.now() - startedAt,
      }
    } finally {
      emitEnd()
    }
  }
}
