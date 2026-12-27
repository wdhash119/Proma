/**
 * 基于 @proma/agent-kernel PiAiGateway 的模型构建与内置目录查询。
 *
 * 与旧 pi-model-registry 的差异：不再创建 pi-coding-agent ModelRuntime，
 * 不写入 ~/.pi；自定义渠道通过 gateway.registerApiKeyProvider 注册临时 Provider，
 * 订阅渠道直接使用 gateway 懒加载的内置 OAuth Provider 与 Memory CredentialStore。
 */
import type { Api, Credential, Model } from '@earendil-works/pi-ai'
import {
  createMemoryCredentialStore,
  createPiAiGateway,
  getBuiltinModels as getKernelBuiltinModels,
} from '@proma/agent-kernel'
import type {
  BuiltinProvider,
  KernelPayloadHook,
  KernelThinkingLevelMap,
  PiAiGateway,
  PiAiProtocolApi,
} from '@proma/agent-kernel'
import { isOfficialOpenCodeGoBaseUrl } from '../opencode-go-plan-quota'
import {
  extractZhipuCodingTeamApiToken,
  inferModelCapabilities,
  normalizeModelCapabilityOverrides,
  type CodexOAuthCredentials,
  type GithubCopilotOAuthCredentials,
  type ModelCapabilityOverrides,
  type ProviderType,
  type XaiOAuthCredentials,
} from '@proma/shared'
import {
  getPromaUserAgent,
  normalizeAnthropicBaseUrlForSdk,
  normalizeOpenAIBaseUrlForSdk,
  resolveAnthropicMessagesUrl,
} from '@proma/core'

export type KernelModel = Model<Api>

export interface KernelModelBuildInput {
  provider: ProviderType
  model?: string
  apiKey?: string
  baseUrl?: string
  channelName?: string
  channelId?: string
  sessionId?: string
  modelCapabilities?: ModelCapabilityOverrides
  codexOAuthCredentials?: CodexOAuthCredentials
  githubCopilotOAuthCredentials?: GithubCopilotOAuthCredentials
  xaiOAuthCredentials?: XaiOAuthCredentials
}

const DEFAULT_CONTEXT_WINDOW = 200_000
const DEFAULT_MAX_TOKENS = 64_000
const UNSUPPORTED_CODEX_MODEL_IDS = new Set(['gpt-5.3-codex-spark'])
const UNSUPPORTED_CODEX_MODEL_PREFIXES = ['gpt-5.4', 'gpt-5.5'] as const

function stripLegacyContextSuffix(modelId: string | undefined): string | undefined {
  return modelId?.replace(/\[1m\]$/i, '')
}

export function isSupportedCodexModel(model: Pick<KernelModel, 'id'>): boolean {
  const id = model.id.trim().toLowerCase()
  return !UNSUPPORTED_CODEX_MODEL_IDS.has(id)
    && !UNSUPPORTED_CODEX_MODEL_PREFIXES.some((prefix) => id === prefix || id.startsWith(`${prefix}-`))
}

/** 创建带内存 CredentialStore 的 PiAiGateway（不触碰 ~/.pi）。 */
export async function createKernelGateway(): Promise<PiAiGateway> {
  return await createPiAiGateway({ credentials: createMemoryCredentialStore() })
}

/** 若当前 store 中没有对应 OAuth 凭据，则注入 Proma 已持久化的凭据。 */
export async function seedKernelOAuthCredential(
  gateway: PiAiGateway,
  providerId: string,
  credential: CodexOAuthCredentials | GithubCopilotOAuthCredentials | XaiOAuthCredentials | undefined,
): Promise<void> {
  if (!credential) return
  const desired: Record<string, unknown> = {
    type: 'oauth',
    access: credential.access,
    refresh: credential.refresh,
    expires: credential.expires,
    ...('accountId' in credential && credential.accountId ? { accountId: credential.accountId } : {}),
    ...('enterpriseUrl' in credential && credential.enterpriseUrl ? { enterpriseUrl: credential.enterpriseUrl } : {}),
    ...('availableModelIds' in credential && credential.availableModelIds
      ? { availableModelIds: [...credential.availableModelIds] }
      : {}),
  }
  await gateway.credentials.modify(providerId, async (current) => {
    if (
      current
      && current.type === 'oauth'
      && current.access === desired.access
      && current.refresh === desired.refresh
      && current.expires === desired.expires
    ) {
      return undefined
    }
    return desired as unknown as Credential
  })
}

