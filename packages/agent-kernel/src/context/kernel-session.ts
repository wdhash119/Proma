/**
 * KernelSession：整合 AgentLoop、SessionTreeStore、ContextPipeline、CompactionEngine 与
 * OutputRecoveryController 的统一高层运行器。
 *
 * 单一事实源是 SessionTreeStore：
 * - AgentLoop 发出/注入的用户消息、assistant 消息与 toolResult 由事件/回调同步写入 store；
 * - 每次 LLM 请求前通过 ContextPipeline.build() 从 store 投影重建最终 KernelContext；
 * - 回合结束触发 liveCompactHook 与阈值自动压缩；
 * - 输出触顶由 OutputRecoveryController 按两段式上限自动续跑；
 * - 上下文溢出或 CompactContext 工具触发时自动压缩并按上限续跑。
 */
import type { Api, Model } from '@earendil-works/pi-ai'
import { AgentLoop } from '../loop/agent-loop.ts'
import type { AgentLoopHooks, KernelRunResult, TurnEndContext } from '../loop/types.ts'
import type { RetryPolicy } from '../loop/retry-engine.ts'
import type { RuntimeGuardLimits } from '../loop/runtime-guard.ts'
import type { SessionForkOptions, SessionTreeStore } from '../session/session-tree-store.ts'
import type { SessionProjection, SessionTreeEntry } from '../session/types.ts'
import type {
  AgentLoopState,
  KernelCompactionReason,
  KernelRunEvent,
  KernelRunTerminalReason,
} from '../types/events.ts'
import type { PiAiGateway } from '../types/gateway.ts'
import type { KernelStreamOptions } from '../types/gateway.ts'
import type {
  KernelAssistantMessage,
  KernelMessage,
  KernelToolResultMessage,
  KernelUserMessage,
} from '../types/message.ts'
import type { KernelQueuedMessage, KernelQueueMode } from '../types/queue.ts'
import type { KernelToolDefinition } from '../types/tool.ts'
import type { KernelUsage } from '../types/usage.ts'
import { ToolRuntime } from '../tools/tool-runtime.ts'
import {
  CompactionEngine,
  COMPACTION_CONTINUATION_PROMPT,
  DEFAULT_COMPACTION_RESERVE_TOKENS,
  estimateMessagesTokens,
  planCompactionContinuation,
  shouldTriggerThresholdCompaction,
  type CompactSessionResult,
  type TokenEstimator,
} from './compaction-engine.ts'
import {
  ContextPipeline,
  type ContextPipelineHooks,
  type LiveCompactRunResult,
} from './context-pipeline.ts'
import {
  OUTPUT_RECOVERY_CONTINUATION_TRIGGER,
  OutputRecoveryController,
} from './output-recovery.ts'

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
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export interface KernelCompactionOptions {
  /** 是否在 turn 结束后按阈值自动压缩（默认 true）。 */
  autoThreshold?: boolean
  keepRecentTokens?: number
  /** 阈值压缩安全余量；可传函数以支持运行中热切换（如 Live Compact 开关）。 */
  reserveTokens?: number | (() => number)
  /** 自动续跑上限（硬上限 20）。 */
  maxAutomaticContinuations?: number
  summaryModel?: Model<Api>
  customInstructions?: string
  tokenEstimator?: TokenEstimator
}

export interface KernelOutputRecoveryOptions {
  enabled?: boolean
  maxTokens?: number
}

export interface KernelSessionOptions {
  store: SessionTreeStore
  gateway: PiAiGateway
  model: Model<Api>
  systemPrompt?: string
  tools?: ToolRuntime | readonly KernelToolDefinition[]
  toolRuntime?: ToolRuntime
  /** 自定义 ContextPipeline；省略时用 systemPrompt/pipelineHooks 构造。 */
  pipeline?: ContextPipeline
  pipelineHooks?: ContextPipelineHooks
  compaction?: KernelCompactionOptions
  outputRecovery?: KernelOutputRecoveryOptions
  streamOptions?: KernelStreamOptions
  sessionId?: string
  /** 透传到 AgentLoop 的额外管线钩子（会与 KernelSession 内部钩子按顺序合并）。 */
  hooks?: AgentLoopHooks
  retryPolicy?: Partial<RetryPolicy>
  guard?: RuntimeGuardLimits
  createUuid?: (kind: 'run' | 'user' | 'assistant') => string
  now?: () => number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  random?: () => number
  onEvent?: (event: KernelRunEvent) => void
}

