/**
 * PiAiGateway 实现：把 Proma 轻量内核的请求/流式/观测接口桥接到 `@earendil-works/pi-ai`。
 *
 * 关键约定：
 * - 所有 pi-ai 运行时值都在本模块内通过动态 import 懒加载；
 * - 任何请求都强制 `maxRetries: 0`（重试由内核上层统一控制）；
 * - `onPayload` 支持网关级 + 单次请求级链式改写；
 * - `onResponse` 是纯观测：观测器抛错会被吞掉并记录警告，不会中断流。
 */
import type {
  Api,
  AuthInteraction,
  AuthOperationOptions,
  AuthResult,
  AuthType,
  Credential,
  CredentialStore,
  LoginOptions,
  Model,
  MutableModels,
  Provider,
  ProviderResponse,
  StreamOptions,
} from '@earendil-works/pi-ai'
import type { BuiltinProvider } from '@earendil-works/pi-ai/providers/all'
import type {
  KernelAssistantMessage,
  KernelContext,
} from '../types/message.ts'
import type {
  KernelResponseObserver,
  KernelPayloadHook,
  KernelEventStream,
  KernelSimpleStreamOptions,
  KernelStreamOptions,
  OAuthSubscriptionProviderId,
  PiAiGateway,
  PiAiGatewayOptions,
} from '../types/gateway.ts'
import type { KernelToolCallBlock } from '../types/content.ts'
import type { KernelToolSpec } from '../types/tool.ts'
import { getBuiltinModels as queryBuiltinModels, getBuiltinProviders as queryBuiltinProviders } from './catalog.ts'
import { toPiAiContext } from './context-adapter.ts'
import { createMemoryCredentialStore } from './memory-credential-store.ts'
import { composePayloadHooks } from './payload-hooks.ts'
import { loadPiAiCore } from './pi-ai-loader.ts'
import { createApiKeyProvider } from './provider-registry.ts'
import { toProviderResponseFact } from './response-fact.ts'
import { isContextOverflow as checkContextOverflow, validateToolArguments as validateToolCallArguments } from './validation.ts'

const OAUTH_SUBSCRIPTION_PROVIDER_IDS: readonly OAuthSubscriptionProviderId[] = [
  'openai-codex',
  'github-copilot',
  'xai',
]

/** 内部构造的 pi-ai 请求选项：在 StreamOptions 基础上允许透传协议扩展字段（如 serviceTier）。 */
interface PiAiRequestOptions extends StreamOptions {
  [key: string]: unknown
}

function isOAuthSubscriptionProviderId(
  providerId: string,
): providerId is OAuthSubscriptionProviderId {
  return (OAUTH_SUBSCRIPTION_PROVIDER_IDS as readonly string[]).includes(providerId)
}

function warnObserverError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error)
  console.warn(`[agent-kernel] onResponse 观测回调抛错，已忽略以保护主流程：${message}`)
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function')
    && value !== null
    && typeof (value as { then?: unknown }).then === 'function'
  )
}

/**
 * 把观测器列表包装成 pi-ai 的 onResponse 回调：
 * - 同步异常就地捕获；
 * - 异步拒绝通过 .catch 吞掉并记录警告，且不阻塞 pi-ai 的响应流推进；
 * 任何观测器异常都不会影响主流程。
 */
function createSafeResponseHandler(
  observers: readonly KernelResponseObserver[],
): (response: ProviderResponse, model: Model<Api>) => void {
  return (response, model) => {
    const fact = toProviderResponseFact(response)
    for (const observer of observers) {
      try {
        const result = observer(fact, model)
        if (isPromiseLike(result)) {
          void Promise.resolve(result).catch(warnObserverError)
        }
      } catch (error) {
        warnObserverError(error)
      }
    }
  }
}

class PiAiGatewayImpl implements PiAiGateway {
  readonly credentials: CredentialStore
  private readonly models: MutableModels
  private readonly payloadHooks: KernelPayloadHook[] = []
  private readonly responseObservers: KernelResponseObserver[] = []
  private readonly oauthLoads = new Map<OAuthSubscriptionProviderId, Promise<void>>()
  private readonly oauthLoaded = new Set<OAuthSubscriptionProviderId>()

  constructor(models: MutableModels, credentials: CredentialStore) {
    this.models = models
    this.credentials = credentials
  }

  registerProvider(provider: Provider): void {
    this.models.setProvider(provider)
  }

  async registerApiKeyProvider(
    config: Parameters<PiAiGateway['registerApiKeyProvider']>[0],
  ): Promise<Provider> {
    const provider = await createApiKeyProvider(config)
    this.models.setProvider(provider)
    return provider
  }

