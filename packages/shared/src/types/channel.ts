/**
 * 渠道（Channel）相关类型定义
 *
 * 渠道是用户配置的 AI 供应商连接，包含 API Key、模型列表等信息。
 * API Key 使用 Electron safeStorage 加密后存储在本地配置文件中。
 */

/**
 * 支持的 AI 供应商类型
 */
export type ProviderType =
  | 'anthropic'
  | 'anthropic-compatible'
  | 'openai'
  | 'openai-responses'
  | 'deepseek'
  | 'google'
  | 'kimi-api'
  | 'kimi-coding'
  /** OpenCode Go 订阅渠道（默认 OpenAI 兼容端点，Pi 运行时按模型目录自动路由原生协议）。 */
  | 'opencode-go-openai'
  | 'zhipu'
  | 'zhipu-coding'
  | 'zhipu-coding-team'
  | 'minimax'
  | 'doubao-api'
  | 'qwen'
  | 'qwen-anthropic'
  | 'qwen-token-plan'
  /** 千问AI平台 API（按量计费，OpenAI 兼容协议）。 */
  | 'qianwen'
  /** 千问AI平台 API（按量计费，Anthropic 兼容协议）。 */
  | 'qianwen-anthropic'
  /** 千问AI平台 Token Plan（Anthropic 兼容协议）。 */
  | 'qianwen-token-plan'
  /** 千问AI平台 Token Plan（OpenAI 兼容协议）。 */
  | 'qianwen-token-plan-openai'
  | 'xiaomi'
  | 'xiaomi-token-plan'
  | 'openai-codex'
  | 'github-copilot'
  | 'xai'
  /**
   * OpenAI Chat Completions 的自定义请求地址。
   *
   * 该协议会原样请求 `baseUrl`；`openai` 则将其视为协议根地址并自动补
   * `/chat/completions`。这保留了接入自定义网关的能力。
   */
  | 'custom'

/**
 * 各供应商的默认 Base URL
 */
export const PROVIDER_DEFAULT_URLS: Record<ProviderType, string> = {
  anthropic: 'https://api.anthropic.com',
  'anthropic-compatible': '',
  openai: 'https://api.openai.com/v1',
  'openai-responses': 'https://api.openai.com/v1',
  deepseek: 'https://api.deepseek.com/anthropic',
  google: 'https://generativelanguage.googleapis.com',
  'kimi-api': 'https://api.moonshot.cn/anthropic',
  'kimi-coding': 'https://api.kimi.com/coding/v1',
  'opencode-go-openai': 'https://opencode.ai/inference/go/openai/v1',
  zhipu: 'https://open.bigmodel.cn/api/paas/v4',
  'zhipu-coding': 'https://open.bigmodel.cn/api/anthropic',
  'zhipu-coding-team': 'https://open.bigmodel.cn/api/anthropic',
  minimax: 'https://api.minimax.cn/anthropic',
  // 火山引擎 API 使用官方 OpenAI 兼容协议根地址。
  'doubao-api': 'https://ark.cn-beijing.volces.com/api/v3',
  qwen: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  'qwen-anthropic': 'https://dashscope.aliyuncs.com/apps/anthropic',
  // Token Plan Anthropic endpoint is provided as a complete messages URL.
  'qwen-token-plan': 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1/messages',
  // 千问AI平台（platform.qianwenai.com）：API 与 Token Plan 各自提供 OpenAI / Anthropic 两种协议端点。
  qianwen: 'https://maas.qianwenaiapi.com/compatible-mode/v1',
  'qianwen-anthropic': 'https://maas.qianwenaiapi.com/apps/anthropic',
  'qianwen-token-plan': 'https://token-plan.maas.qianwenaiapi.com/apps/anthropic',
  'qianwen-token-plan-openai': 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
  xiaomi: 'https://api.xiaomimimo.com/anthropic',
  'xiaomi-token-plan': 'https://token-plan-cn.xiaomimimo.com/anthropic',
  // 订阅登录渠道的 baseUrl 由 Pi SDK 内部管理，无需用户填写。
  'openai-codex': '',
  'github-copilot': '',
  xai: '',
  custom: '',
}

