/**
 * AgentLoop：Proma 轻量内核的显式状态机主循环。
 *
 * 状态流转：
 *   IDLE -> STREAMING_LLM -> EXECUTING_TOOLS -> TURN_SETTLING -> IDLE
 *   另有 RETRY_WAIT（断流原位重试等待）与 INTERRUPTING（原生 interrupt/abort）。
 *
 * 设计要点：
 * - 断流重试复用同一个 assistantUuid，失败残片不进入消息历史、不发 message_end；
 * - interrupt(nextPrompt) 立即中止当前流/工具/重试等待，丢弃残缺 assistant 消息，
 *   不向消息历史泄露 aborted 错误，紧接着以 nextPrompt 开启新一轮；
 * - 工具结果 terminate: true 在当前 turn 结算后终止主循环；
 * - 所有 UI/持久化消费通过 KernelRunEvent 事件流获取。
 */
import { randomUUID } from 'node:crypto'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { KernelToolCallBlock } from '../types/content.ts'
import type {
  AgentLoopState,
  KernelRetryInfo,
  KernelRunEvent,
  KernelRunTerminalReason,
} from '../types/events.ts'
import type {
  KernelAssistantMessage,
  KernelContext,
  KernelMessage,
  KernelToolResultMessage,
  KernelUserMessage,
} from '../types/message.ts'
import type { KernelQueueMode, KernelQueuedMessage } from '../types/queue.ts'
import type { KernelEventStream, KernelStreamOptions, PiAiGateway } from '../types/gateway.ts'
import type { KernelToolDefinition, KernelToolResult } from '../types/tool.ts'
import type { KernelUsage } from '../types/usage.ts'
import { ToolRuntime } from '../tools/tool-runtime.ts'
import { QueueController } from './queue-controller.ts'
import {
  classifyRetryError,
  resolveRetryPolicy,
  RetryTracker,
  type RetryPolicy,
} from './retry-engine.ts'
import { RuntimeGuard } from './runtime-guard.ts'
import type {
  AfterToolCallDecision,
  AgentLoopHooks,
  AgentLoopOptions,
  BeforeRequestOverride,
  BeforeToolCallDecision,
  KernelRunResult,
  TurnEndContext,
} from './types.ts'

function createZeroUsage(): KernelUsage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

