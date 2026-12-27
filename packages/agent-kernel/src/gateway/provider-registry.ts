/**
 * 自定义 API-Key Provider 注册：按协议懒加载 `@earendil-works/pi-ai/api/*`，
 * 用 `createProvider(...)` 组装可被 Models 集合调度的 Provider。
 */
import type {
  ApiKeyAuth,
  ApiKeyCredential,
  Model,
  Provider,
  ProviderStreams,
} from '@earendil-works/pi-ai'
import type {
  ApiKeyProviderConfig,
  ApiKeyProviderModelConfig,
  PiAiProtocolApi,
} from '../types/gateway.ts'
import type { KernelModelInput } from '../types/model.ts'
import { loadPiAiCore } from './pi-ai-loader.ts'

const SUPPORTED_PROTOCOLS: readonly PiAiProtocolApi[] = [
  'anthropic-messages',
  'openai-completions',
  'openai-responses',
  'google-generative-ai',
  'openai-codex-responses',
]

const DEFAULT_CONTEXT_WINDOW = 128_000
const DEFAULT_MAX_TOKENS = 16_384
const DEFAULT_INPUT: readonly KernelModelInput[] = ['text']

function isSupportedProtocol(api: string): api is PiAiProtocolApi {
  return (SUPPORTED_PROTOCOLS as readonly string[]).includes(api)
}

/** 按协议懒加载 pi-ai API 实现模块。 */
async function loadProtocolStreams(api: PiAiProtocolApi): Promise<ProviderStreams> {
  switch (api) {
    case 'anthropic-messages': {
      const mod = await import('@earendil-works/pi-ai/api/anthropic-messages')
      return { stream: mod.stream, streamSimple: mod.streamSimple }
    }
    case 'openai-completions': {
      const mod = await import('@earendil-works/pi-ai/api/openai-completions')
      return { stream: mod.stream, streamSimple: mod.streamSimple }
    }
    case 'openai-responses': {
      const mod = await import('@earendil-works/pi-ai/api/openai-responses')
      return { stream: mod.stream, streamSimple: mod.streamSimple }
    }
    case 'google-generative-ai': {
      const mod = await import('@earendil-works/pi-ai/api/google-generative-ai')
      return { stream: mod.stream, streamSimple: mod.streamSimple }
    }
    case 'openai-codex-responses': {
      const mod = await import('@earendil-works/pi-ai/api/openai-codex-responses')
      return { stream: mod.stream, streamSimple: mod.streamSimple }
    }
  }
}

function validateProviderConfig(config: ApiKeyProviderConfig): void {
  if (!config.id.trim()) {
    throw new Error('自定义 Provider 缺少 id')
  }
  if (!config.baseUrl.trim()) {
    throw new Error(`自定义 Provider ${config.id} 缺少 baseUrl`)
  }
  if (!isSupportedProtocol(config.api)) {
    throw new Error(`自定义 Provider ${config.id} 的协议不受支持：${String(config.api)}`)
  }
  if (config.models.length === 0) {
    throw new Error(`自定义 Provider ${config.id} 至少需要声明一个模型`)
  }
  const seen = new Set<string>()
  for (const model of config.models) {
    if (!model.id.trim()) {
      throw new Error(`自定义 Provider ${config.id} 存在缺少 id 的模型`)
    }
    if (seen.has(model.id)) {
      throw new Error(`自定义 Provider ${config.id} 的模型 id 重复：${model.id}`)
    }
    seen.add(model.id)
    const api = model.api ?? config.api
    if (!isSupportedProtocol(api)) {
      throw new Error(`自定义 Provider ${config.id} 模型 ${model.id} 的协议不受支持：${String(api)}`)
    }
    const baseUrl = model.baseUrl ?? config.baseUrl
    if (!baseUrl.trim()) {
      throw new Error(`自定义 Provider ${config.id} 模型 ${model.id} 缺少 baseUrl`)
    }
  }
}