/**
 * 供应商显示名称
 */
export const PROVIDER_LABELS: Record<ProviderType, string> = {
  anthropic: 'Anthropic',
  'anthropic-compatible': 'Anthropic 兼容格式',
  openai: 'OpenAI',
  'openai-responses': 'OpenAI Responses 格式',
  deepseek: 'DeepSeek',
  google: 'Google',
  'kimi-api': 'Kimi API',
  'kimi-coding': 'Kimi Coding Plan',
  'opencode-go-openai': 'OpenCode Go',
  zhipu: '智谱 AI',
  'zhipu-coding': '智谱 Coding Plan',
  'zhipu-coding-team': '智谱 Coding Plan 团队版',
  minimax: 'MiniMax (API & M Plan)',
  'doubao-api': '火山引擎 API',
  qwen: '通义千问',
  'qwen-anthropic': '通义千问 (Anthropic 协议·旧版)',
  'qwen-token-plan': '通义千问 Token Plan',
  qianwen: '千问AI平台 API (OpenAI 兼容)',
  'qianwen-anthropic': '千问AI平台 API (Anthropic)',
  'qianwen-token-plan': '千问AI平台 Token Plan (Anthropic)',
  'qianwen-token-plan-openai': '千问AI平台 Token Plan (OpenAI 兼容)',
  xiaomi: '小米 MiMo (API)',
  'xiaomi-token-plan': '小米 MiMo Token Plan',
  'openai-codex': 'ChatGPT 订阅 (Codex)',
  'github-copilot': 'GitHub Copilot 订阅',
  xai: 'xAI 订阅 (Grok)',
  custom: 'OpenAI Chat Completions（自定义地址）',
}

/**
 * 支持 Claude Agent Core 的供应商类型
 *
 * Claude Agent SDK 通过 Anthropic 兼容协议调用 `/v1/messages` 端点，
 * 因此所有 Anthropic 协议兼容的供应商都可以用于 Agent。
 */


export interface ZhipuTeamCredentials {
  apiKey: string
  organization?: string
  project?: string
}

function normalizeZhipuCredentialKey(key: string): string {
  return key.trim().toLowerCase().replace(/[_-]/g, '')
}

export function parseZhipuTeamCredentials(secret: string): ZhipuTeamCredentials | null {
  const trimmed = secret.trim()
  if (!trimmed) return null

  const pick = (record: Record<string, unknown>): ZhipuTeamCredentials | null => {
    const normalized = new Map<string, string>()
    for (const [key, value] of Object.entries(record)) {
      if (typeof value === 'string' && value.trim()) {
        normalized.set(normalizeZhipuCredentialKey(key), value.trim())
      }
    }
    const apiKey = normalized.get('apikey')
      ?? normalized.get('apitoken')
      ?? normalized.get('token')
      ?? normalized.get('authorization')
      ?? normalized.get('auth')
      ?? normalized.get('bearer')
    const organization = normalized.get('bigmodelorganization') ?? normalized.get('organization') ?? normalized.get('org')
    const project = normalized.get('bigmodelproject') ?? normalized.get('project')
    if (!apiKey) return null
    return { apiKey, organization, project }
  }

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return pick(parsed as Record<string, unknown>)
      }
    } catch {
      return null
    }
  }

  const entries: Record<string, string> = {}
  for (const part of trimmed.split(/[;\n]+/)) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    entries[part.slice(0, index).trim()] = part.slice(index + 1).trim()
  }
  return pick(entries)
}

export function extractZhipuCodingTeamApiToken(secret: string): string {
  const credentials = parseZhipuTeamCredentials(secret)
  if (credentials) return credentials.apiKey
  const trimmed = secret.trim()
  return trimmed || secret
}

/**
 * ChatGPT (OpenAI Codex) OAuth 凭据。
 *
 * 复用 Channel.apiKey 字段承载：序列化为 JSON 后经 safeStorage 加密存储，
 * 与 zhipu-coding-team 的结构化 secret 同一套「凭据塞进 apiKey 字段」模式，
 * 避免为 OAuth 单独扩展存储 schema。字段命名对齐 Pi SDK 的 OAuthCredentials
 * （access/refresh/expires），expires 为 Unix 毫秒时间戳。
 */