function candidatesFromParam(provider: ProviderType): BuiltinProvider[] {
  const map: Partial<Record<ProviderType, BuiltinProvider[]>> = {
    anthropic: ['anthropic'],
    openai: ['openai'],
    'openai-responses': ['openai'],
    xai: ['xai'],
    deepseek: ['deepseek'],
    google: ['google'],
    'kimi-api': ['moonshotai-cn', 'moonshotai'],
    'kimi-coding': ['kimi-coding', 'moonshotai-cn', 'moonshotai'],
    'opencode-go-openai': ['opencode-go', 'opencode'],
    zhipu: ['zai'],
    'zhipu-coding': ['zai-coding-cn', 'zai'],
    'zhipu-coding-team': ['zai-coding-cn', 'zai'],
    minimax: ['minimax', 'minimax-cn'],
    xiaomi: ['xiaomi'],
    'xiaomi-token-plan': ['xiaomi-token-plan-cn', 'xiaomi-token-plan-sgp', 'xiaomi-token-plan-ams', 'xiaomi'],
    'openai-codex': ['openai-codex'],
    'github-copilot': ['github-copilot'],
  }
  return map[provider] ?? []
}

function matchesModelId(model: KernelModel, modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase()
  return model.id.toLowerCase() === normalized || model.name.toLowerCase() === normalized
}

/** 通过网关内置目录查询模型（支持 provider 别名回退候选列表）。 */
export async function findCatalogModel(
  gateway: PiAiGateway,
  provider: ProviderType | string,
  modelId: string,
): Promise<KernelModel | undefined> {
  const resolvedId = stripLegacyContextSuffix(modelId)
  if (!resolvedId?.trim()) return undefined
  const providerList = await gateway.getBuiltinProviders()
  const candidateNames = new Set<string>()
  if (providerList.includes(provider as BuiltinProvider)) {
    candidateNames.add(provider)
  }
  for (const candidate of candidatesFromParam(provider as ProviderType)) {
    if (providerList.includes(candidate)) candidateNames.add(candidate)
  }
  for (const name of candidateNames) {
    const models = await gateway.getBuiltinModels(name as BuiltinProvider).catch(() => [])
    const found = models.find((model) => matchesModelId(model, resolvedId))
    if (found) return found
  }
  return undefined
}

function resolveKernelApi(provider: ProviderType): PiAiProtocolApi {
  switch (provider) {
    case 'openai':
    case 'opencode-go-openai':
    case 'xai':
    case 'zhipu':
    case 'doubao-api':
    case 'qwen':
    case 'qianwen':
    case 'qianwen-token-plan-openai':
    case 'custom':
      return 'openai-completions'
    case 'openai-responses':
    case 'openai-codex':
      return 'openai-responses'
    case 'google':
      return 'google-generative-ai'
    default:
      return 'anthropic-messages'
  }
}

function normalizeKernelBaseUrl(baseUrl: string, provider: ProviderType, api: PiAiProtocolApi): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (api === 'anthropic-messages') {
    return normalizeAnthropicBaseUrlForSdk(resolveAnthropicMessagesUrl(trimmed, provider))
  }
  if (api === 'openai-responses' || provider === 'custom') {
    return normalizeOpenAIBaseUrlForSdk(trimmed)
  }
  if (api === 'google-generative-ai' && !/\/v1(?:beta)?$/i.test(trimmed)) {
    return `${trimmed}/v1beta`
  }
  return trimmed
}

function isOpenCodeGoEndpoint(provider: ProviderType, baseUrl: string | undefined): boolean {
  if (provider === 'opencode-go-openai') return true
  if (!baseUrl?.trim()) return false
  try {
    const parsed = new URL(baseUrl.trim())
    if (parsed.hostname.toLowerCase() !== 'opencode.ai') return false
    return parsed.pathname.startsWith('/inference/go') || parsed.pathname.startsWith('/zen/go')
  } catch {
    return false
  }
}