function buildModel(
  config: ApiKeyProviderConfig,
  definition: ApiKeyProviderModelConfig,
): Model<PiAiProtocolApi> {
  const api = definition.api ?? config.api
  // 兼容性与思考档位映射按浅合并继承 provider 级默认值；模型级同名字段覆盖。
  const compat = config.compat || definition.compat
    ? { ...config.compat, ...definition.compat }
    : undefined
  const thinkingLevelMap = config.thinkingLevelMap || definition.thinkingLevelMap
    ? { ...config.thinkingLevelMap, ...definition.thinkingLevelMap }
    : undefined
  const cost = definition.cost ?? config.cost ?? {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  }
  const model: Model<PiAiProtocolApi> = {
    id: definition.id,
    name: definition.name ?? definition.id,
    api,
    provider: config.id,
    baseUrl: definition.baseUrl ?? config.baseUrl,
    reasoning: definition.reasoning ?? config.reasoning ?? false,
    input: [...(definition.input ?? config.input ?? DEFAULT_INPUT)],
    contextWindow: definition.contextWindow ?? config.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    maxTokens: definition.maxTokens ?? config.maxTokens ?? DEFAULT_MAX_TOKENS,
    cost,
    ...(compat ? { compat } : {}),
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    ...(definition.headers ? { headers: { ...definition.headers } } : {}),
    ...(definition.samplingParams ? { samplingParams: { ...definition.samplingParams } } : {}),
  }
  return model
}

function buildApiKeyAuth(config: ApiKeyProviderConfig): ApiKeyAuth {
  const displayName = config.name ?? config.id
  const configuredHeaders = config.headers ? { ...config.headers } : undefined

  return {
    name: `${displayName} API key`,
    login: async (interaction): Promise<ApiKeyCredential> => {
      interaction.signal.throwIfAborted()
      const key = await interaction.prompt({
        type: 'secret',
        message: `请输入 ${displayName} 的 API Key`,
      })
      interaction.signal.throwIfAborted()
      return { type: 'api_key', key }
    },
    resolve: async ({ signal, credential }) => {
      signal.throwIfAborted()
      if (credential?.key) {
        return {
          auth: {
            apiKey: credential.key,
            ...(configuredHeaders ? { headers: configuredHeaders } : {}),
          },
          ...(credential.env ? { env: credential.env } : {}),
          source: 'stored credential',
        }
      }
      const configuredKey = typeof config.apiKey === 'function'
        ? await config.apiKey()
        : config.apiKey
      if (!configuredKey) {
        return undefined
      }
      return {
        auth: {
          apiKey: configuredKey,
          ...(configuredHeaders ? { headers: configuredHeaders } : {}),
        },
        source: 'configured',
      }
    },
  }
}

/** 构造自定义 API-Key Provider（按模型实际用到的协议懒加载对应 pi-ai api 模块）。 */
export async function createApiKeyProvider(config: ApiKeyProviderConfig): Promise<Provider> {
  validateProviderConfig(config)
  const { createProvider } = await loadPiAiCore()
  const models = config.models.map((definition) => buildModel(config, definition))

  const usedApis = new Set<PiAiProtocolApi>()
  for (const model of models) {
    const api = model.api
    if (isSupportedProtocol(api)) {
      usedApis.add(api)
    }
  }

  const streamsByApi: Partial<Record<PiAiProtocolApi, ProviderStreams>> = {}
  const apiList = [...usedApis]
  for (const api of apiList) {
    streamsByApi[api] = await loadProtocolStreams(api)
  }
  const [onlyApi] = apiList
  const providerApi: ProviderStreams | Partial<Record<PiAiProtocolApi, ProviderStreams>> =
    apiList.length === 1 && onlyApi && streamsByApi[onlyApi]
      ? streamsByApi[onlyApi]
      : streamsByApi

  const provider = createProvider<PiAiProtocolApi>({
    id: config.id,
    name: config.name ?? config.id,
    baseUrl: config.baseUrl,
    ...(config.headers ? { headers: { ...config.headers } } : {}),
    auth: {
      apiKey: buildApiKeyAuth(config),
    },
    models,
    api: providerApi,
  })
  return provider
}