export interface CodexOAuthCredentials {
  /** access token（作为 bearer token 传给 Pi SDK provider） */
  access: string
  /** refresh token（过期时用于换取新 token） */
  refresh: string
  /** access token 过期时间戳（Unix 毫秒） */
  expires: number
  /** 可选：从 id_token 解析出的账号标识，用于展示登录身份 */
  accountId?: string
}

/** 将 OAuth 凭据序列化为存入 apiKey 字段的 JSON 字符串。 */
export function serializeCodexCredentials(credentials: CodexOAuthCredentials): string {
  return JSON.stringify(credentials)
}

/** 从 apiKey 字段解析 OAuth 凭据；非合法 JSON 或缺少必需字段时返回 null。 */
export function parseCodexCredentials(secret: string): CodexOAuthCredentials | null {
  const trimmed = secret.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as Partial<CodexOAuthCredentials>
    if (typeof parsed.access === 'string' && parsed.access
      && typeof parsed.refresh === 'string' && parsed.refresh
      && typeof parsed.expires === 'number') {
      return {
        access: parsed.access,
        refresh: parsed.refresh,
        expires: parsed.expires,
        ...(typeof parsed.accountId === 'string' && parsed.accountId ? { accountId: parsed.accountId } : {}),
      }
    }
  } catch {
    return null
  }
  return null
}

/**
 * 判断 OAuth 凭据是否已过期或即将过期。
 *
 * 默认预留 60s 时钟偏移余量，确保 access token 在真正过期前就触发刷新，
 * 避免边界请求打出去才发现过期。
 */
export function isCodexCredentialExpired(credentials: CodexOAuthCredentials, skewMs = 60_000): boolean {
  return Date.now() >= credentials.expires - skewMs
}

/** GitHub Copilot 订阅 OAuth 凭据。 */
export interface GithubCopilotOAuthCredentials {
  /** Copilot API access token。 */
  access: string
  /** GitHub device-code OAuth token，用于续签 Copilot token。 */
  refresh: string
  /** Copilot access token 过期时间（Unix 毫秒）。 */
  expires: number
  /** GitHub Enterprise Server 域名；未填写时使用 github.com。 */
  enterpriseUrl?: string
  /** 当前订阅和组织策略实际允许使用的模型 ID。 */
  availableModelIds: string[]
}

/** 仅持久化 GitHub Copilot OAuth 的业务字段，隔离 Pi runtime 的临时字段（如 type）。 */
export function serializeGithubCopilotCredentials(credentials: GithubCopilotOAuthCredentials): string {
  return JSON.stringify({
    access: credentials.access,
    refresh: credentials.refresh,
    expires: credentials.expires,
    ...(credentials.enterpriseUrl ? { enterpriseUrl: credentials.enterpriseUrl } : {}),
    availableModelIds: [...new Set(credentials.availableModelIds)],
  })
}

export function parseGithubCopilotCredentials(secret: string): GithubCopilotOAuthCredentials | null {
  const trimmed = secret.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as Partial<GithubCopilotOAuthCredentials>
    if (typeof parsed.access !== 'string' || !parsed.access
      || typeof parsed.refresh !== 'string' || !parsed.refresh
      || typeof parsed.expires !== 'number'
      || !Array.isArray(parsed.availableModelIds)
      || !parsed.availableModelIds.every((id) => typeof id === 'string')) {
      return null
    }
    return {
      access: parsed.access,
      refresh: parsed.refresh,
      expires: parsed.expires,
      availableModelIds: [...new Set(parsed.availableModelIds)],
      ...(typeof parsed.enterpriseUrl === 'string' && parsed.enterpriseUrl ? { enterpriseUrl: parsed.enterpriseUrl } : {}),
    }
  } catch {
    return null
  }
}

export function isGithubCopilotCredentialExpired(credentials: GithubCopilotOAuthCredentials, skewMs = 60_000): boolean {
  return Date.now() >= credentials.expires - skewMs
}