function supportsDeveloperRole(provider: ProviderType): boolean {
  return provider !== 'doubao-api'
    && provider !== 'qwen'
    && provider !== 'qianwen'
    && provider !== 'qianwen-token-plan-openai'
    && provider !== 'opencode-go-openai'
    && provider !== 'custom'
}

function applyCapabilityOverrides(model: KernelModel, rawOverrides: ModelCapabilityOverrides | undefined): KernelModel {
  const overrides = normalizeModelCapabilityOverrides(rawOverrides)
  if (!overrides) return model
  const next: KernelModel = { ...model, cost: { ...model.cost }, input: [...model.input] }
  if (overrides.contextWindow !== undefined) next.contextWindow = overrides.contextWindow
  if (overrides.maxOutputTokens !== undefined) next.maxTokens = overrides.maxOutputTokens
  const imageInput = overrides.imageInput
    ?? (overrides.inputModalities ? overrides.inputModalities.includes('image') : undefined)
  if (imageInput !== undefined) {
    next.input = imageInput
      ? Array.from(new Set([...next.input, 'image' as const]))
      : next.input.filter((modality) => modality !== 'image')
  }
  if (overrides.reasoning !== undefined) {
    next.reasoning = overrides.reasoning
    if (!overrides.reasoning) delete next.thinkingLevelMap
  }
  return next
}

function buildCustomModelConfig(input: KernelModelBuildInput, resolvedModelId: string): Parameters<PiAiGateway['registerApiKeyProvider']>[0] {
  const provider = input.provider
  const api = resolveKernelApi(provider)
  if (!input.apiKey) throw new Error(`渠道 ${input.channelName ?? provider} 缺少 API Key`)
  if (!input.baseUrl) throw new Error(`渠道 ${input.channelName ?? provider} 缺少 Base URL`)
  const apiKey = provider === 'zhipu-coding-team' ? extractZhipuCodingTeamApiToken(input.apiKey) : input.apiKey
  const baseUrl = normalizeKernelBaseUrl(input.baseUrl, provider, api)
  const inferred = inferModelCapabilities(resolvedModelId)
  const overrides = normalizeModelCapabilityOverrides(input.modelCapabilities)
  const inputModalities: Array<'text' | 'image'> = overrides?.imageInput === true
    || (overrides?.inputModalities?.includes('image') ?? false)
    || (overrides?.imageInput === undefined && overrides?.inputModalities === undefined
      && (inferred ? inferred.inputModalities.includes('image') : true))
    ? ['text', 'image']
    : ['text']
  const thinkingLevelMap: KernelThinkingLevelMap | undefined = undefined
  const headers: Record<string, string> = {}
  if (api === 'anthropic-messages') {
    headers.Authorization = `Bearer ${apiKey}`
    if (['kimi-coding', 'opencode-go-openai', 'xiaomi-token-plan', 'qwen-token-plan', 'zhipu-coding', 'zhipu-coding-team'].includes(provider)) {
      headers['User-Agent'] = getPromaUserAgent()
    }
  }
  if (isOpenCodeGoEndpoint(provider, input.baseUrl)) {
    headers.Authorization = `Bearer ${apiKey}`
    headers['User-Agent'] = getPromaUserAgent()
    // 官方 OpenCode 网关要求 x-opencode-session 才能稳定路由；不能只依赖 provider 标签，
    // 存量渠道可能仍标记为 openai-responses 但 baseUrl 指向 opencode.ai。
    headers['x-opencode-session'] = input.sessionId?.trim() || 'proma-opencode-session'
  }
  const compat = {
    ...(supportsDeveloperRole(provider) ? {} : { supportsDeveloperRole: false }),
  }
  const providerId = `proma-${provider}-${input.sessionId ?? 'kernel'}`
  const config: Parameters<PiAiGateway['registerApiKeyProvider']>[0] = {
    id: providerId,
    name: input.channelName ?? providerId,
    api,
    baseUrl,
    apiKey,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(resolvedModelId ? {} : {}),
    models: [{
      id: resolvedModelId || 'default',
      name: resolvedModelId || 'Default',
      reasoning: overrides?.reasoning ?? inferred?.reasoning ?? true,
      input: inputModalities,
      contextWindow: overrides?.contextWindow ?? inferred?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      maxTokens: overrides?.maxOutputTokens ?? inferred?.maxOutputTokens ?? DEFAULT_MAX_TOKENS,
      ...(Object.keys(compat).length > 0 ? { compat } : {}),
      ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    }],
  }
  return config
}

