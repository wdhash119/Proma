/**
 * 测试夹具：构造最小模型描述、助手消息与可观测的探针 Provider。
 * 仅测试使用；运行时动态加载 pi-ai（位于 gateway/ 内，符合静态边界约定）。
 */
import type {
  Api,
  AssistantMessageEventStream,
  Model,
  Provider,
  StreamOptions,
} from '@earendil-works/pi-ai'
import type { KernelAssistantContentBlock } from '../types/content.ts'
import type { KernelAssistantMessage, KernelStopReason } from '../types/message.ts'
import type { KernelUsage } from '../types/usage.ts'

/** 构造最小助手消息。 */
export function makeAssistantMessage(
  model: Pick<Model<Api>, 'id' | 'provider' | 'api'>,
  content: KernelAssistantContentBlock[],
  options: {
    stopReason?: KernelStopReason
    errorMessage?: string
    usage?: KernelUsage
  } = {},
): KernelAssistantMessage {
  return {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: options.usage ?? makeUsage(),
    stopReason: options.stopReason ?? 'stop',
    ...(options.errorMessage !== undefined ? { errorMessage: options.errorMessage } : {}),
    timestamp: Date.now(),
  }
}

/** 构造用量对象。 */
export function makeUsage(overrides: Partial<KernelUsage> = {}): KernelUsage {
  const base: KernelUsage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
  return {
    ...base,
    ...overrides,
    cost: overrides.cost ?? base.cost,
  }
}

/** 构造测试用模型描述。 */
export function makeModel(input: {
  id: string
  provider: string
  api?: Api
  name?: string
  baseUrl?: string
}): Model<Api> {
  return {
    id: input.id,
    name: input.name ?? input.id,
    api: input.api ?? 'openai-responses',
    provider: input.provider,
    baseUrl: input.baseUrl ?? 'https://probe.invalid/v1',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4096,
  }
}

/** 读取请求选项上未在 StreamOptions 类型里声明的扩展字段（如 serviceTier）。 */
export function readOption(
  options: StreamOptions | undefined,
  key: string,
): unknown {
  if (!options) {
    return undefined
  }
  return (options as unknown as Record<string, unknown>)[key]
}

export interface ProbeProviderCapture {
  options?: StreamOptions
  payload?: unknown
  onResponseCallCount: number
}

export interface ProbeProviderOptions {
  id?: string
  model?: Model<Api>
  responseStatus?: number
  responseHeaders?: Record<string, string>
  responseText?: string
}

/**
 * 构造探针 Provider：不发起网络请求，但在每次 stream 时完整走通
 * onResponse → onPayload → start / text_start / text_delta / text_end / done 事件流程。
 */
export async function createProbeProvider(
  options: ProbeProviderOptions = {},
): Promise<{ provider: Provider; capture: ProbeProviderCapture; model: Model<Api> }> {
  const { createAssistantMessageEventStream } = await import('@earendil-works/pi-ai')
  const id = options.id ?? 'probe'
  const model = options.model ?? makeModel({ id: 'probe-model', provider: id, api: 'openai-responses' })
  const capture: ProbeProviderCapture = { onResponseCallCount: 0 }

  const run = (
    requestModel: Model<Api>,
    streamOptions: StreamOptions | undefined,
  ): AssistantMessageEventStream => {
    capture.options = streamOptions
    const stream = createAssistantMessageEventStream()
    queueMicrotask(async () => {
      try {
        capture.onResponseCallCount += 1
        await streamOptions?.onResponse?.(
          {
            status: options.responseStatus ?? 200,
            headers: options.responseHeaders ?? {},
          },
          requestModel,
        )
        const payload = await streamOptions?.onPayload?.(
          { probe: true, messages: [] },
          requestModel,
        )
        capture.payload = payload

        const text = options.responseText ?? 'probe ok'
        const message = makeAssistantMessage(requestModel, [{ type: 'text', text }])
        const pending: KernelAssistantMessage = {
          ...message,
          content: [],
          stopReason: 'pending',
        }
        stream.push({ type: 'start', partial: pending })
        stream.push({ type: 'text_start', contentIndex: 0, partial: pending })
        const partial: KernelAssistantMessage = {
          ...pending,
          content: [{ type: 'text', text }],
        }
        stream.push({ type: 'text_delta', contentIndex: 0, delta: text, partial })
        stream.push({ type: 'text_end', contentIndex: 0, content: text, partial })
        stream.push({ type: 'done', reason: 'stop', message })
        stream.end(message)
      } catch (error) {
        const errorMessage = makeAssistantMessage(requestModel, [], {
          stopReason: 'error',
          errorMessage: error instanceof Error ? error.message : String(error),
        })
        stream.push({ type: 'error', reason: 'error', error: errorMessage })
        stream.end(errorMessage)
      }
    })
    return stream
  }

  const provider: Provider = {
    id,
    name: id,
    auth: {
      apiKey: {
        name: 'Probe key',
        resolve: async () => ({ auth: { apiKey: 'probe-key' }, source: 'probe' }),
      },
    },
    getModels: () => [model],
    stream: (requestModel, _context, streamOptions) => run(requestModel, streamOptions),
    streamSimple: (requestModel, _context, streamOptions) => run(requestModel, streamOptions),
  }

  return { provider, capture, model }
}