/**
 * xAI（Grok/X 订阅）OAuth 凭据。
 *
 * 与 Codex 一样序列化后放入 Channel.apiKey，并由 Electron safeStorage 加密。
 * Pi 的内置 xAI provider 使用 access / refresh / expires 来自动续期。
 */
export interface XaiOAuthCredentials {
  access: string
  refresh: string
  expires: number
}

export function serializeXaiCredentials(credentials: XaiOAuthCredentials): string {
  return JSON.stringify(credentials)
}

export function parseXaiCredentials(secret: string): XaiOAuthCredentials | null {
  const trimmed = secret.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as Partial<XaiOAuthCredentials>
    if (typeof parsed.access === 'string' && parsed.access
      && typeof parsed.refresh === 'string' && parsed.refresh
      && typeof parsed.expires === 'number') {
      return { access: parsed.access, refresh: parsed.refresh, expires: parsed.expires }
    }
  } catch {
    return null
  }
  return null
}

export function isXaiCredentialExpired(credentials: XaiOAuthCredentials, skewMs = 60_000): boolean {
  return Date.now() >= credentials.expires - skewMs
}

/**
 * 千问 Token Plan 额度查询凭据。
 *
 * 与 Codex / Copilot / xAI 不同，这份凭据**不用于推理**：推理始终使用
 * Channel.apiKey 中的 `sk-sp` Key。本凭据只用于主进程查询个人版/团队版订阅额度，
 * 单独存储在 Channel.planQuotaCredential（同样经 safeStorage 加密）。
 *
 * 官方 CLI v1.12.0 只持久化 access token 与过期时间，没有可复用的 refresh 流程，
 * 因此这里也不保存 refresh；过期后由用户重新登录。
 */
export interface QianwenPlanQuotaCredentials {
  /** 千问账号 access token。 */
  access: string
  /** access token 到期时间，Unix 毫秒。 */
  expires: number
  /** 可选：上游返回的账号标识，仅用于展示。 */
  accountId?: string
}

/** 将额度凭据序列化为可加密存储的 JSON 字符串；只保留已知字段。 */
export function serializeQianwenPlanQuotaCredentials(credentials: QianwenPlanQuotaCredentials): string {
  return JSON.stringify({
    access: credentials.access,
    expires: credentials.expires,
    ...(credentials.accountId ? { accountId: credentials.accountId } : {}),
  })
}

/**
 * 从加密字段解析额度凭据。
 *
 * 严格要求非空 access 和有限正数 expires：临时的 0/负数/NaN 都是损坏数据，
 * 应提示用户重新登录，而不是被当成「已过期但可用」继续请求上游。
 */
export function parseQianwenPlanQuotaCredentials(secret: string): QianwenPlanQuotaCredentials | null {
  const trimmed = secret.trim()
  if (!trimmed) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed) as unknown
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  const access = typeof record.access === 'string' ? record.access.trim() : ''
  const expires = record.expires
  if (!access) return null
  if (typeof expires !== 'number' || !Number.isFinite(expires) || expires <= 0) return null
  return {
    access,
    expires,
    ...(typeof record.accountId === 'string' && record.accountId ? { accountId: record.accountId } : {}),
  }
}

/** 判断 provider 是否属于千问 Token Plan（Anthropic / OpenAI 兼容两种协议）。 */
export function isQianwenTokenPlanProvider(provider: ProviderType): boolean {
  return provider === 'qianwen-token-plan' || provider === 'qianwen-token-plan-openai'
}

/**
 * 判断额度凭据是否已过期或即将过期。
 *
 * 默认预留 60s 时钟偏移余量，避免边界请求打出去才发现过期；与 Codex 凭据同一套语义。
 */
export function isQianwenPlanQuotaCredentialExpired(
  credentials: QianwenPlanQuotaCredentials,
  skewMs = 60_000,
): boolean {
  return Date.now() >= credentials.expires - skewMs
}

/**
 * 模型类型分类：对话文本/多模态、图像生成、视频生成、音频处理。
 */
export type ModelCategory = 'chat' | 'image' | 'video' | 'audio'