export interface KernelSessionCompactOptions {
  reason?: KernelCompactionReason
  keepRecentTokens?: number
  customInstructions?: string
  signal?: AbortSignal
  turn?: number
}

export interface KernelSessionRunResult extends KernelRunResult {
  /** 本次用户 prompt 内由溢出/CompactContext 触发的自动压缩次数。 */
  automaticCompactions: number
  /** 本次用户 prompt 内触发的输出触顶恢复次数。 */
  outputRecoveries: number
}

export class KernelSession {
  readonly store: SessionTreeStore
  readonly gateway: PiAiGateway
  readonly model: Model<Api>
  readonly pipeline: ContextPipeline
  readonly outputRecovery: OutputRecoveryController
  readonly compactionEngine: CompactionEngine
  readonly loop: AgentLoop
  private readonly options: KernelSessionOptions
  private readonly toolRuntime: ToolRuntime
  private readonly now: () => number
  private readonly compactionOptions: KernelCompactionOptions
  private readonly outputRecoveryOptions: KernelOutputRecoveryOptions
  private runningPrompt = false
  private pendingCompactContextTrigger = false
  private lastTurnToolResults = 0

  constructor(options: KernelSessionOptions) {
    this.options = options
    this.store = options.store
    this.gateway = options.gateway
    this.model = options.model
    this.now = options.now ?? (() => Date.now())
    this.compactionOptions = options.compaction ?? {}
    this.outputRecoveryOptions = options.outputRecovery ?? {}
    this.pipeline = options.pipeline ?? new ContextPipeline({
      ...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
      ...(options.pipelineHooks ? { hooks: options.pipelineHooks } : {}),
    })
    this.outputRecovery = new OutputRecoveryController({ now: this.now })
    this.compactionEngine = new CompactionEngine({
      gateway: options.gateway,
      model: options.compaction?.summaryModel ?? options.model,
      ...(options.compaction?.tokenEstimator
        ? { tokenEstimator: options.compaction.tokenEstimator }
        : {}),
      ...(options.compaction?.keepRecentTokens !== undefined
        ? { keepRecentTokens: options.compaction.keepRecentTokens }
        : {}),
    })

    if (options.toolRuntime) {
      this.toolRuntime = options.toolRuntime
    } else if (options.tools && !Array.isArray(options.tools) && 'executeBatch' in options.tools) {
      this.toolRuntime = options.tools
    } else {
      this.toolRuntime = new ToolRuntime({
        gateway: options.gateway,
        tools: Array.isArray(options.tools) ? options.tools : [],
      })
    }

    const userHooks = options.hooks ?? {}
    const hooks: AgentLoopHooks = {
      beforeRequest: [
        async (context) => {
          const built = await this.pipeline.build({
            store: this.store,
            leafId: this.store.getLeafId(),
            turn: context.turn,
            tools: this.toolRuntime.getActiveToolSpecs(),
            signal: context.signal,
          })
          const payloadHook = this.pipeline.composePayloadHook(context.streamOptions.onPayload)
          return {
            ...(built.context.systemPrompt !== undefined
              ? { systemPrompt: built.context.systemPrompt }
              : {}),
            messages: built.context.messages,
            tools: built.context.tools ?? [],
            ...(payloadHook ? { streamOptions: { onPayload: payloadHook } } : {}),
          }
        },
        ...(userHooks.beforeRequest ?? []),
      ],
      beforeToolCall: [...(userHooks.beforeToolCall ?? [])],
      afterToolCall: [...(userHooks.afterToolCall ?? [])],
      onTurnEnd: [
        async (context) => {
          await this.handleTurnEnd(context)
          return undefined
        },
        ...(userHooks.onTurnEnd ?? []),
      ],
    }

    this.loop = new AgentLoop({
      gateway: options.gateway,
      model: options.model,
      ...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
      toolRuntime: this.toolRuntime,
      hooks,
      ...(options.retryPolicy ? { retryPolicy: options.retryPolicy } : {}),
      ...(options.guard ? { guard: options.guard } : {}),
      ...(options.streamOptions ? { streamOptions: options.streamOptions } : {}),
      ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      ...(options.createUuid ? { createUuid: options.createUuid } : {}),
      now: this.now,
      ...(options.sleep ? { sleep: options.sleep } : {}),
      ...(options.random ? { random: options.random } : {}),
      onUserMessage: (message) => {
        this.store.appendMessage(message)
      },
      onEvent: (event) => {
        this.handleAgentEvent(event)
      },
    })
  }

