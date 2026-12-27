/**
 * 主循环测试夹具：不依赖 pi-ai 运行时的脚本化 PiAiGateway。
 */
import type { Api, Model } from '@earendil-works/pi-ai'
import { createMemoryCredentialStore } from '../gateway/memory-credential-store.ts'
import type { KernelToolCallBlock } from '../types/content.ts'
import type { ProviderResponseFact, KernelStreamEvent } from '../types/events.ts'
import type { KernelStreamOptions, PiAiGateway } from '../types/gateway.ts'
import type {
  KernelAssistantMessage,
  KernelContext,
  KernelJsonObject,
} from '../types/index.ts'
import type { KernelUsage } from '../types/usage.ts'

export const fakeModel: Model<Api> = {
  id: 'fake-model',
  name: 'Fake Model',
  api: 'openai-responses',
  provider: 'fake-provider',
  baseUrl: 'https://fake.invalid/v1',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 4096,
}

export function makeUsage(costTotal = 0): KernelUsage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: costTotal },
  }
}

export function assistantText(
  text: string,
  options: { stopReason?: KernelAssistantMessage['stopReason']; usage?: KernelUsage; errorMessage?: string } = {},
): KernelAssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: fakeModel.api,
    provider: fakeModel.provider,
    model: fakeModel.id,
    usage: options.usage ?? makeUsage(),
    stopReason: options.stopReason ?? 'stop',
    ...(options.errorMessage !== undefined ? { errorMessage: options.errorMessage } : {}),
    timestamp: Date.now(),
  }
}

export function assistantError(errorMessage: string, usage?: KernelUsage): KernelAssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: fakeModel.api,
    provider: fakeModel.provider,
    model: fakeModel.id,
    usage: usage ?? makeUsage(),
    stopReason: 'error',
    errorMessage,
    timestamp: Date.now(),
  }
}

export function assistantToolUse(
  calls: Array<{ id: string; name: string; arguments?: KernelJsonObject }>,
  options: { stopReason?: KernelAssistantMessage['stopReason']; usage?: KernelUsage } = {},
): KernelAssistantMessage {
  return {
    role: 'assistant',
    content: calls.map((call) => ({
      type: 'toolCall' as const,
      id: call.id,
      name: call.name,
      arguments: call.arguments ?? {},
    })),
    api: fakeModel.api,
    provider: fakeModel.provider,
    model: fakeModel.id,
    usage: options.usage ?? makeUsage(),
    stopReason: options.stopReason ?? 'toolUse',
    timestamp: Date.now(),
  }
}

export interface ScriptedDelta {
  channel: 'text' | 'thinking' | 'toolcall'
  contentIndex?: number
  delta: string
}

export interface ScriptedCallInfo {
  model: Model<Api>
  context: KernelContext
  options: KernelStreamOptions
  index: number
  /** fake provider 执行 onPayload 钩子后的结果（若有钩子）。 */
  payload?: unknown
}

export interface ScriptedStep {
  responseFact?: ProviderResponseFact
  deltas?: readonly ScriptedDelta[]
  done?: KernelAssistantMessage
  error?: KernelAssistantMessage
  throwError?: string
  hangUntilAbort?: boolean
  onStart?: (call: ScriptedCallInfo) => void
}

export type ScriptedStepFactory = (call: ScriptedCallInfo) => ScriptedStep

export interface ScriptedGatewayOptions {
  complete?: (
    model: Model<Api>,
    context: KernelContext,
    options: KernelStreamOptions,
  ) => Promise<KernelAssistantMessage> | KernelAssistantMessage
  isContextOverflow?: (
    message: KernelAssistantMessage,
    contextWindow?: number,
  ) => Promise<boolean> | boolean
}

export interface ScriptedGatewayHandle {
  gateway: PiAiGateway
  calls: ScriptedCallInfo[]
  completeCalls: Array<{
    model: Model<Api>
    context: KernelContext
    options: KernelStreamOptions
  }>
}

class FakeKernelStream implements AsyncIterable<KernelStreamEvent> {
  private iterator?: AsyncIterator<KernelStreamEvent>
  private readonly finalPromise: Promise<KernelAssistantMessage>
  private resolveFinal!: (message: KernelAssistantMessage) => void

  constructor(
    private readonly step: ScriptedStep,
    private readonly call: ScriptedCallInfo,
  ) {
    this.finalPromise = new Promise<KernelAssistantMessage>((resolve) => {
      this.resolveFinal = resolve
    })
  }

  [Symbol.asyncIterator](): AsyncIterator<KernelStreamEvent> {
    this.iterator ??= this.generate()
    return this.iterator
  }

  result(): Promise<KernelAssistantMessage> {
    this.iterator ??= this.generate()
    return this.finalPromise
  }