/**
 * 模型支持的输入或输出模态。
 */
export type ModelModality = 'text' | 'image' | 'video' | 'audio'

/**
 * 模型能力手动覆盖。
 *
 * 模型未被内置目录收录、也无法按名称可靠推断时，运行时会回落保守默认值；
 * 用户可在模型设置中按供应商文档手动修正。未设置的字段继续跟随自动检测。
 */
export interface ModelCapabilityOverrides {
  /** 模型类型（对话 / 图像 / 视频 / 音频） */
  category?: ModelCategory
  /** 上下文窗口（token 数） */
  contextWindow?: number
  /** 最大输出（token 数） */
  maxOutputTokens?: number
  /** 图片输入能力（与 inputModalities 中的 image 保持兼容） */
  imageInput?: boolean
  /** 输入模态列表 */
  inputModalities?: ModelModality[]
  /** 输出模态列表 */
  outputModalities?: ModelModality[]
  /** 推理（思考）能力 */
  reasoning?: boolean
}

/**
 * 渠道中的模型配置
 */
export interface ChannelModel {
  /** 模型唯一标识（如 claude-sonnet-4-5-20250929） */
  id: string
  /** 模型显示名称 */
  name: string
  /** 是否启用 */
  enabled: boolean
  /** 来源标记：手动添加的模型在拉取供应商列表时保留，不会被覆盖清除 */
  source?: 'manual' | 'fetched'
  /** 手动能力覆盖；缺省表示完全跟随自动检测 */
  capabilities?: ModelCapabilityOverrides
}

/**
 * 渠道配置
 *
 * 存储在 ~/.proma/channels.json 中，apiKey 字段为加密后的 base64 字符串
 */
export interface Channel {
  /** 渠道唯一标识 */
  id: string
  /** 渠道名称（用户自定义） */
  name: string
  /** AI 供应商类型 */
  provider: ProviderType
  /** API Base URL */
  baseUrl: string
  /** 加密后的 API Key（base64 编码） */
  apiKey: string
  /** 可用模型列表 */
  models: ChannelModel[]
  /** 是否启用 */
  enabled: boolean
  /** 创建时间戳 */
  createdAt: number
  /** 更新时间戳 */
  updatedAt: number
  /**
   * 加密后的额度查询凭据（QianwenPlanQuotaCredentials JSON 的 safeStorage 密文）。
   *
   * 只用于千问 Token Plan 的订阅额度查询，不参与推理；缺省表示未登录。
   */
  planQuotaCredential?: string
  /**
   * 凭据过期时自动续期（仅千问 Token Plan 渠道有效，默认关闭）。
   *
   * 上游无 refresh 契约，续期 = 重跑 device-code 授权；开启后额度查询发现
   * 凭据过期/失效会自动打开应用内授权窗口，浏览器保留登录态时无感完成。
   */
  planQuotaAutoRenew?: boolean
}

/**
 * 创建渠道时的输入数据（apiKey 为明文）
 */
export interface ChannelCreateInput {
  name: string
  provider: ProviderType
  baseUrl: string
  /** 明文 API Key，主进程会加密后存储 */
  apiKey: string
  models: ChannelModel[]
  enabled: boolean
}

/**
 * 更新渠道时的输入数据（所有字段可选）
 */
export interface ChannelUpdateInput {
  name?: string
  provider?: ProviderType
  baseUrl?: string
  /** 明文 API Key，为空字符串表示不更新 */
  apiKey?: string
  models?: ChannelModel[]
  enabled?: boolean
  /**
   * 明文额度查询凭据，仅千问 Token Plan 渠道有效。
   *
   * undefined 保留已保存的登录；null 清除登录；字符串表示覆盖为新的登录。
   */
  planQuotaCredential?: string | null
  /** 凭据过期时自动续期；仅千问 Token Plan 渠道有效，undefined 保留已保存设置。 */
  planQuotaAutoRenew?: boolean
}

/**
 * 渠道配置文件格式
 */