  get state(): AgentLoopState {
    return this.loop.state
  }

  get entries(): readonly SessionTreeEntry[] {
    return this.store.getEntries()
  }

  /** 当前模型可见投影消息（单一事实源 buildProjection）。 */
  get messages(): readonly KernelMessage[] {
    return this.store.buildProjection().messages
  }

  getProjection(leafId?: string | null): SessionProjection {
    return this.store.buildProjection(leafId)
  }

  getProjectionMessages(): readonly KernelMessage[] {
    return this.store.buildProjection().messages
  }

  enqueue(
    input: string | KernelUserMessage,
    mode: KernelQueueMode,
    options?: { uuid?: string; timestamp?: number },
  ): KernelQueuedMessage {
    return this.loop.enqueue(input, mode, options)
  }

  cancelQueued(messageUuid: string): boolean {
    return this.loop.cancelQueued(messageUuid)
  }

  cancel(messageUuid: string): boolean {
    return this.loop.cancel(messageUuid)
  }

  listQueued(): readonly KernelQueuedMessage[] {
    return this.loop.listQueued()
  }

  clearQueue(): void {
    this.loop.clearQueue()
  }

  clear(): void {
    this.loop.clear()
  }

  interrupt(nextPrompt?: string | KernelUserMessage): void {
    this.loop.interrupt(nextPrompt)
  }

  abort(): void {
    this.loop.abort()
  }