const OPENCODE_GO_ROUTED_APIS = new Set<PiAiProtocolApi>([
  'anthropic-messages',
  'openai-responses',
])

function isKernelProtocolApi(value: string): value is PiAiProtocolApi {
  return value === 'anthropic-messages'
    || value === 'openai-completions'
    || value === 'openai-responses'
    || value === 'google-generative-ai'
    || value === 'openai-codex-responses'
}

/** OpenCode Go 官方端点命中内置目录时按目录的原生协议与端点路由（Claude→Anthropic、GPT→Responses）。 */
function buildOpenCodeCatalogRouteConfig(
  input: KernelModelBuildInput,
  resolvedModelId: string,
  catalogModel: KernelModel,
): Parameters<PiAiGateway['registerApiKeyProvider']>[0] | undefined {
  if (input.provider !== 'opencode-go-openai') return undefined
  if (!input.baseUrl || !isOfficialOpenCodeGoBaseUrl(input.baseUrl)) return undefined
  if (!isKernelProtocolApi(catalogModel.api) || !OPENCODE_GO_ROUTED_APIS.has(catalogModel.api)) return undefined
  if (!input.apiKey) throw new Error(`渠道 ${input.channelName ?? input.provider} 缺少 API Key`)
  const baseUrl = catalogModel.baseUrl?.trim().replace(/\/+$/, '')
  if (!baseUrl) return undefined
  const apiKey = input.apiKey
  const overrides = normalizeModelCapabilityOverrides(input.modelCapabilities)
  const inputModalities: Array<'text' | 'image'> = overrides?.imageInput === true
    || (overrides?.inputModalities?.includes('image') ?? false)
    || (overrides?.imageInput === undefined && overrides?.inputModalities === undefined
      && catalogModel.input.includes('image'))
    ? ['text', 'image']
    : ['text']
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    'User-Agent': getPromaUserAgent(),
  }
  if (input.sessionId) headers['x-opencode-session'] = input.sessionId
  const providerId = `proma-${input.provider}-${input.sessionId ?? 'kernel'}`
  return {
    id: providerId,
    name: input.channelName ?? providerId,
    api: catalogModel.api,
    baseUrl,
    apiKey,
    headers,
    models: [{
      id: resolvedModelId,
      name: catalogModel.name || resolvedModelId,
      api: catalogModel.api,
      reasoning: overrides?.reasoning ?? catalogModel.reasoning,
      input: inputModalities,
      contextWindow: overrides?.contextWindow ?? catalogModel.contextWindow,
      maxTokens: overrides?.maxOutputTokens ?? catalogModel.maxTokens,
      cost: { ...catalogModel.cost },
    }],
  }
}

/**
 * 为任意 Proma 渠道构建内核模型：
 * - openai-codex / xai / github-copilot 使用网关内置 OAuth Provider；
 * - 其余渠道通过 registerApiKeyProvider 注册临时 API-Key Provider。
 */