export interface ChannelsConfig {
  /** 配置版本号 */
  version: number
  /** 已应用的一次性预设模型更新 ID，避免重复补回用户已删除的候选模型 */
  appliedPresetModelUpdates?: string[]
  /** 渠道列表 */
  channels: Channel[]
}

/**
 * 连接测试失败的归一化分类
 *
 * 以 HTTP 状态码为主轴判定；UI 可据此渲染不同提示 / 图标，
 * 而无需解析 message 字符串。
 */
export type ChannelTestErrorType =
  | 'auth'
  | 'permission'
  | 'not_found'
  | 'rate_limit'
  | 'quota'
  | 'bad_request'
  | 'server'
  | 'network'
  | 'timeout'
  | 'unknown'

/**
 * 连接测试结果
 */
export interface ChannelTestResult {
  /** 是否成功 */
  success: boolean
  /** 结果消息（含分类提示与脱敏后的供应商摘要） */
  message: string
  /** 归一化错误分类，成功时为空 */
  errorType?: ChannelTestErrorType
  /** HTTP 状态码，网络 / 超时等无响应异常时为空 */
  statusCode?: number
  /** 供应商原始错误摘要，已脱敏并截断 */
  detail?: string
}

/**
 * 拉取模型的输入参数（无需已保存的渠道，直接传入凭证）
 */
export interface FetchModelsInput {
  provider: ProviderType
  baseUrl: string
  /** 明文 API Key */
  apiKey: string
}

/**
 * 直接测试渠道连接的输入参数（无需已保存的渠道，直接传入凭证）
 */
export interface ChannelDirectTestInput {
  provider: ProviderType
  baseUrl: string
  /** 明文 API Key */
  apiKey: string
  /** 用于 messages 端点测试的模型 ID；不需要模型的供应商可忽略 */
  modelId?: string
}

/**
 * 模型能力自动检测摘要。
 *
 * 供模型设置界面展示自动检测默认值与识别状态；手动覆盖不在此返回，
 * 由渠道配置中的 ChannelModel.capabilities 单独保存。
 */
/** 批量解析模型能力自动检测摘要的请求。 */
export interface ResolveModelCapabilitiesBatchInput {
  provider: ProviderType
  modelIds: string[]
}

/** 批量解析模型能力自动检测摘要的结果；解析失败的模型不出现在 summaries 中。 */
export interface ResolveModelCapabilitiesBatchResult {
  summaries: Record<string, ModelCapabilitySummary>
}

export interface ModelCapabilitySummary {
  /** 自动检测的模型类型 */
  category: ModelCategory
  /** 自动检测（含回落默认）的上下文窗口 */
  contextWindow: number
  /** 自动检测（含回落默认）的最大输出 */
  maxOutputTokens: number
  /** 图片输入；undefined 表示无法确认 */
  imageInput: boolean | undefined
  /** 自动检测的输入模态；undefined 表示无法确认 */
  inputModalities?: ModelModality[]
  /** 自动检测的输出模态；undefined 表示无法确认 */
  outputModalities?: ModelModality[]
  /** 推理（思考）能力；undefined 表示无法确认 */
  reasoning: boolean | undefined
  /** 是否识别成功（命中内置目录或家族推断规则）；false 表示使用回落默认值，建议手动核对 */
  detected: boolean
  /** 识别来源：内置模型目录 / 规则自动推断 / 保守回落 */
  detectionSource?: 'catalog' | 'inferred' | 'fallback'
}

/**
 * 拉取模型的结果
 */
export interface FetchModelsResult {
  /** 是否成功 */
  success: boolean
  /** 结果消息 */
  message: string
  /** 获取到的模型列表 */
  models: ChannelModel[]
}

/**
 * 订阅 Plan 的窗口型额度。
 *
 * 用于展示类似「每 5 小时」和「每周」这类限频窗口的剩余比例。
 */
export interface ChannelPlanQuotaWindow {
  /** 窗口类型标识 */
  type: '5h' | 'weekly' | 'custom'
  /** 展示标签 */
  label: string
  /** 剩余额度百分比，0-100 */
  remainingPercent: number
  /** 已使用百分比，0-100 */
  usedPercent: number
  /** 覆盖展示值。用于余额等无法自然转成百分比的额度。 */
  remainingLabel?: string
  /** 是否展示进度条。默认展示。 */
  showProgress?: boolean
  /** 重置时间戳（毫秒） */
  resetAt?: number
}