  async login(
    providerId: string,
    type: AuthType,
    interaction: AuthInteraction,
    options?: LoginOptions,
  ): Promise<Credential> {
    await this.ensureOAuthProviderFor(providerId)
    return await this.models.login(providerId, type, interaction, options)
  }

  async logout(providerId: string, options?: AuthOperationOptions): Promise<void> {
    await this.models.logout(providerId, options)
  }

  async getAuth(
    providerOrModel: string | Model<Api>,
    overrides?: Parameters<PiAiGateway['getAuth']>[1],
  ): Promise<AuthResult | undefined> {
    const providerId = typeof providerOrModel === 'string'
      ? providerOrModel
      : providerOrModel.provider
    await this.ensureOAuthProviderFor(providerId)
    if (typeof providerOrModel === 'string') {
      return await this.models.getAuth(providerOrModel, overrides)
    }
    return await this.models.getAuth(providerOrModel, overrides)
  }

  async getModels(providerId?: string): Promise<readonly Model<Api>[]> {
    if (providerId === undefined) {
      await this.ensureAllOAuthProviders()
      return this.models.getModels()
    }
    await this.ensureOAuthProviderFor(providerId)
    return this.models.getModels(providerId)
  }

  async getModel(providerId: string, modelId: string): Promise<Model<Api> | undefined> {
    await this.ensureOAuthProviderFor(providerId)
    return this.models.getModel(providerId, modelId)
  }

  async getAvailable(
    providerId?: string,
    options?: AuthOperationOptions,
  ): Promise<readonly Model<Api>[]> {
    if (providerId === undefined) {
      await this.ensureAllOAuthProviders()
    } else {
      await this.ensureOAuthProviderFor(providerId)
    }
    return await this.models.getAvailable(providerId, options)
  }

  async getBuiltinProviders(): Promise<readonly BuiltinProvider[]> {
    return await queryBuiltinProviders()
  }

  async getBuiltinModels(provider: BuiltinProvider): Promise<readonly Model<Api>[]> {
    return await queryBuiltinModels(provider)
  }

  stream(
    model: Model<Api>,
    context: KernelContext,
    options?: KernelStreamOptions,
  ): KernelEventStream {
    const requestOptions = this.buildRequestOptions(options)
    return this.models.stream(model, toPiAiContext(context), requestOptions)
  }

  streamSimple(
    model: Model<Api>,
    context: KernelContext,
    options?: KernelSimpleStreamOptions,
  ): KernelEventStream {
    const requestOptions = this.buildRequestOptions(options)
    return this.models.streamSimple(model, toPiAiContext(context), requestOptions)
  }

  async complete(
    model: Model<Api>,
    context: KernelContext,
    options?: KernelStreamOptions,
  ): Promise<KernelAssistantMessage> {
    const requestOptions = this.buildRequestOptions(options)
    return await this.models.complete(model, toPiAiContext(context), requestOptions)
  }

  addPayloadHook(hook: KernelPayloadHook): () => void {
    this.payloadHooks.push(hook)
    return () => {
      const index = this.payloadHooks.indexOf(hook)
      if (index >= 0) {
        this.payloadHooks.splice(index, 1)
      }
    }
  }

  addResponseObserver(observer: KernelResponseObserver): () => void {
    this.responseObservers.push(observer)
    return () => {
      const index = this.responseObservers.indexOf(observer)
      if (index >= 0) {
        this.responseObservers.splice(index, 1)
      }
    }
  }

  async validateToolArguments(
    tool: KernelToolSpec,
    toolCall: KernelToolCallBlock,
  ): Promise<unknown> {
    return await validateToolCallArguments(tool, toolCall)
  }

  async isContextOverflow(
    message: KernelAssistantMessage,
    contextWindow?: number,
  ): Promise<boolean> {
    return await checkContextOverflow(message, contextWindow)
  }