function accumulateUsage(target: KernelUsage, delta: KernelUsage): void {
  target.input += delta.input
  target.output += delta.output
  target.cacheRead += delta.cacheRead
  target.cacheWrite += delta.cacheWrite
  target.totalTokens += delta.totalTokens
  target.cost.input += delta.cost.input
  target.cost.output += delta.cost.output
  target.cost.cacheRead += delta.cost.cacheRead
  target.cost.cacheWrite += delta.cost.cacheWrite
  target.cost.total += delta.cost.total
  if (delta.cacheWrite1h !== undefined) {
    target.cacheWrite1h = (target.cacheWrite1h ?? 0) + delta.cacheWrite1h
  }
  if (delta.reasoning !== undefined) {
    target.reasoning = (target.reasoning ?? 0) + delta.reasoning
  }
  if (delta.imageOutput !== undefined) {
    target.imageOutput = (target.imageOutput ?? 0) + delta.imageOutput
  }
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function')
    && value !== null
    && typeof (value as { then?: unknown }).then === 'function'
  )
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error('已中止'))
  }
  if (ms <= 0) {
    return Promise.resolve()
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('已中止'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function isToolCallBlock(block: KernelAssistantMessage['content'][number]): block is KernelToolCallBlock {
  return block.type === 'toolCall'
}

interface AssistantTurnSuccess {
  kind: 'success'
  message: KernelAssistantMessage
  hadRetry: boolean
  lastRetryInfo?: KernelRetryInfo
}

interface AssistantTurnError {
  kind: 'error'
  message: KernelAssistantMessage
  errorMessage: string
  hadRetry: boolean
  lastRetryInfo?: KernelRetryInfo
}

type AssistantTurnOutcome =
  | AssistantTurnSuccess
  | AssistantTurnError
  | { kind: 'interrupted' }
  | { kind: 'aborted' }

export class AgentLoop {
  readonly toolRuntime: ToolRuntime
  private readonly gateway: PiAiGateway
  private readonly model: Model<Api>
  private readonly systemPrompt?: string
  private readonly hooks: AgentLoopHooks
  private readonly retryPolicy: RetryPolicy
  private readonly guard: RuntimeGuard
  private readonly queue: QueueController
  private readonly baseStreamOptions: KernelStreamOptions
  private readonly createUuid: (kind: 'run' | 'user' | 'assistant') => string
  private readonly now: () => number
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly random: () => number
  private readonly onEvent?: (event: KernelRunEvent) => void
  private readonly onStateChange?: (state: AgentLoopState, previous: AgentLoopState) => void
  private readonly onUserMessage?: (message: KernelUserMessage) => void

  private readonly _messages: KernelMessage[] = []
  private currentState: AgentLoopState = 'IDLE'
  private running = false
  private controller: AbortController | null = null
  private pendingInterrupts: KernelUserMessage[] = []
  private interruptRequested = false
  private externalAbortRequested = false

  constructor(options: AgentLoopOptions) {
    this.gateway = options.gateway
    this.model = options.model
    this.systemPrompt = options.systemPrompt
    this.hooks = options.hooks ?? {}
    this.retryPolicy = resolveRetryPolicy(options.retryPolicy)
    this.guard = new RuntimeGuard(options.guard ?? {})
    this.baseStreamOptions = {
      ...(options.streamOptions ?? {}),
      ...(options.sessionId !== undefined && options.streamOptions?.sessionId === undefined
        ? { sessionId: options.sessionId }
        : {}),
    }
    this.createUuid = options.createUuid ?? ((_kind) => randomUUID())
    this.now = options.now ?? (() => Date.now())
    this.sleep = options.sleep ?? abortableSleep
    this.random = options.random ?? Math.random
    this.onEvent = options.onEvent
    this.onStateChange = options.onStateChange
    this.onUserMessage = options.onUserMessage
    this.queue = new QueueController({
      createUuid: () => this.createUuid('user'),
      now: this.now,
    })

    let runtime: ToolRuntime
    if (options.toolRuntime) {
      runtime = options.toolRuntime
    } else if (options.tools && !Array.isArray(options.tools) && 'executeBatch' in options.tools) {
      runtime = options.tools
    } else {
      const toolDefs = Array.isArray(options.tools)
        ? (options.tools as readonly KernelToolDefinition[])
        : []
      runtime = new ToolRuntime({ gateway: this.gateway, tools: toolDefs })
    }
    this.toolRuntime = runtime
  }

  get state(): AgentLoopState {
    return this.currentState
  }

  get messages(): readonly KernelMessage[] {
    return this._messages
  }

  get isRunning(): boolean {
    return this.running
  }

  enqueue(
    input: string | KernelUserMessage,
    mode: KernelQueueMode,
    options?: { uuid?: string; timestamp?: number },
  ): KernelQueuedMessage {
    return this.queue.enqueue(input, mode, options)
  }

  cancelQueued(messageUuid: string): boolean {
    return this.queue.cancel(messageUuid)
  }

  /** cancelQueued 的简写别名。 */
  cancel(messageUuid: string): boolean {
    return this.queue.cancel(messageUuid)
  }

  listQueued(): readonly KernelQueuedMessage[] {
    return this.queue.listQueued()
  }

  clearQueue(): void {
    this.queue.clear()
  }

  /** clearQueue 的简写别名。 */
  clear(): void {
    this.queue.clear()
  }

  /**
   * 原生 interrupt：立即中止当前流/工具/重试等待，丢弃残缺 assistant 消息，
   * 随后（在同一 run 内）以 nextPrompt 开启新一轮。空闲时直接以 nextPrompt 启动新 run。
   */
  interrupt(nextPrompt?: string | KernelUserMessage): void {
    if (!this.running) {
      if (nextPrompt !== undefined) {
        const message = this.normalizeUserMessage(nextPrompt)
        void this.prompt(message).catch((error: unknown) => {
          console.warn(`[agent-kernel] 空闲 interrupt 启动 prompt 失败：${errorMessageOf(error)}`)
        })
      }
      return
    }
    if (nextPrompt !== undefined) {
      this.pendingInterrupts.push(this.normalizeUserMessage(nextPrompt))
    }
    this.interruptRequested = true
    this.setState('INTERRUPTING')
    if (this.controller && !this.controller.signal.aborted) {
      this.controller.abort(new Error('interrupt'))
    }
  }

  /** 外部中止：立即中止当前操作并以 terminalReason='aborted' 收束。 */
  abort(): void {
    this.externalAbortRequested = true
    if (!this.running) {
      return
    }
    this.setState('INTERRUPTING')
    if (this.controller && !this.controller.signal.aborted) {
      this.controller.abort(new Error('aborted'))
    }
  }

  /** 发起一轮完整 run（直到完成、终止、出错或被中止）。 */
  async prompt(
    input: string | KernelUserMessage,
    options?: { uuid?: string; recordUserMessage?: boolean },
  ): Promise<KernelRunResult> {
    if (this.running) {
      throw new Error('AgentLoop 正在运行中，无法重复启动 prompt；请使用 interrupt() 或 enqueue()')
    }
    const userMessage = this.normalizeUserMessage(
      input,
      options?.uuid ?? (typeof input === 'string' ? undefined : input.uuid),
    )
    this.running = true
    this.interruptRequested = false
    this.externalAbortRequested = false
    this.pendingInterrupts = []
    this.controller = null
    this.guard.beginRun()
    this.tracker = new RetryTracker(this.retryPolicy, this.random)
    const runId = this.createUuid('run')
    const usage = createZeroUsage()
    this.emit({ type: 'run_start', runId, timestamp: this.now() })
    this._messages.push(userMessage)
    if (options?.recordUserMessage !== false) {
      this.notifyUserMessage(userMessage)
    }

    let terminalReason: KernelRunTerminalReason = 'completed'
    let terminalError: string | undefined
    let turns = 0
    try {
      const outcome = await this.runTurns(this.tracker, usage)
      turns = outcome.turns
      terminalReason = outcome.terminalReason
      terminalError = outcome.error
    } catch (error) {
      terminalReason = 'error'
      terminalError = errorMessageOf(error)
      this.queue.clear()
    } finally {
      this.emit({
        type: 'run_end',
        reason: terminalReason,
        turns,
        usage,
        ...(terminalError !== undefined ? { error: terminalError } : {}),
        timestamp: this.now(),
      })
      this.running = false
      this.controller = null
      this.pendingInterrupts = []
      this.interruptRequested = false
      this.externalAbortRequested = false
      this.setState('IDLE')
    }
    return {
      runId,
      terminalReason,
      turns,
      messages: this._messages,
      usage,
      ...(terminalError !== undefined ? { error: terminalError } : {}),
    }
  }

  private tracker!: RetryTracker

  private notifyUserMessage(message: KernelUserMessage): void {
    this.onUserMessage?.(message)
  }

  private normalizeUserMessage(
    input: string | KernelUserMessage,
    explicitUuid?: string,
  ): KernelUserMessage {
    if (typeof input === 'string') {
      return {
        role: 'user',
        content: input,
        timestamp: this.now(),
        uuid: explicitUuid ?? this.createUuid('user'),
      }
    }
    return {
      ...input,
      timestamp: input.timestamp ?? this.now(),
      uuid: explicitUuid ?? input.uuid ?? this.createUuid('user'),
    }
  }

  private emit(event: KernelRunEvent): void {
    try {
      this.onEvent?.(event)
    } catch {
      // 事件消费者异常不影响主循环
    }
  }

  private setState(next: AgentLoopState): void {
    if (this.currentState === next) {
      return
    }
    const previous = this.currentState
    this.currentState = next
    try {
      this.onStateChange?.(next, previous)
    } catch {
      // 状态监听异常不影响主循环
    }
  }

  private resolveAbortOutcome(): 'interrupted' | 'aborted' {
    if (this.externalAbortRequested) {
      return 'aborted'
    }
    if (this.interruptRequested) {
      return 'interrupted'
    }
    return 'aborted'
  }

  private async runTurns(
    tracker: RetryTracker,
    usage: KernelUsage,
  ): Promise<{ turns: number; terminalReason: KernelRunTerminalReason; error?: string }> {
    let turns = 0
    while (true) {
      const guardViolation = this.guard.checkBeforeTurn(turns + 1)
      if (guardViolation) {
        this.queue.clear()
        return { turns, terminalReason: guardViolation }
      }
      // 消费上一个 turn 中断时排队的 interrupt prompts
      if (this.pendingInterrupts.length > 0) {
        const injected = this.pendingInterrupts
        this.pendingInterrupts = []
        for (const message of injected) {
          this._messages.push(message)
          this.notifyUserMessage(message)
        }
      }
      turns += 1
      this.guard.recordTurn()
      // 每个 turn 使用全新的 AbortController，确保 interrupt 后可干净开启下一轮
      this.controller = new AbortController()
      const signal = this.controller.signal
      const assistantUuid = this.createUuid('assistant')
      this.emit({ type: 'turn_start', turn: turns, assistantUuid, timestamp: this.now() })
      this.setState('STREAMING_LLM')
      tracker.resetSegment()

      const turnOutcome = await this.runAssistantTurn({
        turn: turns,
        assistantUuid,
        tracker,
        signal,
      })

      if (turnOutcome.kind === 'interrupted' || turnOutcome.kind === 'aborted') {
        this.setState('TURN_SETTLING')
        this.emit({
          type: 'turn_end',
          turn: turns,
          assistantUuid,
          stopReason: 'aborted',
          interrupted: true,
          timestamp: this.now(),
        })
        // 不写入 assistant 消息，不发 message_end，不泄露 aborted 错误
        if (turnOutcome.kind === 'interrupted' && (this.pendingInterrupts.length > 0 || !this.externalAbortRequested)) {
          if (this.pendingInterrupts.length === 0 && this.interruptRequested) {
            // interrupt() 未带 nextPrompt：安全收束
            return { turns, terminalReason: 'interrupted' }
          }
          this.interruptRequested = false
          this.setState('IDLE')
          continue
        }
        return { turns, terminalReason: turnOutcome.kind }
      }

      const message = turnOutcome.message
      if (turnOutcome.kind === 'error') {
        this._messages.push(message)
        accumulateUsage(usage, message.usage)
        this.guard.recordUsage(message.usage)
        this.emit({
          type: 'message_end',
          turn: turns,
          assistantUuid,
          message,
          timestamp: this.now(),
        })
        this.queue.clear()
        this.emit({
          type: 'turn_end',
          turn: turns,
          assistantUuid,
          stopReason: 'error',
          timestamp: this.now(),
        })
        this.setState('TURN_SETTLING')
        return { turns, terminalReason: 'error', error: turnOutcome.errorMessage }
      }

      // 成功助手消息：落盘并累计用量
      this._messages.push(message)
      accumulateUsage(usage, message.usage)
      this.guard.recordUsage(message.usage)
      this.emit({
        type: 'message_end',
        turn: turns,
        assistantUuid,
        message,
        timestamp: this.now(),
      })

      // 费用预算检查：超出后不再执行工具/继续请求
      const budgetViolation = this.guard.checkBudget()
      if (budgetViolation) {
        this.queue.clear()
        this.emit({
          type: 'turn_end',
          turn: turns,
          assistantUuid,
          stopReason: message.stopReason,
          timestamp: this.now(),
        })
        this.setState('TURN_SETTLING')
        return { turns, terminalReason: budgetViolation }
      }

      const toolCalls = message.content.filter(isToolCallBlock)
      if (toolCalls.length > 0) {
        this.setState('EXECUTING_TOOLS')
        const outcomes = await this.executeToolBatch(toolCalls, turns, signal)
        const toolResultMessages: KernelToolResultMessage[] = []
        for (const outcome of outcomes) {
          const toolResultMessage: KernelToolResultMessage = {
            role: 'toolResult',
            toolCallId: outcome.toolCall.id,
            toolName: outcome.toolCall.name,
            content: outcome.result.content,
            ...(outcome.result.details !== undefined ? { details: outcome.result.details } : {}),
            ...(outcome.result.usage !== undefined ? { usage: outcome.result.usage } : {}),
            isError: outcome.isError,
            timestamp: this.now(),
            durationMs: outcome.durationMs,
          }
          toolResultMessages.push(toolResultMessage)
          this._messages.push(toolResultMessage)
        }
        const terminateRequested = outcomes.some((outcome) => outcome.result.terminate === true)
        const hookTerminate = await this.invokeOnTurnEnd({
          turn: turns,
          assistantUuid,
          assistantMessage: message,
          stopReason: message.stopReason,
          interrupted: signal.aborted,
          toolResults: toolResultMessages,
          messages: this._messages,
          usage,
          signal,
        })
        this.emit({
          type: 'turn_end',
          turn: turns,
          assistantUuid,
          stopReason: message.stopReason,
          ...(signal.aborted ? { interrupted: true } : {}),
          timestamp: this.now(),
        })
        this.setState('TURN_SETTLING')

        if (signal.aborted) {
          const abortKind = this.resolveAbortOutcome()
          if (abortKind === 'aborted') {
            return { turns, terminalReason: 'aborted' }
          }
          if (this.pendingInterrupts.length > 0) {
            this.interruptRequested = false
            this.setState('IDLE')
            continue
          }
          return { turns, terminalReason: 'interrupted' }
        }
        if (terminateRequested || hookTerminate) {
          this.queue.clear()
          return { turns, terminalReason: 'terminated' }
        }
        // 工具批次结束后、下一次 LLM 请求前注入 steer 队列
        const steerItems = this.queue.drain('steer')
        if (steerItems.length > 0) {
          const nextGuard = this.guard.checkBeforeTurn(turns + 1)
          if (nextGuard) {
            this.queue.clear()
            return { turns, terminalReason: nextGuard }
          }
          for (const item of steerItems) {
            this._messages.push(item.message)
            this.notifyUserMessage(item.message)
          }
        }
        this.setState('IDLE')
        continue
      }

      // 无工具调用：准备收尾前注入 steer / followUp 队列
      const hasQueued = this.queue.list().length > 0
      if (hasQueued) {
        const nextGuard = this.guard.checkBeforeTurn(turns + 1)
        if (nextGuard) {
          this.queue.clear()
          const hookTerminate = await this.invokeOnTurnEnd({
            turn: turns,
            assistantUuid,
            assistantMessage: message,
            stopReason: message.stopReason,
            interrupted: false,
            toolResults: [],
            messages: this._messages,
            usage,
            signal,
          })
          this.emit({
            type: 'turn_end',
            turn: turns,
            assistantUuid,
            stopReason: message.stopReason,
            timestamp: this.now(),
          })
          this.setState('TURN_SETTLING')
          void hookTerminate
          return { turns, terminalReason: nextGuard }
        }
      }
      const steerItems = this.queue.drain('steer')
      const followItems = this.queue.drain('followUp')
      const drained = [...steerItems, ...followItems]
      for (const item of drained) {
        this._messages.push(item.message)
        this.notifyUserMessage(item.message)
      }
      const terminateForQueued = await this.invokeOnTurnEnd({
        turn: turns,
        assistantUuid,
        assistantMessage: message,
        stopReason: message.stopReason,
        interrupted: false,
        toolResults: [],
        messages: this._messages,
        usage,
        signal,
      })
      // onTurnEnd 钩子执行期间也可能被 interrupt/abort
      if (signal.aborted || (this.interruptRequested && this.pendingInterrupts.length > 0)) {
        this.emit({
          type: 'turn_end',
          turn: turns,
          assistantUuid,
          stopReason: 'aborted',
          interrupted: true,
          timestamp: this.now(),
        })
        this.setState('TURN_SETTLING')
        const abortKind = this.resolveAbortOutcome()
        if (abortKind === 'interrupted') {
          if (this.pendingInterrupts.length > 0) {
            this.interruptRequested = false
            this.setState('IDLE')
            continue
          }
          return { turns, terminalReason: 'interrupted' }
        }
        return { turns, terminalReason: 'aborted' }
      }
      this.emit({
        type: 'turn_end',
        turn: turns,
        assistantUuid,
        stopReason: message.stopReason,
        timestamp: this.now(),
      })
      this.setState('TURN_SETTLING')
      if (terminateForQueued) {
        this.queue.clear()
        return { turns, terminalReason: 'terminated' }
      }
      if (drained.length > 0) {
        this.setState('IDLE')
        continue
      }
      return { turns, terminalReason: 'completed' }
    }
  }

  private async invokeOnTurnEnd(context: TurnEndContext): Promise<boolean> {
    let terminate = false
    for (const hook of this.hooks.onTurnEnd ?? []) {
      const decision = await hook(context)
      if (decision?.terminate === true) {
        terminate = true
      }
    }
    return terminate
  }

  private async executeToolBatch(
    toolCalls: readonly KernelToolCallBlock[],
    turn: number,
    signal: AbortSignal,
  ) {
    return await this.toolRuntime.executeBatch(toolCalls, {
      turn,
      signal,
      observer: {
        onStart: (info) => {
          this.emit({
            type: 'tool_start',
            turn,
            toolCallId: info.toolCall.id,
            toolName: info.toolCall.name,
            input: info.input,
            timestamp: this.now(),
          })
        },
        onUpdate: (info) => {
          this.emit({
            type: 'tool_update',
            turn,
            toolCallId: info.toolCall.id,
            toolName: info.toolCall.name,
            partial: info.partial,
            timestamp: this.now(),
          })
        },
        onEnd: (info) => {
          this.emit({
            type: 'tool_end',
            turn,
            toolCallId: info.outcome.toolCall.id,
            toolName: info.outcome.toolName,
            result: info.outcome.result,
            isError: info.outcome.isError,
            durationMs: info.outcome.durationMs,
            timestamp: this.now(),
          })
        },
      },
      beforeToolCall: async (info) => {
        let currentInput = info.input
        let hasUpdated = false
        let denied = false
        let denyReason: string | undefined
        for (const hook of this.hooks.beforeToolCall ?? []) {
          const decision: BeforeToolCallDecision | void = await hook({
            turn: info.turn,
            toolCall: info.toolCall,
            ...(info.tool ? { tool: info.tool } : {}),
            input: currentInput,
            ...(info.signal ? { signal: info.signal } : {}),
          })
          if (decision?.updatedInput !== undefined) {
            currentInput = decision.updatedInput
            hasUpdated = true
          }
          if (decision?.allow === false) {
            denied = true
            denyReason = decision.reason
            break
          }
        }
        return {
          ...(denied ? { allow: false, ...(denyReason !== undefined ? { reason: denyReason } : {}) } : {}),
          ...(hasUpdated ? { updatedInput: currentInput } : {}),
        }
      },
      afterToolCall: async (info) => {
        let currentResult: KernelToolResult = info.result
        let changed = false
        for (const hook of this.hooks.afterToolCall ?? []) {
          const decision: AfterToolCallDecision | void = await hook({
            turn: info.turn,
            toolCall: info.toolCall,
            ...(info.tool ? { tool: info.tool } : {}),
            input: info.input,
            result: currentResult,
            isError: currentResult.isError === true,
            durationMs: info.durationMs,
            ...(info.signal ? { signal: info.signal } : {}),
          })
          if (decision?.result) {
            currentResult = decision.result
            changed = true
          }
        }
        return changed ? currentResult : undefined
      },
    })
  }

  private async buildRequest(input: {
    turn: number
    attempt: number
    assistantUuid: string
    signal: AbortSignal
  }): Promise<{ context: KernelContext; options: KernelStreamOptions }> {
    const toolSpecs = this.toolRuntime.getActiveToolSpecs()
    const context: KernelContext = {
      ...(this.systemPrompt !== undefined ? { systemPrompt: this.systemPrompt } : {}),
      messages: [...this._messages],
      ...(toolSpecs.length > 0 ? { tools: toolSpecs } : {}),
    }
    let options: KernelStreamOptions = {
      ...this.baseStreamOptions,
      signal: input.signal,
    }
    for (const hook of this.hooks.beforeRequest ?? []) {
      const override: BeforeRequestOverride | void = await hook({
        turn: input.turn,
        attempt: input.attempt,
        assistantUuid: input.assistantUuid,
        model: this.model,
        context,
        streamOptions: options,
        signal: input.signal,
      })
      if (!override) {
        continue
      }
      if (override.systemPrompt !== undefined) {
        context.systemPrompt = override.systemPrompt
      }
      if (override.messages !== undefined) {
        context.messages = [...override.messages]
      }
      if (override.tools !== undefined) {
        if (override.tools.length > 0) {
          context.tools = [...override.tools]
        } else {
          delete context.tools
        }
      }
      if (override.streamOptions) {
        options = {
          ...options,
          ...override.streamOptions,
          signal: input.signal,
        }
      }
    }
    return { context, options }
  }

  private buildErrorAssistantMessage(
    source: KernelAssistantMessage | undefined,
    errorText: string,
    assistantUuid: string,
  ): KernelAssistantMessage {
    if (source) {
      return {
        ...source,
        uuid: assistantUuid,
        stopReason: 'error',
        errorMessage: source.errorMessage ?? errorText,
      }
    }
    return {
      role: 'assistant',
      content: [],
      api: this.model.api,
      provider: this.model.provider,
      model: this.model.id,
      usage: createZeroUsage(),
      stopReason: 'error',
      errorMessage: errorText,
      timestamp: this.now(),
      uuid: assistantUuid,
    }
  }

  private async runAssistantTurn(input: {
    turn: number
    assistantUuid: string
    tracker: RetryTracker
    signal: AbortSignal
  }): Promise<AssistantTurnOutcome> {
    const { turn, assistantUuid, tracker, signal } = input
    let retryAttemptIndex = 0
    let hadRetry = false
    let lastRetryInfo: KernelRetryInfo | undefined

    while (true) {
      if (signal.aborted) {
        return this.resolveAbortOutcome() === 'interrupted'
          ? { kind: 'interrupted' }
          : { kind: 'aborted' }
      }
      this.setState('STREAMING_LLM')

      let request: { context: KernelContext; options: KernelStreamOptions }
      try {
        request = await this.buildRequest({
          turn,
          attempt: retryAttemptIndex,
          assistantUuid,
          signal,
        })
      } catch (error) {
        const text = `beforeRequest 钩子异常：${errorMessageOf(error)}`
        this.emit({
          type: 'retry_exhausted',
          turn,
          assistantUuid,
          retry: lastRetryInfo ?? null,
          reason: 'non_retryable',
          error: text,
          timestamp: this.now(),
        })
        return {
          kind: 'error',
          message: this.buildErrorAssistantMessage(undefined, text, assistantUuid),
          errorMessage: text,
          hadRetry,
          ...(lastRetryInfo ? { lastRetryInfo } : {}),
        }
      }

      let latestFact: { status: number; retryAfterMs?: number } | undefined
      const baseOnResponse = request.options.onResponse
      const streamOptions: KernelStreamOptions = {
        ...request.options,
        signal,
        onResponse: (fact, model) => {
          latestFact = fact
          if (baseOnResponse) {
            try {
              const result = baseOnResponse(fact, model)
              if (isPromiseLike(result)) {
                void Promise.resolve(result).catch(() => undefined)
              }
            } catch {
              // 基础观测回调异常不影响主流程
            }
          }
        },
      }

      let doneMessage: KernelAssistantMessage | undefined
      let errorEventMessage: KernelAssistantMessage | undefined
      let thrownError: string | undefined
      try {
        const stream: KernelEventStream = this.gateway.streamSimple(
          this.model,
          request.context,
          streamOptions,
        )
        for await (const event of stream) {
          if (signal.aborted) {
            break
          }
          if (
            event.type === 'text_delta'
            || event.type === 'thinking_delta'
            || event.type === 'toolcall_delta'
          ) {
            const channel = event.type === 'text_delta'
              ? 'text'
              : event.type === 'thinking_delta'
                ? 'thinking'
                : 'toolcall'
            this.emit({
              type: 'assistant_delta',
              turn,
              assistantUuid,
              channel,
              contentIndex: event.contentIndex,
              delta: event.delta,
              partial: event.partial,
              timestamp: this.now(),
            })
          } else if (event.type === 'done') {
            doneMessage = event.message
          } else if (event.type === 'error') {
            errorEventMessage = event.error
          }
        }
        if (!doneMessage && !errorEventMessage && !signal.aborted) {
          try {
            const result = await stream.result()
            if (result.stopReason === 'error' || result.stopReason === 'aborted') {
              errorEventMessage = result
            } else {
              doneMessage = result
            }
          } catch (error) {
            thrownError = errorMessageOf(error)
          }
        }
      } catch (error) {
        thrownError = errorMessageOf(error)
      }

      if (signal.aborted) {
        return this.resolveAbortOutcome() === 'interrupted'
          ? { kind: 'interrupted' }
          : { kind: 'aborted' }
      }

      if (doneMessage?.stopReason === 'aborted') {
        return this.resolveAbortOutcome() === 'interrupted'
          ? { kind: 'interrupted' }
          : { kind: 'aborted' }
      }

      const succeeded = doneMessage !== undefined && doneMessage.stopReason !== 'error' && thrownError === undefined && errorEventMessage === undefined
      if (!succeeded) {
        const finalErrorMessage = errorEventMessage
          ?? (doneMessage?.stopReason === 'error' ? doneMessage : undefined)
        const errorText = thrownError ?? finalErrorMessage?.errorMessage ?? 'stream ended without result'
        const classification = classifyRetryError({
          errorMessage: errorText,
          stopReason: 'error',
          ...(latestFact ? { httpStatus: latestFact.status } : {}),
        })
        const decision = tracker.schedule({
          errorMessage: errorText,
          classification,
          ...(latestFact?.retryAfterMs !== undefined ? { retryAfterMs: latestFact.retryAfterMs } : {}),
          ...(latestFact ? { httpStatus: latestFact.status } : {}),
        })
        if (decision.retry) {
          hadRetry = true
          lastRetryInfo = decision.info
          retryAttemptIndex += 1
          this.emit({
            type: 'retry_scheduled',
            turn,
            assistantUuid,
            retry: decision.info,
            timestamp: this.now(),
          })
          this.setState('RETRY_WAIT')
          try {
            await this.sleep(decision.info.delayMs, signal)
          } catch {
            const reason = this.resolveAbortOutcome()
            this.emit({
              type: 'retry_cancelled',
              turn,
              assistantUuid,
              retry: decision.info,
              reason,
              timestamp: this.now(),
            })
            return reason === 'interrupted' ? { kind: 'interrupted' } : { kind: 'aborted' }
          }
          if (signal.aborted) {
            const reason = this.resolveAbortOutcome()
            this.emit({
              type: 'retry_cancelled',
              turn,
              assistantUuid,
              retry: decision.info,
              reason,
              timestamp: this.now(),
            })
            return reason === 'interrupted' ? { kind: 'interrupted' } : { kind: 'aborted' }
          }
          this.emit({
            type: 'retry_attempt',
            turn,
            assistantUuid,
            retry: decision.info,
            timestamp: this.now(),
          })
          continue
        }
        if (hadRetry || decision.reason !== 'non_retryable') {
          this.emit({
            type: 'retry_exhausted',
            turn,
            assistantUuid,
            retry: lastRetryInfo ?? null,
            reason: decision.reason,
            error: errorText,
            timestamp: this.now(),
          })
        }
        return {
          kind: 'error',
          message: this.buildErrorAssistantMessage(finalErrorMessage, errorText, assistantUuid),
          errorMessage: errorText,
          hadRetry,
          ...(lastRetryInfo ? { lastRetryInfo } : {}),
        }
      }

      if (hadRetry && lastRetryInfo) {
        this.emit({
          type: 'retry_succeeded',
          turn,
          assistantUuid,
          retry: lastRetryInfo,
          timestamp: this.now(),
        })
      }
      if (!doneMessage) {
        continue
      }
      const message: KernelAssistantMessage = {
        ...doneMessage,
        uuid: assistantUuid,
      }
      return {
        kind: 'success',
        message,
        hadRetry,
        ...(lastRetryInfo ? { lastRetryInfo } : {}),
      }
    }
  }
}

/** 创建 AgentLoop 会话主循环。 */
export function createAgentSessionLoop(options: AgentLoopOptions): AgentLoop {
  return new AgentLoop(options)
}