/**
 * 渠道订阅 Plan 额度查询结果。
 */
export interface ChannelPlanQuotaResult {
  /** 当前渠道是否支持订阅额度查询 */
  supported: boolean
  /** 渠道供应商类型 */
  provider: ProviderType
  /** Plan 展示名称 */
  planName?: string
  /** 查询到的窗口额度列表 */
  windows: ChannelPlanQuotaWindow[]
  /** 查询时间戳（毫秒） */
  updatedAt: number
  /** 不支持或查询失败时的用户可读原因 */
  message?: string
  /**
   * 失败原因是凭据缺失/无效/过期/失效，重新登录即可恢复。
   * 驱动额度徽标的「续期」入口与自动续期门控；其他失败（网络/限流）不置位。
   */
  requiresLogin?: boolean
}

/**
 * 渠道相关 IPC 通道常量
 */
export const CHANNEL_IPC_CHANNELS = {
  /** 获取所有渠道列表 */
  LIST: 'channel:list',
  /** 创建渠道 */
  CREATE: 'channel:create',
  /** 更新渠道 */
  UPDATE: 'channel:update',
  /** 删除渠道 */
  DELETE: 'channel:delete',
  /** 解密获取明文 API Key */
  DECRYPT_KEY: 'channel:decrypt-key',
  /** 从供应商拉取可用模型列表 */
  FETCH_MODELS: 'channel:fetch-models',
  /** 解析模型能力自动检测摘要（供设置界面展示默认值与识别状态） */
  RESOLVE_MODEL_CAPABILITIES: 'channel:resolve-model-capabilities',
  /** 批量解析模型能力自动检测摘要（单次 IPC，去重后逐项返回） */
  RESOLVE_MODEL_CAPABILITIES_BATCH: 'channel:resolve-model-capabilities-batch',
  /** 直接测试连接（无需已保存渠道，传入明文凭证） */
  TEST_DIRECT: 'channel:test-direct',
  /** 查询订阅 Plan 额度 */
  GET_PLAN_QUOTA: 'channel:get-plan-quota',
  /**
   * 渠道数据在后台被主进程改写（目前只有千问额度凭据自动续期），
   * 主进程推送给所有窗口，参数为目标渠道 ID，渲染层据此重拉渠道列表。
   */
  CHANGED: 'channel:changed',
  /** 发起 ChatGPT (Codex) OAuth 登录，返回加密凭据与账号信息 */
  CODEX_OAUTH_LOGIN: 'channel:codex-oauth-login',
  /** 取消进行中的 ChatGPT OAuth 登录流程 */
  CODEX_OAUTH_CANCEL: 'channel:codex-oauth-cancel',
  /** Codex device-code 已就绪（主进程推送给发起登录的渲染窗口） */
  CODEX_OAUTH_DEVICE_CODE: 'channel:codex-oauth-device-code',
  /** 发起 GitHub Copilot OAuth device-code 登录 */
  GITHUB_COPILOT_OAUTH_LOGIN: 'channel:github-copilot-oauth-login',
  /** 取消进行中的 GitHub Copilot OAuth 登录 */
  GITHUB_COPILOT_OAUTH_CANCEL: 'channel:github-copilot-oauth-cancel',
  /** GitHub Copilot device-code 已就绪 */
  GITHUB_COPILOT_OAUTH_DEVICE_CODE: 'channel:github-copilot-oauth-device-code',
  /** 发起 xAI（Grok/X 订阅）OAuth 登录 */
  XAI_OAUTH_LOGIN: 'channel:xai-oauth-login',
  /** 取消进行中的 xAI OAuth 登录流程 */
  XAI_OAUTH_CANCEL: 'channel:xai-oauth-cancel',
  /** xAI device-code 已就绪（主进程推送给发起登录的渲染窗口） */
  XAI_OAUTH_DEVICE_CODE: 'channel:xai-oauth-device-code',
  /** 发起千问账号登录（device-code + PKCE），用于查询 Token Plan 订阅额度 */
  QIANWEN_OAUTH_LOGIN: 'channel:qianwen-oauth-login',
  /** 取消进行中的千问账号登录 */
  QIANWEN_OAUTH_CANCEL: 'channel:qianwen-oauth-cancel',
  /** 千问授权链接已就绪（主进程推送给发起登录的渲染窗口） */
  QIANWEN_OAUTH_DEVICE_CODE: 'channel:qianwen-oauth-device-code',
} as const