  private async *generate(): AsyncGenerator<KernelStreamEvent> {
    const { step, call } = this
    try {
      step.onStart?.(call)
      if (call.options.onPayload) {
        try {
          call.payload = await call.options.onPayload({ probe: true }, call.model)
        } catch (error) {
          throw error instanceof Error ? error : new Error(String(error))
        }
      }
      if (step.responseFact && call.options.onResponse) {
        try {
          await call.options.onResponse(step.responseFact, call.model)
        } catch {
          // 观测回调异常由网关吞掉，这里同样不中断
        }
      }
      const baseMessage = step.done ?? step.error ?? assistantError('scripted step 缺少终态')
      const pending: KernelAssistantMessage = { ...baseMessage, stopReason: 'pending' }
      yield { type: 'start', partial: pending }
      for (const delta of step.deltas ?? []) {
        const contentIndex = delta.contentIndex ?? 0
        if (delta.channel === 'text') {
          yield { type: 'text_delta', contentIndex, delta: delta.delta, partial: pending }
        } else if (delta.channel === 'thinking') {
          yield { type: 'thinking_delta', contentIndex, delta: delta.delta, partial: pending }
        } else {
          yield { type: 'toolcall_delta', contentIndex, delta: delta.delta, partial: pending }
        }
      }
      if (step.throwError !== undefined) {
        throw new Error(step.throwError)
      }
      if (step.hangUntilAbort) {
        await new Promise<void>((resolve) => {
          const signal = call.options.signal
          if (!signal || signal.aborted) {
            resolve()
            return
          }
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
        const aborted: KernelAssistantMessage = {
          ...assistantError('Request was aborted'),
          stopReason: 'aborted',
        }
        this.resolveFinal(aborted)
        yield { type: 'error', reason: 'aborted', error: aborted }
        return
      }
      if (step.done) {
        const doneReason = step.done.stopReason === 'length' || step.done.stopReason === 'toolUse' || step.done.stopReason === 'deferred'
          ? step.done.stopReason
          : 'stop'
        this.resolveFinal(step.done)
        yield { type: 'done', reason: doneReason, message: step.done }
        return
      }
      if (step.error) {
        this.resolveFinal(step.error)
        yield {
          type: 'error',
          reason: step.error.stopReason === 'aborted' ? 'aborted' : 'error',
          error: step.error,
        }
        return
      }
      const fallback = assistantError('scripted step 缺少 done/error')
      this.resolveFinal(fallback)
      yield { type: 'error', reason: 'error', error: fallback }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.resolveFinal(assistantError(message))
      throw error
    }
  }
}

/** 创建按脚本依次响应的假网关；每次 streamSimple 消耗一个脚本步骤。 */
export function createScriptedGateway(
  steps: readonly (ScriptedStep | ScriptedStepFactory)[],
  options: ScriptedGatewayOptions = {},
): ScriptedGatewayHandle {
  const calls: ScriptedCallInfo[] = []
  const completeCalls: ScriptedGatewayHandle['completeCalls'] = []
  let cursor = 0

  const run = (
    model: Model<Api>,
    context: KernelContext,
    options: KernelStreamOptions = {},
  ): FakeKernelStream => {
    const index = cursor
    cursor += 1
    const call: ScriptedCallInfo = {
      model,
      context: { ...context, messages: [...context.messages] },
      options,
      index,
    }
    calls.push(call)
    const entry = steps[index]
    const step: ScriptedStep = entry === undefined
      ? { error: assistantError('脚本步骤已耗尽') }
      : typeof entry === 'function'
        ? entry(call)
        : entry
    return new FakeKernelStream(step, call)
  }

  const gateway: PiAiGateway = {
    credentials: createMemoryCredentialStore(),
    registerProvider: () => undefined,
    registerApiKeyProvider: async () => {
      throw new Error('测试网关未实现 registerApiKeyProvider')
    },
    login: async () => {
      throw new Error('测试网关未实现 login')
    },
    logout: async () => undefined,
    getAuth: async () => undefined,
    getModels: async () => [],
    getModel: async () => undefined,
    getAvailable: async () => [],
    getBuiltinProviders: async () => [],
    getBuiltinModels: async () => [],
    stream: (model, context, options) => run(model, context, options),
    streamSimple: (model, context, options) => run(model, context, options),
    complete: async (model, context, requestOptions = {}) => {
      completeCalls.push({
        model,
        context: { ...context, messages: [...context.messages] },
        options: requestOptions,
      })
      if (options.complete) {
        return await options.complete(model, context, requestOptions)
      }
      return await run(model, context, requestOptions).result()
    },
    addPayloadHook: () => () => undefined,
    addResponseObserver: () => () => undefined,
    validateToolArguments: async (_tool, toolCall: KernelToolCallBlock) => ({ ...toolCall.arguments }),
    isContextOverflow: async (message, contextWindow) =>
      await (options.isContextOverflow?.(message, contextWindow) ?? false),
  }
  return { gateway, calls, completeCalls }
}
