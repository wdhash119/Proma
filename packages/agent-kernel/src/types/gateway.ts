import type {
  AnthropicMessagesCompat,
  Api,
  AuthContext,
  AuthInteraction,
  AuthOperationOptions,
  AuthResult,
  AuthType,
  ClientIdentity,
  Credential,
  CredentialStore,
  GoogleCompat,
  LoginOptions,
  Model,
  ModelsStore,
  OpenAICompletionsCompat,
  OpenAIResponsesCompat,
  Provider,
} from '@earendil-works/pi-ai'
import type { BuiltinProvider } from '@earendil-works/pi-ai/providers/all'
import type { KernelStreamEvent, ProviderResponseFact } from './events.ts'
import type { KernelAssistantMessage, KernelContext } from './message.ts'
import type {
  KernelModelCost,
  KernelModelInput,
  KernelThinkingLevel,
  KernelThinkingLevelMap,
} from './model.ts'
import type { KernelToolCallBlock } from './content.ts'
import type { KernelToolSpec } from './tool.ts'

export type { BuiltinProvider }

/** 请求传输方式。 */
export type KernelTransport = 'sse' | 'websocket' | 'websocket-cached' | 'auto'

/** 提示缓存保留策略。 */
export type KernelCacheRetention = 'none' | 'short' | 'long'

/** OpenAI Responses 系列的服务档位。 */
export type KernelServiceTier =
  | 'auto'
  | 'default'
  | 'flex'
  | 'scale'
  | 'priority'
  | 'fast'
  | 'ultrafast'
  | null

/** 思考 token 预算（按档位）。 */
export interface KernelThinkingBudgets {
  minimal?: number
  low?: number
  medium?: number
  high?: number
}

/** 内核事件流接口：可异步迭代事件，也可等待终态消息。 */
export interface KernelEventStream extends AsyncIterable<KernelStreamEvent> {
  result(): Promise<KernelAssistantMessage>
}

/**
 * payload 改写钩子：在供应商发送请求体之前按注册顺序链式执行。
 * 返回 undefined 表示保持上一个钩子（或原始）payload 不变。
 */
export type KernelPayloadHook = (
  payload: unknown,
  model: Model<Api>,
) => unknown | undefined | Promise<unknown | undefined>

/** 纯观测响应钩子：抛出的错误会被网关捕获并忽略，不中断主流程。 */
export type KernelResponseObserver = (
  fact: ProviderResponseFact,
  model: Model<Api>,
) => void | Promise<void>

/** 单次请求选项（stream / complete 共用）。 */
export interface KernelStreamOptions {
  signal?: AbortSignal
  fetch?: typeof globalThis.fetch
  headers?: Record<string, string | null>
  env?: Record<string, string>
  timeoutMs?: number
  websocketConnectTimeoutMs?: number
  transport?: KernelTransport
  temperature?: number
  maxTokens?: number
  samplingParams?: Record<string, unknown>
  cacheRetention?: KernelCacheRetention
  sessionId?: string
  metadata?: Record<string, unknown>
  serviceTier?: KernelServiceTier
  /** 单次请求的 payload 改写钩子，在网关级钩子之后执行。 */
  onPayload?: KernelPayloadHook
  /** 单次请求的响应观测钩子（纯观测，不影响流）。 */
  onResponse?: KernelResponseObserver
}

/** streamSimple 选项。 */
export interface KernelSimpleStreamOptions extends KernelStreamOptions {
  toolChoice?: 'auto' | 'none'
  reasoning?: KernelThinkingLevel
  thinkingBudgets?: KernelThinkingBudgets
  deferred?: boolean | { window?: '15m' | '1h' | '24h' }
}

/** 自定义 Provider 的兼容性覆盖配置（按协议合并，与 pi-ai compat 结构一致）。 */
export type KernelModelCompat =
  | AnthropicMessagesCompat
  | OpenAICompletionsCompat
  | OpenAIResponsesCompat
  | GoogleCompat

/** 鉴权解析覆盖项（与 pi-ai AuthResolutionOverrides 结构一致）。 */
export interface KernelAuthOverrides {
  apiKey?: string
  env?: Record<string, string>
  /** 要求 OAuth token 至少剩余的有效期毫秒数（默认 5 分钟）。 */
  minOAuthValidityMs?: number
  signal?: AbortSignal
}

/** 自定义 Provider 支持的协议（按协议懒加载 pi-ai/api/*）。 */
export type PiAiProtocolApi =
  | 'anthropic-messages'
  | 'openai-completions'
  | 'openai-responses'
  | 'google-generative-ai'
  | 'openai-codex-responses'

/** 网关内置接入的 OAuth 订阅 Provider。 */
export type OAuthSubscriptionProviderId = 'openai-codex' | 'github-copilot' | 'xai'

/** 自定义 API-Key Provider 的模型定义（未填字段继承 provider 级默认值）。 */
export interface ApiKeyProviderModelConfig {
  id: string
  name?: string
  api?: PiAiProtocolApi
  baseUrl?: string
  reasoning?: boolean
  input?: KernelModelInput[]
  contextWindow?: number
  maxTokens?: number
  cost?: KernelModelCost
  compat?: KernelModelCompat
  thinkingLevelMap?: KernelThinkingLevelMap
  headers?: Record<string, string>
  samplingParams?: Record<string, unknown>
}