/**
 * ChatGPT (Codex) OAuth 登录结果。
 *
 * 登录在主进程执行（Pi SDK 的 codex 流程用 Node crypto + 本地回调服务），
 * 成功后返回已加密的凭据 JSON（可直接作为 Channel.apiKey 存储）与展示信息。
 */
export type CodexOAuthLoginMethod = 'browser' | 'device_code'

/** Pi Codex device-code 登录流程的用户可见信息。 */
export interface CodexOAuthDeviceCode {
  userCode: string
  verificationUri: string
  /** 可扫码交给另一台可联网设备完成授权。 */
  qrCodeData?: string
}

export interface CodexOAuthLoginResult {
  /** 是否登录成功 */
  success: boolean
  /**
   * 序列化后的凭据 JSON（明文）。与现有 apiKey 明文回传模式一致：
   * 渲染层拿到后作为 Channel.apiKey 传给 create/update，由 channel-manager 加密存储。
   */
  credentials?: string
  /** 登录账号标识，用于 UI 展示 */
  accountId?: string
  /** 失败或取消时的用户可读原因 */
  message?: string
}

/** GitHub Copilot OAuth 登录结果。 */
export interface GithubCopilotOAuthLoginResult {
  success: boolean
  /** 序列化后的 OAuth 凭据；由 channel-manager 加密写入 Channel.apiKey。 */
  credentials?: string
  message?: string
}

/** Pi GitHub Copilot device-code 登录流程的用户可见信息。 */
export interface GithubCopilotOAuthDeviceCode {
  userCode: string
  verificationUri: string
  qrCodeData?: string
}

/** xAI（Grok/X 订阅）OAuth 登录结果。 */
export interface XaiOAuthLoginResult {
  success: boolean
  /** 序列化后的 OAuth 凭据 JSON；由 channel-manager 加密写入 Channel.apiKey。 */
  credentials?: string
  /** 失败或取消时的用户可读原因 */
  message?: string
}

/** Pi xAI device-code 登录流程的用户可见信息。 */
export interface XaiOAuthDeviceCode {
  userCode: string
  verificationUri: string
  /** 可扫码交给另一台可联网设备完成授权。 */
  qrCodeData?: string
}

/**
 * 千问账号登录的设备授权信息。
 *
 * 千问的 device-code 流程直接把用户码编码进授权链接，因此不单独回传 userCode，
 * 只提供需要用户打开的地址与可选二维码。
 */
export interface QianwenOAuthDeviceCode {
  verificationUri: string
  /** 可扫码交给另一台可联网设备完成授权。 */
  qrCodeData?: string
}

/** 千问账号登录结果；只用于额度查询，不写入 Channel.apiKey。 */
export interface QianwenOAuthLoginResult {
  /** 是否登录成功 */
  success: boolean
  /** 序列化后的额度凭据 JSON（明文）；由 channel-manager 加密写入 Channel.planQuotaCredential。 */
  credentials?: string
  /** 登录账号标识，用于 UI 展示 */
  accountId?: string
  /** 失败或取消时的用户可读原因 */
  message?: string
}

// ===== 模型选项 =====

/**
 * 模型选项（扁平化的渠道 + 模型组合）
 *
 * 用于渲染进程的模型选择器下拉列表与 Agent 输入栏模型切换。
 */
export interface ModelOption {
  /** 渠道 ID */
  channelId: string
  /** 渠道名称 */
  channelName: string
  /** 模型 ID */
  modelId: string
  /** 模型显示名称 */
  modelName: string
  /** AI 供应商类型 */
  provider: ProviderType
}