export async function buildKernelModel(
  gateway: PiAiGateway,
  input: KernelModelBuildInput,
): Promise<KernelModel> {
  const resolvedModelId = stripLegacyContextSuffix(input.model)

  if (input.provider === 'openai-codex') {
    if (!input.codexOAuthCredentials) {
      throw new Error('ChatGPT (Codex) OAuth 凭据缺失，请重新登录')
    }
    await seedKernelOAuthCredential(gateway, 'openai-codex', input.codexOAuthCredentials)
    const runtimeModels = (await gateway.getModels('openai-codex')).filter(isSupportedCodexModel)
    const model = resolvedModelId
      ? runtimeModels.find((candidate) => matchesModelId(candidate, resolvedModelId))
        ?? await findCatalogModel(gateway, 'openai-codex', resolvedModelId)
      : runtimeModels[0]
    if (!model) {
      if (resolvedModelId) throw new Error(`未找到指定的 ChatGPT (Codex) 模型: ${resolvedModelId}`)
      throw new Error('未找到可用的 ChatGPT (Codex) 模型，请确认已登录并升级 Pi 运行时')
    }
    return applyCapabilityOverrides(model, input.modelCapabilities)
  }

  if (input.provider === 'xai') {
    if (!input.xaiOAuthCredentials || !input.channelId) {
      throw new Error('xAI OAuth 凭据或渠道标识缺失，请重新登录')
    }
    await seedKernelOAuthCredential(gateway, 'xai', input.xaiOAuthCredentials)
    const models = await gateway.getModels('xai')
    const model = (resolvedModelId
      ? models.find((candidate) => matchesModelId(candidate, resolvedModelId))
        ?? await findCatalogModel(gateway, 'xai', resolvedModelId)
      : undefined) ?? models[0]
    if (!model) throw new Error('未找到可用的 xAI（Grok）模型，请确认订阅已授权并升级 Pi 运行时')
    return applyCapabilityOverrides(model, input.modelCapabilities)
  }

  if (input.provider === 'github-copilot') {
    if (!input.githubCopilotOAuthCredentials) {
      throw new Error('GitHub Copilot 登录凭据无效或缺失，请重新登录')
    }
    await seedKernelOAuthCredential(gateway, 'github-copilot', input.githubCopilotOAuthCredentials)
    let available = await gateway.getAvailable('github-copilot')
    if (available.length === 0) {
      available = await gateway.getModels('github-copilot')
    }
    const model = resolvedModelId
      ? available.find((candidate) => matchesModelId(candidate, resolvedModelId))
      : available[0]
    if (!model) {
      if (resolvedModelId) throw new Error(`GitHub Copilot 当前订阅不支持模型: ${resolvedModelId}`)
      throw new Error('未找到可用的 GitHub Copilot 模型，请确认订阅已授权且至少启用一个模型')
    }
    return applyCapabilityOverrides(model, input.modelCapabilities)
  }

  const catalogModel = resolvedModelId
    ? await findCatalogModel(gateway, input.provider, resolvedModelId)
    : undefined
  if (catalogModel && !input.apiKey) {
    return applyCapabilityOverrides(catalogModel, input.modelCapabilities)
  }
  const openCodeRouteConfig = catalogModel && resolvedModelId
    ? buildOpenCodeCatalogRouteConfig(input, resolvedModelId, catalogModel)
    : undefined
  const config = openCodeRouteConfig ?? buildCustomModelConfig(input, resolvedModelId ?? '')
  const provider = await gateway.registerApiKeyProvider(config)
  const model = provider.getModels()[0]
  if (!model) throw new Error(`内核模型注册失败: ${resolvedModelId ?? 'default'}`)
  return applyCapabilityOverrides(model, input.modelCapabilities)
}

/** 列出当前 Codex 凭据可用的模型（与旧接口同签名）。 */
export async function listCodexModels(
  credentials?: CodexOAuthCredentials,
  gateway?: PiAiGateway,
): Promise<{ id: string; name: string }[]> {
  const gw = gateway ?? await createKernelGateway()
  if (credentials) {
    await seedKernelOAuthCredential(gw, 'openai-codex', credentials)
  }
  const available = credentials ? await gw.getAvailable('openai-codex') : await gw.getModels('openai-codex')
  const models = available.length > 0 ? available : await gw.getModels('openai-codex')
  return models.filter(isSupportedCodexModel).map((model) => ({ id: model.id, name: model.name }))
}

/** 列出内置 xAI（Grok）模型目录。 */
export async function listXaiModels(gateway?: PiAiGateway): Promise<{ id: string; name: string }[]> {
  const models = gateway ? await gateway.getBuiltinModels('xai') : await getKernelBuiltinModels('xai')
  return models.map((model) => ({ id: model.id, name: model.name }))
}

/** 列出当前 GitHub Copilot 凭据实际允许使用的模型。 */
export async function listGithubCopilotModels(
  credentials?: GithubCopilotOAuthCredentials,
  gateway?: PiAiGateway,
): Promise<{ id: string; name: string }[]> {
  const gw = gateway ?? await createKernelGateway()
  if (credentials) {
    await seedKernelOAuthCredential(gw, 'github-copilot', credentials)
  }
  const available = credentials ? await gw.getAvailable('github-copilot') : await gw.getModels('github-copilot')
  return available.map((model) => ({ id: model.id, name: model.name }))
}

// 类型引用：payload hook 可在后续 M3-2 由适配器继续注入
export type { KernelPayloadHook }