  /** 手动/指定原因压缩上下文；发射 compaction_start / compaction_end 事件。 */
  async compact(options: KernelSessionCompactOptions = {}): Promise<CompactSessionResult> {
    const reason: KernelCompactionReason = options.reason ?? 'manual'
    const tokensBefore = estimateMessagesTokens(
      this.store.buildProjection().messages,
      this.compactionOptions.tokenEstimator,
    )
    this.emit({
      type: 'compaction_start',
      reason,
      tokensBefore,
      timestamp: this.now(),
    })
    try {
      const result = await this.compactionEngine.compactSession({
        store: this.store,
        gateway: this.gateway,
        model: this.compactionOptions.summaryModel ?? this.model,
        reason,
        ...(options.keepRecentTokens !== undefined
          ? { keepRecentTokens: options.keepRecentTokens }
          : {}),
        ...(options.customInstructions !== undefined
          ? { customInstructions: options.customInstructions }
          : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(this.compactionOptions.tokenEstimator
          ? { tokenEstimator: this.compactionOptions.tokenEstimator }
          : {}),
        now: this.now,
      })
      if (result.status === 'compacted') {
        this.emit({
          type: 'compaction_end',
          reason,
          status: 'compacted',
          tokensBefore: result.tokensBefore,
          tokensAfter: result.tokensAfter,
          entryId: result.entry.id,
          timestamp: this.now(),
        })
      } else {
        this.emit({
          type: 'compaction_end',
          reason,
          status: 'noop',
          tokensBefore,
          noopReason: result.reason,
          timestamp: this.now(),
        })
      }
      return result
    } catch (error) {
      this.emit({
        type: 'compaction_end',
        reason,
        status: 'error',
        tokensBefore,
        error: errorMessageOf(error),
        timestamp: this.now(),
      })
      throw error
    }
  }

  /** 分叉当前 leaf 到新会话文件。 */
  fork(destFilePath: string, options?: SessionForkOptions): SessionTreeStore {
    const leafId = this.store.getLeafId()
    if (!leafId) {
      throw new Error('当前会话为空，无法分叉')
    }
    return this.store.forkBranch(leafId, destFilePath, options)
  }

  /** 切换当前 leaf 指针。 */
  rewind(targetEntryOrMessageUuid: string): SessionTreeEntry {
    return this.store.rewindTo(targetEntryOrMessageUuid)
  }

  /** 发起一次用户 prompt run，并自动处理输出恢复 / 溢出压缩 / CompactContext 续跑。 */
  async prompt(
    input: string | KernelUserMessage,
    options: { uuid?: string } = {},
  ): Promise<KernelSessionRunResult> {
    if (this.runningPrompt) {
      throw new Error('KernelSession 正在运行中，无法重复启动 prompt；请使用 interrupt() 或 enqueue()')
    }
    this.runningPrompt = true
    this.outputRecovery.resetRun()
    this.pendingCompactContextTrigger = false
    let nextInput: string | KernelUserMessage = input
    let recordUserMessage = true
    let requestUuid: string | undefined = options.uuid
    let totalTurns = 0
    const totalUsage = createZeroUsage()
    let automaticCompactions = 0
    let outputRecoveries = 0
    let continuationCount = 0
    try {
      while (true) {
        this.lastTurnToolResults = 0
        this.pendingCompactContextTrigger = false
        const result = await this.loop.prompt(nextInput, {
          ...(recordUserMessage && requestUuid !== undefined ? { uuid: requestUuid } : {}),
          recordUserMessage,
        })
        totalTurns += result.turns
        accumulateUsage(totalUsage, result.usage)
        recordUserMessage = false
        requestUuid = undefined

        // 1) 输出触顶恢复（两段式上限）
        if (
          this.outputRecoveryOptions.enabled !== false
          && result.terminalReason === 'completed'
        ) {
          const lastAssistant = this.findLastAssistantMessage()
          const decision = this.outputRecovery.evaluate({
            message: lastAssistant,
            maxTokens: this.outputRecoveryOptions.maxTokens ?? this.model.maxTokens,
            projectedEntries: this.store.buildProjection().entries,
            toolResultsCount: this.lastTurnToolResults,
            hasPendingUserInput: this.loop.listQueued().length > 0,
            aborted: false,
          })
          if (decision.action === 'recover') {
            this.store.appendMessage(decision.message)
            this.emit({
              type: 'output_recovery',
              action: 'recovered',
              kind: decision.kind,
              attempt: decision.attempt,
              outputTokens: decision.outputTokens,
              maxTokens: decision.maxTokens,
              timestamp: this.now(),
            })
            outputRecoveries += 1
            nextInput = OUTPUT_RECOVERY_CONTINUATION_TRIGGER
            recordUserMessage = false
            continue
          }
          if (decision.action === 'skip' && lastAssistant?.stopReason === 'length') {
            if (decision.cap) {
              this.emit({
                type: 'output_recovery',
                action: 'cap',
                reason: decision.reason,
                ...(decision.attempt !== undefined ? { attempt: decision.attempt } : {}),
                ...(decision.outputTokens !== undefined
                  ? { outputTokens: decision.outputTokens }
                  : {}),
                ...(decision.maxTokens !== undefined
                  ? { maxTokens: decision.maxTokens }
                  : {}),
                timestamp: this.now(),
              })
            } else {
              this.emit({
                type: 'output_recovery',
                action: 'skipped',
                reason: decision.reason,
                ...(decision.outputTokens !== undefined
                  ? { outputTokens: decision.outputTokens }
                  : {}),
                ...(decision.maxTokens !== undefined
                  ? { maxTokens: decision.maxTokens }
                  : {}),
                timestamp: this.now(),
              })
            }
          }
        }

        // 2) 上下文溢出错误：自动压缩并续跑
        if (result.terminalReason === 'error') {
          const lastAssistant = this.findLastAssistantMessage()
          const overflow = lastAssistant
            ? await this.gateway.isContextOverflow(lastAssistant, this.model.contextWindow)
            : false
          if (overflow) {
            const plan = planCompactionContinuation({
              continuationCount,
              trigger: 'overflow',
              maxContinuations: this.compactionOptions.maxAutomaticContinuations,
            })
            if (!plan.shouldContinue) {
              return this.buildResult(result, {
                turns: totalTurns,
                usage: totalUsage,
                automaticCompactions,
                outputRecoveries,
                error: `上下文溢出且自动压缩续跑次数已达上限（${plan.maxContinuations}）`,
              })
            }
            try {
              const compactResult = await this.compact({
                reason: 'overflow',
                ...(this.compactionOptions.keepRecentTokens !== undefined
                  ? { keepRecentTokens: this.compactionOptions.keepRecentTokens }
                  : {}),
                ...(this.compactionOptions.customInstructions !== undefined
                  ? { customInstructions: this.compactionOptions.customInstructions }
                  : {}),
              })
              if (compactResult.status !== 'compacted') {
                return this.buildResult(result, {
                  turns: totalTurns,
                  usage: totalUsage,
                  automaticCompactions,
                  outputRecoveries,
                  error: `上下文溢出但无法压缩（${compactResult.reason}）`,
                })
              }
            } catch (error) {
              return this.buildResult(result, {
                turns: totalTurns,
                usage: totalUsage,
                automaticCompactions,
                outputRecoveries,
                error: `上下文溢出自动压缩失败：${errorMessageOf(error)}`,
              })
            }
            automaticCompactions += 1
            continuationCount += 1
            nextInput = plan.prompt ?? COMPACTION_CONTINUATION_PROMPT
            recordUserMessage = true
            continue
          }
        }

        // 3) CompactContext 工具触发：压缩并自动续跑
        if (this.pendingCompactContextTrigger) {
          this.pendingCompactContextTrigger = false
          const plan = planCompactionContinuation({
            continuationCount,
            trigger: 'tool',
            maxContinuations: this.compactionOptions.maxAutomaticContinuations,
          })
          if (!plan.shouldContinue) {
            return this.buildResult(result, {
              turns: totalTurns,
              usage: totalUsage,
              automaticCompactions,
              outputRecoveries,
              terminalReason: 'error',
              error: `自动压缩续跑次数已达上限（${plan.maxContinuations}）`,
            })
          }
          try {
            await this.compact({
              reason: 'tool',
              ...(this.compactionOptions.keepRecentTokens !== undefined
                ? { keepRecentTokens: this.compactionOptions.keepRecentTokens }
                : {}),
              ...(this.compactionOptions.customInstructions !== undefined
                ? { customInstructions: this.compactionOptions.customInstructions }
                : {}),
            })
          } catch (error) {
            return this.buildResult(result, {
              turns: totalTurns,
              usage: totalUsage,
              automaticCompactions,
              outputRecoveries,
              error: `CompactContext 自动压缩失败：${errorMessageOf(error)}`,
            })
          }
          automaticCompactions += 1
          continuationCount += 1
          nextInput = plan.prompt ?? COMPACTION_CONTINUATION_PROMPT
          recordUserMessage = true
          continue
        }

        return this.buildResult(result, {
          turns: totalTurns,
          usage: totalUsage,
          automaticCompactions,
          outputRecoveries,
        })
      }
    } finally {
      this.runningPrompt = false
      this.pendingCompactContextTrigger = false
    }
  }

  private buildResult(
    result: KernelRunResult,
    overrides: {
      turns: number
      usage: KernelUsage
      automaticCompactions: number
      outputRecoveries: number
      terminalReason?: KernelRunTerminalReason
      error?: string
    },
  ): KernelSessionRunResult {
    const error = overrides.error ?? result.error
    return {
      runId: result.runId,
      terminalReason: overrides.terminalReason ?? result.terminalReason,
      turns: overrides.turns,
      messages: this.store.buildProjection().messages,
      usage: overrides.usage,
      ...(error !== undefined ? { error } : {}),
      automaticCompactions: overrides.automaticCompactions,
      outputRecoveries: overrides.outputRecoveries,
    }
  }

  private findLastAssistantMessage(): KernelAssistantMessage | undefined {
    const entries = this.store.getEntries()
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index]
      if (entry?.type === 'message' && entry.message.role === 'assistant') {
        return entry.message
      }
    }
    return undefined
  }

  private emit(event: KernelRunEvent): void {
    try {
      this.options.onEvent?.(event)
    } catch {
      // 外部事件监听异常不影响主流程
    }
  }

  private handleAgentEvent(event: KernelRunEvent): void {
    if (event.type === 'turn_start') {
      this.lastTurnToolResults = 0
    } else if (event.type === 'message_end') {
      this.store.appendMessage(event.message, { timestamp: this.now() })
    } else if (event.type === 'tool_end') {
      const toolResultMessage: KernelToolResultMessage = {
        role: 'toolResult',
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        content: event.result.content,
        ...(event.result.details !== undefined ? { details: event.result.details } : {}),
        ...(event.result.usage !== undefined ? { usage: event.result.usage } : {}),
        isError: event.isError,
        timestamp: event.timestamp,
        durationMs: event.durationMs,
      }
      this.store.appendMessage(toolResultMessage, { timestamp: this.now() })
      this.lastTurnToolResults += 1
      if (event.toolName === 'CompactContext' && (event.result.terminate === true || !event.isError)) {
        this.pendingCompactContextTrigger = true
      }
    }
    this.emit(event)
  }

  private async handleTurnEnd(context: TurnEndContext): Promise<void> {
    if (context.interrupted || context.stopReason === 'error' || context.stopReason === 'aborted') {
      return
    }
    // 回合结束后触发 liveCompact
    const liveResult: LiveCompactRunResult = await this.pipeline.runLiveCompact({
      store: this.store,
      projection: this.store.buildProjection(),
      turn: context.turn,
      ...(context.assistantMessage ? { assistantMessage: context.assistantMessage } : {}),
      signal: context.signal,
    })
    if (liveResult.editedCount > 0) {
      const source = liveResult.entries.some((entry) => entry.source === 'live-compact')
        ? 'live-compact'
        : 'system'
      this.emit({
        type: 'context_edited',
        count: liveResult.editedCount,
        source,
        turn: context.turn,
        timestamp: this.now(),
      })
    }

    // 阈值自动压缩
    if (this.compactionOptions.autoThreshold !== false) {
      const projection = this.store.buildProjection()
      const tokens = estimateMessagesTokens(projection.messages, this.compactionOptions.tokenEstimator)
      const reserveOption = this.compactionOptions.reserveTokens
      const reserveTokens = typeof reserveOption === 'function'
        ? reserveOption()
        : reserveOption ?? DEFAULT_COMPACTION_RESERVE_TOKENS
      if (shouldTriggerThresholdCompaction(tokens, this.model.contextWindow, reserveTokens)) {
        try {
          await this.compact({
            reason: 'threshold',
            turn: context.turn,
            ...(this.compactionOptions.keepRecentTokens !== undefined
              ? { keepRecentTokens: this.compactionOptions.keepRecentTokens }
              : {}),
            ...(this.compactionOptions.customInstructions !== undefined
              ? { customInstructions: this.compactionOptions.customInstructions }
              : {}),
          })
        } catch {
          // compact() 已发出 compaction_end error 事件；不打断当前 turn
        }
      }
    }
  }
}

/** 创建统一高层运行器 KernelSession。 */
export function createKernelSession(options: KernelSessionOptions): KernelSession {
  return new KernelSession(options)
}