  /** 构造发往 pi-ai 的请求选项：强制 maxRetries=0，组合 payload/response 钩子。 */
  private buildRequestOptions(options?: KernelStreamOptions): PiAiRequestOptions {
    const simpleOptions: KernelSimpleStreamOptions = options ?? {}

    const payloadHooks: KernelPayloadHook[] = [...this.payloadHooks]
    if (simpleOptions.onPayload) {
      payloadHooks.push(simpleOptions.onPayload)
    }
    const payloadHook = composePayloadHooks(payloadHooks)

    const observers: KernelResponseObserver[] = [...this.responseObservers]
    if (simpleOptions.onResponse) {
      observers.push(simpleOptions.onResponse)
    }
    const onResponse = observers.length > 0 ? createSafeResponseHandler(observers) : undefined

    const requestOptions: PiAiRequestOptions = {
      // 强制关闭 pi-ai 内部重试，重试策略统一上移到内核。
      maxRetries: 0,
      ...(simpleOptions.signal ? { signal: simpleOptions.signal } : {}),
      ...(simpleOptions.fetch ? { fetch: simpleOptions.fetch } : {}),
      ...(simpleOptions.headers ? { headers: simpleOptions.headers } : {}),
      ...(simpleOptions.env ? { env: simpleOptions.env } : {}),
      ...(simpleOptions.timeoutMs !== undefined ? { timeoutMs: simpleOptions.timeoutMs } : {}),
      ...(simpleOptions.websocketConnectTimeoutMs !== undefined
        ? { websocketConnectTimeoutMs: simpleOptions.websocketConnectTimeoutMs }
        : {}),
      ...(simpleOptions.transport ? { transport: simpleOptions.transport } : {}),
      ...(simpleOptions.temperature !== undefined ? { temperature: simpleOptions.temperature } : {}),
      ...(simpleOptions.maxTokens !== undefined ? { maxTokens: simpleOptions.maxTokens } : {}),
      ...(simpleOptions.samplingParams ? { samplingParams: simpleOptions.samplingParams } : {}),
      ...(simpleOptions.cacheRetention ? { cacheRetention: simpleOptions.cacheRetention } : {}),
      ...(simpleOptions.sessionId !== undefined ? { sessionId: simpleOptions.sessionId } : {}),
      ...(simpleOptions.metadata ? { metadata: simpleOptions.metadata } : {}),
      ...(simpleOptions.serviceTier !== undefined ? { serviceTier: simpleOptions.serviceTier } : {}),
      ...(payloadHook ? { onPayload: payloadHook } : {}),
      ...(onResponse ? { onResponse } : {}),
      ...(simpleOptions.toolChoice ? { toolChoice: simpleOptions.toolChoice } : {}),
      ...(simpleOptions.reasoning ? { reasoning: simpleOptions.reasoning } : {}),
      ...(simpleOptions.thinkingBudgets ? { thinkingBudgets: simpleOptions.thinkingBudgets } : {}),
      ...(simpleOptions.deferred !== undefined ? { deferred: simpleOptions.deferred } : {}),
    }
    return requestOptions
  }

  private async ensureOAuthProviderFor(providerId: string): Promise<void> {
    if (isOAuthSubscriptionProviderId(providerId)) {
      await this.ensureOAuthProvider(providerId)
    }
  }

  private async ensureAllOAuthProviders(): Promise<void> {
    await Promise.all(OAUTH_SUBSCRIPTION_PROVIDER_IDS.map((id) => this.ensureOAuthProvider(id)))
  }

  /** 按需懒加载并注册 OAuth 订阅 Provider（并发调用共享同一个加载 Promise）。 */
  private async ensureOAuthProvider(id: OAuthSubscriptionProviderId): Promise<void> {
    if (this.oauthLoaded.has(id)) {
      return
    }
    let pending = this.oauthLoads.get(id)
    if (!pending) {
      pending = this.loadOAuthProvider(id)
      this.oauthLoads.set(id, pending)
    }
    try {
      await pending
      this.oauthLoaded.add(id)
    } catch (error) {
      this.oauthLoads.delete(id)
      throw error
    }
  }

  private async loadOAuthProvider(id: OAuthSubscriptionProviderId): Promise<void> {
    switch (id) {
      case 'openai-codex': {
        const mod = await import('@earendil-works/pi-ai/providers/openai-codex')
        this.models.setProvider(mod.openaiCodexProvider())
        return
      }
      case 'github-copilot': {
        const mod = await import('@earendil-works/pi-ai/providers/github-copilot')
        this.models.setProvider(mod.githubCopilotProvider())
        return
      }
      case 'xai': {
        const mod = await import('@earendil-works/pi-ai/providers/xai')
        this.models.setProvider(mod.xaiProvider())
        return
      }
    }
  }
}

/** 创建 PiAiGateway（首次调用会动态加载 `@earendil-works/pi-ai` 并建立 Models 集合）。 */
export async function createPiAiGateway(
  options: PiAiGatewayOptions = {},
): Promise<PiAiGateway> {
  const core = await loadPiAiCore()
  const credentials = options.credentials ?? createMemoryCredentialStore()
  const models = core.createModels({
    credentials,
    ...(options.modelsStore ? { modelsStore: options.modelsStore } : {}),
    ...(options.authContext ? { authContext: options.authContext } : {}),
    ...(options.identity ? { identity: options.identity } : {}),
  })
  return new PiAiGatewayImpl(models, credentials)
}