/** 自定义 API-Key Provider 注册配置。 */
export interface ApiKeyProviderConfig {
  id: string
  name?: string
  /** 默认协议；模型级 api 可覆盖。 */
  api: PiAiProtocolApi
  baseUrl: string
  /** 配置的 API Key；省略时依赖登录后写入 CredentialStore 的密钥。 */
  apiKey?: string | (() => string | Promise<string>)
  headers?: Record<string, string>
  reasoning?: boolean
  input?: KernelModelInput[]
  contextWindow?: number
  maxTokens?: number
  cost?: KernelModelCost
  compat?: KernelModelCompat
  thinkingLevelMap?: KernelThinkingLevelMap
  models: ApiKeyProviderModelConfig[]
}

/** 创建 PiAiGateway 的选项。 */
export interface PiAiGatewayOptions {
  /** 注入的 CredentialStore；省略时使用网关自带的内存实现。 */
  credentials?: CredentialStore
  /** pi-ai 模型目录持久化 store（透传 createModels）。 */
  modelsStore?: ModelsStore
  /** 鉴权上下文（透传 createModels）。 */
  authContext?: AuthContext
  /** 客户端身份（透传 createModels）。 */
  identity?: ClientIdentity
}

/**
 * PiAiGateway：Proma 自研内核与 `@earendil-works/pi-ai` 的唯一桥接层。
 *
 * - 所有 pi-ai 运行时导入都收口在 gateway/ 目录内并动态加载；
 * - 所有请求强制 `maxRetries: 0`，重试策略由内核上层统一决定；
 * - 提供自定义 API-Key Provider 注册、三大 OAuth 订阅 Provider 懒加载、
 *   内置目录查询与流式/单次请求封装。
 */
export interface PiAiGateway {
  /** 当前使用的 CredentialStore（默认内存实现，可由上层注入持久化实现）。 */
  readonly credentials: CredentialStore

  /** 注册任意 pi-ai Provider（主要用于测试探针或扩展场景）。 */
  registerProvider(provider: Provider): void
  /** 注册自定义 API-Key Provider（按用到的协议懒加载 api 模块）。返回构造出的 Provider。 */
  registerApiKeyProvider(config: ApiKeyProviderConfig): Promise<Provider>

  /** 执行登录流程并把凭据写入 CredentialStore；OAuth 订阅 Provider 会先按需懒加载。 */
  login(
    providerId: string,
    type: AuthType,
    interaction: AuthInteraction,
    options?: LoginOptions,
  ): Promise<Credential>
  /** 删除已存储的凭据。 */
  logout(providerId: string, options?: AuthOperationOptions): Promise<void>
  /** 解析 Provider 或模型的请求鉴权（OAuth 过期时自动刷新并回写 store）。 */
  getAuth(
    providerOrModel: string | Model<Api>,
    overrides?: KernelAuthOverrides,
  ): Promise<AuthResult | undefined>

  /** 列出已注册 Provider 的模型；不传 providerId 时会按需加载三大 OAuth 订阅 Provider。 */
  getModels(providerId?: string): Promise<readonly Model<Api>[]>
  /** 按 providerId + modelId 查找已注册模型。 */
  getModel(providerId: string, modelId: string): Promise<Model<Api> | undefined>
  /** 列出鉴权已配置的可聊天模型；不传 providerId 时会按需加载三大 OAuth 订阅 Provider。 */
  getAvailable(
    providerId?: string,
    options?: AuthOperationOptions,
  ): Promise<readonly Model<Api>[]>

  /** 查询 pi-ai 内置目录中的全部 Provider 名称。 */
  getBuiltinProviders(): Promise<readonly BuiltinProvider[]>
  /** 查询 pi-ai 内置目录中某个 Provider 的模型列表。 */
  getBuiltinModels(provider: BuiltinProvider): Promise<readonly Model<Api>[]>

  /** 流式请求（按模型协议的原始 stream 选项语义）。 */
  stream(
    model: Model<Api>,
    context: KernelContext,
    options?: KernelStreamOptions,
  ): KernelEventStream
  /** 流式请求（简化选项：toolChoice/reasoning/thinkingBudgets/deferred）。 */
  streamSimple(
    model: Model<Api>,
    context: KernelContext,
    options?: KernelSimpleStreamOptions,
  ): KernelEventStream
  /** 单次请求，等待流终态并返回最终助手消息。 */
  complete(
    model: Model<Api>,
    context: KernelContext,
    options?: KernelStreamOptions,
  ): Promise<KernelAssistantMessage>

  /** 注册网关级 payload 改写钩子，返回取消注册函数。 */
  addPayloadHook(hook: KernelPayloadHook): () => void
  /** 注册网关级响应观测器，返回取消注册函数。 */
  addResponseObserver(observer: KernelResponseObserver): () => void

  /** 校验并强制转换工具调用参数（pi-ai validateToolArguments 封装）。 */
  validateToolArguments(
    tool: KernelToolSpec,
    toolCall: KernelToolCallBlock,
  ): Promise<unknown>
  /** 判断助手消息是否表示上下文溢出（pi-ai isContextOverflow 封装）。 */
  isContextOverflow(
    message: KernelAssistantMessage,
    contextWindow?: number,
  ): Promise<boolean>
}
