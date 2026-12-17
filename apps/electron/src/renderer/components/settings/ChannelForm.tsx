/**
 * ChannelForm - 模型配置编辑表单
 *
 * 支持创建和编辑模型配置，包含：
 * - 基本信息（名称、供应商、Base URL、API Key）
 * - 模型列表：已启用模型置顶 + 可用模型搜索
 * - 连接测试
 *
 * 编辑模式下修改即时保存（auto-save），创建模式仍需手动提交。
 */

import * as React from 'react'
import {
  ArrowLeft,
  AudioLines,
  Brain,
  Eye,
  EyeOff,
  Image as ImageIcon,
  MessageSquare,
  Plus,
  X,
  Loader2,
  CheckCircle2,
  XCircle,
  Zap,
  Download,
  Search,
  SlidersHorizontal,
  Video,
  type LucideIcon,
} from 'lucide-react'
import { toast } from 'sonner'
import { useSetAtom } from 'jotai'
import { channelFormDirtyAtom } from '@/atoms/settings-tab'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import {
  PROVIDER_DEFAULT_URLS,
  PROVIDER_LABELS,
  formatCompactTokenCount,
  hasModelCapabilityOverrides,
  inferModelCategory,
  parseZhipuTeamCredentials,
  parseCodexCredentials,
  parseGithubCopilotCredentials,
  parseXaiCredentials,
  isQianwenTokenPlanProvider,
} from '@proma/shared'
import type {
  Channel,
  ChannelCreateInput,
  ChannelModel,
  ChannelTestResult,
  CodexOAuthDeviceCode,
  GithubCopilotOAuthDeviceCode,
  FetchModelsResult,
  ModelCapabilityOverrides,
  ModelCapabilitySummary,
  ModelCategory,
  ModelModality,
  ProviderType,
  QianwenOAuthDeviceCode,
  XaiOAuthDeviceCode,
} from '@proma/shared'
import {
  normalizeBaseUrl,
  resolveAnthropicMessagesUrl,
  resolveOpenAIChatCompletionsUrl,
  resolveOpenAIResponsesUrl,
} from '@proma/core'
import { getProviderLogo } from '@/lib/model-logo'
import { ScrollArea } from '@/components/ui/scroll-area'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import {
  SettingsSection,
  SettingsCard,
  SettingsInput,
  SettingsSelect,
  SettingsToggle,
} from './primitives'
import { ModelCapabilitiesDialog } from './ModelCapabilitiesDialog'

interface ChannelFormProps {
  /** 编辑模式下传入已有渠道，创建模式传 null */
  channel: Channel | null
  onSaved: (channel?: Channel) => void
  onCancel: () => void
}

/** 所有可选供应商（'qwen-anthropic' 仅为兼容存量 Anthropic 渠道保留，不再出现在新建下拉） */
const PROVIDER_OPTIONS: ProviderType[] = ['anthropic', 'anthropic-compatible', 'openai', 'openai-responses', 'openai-codex', 'github-copilot', 'xai', 'deepseek', 'google', 'kimi-api', 'kimi-coding', 'opencode-go-openai', 'zhipu', 'zhipu-coding', 'zhipu-coding-team', 'doubao-api', 'minimax', 'qwen', 'qwen-token-plan', 'qianwen', 'qianwen-token-plan', 'xiaomi', 'xiaomi-token-plan', 'custom']

/**
 * 千问AI平台渠道家族：下拉框合并为「API」与「Token Plan」两项，
 * 协议（OpenAI 兼容 / Anthropic）由独立选择器切换，内部映射到四个 provider 类型。
 * 默认协议：API → OpenAI 兼容（平台主 API 形态）；Token Plan → Anthropic（官方 Agent 接入形态）。
 */
type QianwenFamily = 'qianwen' | 'qianwen-token-plan'
type QianwenProtocol = 'openai' | 'anthropic'

const QIANWEN_FAMILY_LABELS: Record<QianwenFamily, string> = {
  qianwen: '千问AI平台 API',
  'qianwen-token-plan': '千问AI平台 Token Plan',
}

const QIANWEN_FAMILY_PROVIDERS: Record<QianwenFamily, Record<QianwenProtocol, ProviderType>> = {
  qianwen: { openai: 'qianwen', anthropic: 'qianwen-anthropic' },
  'qianwen-token-plan': { openai: 'qianwen-token-plan-openai', anthropic: 'qianwen-token-plan' },
}

function getQianwenFamily(provider: ProviderType): QianwenFamily | undefined {
  if (provider === 'qianwen' || provider === 'qianwen-anthropic') return 'qianwen'
  if (provider === 'qianwen-token-plan' || provider === 'qianwen-token-plan-openai') return 'qianwen-token-plan'
  return undefined
}

function getQianwenProtocol(provider: ProviderType): QianwenProtocol | undefined {
  const family = getQianwenFamily(provider)
  if (!family) return undefined
  return QIANWEN_FAMILY_PROVIDERS[family].anthropic === provider ? 'anthropic' : 'openai'
}

/** 需要用 messages 端点测试的供应商预设模型 */
const PROVIDER_TEST_MODEL_PRESETS: Partial<Record<ProviderType, string[]>> = {
  deepseek: ['deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-flash', 'deepseek-v4-flash-vision-exp'],
  'kimi-api': ['kimi-k3', 'kimi-k2.6'],
  xiaomi: ['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed'],
  'xiaomi-token-plan': ['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed'],
  'qwen-token-plan': ['qwen3.8-max-preview', 'qwen3.7-max', 'qwen3.7-flash', 'qwen3.6-flash'],
  'qianwen-anthropic': ['qwen3.8-max', 'qwen3.8-flash', 'qwen3.7-max', 'qwen3.7-plus', 'qwen3.6-flash'],
  'qianwen-token-plan': ['auto', 'qwen4-max', 'qwen3.8-max', 'qwen3.8-flash', 'qwen3.6-flash'],
}

/** 供应商选项（用于 SettingsSelect）；千问AI平台家族用合并后的家族名称展示 */
const PROVIDER_SELECT_OPTIONS = PROVIDER_OPTIONS.map((p) => {
  const family = getQianwenFamily(p)
  return {
    value: p,
    label: family ? QIANWEN_FAMILY_LABELS[family] : PROVIDER_LABELS[p],
    icon: getProviderLogo(p),
  }
})

/** 替换模型列表时，保留同 ID 模型已配置的手动能力覆盖。 */
function withPreservedCapabilities(next: ChannelModel[], prev: ChannelModel[]): ChannelModel[] {
  const prevById = new Map(prev.map((m) => [m.id, m]))
  return next.map((m) => {
    const old = prevById.get(m.id)
    return old?.capabilities ? { ...m, capabilities: old.capabilities } : m
  })
}

function resolveDirectTestModelId(provider: ProviderType, models: ChannelModel[]): string | undefined {
  if (!PROVIDER_TEST_MODEL_PRESETS[provider]) return undefined
  const configuredModelId = models.find((model) => model.enabled)?.id ?? models[0]?.id
  if (configuredModelId) return configuredModelId
  return PROVIDER_TEST_MODEL_PRESETS[provider]?.[0]
}

/** 走 Anthropic 协议的供应商集合（共用 /v1/messages 端点） */
const ANTHROPIC_PROTOCOL_PROVIDERS: ReadonlySet<ProviderType> = new Set<ProviderType>([
  'anthropic',
  'anthropic-compatible',
  'deepseek',
  'kimi-api',
  'kimi-coding',
  'zhipu-coding',
  'zhipu-coding-team',
  'minimax',
  'xiaomi',
  'xiaomi-token-plan',
  'qwen-anthropic',
  'qwen-token-plan',
  'qianwen-anthropic',
  'qianwen-token-plan',
])

/**
 * 生成 API 端点预览 URL
 *
 * 与运行时 channel-manager / ProviderAdapter 的端点解析逻辑保持一致。
 */
function buildPreviewUrl(baseUrl: string, provider: ProviderType): string {
  if (ANTHROPIC_PROTOCOL_PROVIDERS.has(provider)) {
    return resolveAnthropicMessagesUrl(baseUrl, provider)
  }
  if (provider === 'google') {
    return `${baseUrl.trim().replace(/\/+$/, '')}/v1beta/models/{model}:generateContent`
  }
  if (provider === 'openai-responses') {
    return resolveOpenAIResponsesUrl(baseUrl, provider)
  }
  return resolveOpenAIChatCompletionsUrl(baseUrl, provider)
}

function isThirdPartyBaseUrl(provider: ProviderType, baseUrl: string): boolean {
  const normalizedBaseUrl = normalizeBaseUrl(baseUrl)
  return Boolean(normalizedBaseUrl) && normalizedBaseUrl !== normalizeBaseUrl(PROVIDER_DEFAULT_URLS[provider])
}

function getUrlInputLabel(provider: ProviderType): string {
  return provider === 'custom' || provider === 'anthropic-compatible' ? '请求地址' : 'Base URL'
}

function getUrlInputPlaceholder(provider: ProviderType): string {
  if (provider === 'custom') return 'https://api.example.com/v2（按原样请求）'
  if (provider === 'openai-responses') return 'https://api.example.com/v1/responses'
  if (provider === 'anthropic-compatible') return 'https://api.example.com/v1/messages'
  return 'https://api.example.com'
}

function getApiKeyPlaceholder(provider: ProviderType, isEdit: boolean): string {
  if (isEdit) return '留空则不更新'
  if (provider === 'zhipu-coding-team') {
    return '输入 API Token'
  }
  if (provider === 'opencode-go-openai') {
    return '输入 OpenCode API Key（oc_sk_...）'
  }
  return '输入 API Key'
}

interface ZhipuTeamSecretForm {
  apiKey: string
  organization: string
  project: string
}

const EMPTY_ZHIPU_TEAM_SECRET: ZhipuTeamSecretForm = {
  apiKey: '',
  organization: '',
  project: '',
}

function parseZhipuTeamSecret(secret: string): Partial<ZhipuTeamSecretForm> {
  const credentials = parseZhipuTeamCredentials(secret)
  if (!credentials) return {}
  return {
    apiKey: credentials.apiKey,
    organization: credentials.organization ?? '',
    project: credentials.project ?? '',
  }
}

function buildZhipuTeamSecret(secret: ZhipuTeamSecretForm): string {
  const payload: Record<string, string> = {}
  if (secret.apiKey.trim()) payload.apiKey = secret.apiKey.trim()
  if (secret.organization.trim()) payload.organization = secret.organization.trim()
  if (secret.project.trim()) payload.project = secret.project.trim()
  return Object.keys(payload).length > 0 ? JSON.stringify(payload) : ''
}

/** auto-save 防抖延迟 */
const AUTO_SAVE_DELAY = 600

type CategoryFilter = 'all' | ModelCategory

const MODEL_CATEGORY_META: Record<ModelCategory, {
  label: string
  icon: LucideIcon
  badgeClass: string
}> = {
  chat: {
    label: '对话',
    icon: MessageSquare,
    badgeClass: 'bg-muted/70 text-muted-foreground',
  },
  image: {
    label: '图像',
    icon: ImageIcon,
    badgeClass: 'bg-violet-500/12 text-violet-600 dark:text-violet-400',
  },
  video: {
    label: '视频',
    icon: Video,
    badgeClass: 'bg-sky-500/12 text-sky-600 dark:text-sky-400',
  },
  audio: {
    label: '音频',
    icon: AudioLines,
    badgeClass: 'bg-amber-500/12 text-amber-600 dark:text-amber-400',
  },
}

const CATEGORY_FILTER_ORDER: readonly CategoryFilter[] = ['all', 'chat', 'image', 'video', 'audio']

function getEffectiveModelCategory(
  model: ChannelModel,
  summary?: ModelCapabilitySummary,
): ModelCategory {
  return model.capabilities?.category ?? summary?.category ?? inferModelCategory(model.id)
}

function ModelCapabilityBadges({
  model,
  summary,
  onOpenCapabilities,
}: {
  model: ChannelModel
  summary?: ModelCapabilitySummary
  onOpenCapabilities: () => void
}): React.ReactElement {
  const overrides = model.capabilities
  const hasOverrides = hasModelCapabilityOverrides(overrides)
  const category = getEffectiveModelCategory(model, summary)
  const categoryMeta = MODEL_CATEGORY_META[category]
  const CategoryIcon = categoryMeta.icon

  const contextWindow = overrides?.contextWindow ?? summary?.contextWindow
  const maxOutput = overrides?.maxOutputTokens ?? summary?.maxOutputTokens
  const reasoning = overrides?.reasoning ?? summary?.reasoning

  const inputModalities: ModelModality[] = overrides?.inputModalities
    ?? summary?.inputModalities
    ?? (overrides?.imageInput === true || summary?.imageInput === true ? ['text', 'image'] : ['text'])
  const outputModalities: ModelModality[] = overrides?.outputModalities
    ?? summary?.outputModalities
    ?? ['text']
  const allModalities = new Set<ModelModality>([...inputModalities, ...outputModalities])

  return (
    <button
      type="button"
      onClick={(e) => { e.stopPropagation(); onOpenCapabilities() }}
      className="flex shrink-0 items-center gap-1 rounded-md px-1 py-0.5 transition-colors hover:bg-muted/60"
      title="点击调整模型能力设置"
    >
      {category !== 'chat' && (
        <span className={cn(
          'inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium',
          categoryMeta.badgeClass,
        )}>
          <CategoryIcon size={10} />
          {categoryMeta.label}
        </span>
      )}

      {category === 'chat' && contextWindow !== undefined && (
        <span
          className="rounded bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-muted-foreground"
          title={`上下文 ${contextWindow.toLocaleString('en-US')}${maxOutput ? ` · 输出 ${maxOutput.toLocaleString('en-US')}` : ''}`}
        >
          {formatCompactTokenCount(contextWindow)}
          {maxOutput !== undefined ? `/${formatCompactTokenCount(maxOutput)}` : ''}
        </span>
      )}

      {allModalities.has('image') && category !== 'image' && (
        <span
          className="inline-flex h-5 w-5 items-center justify-center rounded bg-violet-500/10 text-violet-600 dark:text-violet-400"
          title="支持图像模态"
        >
          <ImageIcon size={11} />
        </span>
      )}
      {allModalities.has('video') && category !== 'video' && (
        <span
          className="inline-flex h-5 w-5 items-center justify-center rounded bg-sky-500/10 text-sky-600 dark:text-sky-400"
          title="支持视频模态"
        >
          <Video size={11} />
        </span>
      )}
      {allModalities.has('audio') && category !== 'audio' && (
        <span
          className="inline-flex h-5 w-5 items-center justify-center rounded bg-amber-500/10 text-amber-600 dark:text-amber-400"
          title="支持音频模态"
        >
          <AudioLines size={11} />
        </span>
      )}
      {reasoning === true && (
        <span
          className="inline-flex h-5 w-5 items-center justify-center rounded bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
          title="支持推理（思考）"
        >
          <Brain size={11} />
        </span>
      )}

      {hasOverrides && (
        <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
          手动
        </span>
      )}
      {!hasOverrides && summary && !summary.detected && (
        <span
          className="rounded bg-amber-500/12 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400"
          title="未收录于内置模型目录，点击按供应商文档手动核对"
        >
          未识别
        </span>
      )}
    </button>
  )
}

export function ChannelForm({ channel, onSaved, onCancel }: ChannelFormProps): React.ReactElement {
  const isEdit = channel !== null

  // 表单状态
  const [name, setName] = React.useState(channel?.name ?? '')
  const [provider, setProvider] = React.useState<ProviderType>(channel?.provider ?? 'anthropic')
  const [baseUrl, setBaseUrl] = React.useState(channel?.baseUrl ?? PROVIDER_DEFAULT_URLS.anthropic)
  const [acknowledgedBaseUrl, setAcknowledgedBaseUrl] = React.useState(() => (
    normalizeBaseUrl(channel?.baseUrl ?? PROVIDER_DEFAULT_URLS[channel?.provider ?? 'anthropic'])
  ))
  const [apiKey, setApiKey] = React.useState('')
  const [zhipuTeamSecret, setZhipuTeamSecret] = React.useState<ZhipuTeamSecretForm>(EMPTY_ZHIPU_TEAM_SECRET)
  const [showApiKey, setShowApiKey] = React.useState(false)
  const [models, setModels] = React.useState<ChannelModel[]>(channel?.models ?? [])
  const [enabled, setEnabled] = React.useState(channel?.enabled ?? true)

  // 新模型输入
  const [newModelId, setNewModelId] = React.useState('')
  const [newModelName, setNewModelName] = React.useState('')

  // 模型搜索与分类过滤
  const [modelFilter, setModelFilter] = React.useState('')
  const [enabledCategoryFilter, setEnabledCategoryFilter] = React.useState<CategoryFilter>('all')
  const [availableCategoryFilter, setAvailableCategoryFilter] = React.useState<CategoryFilter>('all')

  // 模型能力手动设置
  const [capabilitiesModelId, setCapabilitiesModelId] = React.useState<string | null>(null)
  const [capabilitySummaries, setCapabilitySummaries] = React.useState<Record<string, ModelCapabilitySummary>>({})

  // UI 状态
  const [saving, setSaving] = React.useState(false)
  const [testing, setTesting] = React.useState(false)
  const [testResult, setTestResult] = React.useState<ChannelTestResult | null>(null)
  const [fetchingModels, setFetchingModels] = React.useState(false)
  const [fetchResult, setFetchResult] = React.useState<FetchModelsResult | null>(null)
  const [apiKeyLoaded, setApiKeyLoaded] = React.useState(false)
  const [showExitDialog, setShowExitDialog] = React.useState(false)
  const [showBaseUrlRiskDialog, setShowBaseUrlRiskDialog] = React.useState(false)
  const [pendingRiskAction, setPendingRiskAction] = React.useState<'auto-save' | 'create' | 'fetch' | 'save-and-close' | 'test' | null>(null)
  const [codexLoggingIn, setCodexLoggingIn] = React.useState(false)
  const [codexDeviceCode, setCodexDeviceCode] = React.useState<CodexOAuthDeviceCode | null>(null)
  const [githubCopilotLoggingIn, setGithubCopilotLoggingIn] = React.useState(false)
  const [githubCopilotDeviceCode, setGithubCopilotDeviceCode] = React.useState<GithubCopilotOAuthDeviceCode | null>(null)
  const [githubCopilotEnterpriseUrl, setGithubCopilotEnterpriseUrl] = React.useState('')
  const [xaiLoggingIn, setXaiLoggingIn] = React.useState(false)
  const [xaiDeviceCode, setXaiDeviceCode] = React.useState<XaiOAuthDeviceCode | null>(null)
  const [qianwenLoggingIn, setQianwenLoggingIn] = React.useState(false)
  const [qianwenDeviceCode, setQianwenDeviceCode] = React.useState<QianwenOAuthDeviceCode | null>(null)
  // undefined = 未改动（沿用已保存状态）；string = 本次登录的新凭据；null = 已清除。
  // 只保存明文以立即写入主进程，界面状态只读布尔值。
  const [qianwenCredential, setQianwenCredential] = React.useState<string | null | undefined>(undefined)
  const [qianwenAutoRenew, setQianwenAutoRenew] = React.useState<boolean | undefined>(undefined)

  const setChannelFormDirty = useSetAtom(channelFormDirtyAtom)
  const codexLoggingInRef = React.useRef(false)
  const githubCopilotLoggingInRef = React.useRef(false)
  const xaiLoggingInRef = React.useRef(false)
  const qianwenLoggingInRef = React.useRef(false)

  React.useEffect(() => {
    codexLoggingInRef.current = codexLoggingIn
  }, [codexLoggingIn])

  React.useEffect(() => {
    githubCopilotLoggingInRef.current = githubCopilotLoggingIn
  }, [githubCopilotLoggingIn])

  React.useEffect(() => {
    xaiLoggingInRef.current = xaiLoggingIn
  }, [xaiLoggingIn])

  React.useEffect(() => {
    qianwenLoggingInRef.current = qianwenLoggingIn
  }, [qianwenLoggingIn])

  React.useEffect(() => {
    return window.electronAPI.onCodexOAuthDeviceCode(setCodexDeviceCode)
  }, [])

  React.useEffect(() => {
    return window.electronAPI.onGithubCopilotOAuthDeviceCode(setGithubCopilotDeviceCode)
  }, [])

  React.useEffect(() => {
    return window.electronAPI.onXaiOAuthDeviceCode(setXaiDeviceCode)
  }, [])

  // 千问 device-code 只回传授权链接（用户码已编码在链接里）。
  React.useEffect(() => {
    return window.electronAPI.onQianwenOAuthDeviceCode(setQianwenDeviceCode)
  }, [])

  // 关闭或放弃表单时取消仍在轮询的 device-code 授权，避免后台孤立请求。
  React.useEffect(() => () => {
    if (codexLoggingInRef.current) void window.electronAPI.codexOAuthCancel()
    if (githubCopilotLoggingInRef.current) void window.electronAPI.githubCopilotOAuthCancel()
    if (xaiLoggingInRef.current) void window.electronAPI.xaiOAuthCancel()
    if (qianwenLoggingInRef.current) void window.electronAPI.qianwenOAuthCancel()
  }, [])

  /** 编辑模式下加载明文 API Key */
  React.useEffect(() => {
    if (isEdit && channel && !apiKeyLoaded) {
      window.electronAPI.decryptApiKey(channel.id).then((key) => {
        setApiKey(key)
        if (channel.provider === 'zhipu-coding-team') {
          setZhipuTeamSecret({ ...EMPTY_ZHIPU_TEAM_SECRET, ...parseZhipuTeamSecret(key) })
        }
        if (channel.provider === 'github-copilot') {
          setGithubCopilotEnterpriseUrl(parseGithubCopilotCredentials(key)?.enterpriseUrl ?? '')
        }
        setApiKeyLoaded(true)
      }).catch((error) => {
        console.error('[模型配置表单] 解密 API Key 失败:', error)
        setApiKeyLoaded(true)
      })
    }
  }, [isEdit, channel, apiKeyLoaded])

  const isZhipuTeamProvider = provider === 'zhipu-coding-team'
  const isCodexProvider = provider === 'openai-codex'
  const isGithubCopilotProvider = provider === 'github-copilot'
  const isXaiProvider = provider === 'xai'
  const isSubscriptionProvider = isCodexProvider || isGithubCopilotProvider || isXaiProvider
  const isQianwenTokenPlan = isQianwenTokenPlanProvider(provider)
  // 千问额度登录只属于编辑模式：新建渠道不显示入口，也不接收额度凭据。
  const showQianwenQuotaLogin = isEdit && isQianwenTokenPlan
  // 已保存的额度凭据只读取布尔存在性，不把密文带到界面状态。
  const qianwenLoggedIn = qianwenCredential === undefined
    ? Boolean(channel?.planQuotaCredential)
    : qianwenCredential !== null
  const effectiveApiKey = isZhipuTeamProvider ? buildZhipuTeamSecret(zhipuTeamSecret) : apiKey
  // 订阅渠道的 apiKey state 存的是登录后拿到的凭据 JSON；能解析出有效凭据即视为已登录。
  const codexCredentials = isCodexProvider ? parseCodexCredentials(apiKey) : null
  const githubCopilotCredentials = isGithubCopilotProvider ? parseGithubCopilotCredentials(apiKey) : null
  const xaiCredentials = isXaiProvider ? parseXaiCredentials(apiKey) : null
  const hasRequiredSecret = isZhipuTeamProvider
    ? Boolean(zhipuTeamSecret.apiKey.trim())
    : isCodexProvider
      ? Boolean(codexCredentials)
      : isGithubCopilotProvider
        ? Boolean(githubCopilotCredentials)
        : isXaiProvider
        ? Boolean(xaiCredentials)
        : Boolean(apiKey.trim())
  const requiresBaseUrlRiskAcknowledgement = isThirdPartyBaseUrl(provider, baseUrl)
    && normalizeBaseUrl(baseUrl) !== acknowledgedBaseUrl

  const updateZhipuTeamSecret = React.useCallback((patch: Partial<ZhipuTeamSecretForm>) => {
    setZhipuTeamSecret((prev) => {
      const next = { ...prev, ...patch }
      setApiKey(buildZhipuTeamSecret(next))
      return next
    })
  }, [])

  // ===== Auto-save（仅编辑模式） =====
  const autoSaveTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  /** 初始化完成标志，避免加载时触发 auto-save */
  const initializedRef = React.useRef(false)

  /** 执行 auto-save */
  const doAutoSave = React.useCallback(async (
    currentModels: ChannelModel[],
    currentName: string,
    currentProvider: ProviderType,
    currentBaseUrl: string,
    currentApiKey: string,
    currentEnabled: boolean,
  ) => {
    if (!isEdit || !channel) return
    try {
      await window.electronAPI.updateChannel(channel.id, {
        name: currentName,
        provider: currentProvider,
        baseUrl: currentBaseUrl,
        apiKey: currentApiKey || undefined,
        models: currentModels,
        enabled: currentEnabled,
      })
      toast.success('已保存', { id: 'auto-save-success' })
    } catch (error) {
      console.error('[模型配置表单] auto-save 失败:', error)
      toast.error('自动保存失败，请检查后手动重试', { id: 'auto-save-error' })
    }
  }, [isEdit, channel])

  /** 触发防抖 auto-save */
  const scheduleAutoSave = React.useCallback((
    nextModels: ChannelModel[],
    nextName: string,
    nextProvider: ProviderType,
    nextBaseUrl: string,
    nextApiKey: string,
    nextEnabled: boolean,
    requiresRiskAcknowledgement: boolean,
  ) => {
    if (!isEdit || !initializedRef.current || requiresRiskAcknowledgement) return
    if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current)
    autoSaveTimerRef.current = setTimeout(() => {
      doAutoSave(nextModels, nextName, nextProvider, nextBaseUrl, nextApiKey, nextEnabled)
    }, AUTO_SAVE_DELAY)
  }, [isEdit, doAutoSave])

  // API Key 加载完成后标记初始化
  React.useEffect(() => {
    if (isEdit && apiKeyLoaded) {
      // 延迟标记，避免加载时触发
      const t = setTimeout(() => { initializedRef.current = true }, 100)
      return () => clearTimeout(t)
    }
    if (!isEdit) {
      initializedRef.current = true
    }
  }, [isEdit, apiKeyLoaded])

  // 监听字段变化触发 auto-save
  React.useEffect(() => {
    scheduleAutoSave(
      models,
      name,
      provider,
      baseUrl,
      effectiveApiKey,
      enabled,
      requiresBaseUrlRiskAcknowledgement,
    )
    return () => { if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current) }
  }, [models, name, provider, baseUrl, effectiveApiKey, enabled, requiresBaseUrlRiskAcknowledgement, scheduleAutoSave])

  // 切换供应商时自动更新 Base URL 与名称，并为支持的渠道自动添加预设模型
  const handleProviderChange = (newProvider: string): void => {
    const p = newProvider as ProviderType
    // 若 name 为空或仍是上一个 provider 的默认名称，则用新 provider 的名称覆盖；用户手动改过的 name 不动
    const trimmedName = name.trim()
    if (!trimmedName || trimmedName === PROVIDER_LABELS[provider]) {
      setName(PROVIDER_LABELS[p])
    }
    setProvider(p)
    setBaseUrl(PROVIDER_DEFAULT_URLS[p])
    setAcknowledgedBaseUrl(normalizeBaseUrl(PROVIDER_DEFAULT_URLS[p]))
    setTestResult(null)
    setFetchResult(null)
    if (p === 'zhipu-coding-team') {
      const parsed = parseZhipuTeamSecret(apiKey)
      setZhipuTeamSecret({ ...EMPTY_ZHIPU_TEAM_SECRET, ...parsed })
      setApiKey(buildZhipuTeamSecret({ ...EMPTY_ZHIPU_TEAM_SECRET, ...parsed }))
    } else if (provider === 'zhipu-coding-team') {
      setApiKey(zhipuTeamSecret.apiKey)
      setZhipuTeamSecret(EMPTY_ZHIPU_TEAM_SECRET)
    }
    // 预设模型：首次切换到对应 provider 且无模型时自动填充
    if (models.length === 0) {
      if (p === 'deepseek') {
        setModels([
          { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', enabled: true },
          { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', enabled: true },
          { id: 'deepseek-flash', name: 'DeepSeek Flash', enabled: true },
          { id: 'deepseek-v4-flash-vision-exp', name: 'DeepSeek V4 Flash Vision Exp', enabled: true },
        ])
      } else if (p === 'kimi-api') {
        setModels([
          { id: 'kimi-k3', name: 'Kimi K3', enabled: true },
          { id: 'kimi-k2.6', name: 'Kimi K2.6', enabled: true },
        ])
      } else if (p === 'kimi-coding') {
        setModels([
          { id: 'k3', name: 'Kimi K3', enabled: true },
          { id: 'kimi-for-coding', name: 'Kimi for Coding', enabled: true },
        ])
      } else if (p === 'opencode-go-openai') {
        setModels([
          { id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro', enabled: true },
          { id: 'glm-5.4', name: 'GLM-5.4', enabled: true },
          { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', enabled: true },
          { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1214', enabled: true },
          { id: 'minimax-m4', name: 'MiniMax M4', enabled: true },
          { id: 'qwen4-max', name: 'Qwen4 Max', enabled: true },
          { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', enabled: false },
          { id: 'gpt-6-luna', name: 'GPT-6 Luna', enabled: false },
          { id: 'grok-4.7', name: 'Grok 4.7', enabled: false },
        ])
      } else if (p === 'zhipu' || p === 'zhipu-coding' || p === 'zhipu-coding-team') {
        setModels([
          { id: 'glm-5.3', name: 'GLM-5.3', enabled: true },
          { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', enabled: true },
          { id: 'glm-5.3-flashx', name: 'GLM-5.3-FlashX', enabled: true },
          { id: 'glm-5.1', name: 'GLM-5.1', enabled: false },
        ])
      } else if (p === 'minimax') {
        setModels([
          { id: 'MiniMax-M4', name: 'MiniMax-M4', enabled: true },
          { id: 'MiniMax-M4-Highspeed', name: 'MiniMax-M4-Highspeed', enabled: true },
          { id: 'MiniMax-M3', name: 'MiniMax-M3', enabled: true },
        ])
      } else if (p === 'xiaomi' || p === 'xiaomi-token-plan') {
        setModels([
          { id: 'mimo-v2.6-pro', name: 'MiMo V2.6 Pro', enabled: true },
          { id: 'mimo-v2.6-flash', name: 'MiMo V2.6 Flash', enabled: true },
          { id: 'mimo-v2.6-pro-ultraspeed', name: 'MiMo V2.6 Pro UltraSpeed', enabled: false },
        ])
      } else if (p === 'qwen-anthropic') {
        setModels([
          { id: 'qwen3.7-max', name: 'Qwen3.7 Max', enabled: true },
          { id: 'qwen3.7-plus', name: 'Qwen3.7 Plus', enabled: true },
        ])
      } else if (p === 'qwen-token-plan') {
        setModels([
          { id: 'qwen3.8-max-preview', name: 'Qwen3.8 Max Preview', enabled: true },
          { id: 'qwen3.7-max', name: 'Qwen3.7 Max', enabled: true },
          { id: 'qwen3.7-flash', name: 'Qwen3.7 Flash', enabled: true },
          { id: 'qwen3.6-flash', name: 'Qwen3.6 Flash', enabled: true },
        ])
      } else if (p === 'qianwen' || p === 'qianwen-anthropic') {
        setModels([
          { id: 'qwen3.8-max', name: 'Qwen3.8 Max', enabled: true },
          { id: 'qwen3.8-flash', name: 'Qwen3.8 Flash', enabled: true },
          { id: 'qwen3.7-max', name: 'Qwen3.7 Max', enabled: true },
          { id: 'qwen3.7-plus', name: 'Qwen3.7 Plus', enabled: true },
          { id: 'qwen3.6-flash', name: 'Qwen3.6 Flash', enabled: true },
        ])
      } else if (p === 'qianwen-token-plan' || p === 'qianwen-token-plan-openai') {
        setModels([
          { id: 'auto', name: 'Auto (智能路由)', enabled: true },
          { id: 'qwen4-max', name: 'Qwen4 Max', enabled: true },
          { id: 'qwen4-max-preview', name: 'Qwen4 Max Preview', enabled: false },
          { id: 'qwen3.8-max', name: 'Qwen3.8 Max', enabled: true },
          { id: 'qwen3.8-flash', name: 'Qwen3.8 Flash', enabled: true },
          { id: 'qwen3.7-max', name: 'Qwen3.7 Max', enabled: false },
          { id: 'qwen3.7-plus', name: 'Qwen3.7 Plus', enabled: false },
          { id: 'qwen3.6-flash', name: 'Qwen3.6 Flash', enabled: true },
          { id: 'glm-5.3', name: 'GLM-5.3', enabled: false },
          { id: 'glm-5.2', name: 'GLM-5.2', enabled: false },
          { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', enabled: false },
          { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', enabled: false },
        ])
      }
    }
  }

  /**
   * 千问AI平台家族内切换协议：映射到内部 provider 类型并重置默认地址。
   * 模型 ID 跨协议通用，保留已配置模型；名称仍为默认标签时同步更新。
   */
  const handleQianwenProtocolChange = (nextProtocol: string): void => {
    const family = getQianwenFamily(provider)
    if (!family) return
    const nextProvider = QIANWEN_FAMILY_PROVIDERS[family][nextProtocol as QianwenProtocol]
    if (!nextProvider || nextProvider === provider) return
    const trimmedName = name.trim()
    if (!trimmedName || trimmedName === PROVIDER_LABELS[provider]) {
      setName(PROVIDER_LABELS[nextProvider])
    }
    setProvider(nextProvider)
    setBaseUrl(PROVIDER_DEFAULT_URLS[nextProvider])
    setAcknowledgedBaseUrl(normalizeBaseUrl(PROVIDER_DEFAULT_URLS[nextProvider]))
    setTestResult(null)
    setFetchResult(null)
  }

  /** 添加模型 */
  const handleAddModel = (): void => {
    if (!newModelId.trim()) return

    const model: ChannelModel = {
      id: newModelId.trim(),
      name: newModelName.trim() || newModelId.trim(),
      enabled: true,
      source: 'manual',
    }

    setModels((prev) => [...prev, model])
    setNewModelId('')
    setNewModelName('')
  }

  /** 删除模型 */
  const handleRemoveModel = (modelId: string): void => {
    setModels((prev) => prev.filter((m) => m.id !== modelId))
  }

  /** 切换模型启用状态（点击可用模型 → 启用，点击已启用模型 → 禁用） */
  const handleToggleModel = (modelId: string): void => {
    setModels((prev) =>
      prev.map((m) => (m.id === modelId ? { ...m, enabled: !m.enabled } : m))
    )
  }

  /** 写回模型能力手动覆盖；编辑模式的 auto-save 由 models 变化触发。 */
  const handleModelCapabilitiesChange = React.useCallback((modelId: string, capabilities: ModelCapabilityOverrides | undefined): void => {
    setModels((prev) => prev.map((m) => {
      if (m.id !== modelId) return m
      const next = { ...m }
      if (capabilities) next.capabilities = capabilities
      else delete next.capabilities
      return next
    }))
  }, [])

  const handleCancelCodexLogin = (): void => {
    codexLoggingInRef.current = false
    void window.electronAPI.codexOAuthCancel()
    setCodexDeviceCode(null)
  }

  /** 发起 ChatGPT (Codex) OAuth 登录，默认系统浏览器；网络受限时可改用设备码。 */
  const handleCodexLogin = async (method: 'browser' | 'device_code' = 'browser'): Promise<void> => {
    codexLoggingInRef.current = true
    setCodexLoggingIn(true)
    setCodexDeviceCode(null)
    setTestResult(null)
    try {
      const result = await window.electronAPI.codexOAuthLogin(method)
      if (!result.success || !result.credentials) {
        toast.error(result.message ?? 'ChatGPT 登录失败，请重试')
        return
      }
      const credentials = result.credentials
      // 凭据 JSON 已含 accountId，写入 apiKey 后由 codexCredentials 派生展示，无需单独 state。
      setApiKey(credentials)

      // codex 模型是 Pi SDK 内置目录、不依赖凭据/baseUrl。登录后自动拉取并全部启用。
      // 不复用 handleFetchModels：其 gate 读派生自 apiKey state 的 hasRequiredSecret，
      // 而 setApiKey 是异步的，同一 tick 内仍是旧值，这里直接内联拉取。
      let codexModels: ChannelModel[] = []
      try {
        const modelsResult = await window.electronAPI.fetchModels({ provider, baseUrl, apiKey: credentials })
        setFetchResult(modelsResult)
        if (modelsResult.success && modelsResult.models.length > 0) {
          codexModels = withPreservedCapabilities(modelsResult.models.map((m) => ({ ...m, enabled: true })), models)
          setModels(codexModels)
        }
      } catch (modelErr) {
        console.error('[模型配置表单] 拉取 ChatGPT 模型失败:', modelErr)
      }

      // OAuth 流程中用户很容易在浏览器授权后直接关闭表单，来不及点「创建」而丢失凭据。
      // 登录成功即明确的保存意图：创建模式下自动落库（编辑模式由 effectiveApiKey 变化触发 auto-save）。
      // 用刚拿到的凭据/模型直接构造入参，避免依赖 setState 后同一 tick 仍是旧值的闭包。
      if (isEdit) {
        toast.success('ChatGPT 登录成功')
      } else {
        const input: ChannelCreateInput = {
          name: name.trim() || PROVIDER_LABELS['openai-codex'],
          provider,
          baseUrl,
          apiKey: credentials,
          models: codexModels,
          enabled,
        }
        const saved = await window.electronAPI.createChannel(input)
        toast.success('ChatGPT 渠道已创建')
        onSaved(saved)
      }
    } catch (error) {
      console.error('[模型配置表单] ChatGPT 登录失败:', error)
      toast.error('ChatGPT 登录失败，请重试')
    } finally {
      codexLoggingInRef.current = false
      setCodexLoggingIn(false)
    }
  }

  const handleCancelGithubCopilotLogin = (): void => {
    githubCopilotLoggingInRef.current = false
    void window.electronAPI.githubCopilotOAuthCancel()
    setGithubCopilotDeviceCode(null)
  }

  /** GitHub Copilot 始终使用 device-code；授权完成后 Pi 返回套餐/策略过滤的模型目录。 */
  const handleGithubCopilotLogin = async (): Promise<void> => {
    githubCopilotLoggingInRef.current = true
    setGithubCopilotLoggingIn(true)
    setGithubCopilotDeviceCode(null)
    setTestResult(null)
    try {
      const result = await window.electronAPI.githubCopilotOAuthLogin(githubCopilotEnterpriseUrl)
      if (!result.success || !result.credentials) {
        toast.error(result.message ?? 'GitHub Copilot 登录失败，请重试')
        return
      }
      const credentials = result.credentials
      setApiKey(credentials)

      let copilotModels: ChannelModel[]
      try {
        const modelsResult = await window.electronAPI.fetchModels({ provider, baseUrl, apiKey: credentials })
        setFetchResult(modelsResult)
        if (!modelsResult.success) {
          toast.error(modelsResult.message ?? '无法读取 GitHub Copilot 可用模型，请重试')
          return
        }
        // 本次登录返回的模型目录反映当前账号与组织策略。空列表也是权威结果，
        // 不得沿用上一个账号的旧模型，否则选择器会显示无法实际调用的选项。
        copilotModels = withPreservedCapabilities(modelsResult.models.map((model) => ({ ...model, enabled: true })), models)
        setModels(copilotModels)
      } catch (modelErr) {
        console.error('[模型配置表单] 拉取 GitHub Copilot 模型失败:', modelErr)
        toast.error('无法读取 GitHub Copilot 可用模型，请重试')
        return
      }

      if (isEdit && channel) {
        await window.electronAPI.updateChannel(channel.id, {
          name,
          provider,
          baseUrl,
          apiKey: credentials,
          models: copilotModels,
          enabled,
        })
        toast.success(copilotModels.length > 0 ? 'GitHub Copilot 登录成功' : 'GitHub Copilot 登录成功，但当前订阅没有可用模型')
      } else {
        const input: ChannelCreateInput = {
          name: name.trim() || PROVIDER_LABELS['github-copilot'],
          provider,
          baseUrl,
          apiKey: credentials,
          models: copilotModels,
          enabled,
        }
        const saved = await window.electronAPI.createChannel(input)
        toast.success(copilotModels.length > 0 ? 'GitHub Copilot 渠道已创建' : 'GitHub Copilot 渠道已创建，但当前订阅没有可用模型')
        onSaved(saved)
      }
    } catch (error) {
      console.error('[模型配置表单] GitHub Copilot 登录失败:', error)
      toast.error('GitHub Copilot 登录失败，请重试')
    } finally {
      githubCopilotLoggingInRef.current = false
      setGithubCopilotLoggingIn(false)
      setGithubCopilotDeviceCode(null)
    }
  }

  const handleCancelXaiLogin = (): void => {
    xaiLoggingInRef.current = false
    void window.electronAPI.xaiOAuthCancel()
    setXaiDeviceCode(null)
  }

  /** 发起 xAI（Grok/X 订阅）OAuth 登录：Pi 打开预填 device-code 浏览器授权页。 */
  const handleXaiLogin = async (): Promise<void> => {
    xaiLoggingInRef.current = true
    setXaiLoggingIn(true)
    setXaiDeviceCode(null)
    setTestResult(null)
    try {
      const result = await window.electronAPI.xaiOAuthLogin()
      if (!result.success || !result.credentials) {
        toast.error(result.message ?? 'xAI 登录失败，请重试')
        return
      }
      const credentials = result.credentials
      setApiKey(credentials)

      let xaiModels: ChannelModel[] = []
      try {
        const modelsResult = await window.electronAPI.fetchModels({ provider, baseUrl, apiKey: credentials })
        setFetchResult(modelsResult)
        if (modelsResult.success && modelsResult.models.length > 0) {
          xaiModels = withPreservedCapabilities(modelsResult.models.map((model) => ({ ...model, enabled: true })), models)
          setModels(xaiModels)
        }
      } catch (modelErr) {
        console.error('[模型配置表单] 拉取 xAI 模型失败:', modelErr)
      }

      // OAuth 登录成功即明确保存意图。编辑模式也立即写入，不能依赖 600ms 的
      // auto-save，避免用户立刻关闭表单而丢失 refresh token。
      const savedModels = xaiModels.length > 0 ? xaiModels : models
      if (isEdit && channel) {
        await window.electronAPI.updateChannel(channel.id, {
          name,
          provider,
          baseUrl,
          apiKey: credentials,
          models: savedModels,
          enabled,
        })
        toast.success('xAI 登录成功')
      } else {
        const input: ChannelCreateInput = {
          name: name.trim() || PROVIDER_LABELS.xai,
          provider,
          baseUrl,
          apiKey: credentials,
          models: savedModels,
          enabled,
        }
        const saved = await window.electronAPI.createChannel(input)
        toast.success('xAI 渠道已创建')
        onSaved(saved)
      }
    } catch (error) {
      console.error('[模型配置表单] xAI 登录失败:', error)
      toast.error('xAI 登录失败，请重试')
    } finally {
      xaiLoggingInRef.current = false
      setXaiLoggingIn(false)
      setXaiDeviceCode(null)
    }
  }

  const handleCancelQianwenLogin = (): void => {
    qianwenLoggingInRef.current = false
    void window.electronAPI.qianwenOAuthCancel()
    setQianwenDeviceCode(null)
  }

  /**
   * 登录千问账号，仅用于读取 Token Plan 订阅额度。
   *
   * 成功后立即保存：只写 provider/baseUrl/planQuotaCredential，不传 apiKey，
   * 避免覆盖推理用的 sk-sp Key；带上当前 provider/baseUrl 以覆盖「刚切换成千问、
   * auto-save 还没落库」的窗口。
   */
  const handleQianwenLogin = async (): Promise<void> => {
    if (!isEdit || !channel) return
    qianwenLoggingInRef.current = true
    setQianwenLoggingIn(true)
    setQianwenDeviceCode(null)
    try {
      const result = await window.electronAPI.qianwenOAuthLogin()
      if (!result.success || !result.credentials) {
        toast.error(result.message ?? '千问账号登录失败，请重试')
        return
      }
      // 首次登录且用户未显式关闭过自动续期时，默认开启后台静默续期。
      const shouldEnableAutoRenew = qianwenAutoRenew === undefined && channel.planQuotaAutoRenew === undefined
      await window.electronAPI.updateChannel(channel.id, {
        provider,
        baseUrl,
        planQuotaCredential: result.credentials,
        ...(shouldEnableAutoRenew ? { planQuotaAutoRenew: true } : {}),
      })
      setQianwenCredential(result.credentials)
      if (shouldEnableAutoRenew) {
        setQianwenAutoRenew(true)
      }
      toast.success('千问账号登录成功，订阅额度已启用')
    } catch (error) {
      console.error('[模型配置表单] 千问账号登录失败:', error)
      toast.error('千问账号登录失败，请重试')
    } finally {
      qianwenLoggingInRef.current = false
      setQianwenLoggingIn(false)
      setQianwenDeviceCode(null)
    }
  }

  /** 清除千问额度登录：保留 API Key，仅移除额度查询凭据。 */
  const handleClearQianwenLogin = async (): Promise<void> => {
    if (!isEdit || !channel) return
    try {
      await window.electronAPI.updateChannel(channel.id, { planQuotaCredential: null })
      setQianwenCredential(null)
      toast.success('已清除千问账号登录')
    } catch (error) {
      console.error('[模型配置表单] 清除千问账号登录失败:', error)
      toast.error('清除千问账号登录失败，请重试')
    }
  }

  /** 自动续期开关：失败回滚界面状态，避免展示与落库不一致。 */
  const handleQianwenAutoRenewChange = async (value: boolean): Promise<void> => {
    if (!isEdit || !channel) return
    setQianwenAutoRenew(value)
    try {
      await window.electronAPI.updateChannel(channel.id, { planQuotaAutoRenew: value })
    } catch (error) {
      console.error('[模型配置表单] 保存千问自动续期设置失败:', error)
      setQianwenAutoRenew(!value)
      toast.error('保存自动续期设置失败，请重试')
    }
  }

  /** 从供应商 API 拉取可用模型列表。 */
  const fetchAvailableModels = async (): Promise<void> => {
    // 订阅 provider 走 Pi SDK 内置目录，不依赖 baseUrl；其余 provider 仍要求 baseUrl。
    if (!hasRequiredSecret || (!isSubscriptionProvider && !baseUrl.trim())) return

    setFetchingModels(true)
    setFetchResult(null)

    try {
      const result = await window.electronAPI.fetchModels({
        provider,
        baseUrl,
        apiKey: effectiveApiKey,
      })

      setFetchResult(result)

      // 用成功拉取的结果作为权威清单替换：
      // - source==='manual' 的模型一律保留（即便不在新结果里）
      // - 在新结果里也存在的旧模型保留 enabled 状态
      // - 新出现的模型默认未启用
      // - 既不在新结果里、也不是手动添加的旧模型一律丢弃（清除残留）
      // 拉取失败时保留现有列表，避免 auto-save 持久化空模型列表
      if (!result.success) return
      const fetchedModels = result.models
      const fetchedById = new Map(fetchedModels.map((m) => [m.id, m]))
      setModels((prev) => {
        const manualKept = prev.filter((m) => m.source === 'manual' && !fetchedById.has(m.id))
        const merged = fetchedModels.map((m) => {
          const old = prev.find((p) => p.id === m.id)
          // ChatGPT (Codex) 是 SDK 内置的少量精选模型，拉取即全部启用，
          // 与登录自动拉取路径（handleCodexLogin）保持一致，避免新模型（如 gpt-5.6 系列）
          // 默认未启用而沉到「可用模型」折叠区，被误认为"拉不到"。
          if (isSubscriptionProvider) return withPreservedCapabilities([{ ...m, enabled: true }], prev)[0]!
          return old
            ? withPreservedCapabilities([{ ...m, enabled: old.enabled }], prev)[0]!
            : { ...m, enabled: false }
        })
        return [...manualKept, ...merged]
      })
    } catch (error) {
      setFetchResult({ success: false, message: '拉取模型请求失败', models: [] })
    } finally {
      setFetchingModels(false)
    }
  }

  const handleFetchModels = (): void => {
    if (requiresBaseUrlRiskAcknowledgement) {
      requestBaseUrlRiskAcknowledgement('fetch')
      return
    }
    void fetchAvailableModels()
  }

  /** 测试连接（直接使用表单当前值，无需先保存）。 */
  const testChannelConnection = async (): Promise<void> => {
    if (!hasRequiredSecret || !baseUrl.trim() || isSubscriptionProvider) return

    setTesting(true)
    setTestResult(null)

    try {
      const modelId = resolveDirectTestModelId(provider, models)
      const result = await window.electronAPI.testChannelDirect({
        provider,
        baseUrl,
        apiKey: effectiveApiKey,
        ...(modelId ? { modelId } : {}),
      })
      setTestResult(result)
    } catch (error) {
      setTestResult({ success: false, message: '测试请求失败' })
    } finally {
      setTesting(false)
    }
  }

  const handleTest = (): void => {
    if (requiresBaseUrlRiskAcknowledgement) {
      requestBaseUrlRiskAcknowledgement('test')
      return
    }
    void testChannelConnection()
  }

  /** 执行创建渠道 */
  const doCreate = React.useCallback(async (): Promise<Channel | null> => {
    if (!name.trim() || !hasRequiredSecret) return null

    setSaving(true)
    try {
      const input: ChannelCreateInput = {
        name,
        provider,
        baseUrl,
        apiKey: effectiveApiKey,
        models,
        enabled,
      }
      const savedChannel = await window.electronAPI.createChannel(input)
      toast.success('渠道创建成功')
      return savedChannel
    } catch (error) {
      console.error('[模型配置表单] 创建失败:', error)
      toast.error('渠道创建失败，请检查配置后重试')
      return null
    } finally {
      setSaving(false)
    }
  }, [name, provider, baseUrl, effectiveApiKey, hasRequiredSecret, models, enabled])

  /** 显示第三方 Base URL 风险确认。 */
  const requestBaseUrlRiskAcknowledgement = (action: 'auto-save' | 'create' | 'fetch' | 'save-and-close' | 'test' | null): void => {
    setPendingRiskAction(action)
    setShowBaseUrlRiskDialog(true)
  }

  /** 确认风险后，仅放行当前变更的 Base URL。 */
  const handleBaseUrlRiskAcknowledgement = async (): Promise<void> => {
    const action = pendingRiskAction
    setAcknowledgedBaseUrl(normalizeBaseUrl(baseUrl))
    setPendingRiskAction(null)
    setShowBaseUrlRiskDialog(false)

    // 确认后由 acknowledgedBaseUrl 变化触发既有的防抖 auto-save，避免重复保存。
    if (action === 'auto-save') return
    if (action === 'fetch') {
      await fetchAvailableModels()
      return
    }
    if (action === 'test') {
      await testChannelConnection()
      return
    }

    if (action !== 'create' && action !== 'save-and-close') return
    const savedChannel = await doCreate()
    if (!savedChannel) return
    if (action === 'save-and-close') setShowExitDialog(false)
    onSaved(savedChannel)
  }

  /** Base URL 失焦时，要求确认第三方中转站风险。 */
  const handleBaseUrlBlur = (): void => {
    if (requiresBaseUrlRiskAcknowledgement) {
      requestBaseUrlRiskAcknowledgement(isEdit ? 'auto-save' : null)
    }
  }

  /** 创建渠道（仅新建模式） */
  const handleCreate = async (): Promise<void> => {
    if (models.length === 0) {
      toast.warning('尚未配置模型，建议先从供应商获取或手动添加', { id: 'no-models-warn' })
      return
    }
    if (requiresBaseUrlRiskAcknowledgement) {
      requestBaseUrlRiskAcknowledgement('create')
      return
    }
    const savedChannel = await doCreate()
    if (savedChannel) onSaved(savedChannel)
  }

  /** 检测表单是否有未保存内容 */
  const isDirty = !isEdit && (name.trim() !== '' || effectiveApiKey.trim() !== '' || models.length > 0)
  const hasNoModels = !isEdit && models.length === 0

  /**
   * 编辑模式下若当前 provider 已从新建下拉移除（如旧版 'qwen'），
   * 动态追加对应选项，避免 SettingsSelect 因找不到 value 而显示占位符。
   * 千问AI平台家族内部类型统一显示为家族代表项，不追加重复选项。
   */
  const providerSelectValue = getQianwenFamily(provider) ?? provider
  const providerSelectOptions = React.useMemo(() => {
    if (isEdit && !PROVIDER_OPTIONS.includes(providerSelectValue)) {
      return [
        ...PROVIDER_SELECT_OPTIONS,
        { value: providerSelectValue, label: PROVIDER_LABELS[providerSelectValue], icon: getProviderLogo(providerSelectValue) },
      ]
    }
    return PROVIDER_SELECT_OPTIONS
  }, [isEdit, providerSelectValue])

  /** 返回按钮：创建模式下有未保存内容时拦截 */
  const handleBack = (): void => {
    if (!isEdit && isDirty) {
      setShowExitDialog(true)
      return
    }
    if (isEdit) {
      onSaved()
    } else {
      onCancel()
    }
  }

  /** 放弃编辑 */
  const handleDiscard = (): void => {
    setShowExitDialog(false)
    onCancel()
  }

  /** 保存并关闭（从弹窗触发） */
  const handleSaveAndClose = async (): Promise<void> => {
    if (requiresBaseUrlRiskAcknowledgement) {
      requestBaseUrlRiskAcknowledgement('save-and-close')
      return
    }
    const savedChannel = await doCreate()
    if (savedChannel) {
      setShowExitDialog(false)
      onSaved(savedChannel)
    }
  }

  // 同步表单 dirty 状态到全局 atom（供 SettingsPanel 拦截侧边栏导航）
  React.useEffect(() => {
    setChannelFormDirty(isDirty)
    return () => { setChannelFormDirty(false) }
  }, [isDirty, setChannelFormDirty])

  // 拦截窗口关闭（Cmd+W / Alt+F4 / 点击窗口 X）
  React.useEffect(() => {
    if (!isDirty) return
    const handler = (e: BeforeUnloadEvent): void => {
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', handler)
    return () => window.removeEventListener('beforeunload', handler)
  }, [isDirty])

  // ===== 模型分区 =====
  const enabledModels = models.filter((m) => m.enabled)
  const disabledModels = React.useMemo(() => models.filter((m) => !m.enabled), [models])

  const enabledCategoryCounts = React.useMemo(() => {
    const counts: Record<ModelCategory, number> = { chat: 0, image: 0, video: 0, audio: 0 }
    for (const m of enabledModels) {
      counts[getEffectiveModelCategory(m, capabilitySummaries[m.id])] += 1
    }
    return counts
  }, [enabledModels, capabilitySummaries])

  const availableCategoryCounts = React.useMemo(() => {
    const counts: Record<ModelCategory, number> = { chat: 0, image: 0, video: 0, audio: 0 }
    for (const m of disabledModels) {
      counts[getEffectiveModelCategory(m, capabilitySummaries[m.id])] += 1
    }
    return counts
  }, [disabledModels, capabilitySummaries])

  const hasMultipleEnabledCategories = Object.values(enabledCategoryCounts).filter((c) => c > 0).length > 1
  const hasMultipleAvailableCategories = Object.values(availableCategoryCounts).filter((c) => c > 0).length > 1

  const filteredEnabledModels = React.useMemo(() => {
    if (enabledCategoryFilter === 'all') return enabledModels
    return enabledModels.filter(
      (m) => getEffectiveModelCategory(m, capabilitySummaries[m.id]) === enabledCategoryFilter
    )
  }, [enabledModels, enabledCategoryFilter, capabilitySummaries])

  const availableModels = React.useMemo(() => {
    let list = disabledModels
    if (availableCategoryFilter !== 'all') {
      list = list.filter(
        (m) => getEffectiveModelCategory(m, capabilitySummaries[m.id]) === availableCategoryFilter
      )
    }
    if (!modelFilter.trim()) return list
    const keyword = modelFilter.trim().toLowerCase()
    return list.filter(
      (m) => m.id.toLowerCase().includes(keyword) || m.name.toLowerCase().includes(keyword)
    )
  }, [disabledModels, availableCategoryFilter, modelFilter, capabilitySummaries])

  const newModelPreviewCategory = newModelId.trim() ? inferModelCategory(newModelId.trim()) : null

  // 已启用模型的自动检测状态（供「能力未识别」徽标）；防抖避免输入时频繁查询。
  const enabledModelIdsKey = enabledModels.map((m) => m.id).join('|')
  React.useEffect(() => {
    const ids = enabledModelIdsKey ? enabledModelIdsKey.split('|') : []
    if (ids.length === 0) {
      setCapabilitySummaries({})
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      void Promise.all(ids.map(async (id) => {
        try {
          return [id, await window.electronAPI.resolveModelCapabilities(provider, id)] as const
        } catch {
          return [id, null] as const
        }
      })).then((entries) => {
        if (cancelled) return
        const next: Record<string, ModelCapabilitySummary> = {}
        for (const [id, summary] of entries) {
          if (summary) next[id] = summary
        }
        setCapabilitySummaries(next)
      })
    }, 300)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [enabledModelIdsKey, provider])

  return (
    <div className="space-y-6">
      {/* 标题栏 */}
      <div className="flex items-center gap-3 pb-1 border-b border-border/50">
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8 shrink-0"
          onClick={handleBack}
        >
          <ArrowLeft size={18} />
        </Button>
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-background/80 p-1.5 shadow-2xs">
          <img src={getProviderLogo(provider)} alt="" className="h-6 w-6 rounded-sm object-contain" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="truncate text-base font-semibold text-foreground">
              {isEdit ? (name.trim() || '编辑模型配置') : '添加模型配置'}
            </h3>
            <span className="shrink-0 rounded-md bg-muted/70 px-1.5 py-0.5 text-[11px] text-muted-foreground">
              {PROVIDER_LABELS[provider]}
            </span>
          </div>
          {isEdit && (
            <p className="text-[11px] text-muted-foreground">修改将自动保存</p>
          )}
        </div>
        {/* 新建模式：创建按钮 */}
        {!isEdit && (
          <Button
            size="sm"
            onClick={handleCreate}
            disabled={saving || !name.trim() || !hasRequiredSecret}
          >
            {saving && <Loader2 size={14} className="animate-spin" />}
            <span>创建</span>
          </Button>
        )}
      </div>

      {/* 基本信息卡片 */}
      <SettingsSection title="基本信息">
        <SettingsCard>
          <SettingsSelect
            label="供应商类型"
            value={providerSelectValue}
            onValueChange={handleProviderChange}
            options={providerSelectOptions}
            placeholder="选择供应商"
          />
          {getQianwenFamily(provider) && (
            <SettingsSelect
              label="API 协议"
              description={getQianwenFamily(provider) === 'qianwen-token-plan'
                ? 'Token Plan 需使用套餐专属 API Key（个人版/团队版），与按量计费 Key 不通用；Agent 场景推荐 Anthropic 协议。'
                : '按量计费使用千问AI平台 API Key；OpenAI 兼容协议可在线拉取模型列表，Anthropic 协议使用预设模型。'}
              value={getQianwenProtocol(provider) ?? 'openai'}
              onValueChange={handleQianwenProtocolChange}
              options={[
                { value: 'openai', label: 'OpenAI 兼容（compatible-mode/v1）' },
                { value: 'anthropic', label: 'Anthropic（apps/anthropic）' },
              ]}
            />
          )}
          {provider === 'custom' && (
            <div className="px-4 pb-3 text-xs text-muted-foreground">
              用于 OpenAI Chat Completions 的自定义请求地址，会按原样发送请求。Agent 使用 Pi 协议；若服务提供 Anthropic Messages 端点，请选择「Anthropic 兼容格式」。
            </div>
          )}
          <SettingsInput
            label="供应商名称"
            value={name}
            onChange={setName}
            placeholder="例如: My Anthropic"
            required
          />
          {/* 订阅 provider 的请求地址由 Pi SDK 内置管理，无需用户填写 */}
          {!isSubscriptionProvider && (
            <SettingsInput
              label={getUrlInputLabel(provider)}
              value={baseUrl}
              onChange={setBaseUrl}
              onBlur={handleBaseUrlBlur}
              placeholder={getUrlInputPlaceholder(provider)}
              description={baseUrl.trim() ? `预览：${buildPreviewUrl(baseUrl, provider)}` : undefined}
            />
          )}
          {/* API Key + 测试连接同行 */}
          <div className="px-4 py-3 space-y-2">
            <div className="flex items-center justify-between">
              <div className="text-sm font-medium text-foreground">
                {isCodexProvider ? 'ChatGPT 登录' : isGithubCopilotProvider ? 'GitHub Copilot 登录' : isXaiProvider ? 'xAI 登录' : isZhipuTeamProvider ? '智谱团队版凭证' : 'API Key'}
              </div>
              {/* 订阅 OAuth 无标准 API Key 测试路径，隐藏测试按钮 */}
              {!isSubscriptionProvider && (
                <Button
                  variant="outline"
                  size="sm"
                  type="button"
                  onClick={handleTest}
                  disabled={testing || !hasRequiredSecret || !baseUrl.trim()}
                  className="h-7 text-xs"
                >
                  {testing ? (
                    <Loader2 size={12} className="animate-spin" />
                  ) : (
                    <Zap size={12} />
                  )}
                  <span>测试连接</span>
                </Button>
              )}
            </div>
            {isCodexProvider ? (
              <div className="space-y-2">
                <Button
                  variant="outline"
                  size="sm"
                  type="button"
                  onClick={() => void handleCodexLogin('browser')}
                  disabled={codexLoggingIn}
                  className="w-full"
                >
                  {codexLoggingIn ? <Loader2 size={14} className="animate-spin" /> : <Zap size={14} />}
                  <span>{codexLoggingIn ? '等待授权完成…' : hasRequiredSecret ? '重新登录 ChatGPT' : '用 ChatGPT 登录'}</span>
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  onClick={() => void handleCodexLogin('device_code')}
                  disabled={codexLoggingIn}
                  className="w-full text-muted-foreground"
                >
                  使用设备码登录（浏览器无法使用系统代理时）
                </Button>
                {codexLoggingIn && (
                  <Button variant="ghost" size="sm" type="button" onClick={handleCancelCodexLogin} className="w-full text-muted-foreground">
                    取消登录
                  </Button>
                )}
                {codexDeviceCode && (
                  <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground space-y-2">
                    <div>在任意可访问网络的浏览器中打开链接，并输入设备码：<span className="font-mono font-medium text-foreground">{codexDeviceCode.userCode}</span></div>
                    <a href={codexDeviceCode.verificationUri} target="_blank" rel="noreferrer" className="text-primary hover:underline">打开 ChatGPT 授权页面</a>
                    {codexDeviceCode.qrCodeData && <img src={codexDeviceCode.qrCodeData} alt="ChatGPT 设备码授权二维码" className="h-28 w-28 rounded bg-white p-1" />}
                  </div>
                )}
                {hasRequiredSecret ? (
                  <div className="flex items-center gap-1.5 text-xs text-emerald-600">
                    <CheckCircle2 size={12} className="shrink-0" />
                    <span>已登录 ChatGPT 订阅{codexCredentials?.accountId ? `（账号 ${codexCredentials.accountId.slice(0, 8)}…）` : ''}</span>
                  </div>
                ) : <div className="text-xs text-muted-foreground">Proma 会代理 token 请求；系统浏览器授权页仍需使用可访问 OpenAI 的网络。可改用设备码并在另一台设备完成授权。</div>}
              </div>
            ) : isGithubCopilotProvider ? (
              <div className="space-y-2">
                <Input
                  value={githubCopilotEnterpriseUrl}
                  onChange={(event) => setGithubCopilotEnterpriseUrl(event.target.value)}
                  placeholder="GitHub Enterprise Server 域名（可选，例如 github.company.com）"
                  disabled={githubCopilotLoggingIn}
                />
                <Button
                  variant="outline"
                  size="sm"
                  type="button"
                  onClick={handleGithubCopilotLogin}
                  disabled={githubCopilotLoggingIn}
                  className="w-full"
                >
                  {githubCopilotLoggingIn ? <Loader2 size={14} className="animate-spin" /> : <Zap size={14} />}
                  <span>{githubCopilotLoggingIn ? '等待 GitHub 授权完成…' : hasRequiredSecret ? '重新登录 GitHub Copilot' : '用 GitHub Copilot 登录'}</span>
                </Button>
                {githubCopilotLoggingIn && (
                  <Button variant="ghost" size="sm" type="button" onClick={handleCancelGithubCopilotLogin} className="w-full text-muted-foreground">
                    取消登录
                  </Button>
                )}
                {githubCopilotDeviceCode && (
                  <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground space-y-2">
                    <div>在 GitHub 授权页面输入设备码：<span className="font-mono font-medium text-foreground">{githubCopilotDeviceCode.userCode}</span></div>
                    <a href={githubCopilotDeviceCode.verificationUri} target="_blank" rel="noreferrer" className="text-primary hover:underline">打开 GitHub 授权页面</a>
                    {githubCopilotDeviceCode.qrCodeData && <img src={githubCopilotDeviceCode.qrCodeData} alt="GitHub Copilot 设备码授权二维码" className="h-28 w-28 rounded bg-white p-1" />}
                  </div>
                )}
                {hasRequiredSecret ? (
                  <div className="flex items-center gap-1.5 text-xs text-emerald-600">
                    <CheckCircle2 size={12} className="shrink-0" />
                    <span>已登录 GitHub Copilot 订阅（{githubCopilotCredentials?.availableModelIds.length ?? 0} 个可用模型）</span>
                  </div>
                ) : <div className="text-xs text-muted-foreground">Proma 会通过 GitHub device-code 绑定 Copilot 订阅，并按你的套餐和组织策略只显示可用模型。</div>}
              </div>
            ) : isXaiProvider ? (
              <div className="space-y-2">
                <Button
                  variant="outline"
                  size="sm"
                  type="button"
                  onClick={handleXaiLogin}
                  disabled={xaiLoggingIn}
                  className="w-full"
                >
                  {xaiLoggingIn ? <Loader2 size={14} className="animate-spin" /> : <Zap size={14} />}
                  <span>{xaiLoggingIn ? '等待浏览器授权…' : hasRequiredSecret ? '重新登录 xAI' : '用 xAI 登录'}</span>
                </Button>
                {xaiLoggingIn && (
                  <Button variant="ghost" size="sm" type="button" onClick={handleCancelXaiLogin} className="w-full text-muted-foreground">
                    取消登录
                  </Button>
                )}
                {xaiDeviceCode && (
                  <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground space-y-2">
                    <div>若浏览器未自动填入授权码，请输入：<span className="font-mono font-medium text-foreground">{xaiDeviceCode.userCode}</span></div>
                    <a href={xaiDeviceCode.verificationUri} target="_blank" rel="noreferrer" className="text-primary hover:underline">
                      打开 xAI 授权页面
                    </a>
                    {xaiDeviceCode.qrCodeData && <img src={xaiDeviceCode.qrCodeData} alt="xAI 设备码授权二维码" className="h-28 w-28 rounded bg-white p-1" />}
                  </div>
                )}
                {hasRequiredSecret ? (
                  <div className="flex items-center gap-1.5 text-xs text-emerald-600">
                    <CheckCircle2 size={12} className="shrink-0" />
                    <span>已登录 xAI（Grok）订阅</span>
                  </div>
                ) : <div className="text-xs text-muted-foreground">Proma 会代理设备码与 token 请求；授权页由系统浏览器打开。若浏览器无可用代理，可扫码在另一台设备完成授权。</div>}
              </div>
            ) : isZhipuTeamProvider ? (
              <div className="space-y-2">
                <div className="relative">
                  <Input
                    type={showApiKey ? 'text' : 'password'}
                    value={zhipuTeamSecret.apiKey}
                    onChange={(e) => updateZhipuTeamSecret({ apiKey: e.target.value })}
                    placeholder="API Token"
                    required={!isEdit}
                    className="pr-10"
                  />
                  <button
                    type="button"
                    onClick={() => setShowApiKey(!showApiKey)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-muted-foreground hover:text-foreground transition-colors"
                    tabIndex={-1}
                    title={showApiKey ? '隐藏凭证' : '显示凭证'}
                  >
                    {showApiKey ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <Input
                    value={zhipuTeamSecret.organization}
                    onChange={(e) => updateZhipuTeamSecret({ organization: e.target.value })}
                    placeholder="组织 ID（可选）"
                  />
                  <Input
                    value={zhipuTeamSecret.project}
                    onChange={(e) => updateZhipuTeamSecret({ project: e.target.value })}
                    placeholder="项目 ID（可选）"
                  />
                </div>
                <div className="text-xs text-muted-foreground">
                  组织 ID 和项目 ID 可在{' '}
                  <a
                    href="https://bigmodel.cn/usercenter/proj-mgmt/org-mgmt"
                    target="_blank"
                    rel="noreferrer"
                    className="text-primary hover:underline"
                  >
                    智谱组织与项目管理
                  </a>
                  {' '}查看；不填写时使用 API Token 的默认组织与项目上下文查询。
                </div>
              </div>
            ) : (
              <div className="relative">
                <Input
                  type={showApiKey ? 'text' : 'password'}
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={getApiKeyPlaceholder(provider, isEdit)}
                  required={!isEdit}
                  className="pr-10"
                />
                <button
                  type="button"
                  onClick={() => setShowApiKey(!showApiKey)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-muted-foreground hover:text-foreground transition-colors"
                  tabIndex={-1}
                >
                  {showApiKey ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
            )}
            {testResult && (
              <div className={cn(
                'flex items-start gap-1.5 text-xs',
                testResult.success ? 'text-emerald-600' : 'text-destructive'
              )}>
                {testResult.success
                  ? <CheckCircle2 size={12} className="mt-0.5 shrink-0" />
                  : <XCircle size={12} className="mt-0.5 shrink-0" />}
                <span className="min-w-0 break-all">{testResult.message}</span>
              </div>
            )}
          </div>
          <SettingsToggle
            label="启用此配置"
            description="关闭后该配置的模型不会在选择列表中出现"
            checked={enabled}
            onCheckedChange={setEnabled}
          />
        </SettingsCard>
      </SettingsSection>

      {/* 千问 Token Plan 订阅额度登录：严格只在编辑模式出现 */}
      {showQianwenQuotaLogin && (
        <SettingsSection
          title="订阅额度（可选）"
          description="登录千问账号后，可在该渠道的额度徽标中查看个人版/团队版订阅额度"
        >
          <SettingsCard divided={false}>
            <div className="space-y-3 px-4 py-3">
              <p className="text-xs text-muted-foreground">
                该登录只用于读取订阅额度，模型调用仍使用上方 API Key；两者分开加密保存，登录不会覆盖 sk-sp Key。
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  type="button"
                  onClick={() => void handleQianwenLogin()}
                  disabled={qianwenLoggingIn}
                >
                  {qianwenLoggingIn ? <Loader2 size={14} className="animate-spin" /> : <Zap size={14} />}
                  <span>{qianwenLoggingIn ? '等待授权完成…' : qianwenLoggedIn ? '重新登录千问账号' : '登录千问账号'}</span>
                </Button>
                {qianwenLoggingIn ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    type="button"
                    onClick={handleCancelQianwenLogin}
                    className="text-muted-foreground"
                  >
                    取消登录
                  </Button>
                ) : qianwenLoggedIn ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    type="button"
                    onClick={() => void handleClearQianwenLogin()}
                    className="text-muted-foreground hover:text-destructive"
                  >
                    清除登录
                  </Button>
                ) : null}
              </div>
              {qianwenLoggedIn && (
                <div className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2">
                  <div className="space-y-0.5">
                    <div className="text-xs font-medium">凭据失效时后台静默续期</div>
                    <div className="text-[11px] text-muted-foreground">
                      上游拒绝旧凭据时，在后台隐藏窗口内自动重跑授权；网页登录态有效时全程无感完成，失效时静默放弃且不弹窗打扰。
                    </div>
                  </div>
                  <Switch
                    checked={qianwenAutoRenew ?? Boolean(channel?.planQuotaAutoRenew)}
                    onCheckedChange={(value) => void handleQianwenAutoRenewChange(value)}
                    aria-label="凭据失效时后台静默续期"
                  />
                </div>
              )}
              {qianwenDeviceCode && (
                <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground space-y-2">
                  <div>已打开应用内授权窗口；网页登录态有效时会自动完成授权。也可手动打开链接：</div>
                  <a
                    href={qianwenDeviceCode.verificationUri}
                    target="_blank"
                    rel="noreferrer"
                    className="block break-all text-primary hover:underline"
                  >
                    打开千问授权页面
                  </a>
                  {qianwenDeviceCode.qrCodeData && (
                    <img
                      src={qianwenDeviceCode.qrCodeData}
                      alt="千问账号授权二维码"
                      className="h-28 w-28 rounded bg-white p-1"
                    />
                  )}
                </div>
              )}
              {qianwenLoggedIn ? (
                <div className="flex items-center gap-1.5 text-xs text-emerald-600">
                  <CheckCircle2 size={12} className="shrink-0" />
                  <span>已登录千问账号，额度徽标将显示个人版/团队版订阅额度</span>
                </div>
              ) : (
                <div className="text-xs text-muted-foreground">
                  未登录时额度徽标会提示先登录；凭据过期后需要重新登录。
                </div>
              )}
            </div>
          </SettingsCard>
        </SettingsSection>
      )}

      {/* 已启用模型 */}
      <SettingsSection
        title="已启用模型"
        description={enabledModels.length > 0 ? `${enabledModels.length} 个模型 · 点击能力标签可调整上下文、模态与思考` : undefined}
      >
        <SettingsCard divided={false}>
          {hasMultipleEnabledCategories && (
            <div className="flex flex-wrap items-center gap-1 border-b border-border/50 px-3.5 py-2">
              {CATEGORY_FILTER_ORDER.map((cat) => {
                const count = cat === 'all' ? enabledModels.length : enabledCategoryCounts[cat]
                if (cat !== 'all' && count === 0) return null
                const active = enabledCategoryFilter === cat
                return (
                  <button
                    key={`en-${cat}`}
                    type="button"
                    onClick={() => setEnabledCategoryFilter(cat)}
                    className={cn(
                      'inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors',
                      active
                        ? 'bg-primary/12 text-primary'
                        : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                    )}
                  >
                    <span>{cat === 'all' ? '全部' : MODEL_CATEGORY_META[cat].label}</span>
                    <span className="tabular-nums opacity-75">{count}</span>
                  </button>
                )
              })}
            </div>
          )}

          {enabledModels.length === 0 ? (
            <div className="px-4 py-8 text-center text-sm text-muted-foreground">
              还没有启用任何模型，从下方可用模型中选择或手动添加
            </div>
          ) : (
            <div className="divide-y divide-border/50">
              {filteredEnabledModels.map((model) => (
                <div
                  key={model.id}
                  className="flex items-center gap-2.5 px-4 py-2.5 group hover:bg-muted/25 transition-colors"
                >
                  <CheckCircle2 size={14} className="text-emerald-500 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-foreground">
                      {model.name}
                    </div>
                    {model.name !== model.id && (
                      <div className="truncate font-mono text-[11px] text-muted-foreground">
                        {model.id}
                      </div>
                    )}
                  </div>
                  <ModelCapabilityBadges
                    model={model}
                    summary={capabilitySummaries[model.id]}
                    onOpenCapabilities={() => setCapabilitiesModelId(model.id)}
                  />
                  <button
                    type="button"
                    onClick={() => setCapabilitiesModelId(model.id)}
                    className="rounded-md p-1 text-muted-foreground/70 hover:bg-muted/60 hover:text-foreground transition-colors"
                    title="模型能力设置"
                  >
                    <SlidersHorizontal size={13} />
                  </button>
                  <button
                    type="button"
                    onClick={() => handleToggleModel(model.id)}
                    className="rounded-md p-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive transition-colors opacity-0 group-hover:opacity-100 focus:opacity-100"
                    title="取消启用"
                  >
                    <X size={13} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </SettingsCard>
      </SettingsSection>

      {/* 可用模型 */}
      <SettingsSection
        title="可用模型"
        description="支持对话、图像、视频与音频模型，点击即可启用"
        action={
          <Button
            variant="outline"
            size="sm"
            type="button"
            onClick={handleFetchModels}
            disabled={fetchingModels || !hasRequiredSecret || (!isSubscriptionProvider && !baseUrl.trim())}
            className="h-7 text-xs gap-1.5"
          >
            {fetchingModels ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <Download size={12} />
            )}
            <span>从供应商获取</span>
          </Button>
        }
      >
        {/* 拉取结果提示 */}
        {fetchResult && (
          <div className={cn(
            'flex items-center gap-1.5 text-xs px-1',
            fetchResult.success ? 'text-emerald-600 dark:text-emerald-400' : 'text-destructive'
          )}>
            {fetchResult.success ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
            <span>{fetchResult.message}</span>
          </div>
        )}

        <SettingsCard divided={false}>
          {/* 分类筛选与搜索栏 */}
          {(hasMultipleAvailableCategories || disabledModels.length > 5) && (
            <div className="space-y-2 border-b border-border/50 px-3.5 py-2.5">
              {hasMultipleAvailableCategories && (
                <div className="flex flex-wrap items-center gap-1">
                  {CATEGORY_FILTER_ORDER.map((cat) => {
                    const count = cat === 'all' ? disabledModels.length : availableCategoryCounts[cat]
                    if (cat !== 'all' && count === 0) return null
                    const active = availableCategoryFilter === cat
                    return (
                      <button
                        key={`av-${cat}`}
                        type="button"
                        onClick={() => setAvailableCategoryFilter(cat)}
                        className={cn(
                          'inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors',
                          active
                            ? 'bg-primary/12 text-primary'
                            : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                        )}
                      >
                        <span>{cat === 'all' ? '全部' : MODEL_CATEGORY_META[cat].label}</span>
                        <span className="tabular-nums opacity-75">{count}</span>
                      </button>
                    )
                  })}
                </div>
              )}
              {disabledModels.length > 5 && (
                <div className="relative">
                  <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    value={modelFilter}
                    onChange={(e) => setModelFilter(e.target.value)}
                    placeholder="搜索可用模型 ID 或名称..."
                    className="h-8 text-sm pl-8"
                  />
                </div>
              )}
            </div>
          )}

          {/* 可用模型计数 */}
          {disabledModels.length > 0 && (
            <div className="px-4 pt-2 pb-1 text-[11px] text-muted-foreground tabular-nums">
              {modelFilter.trim() || availableCategoryFilter !== 'all'
                ? `${availableModels.length} / ${disabledModels.length} 个可用模型`
                : `${disabledModels.length} 个可用模型`}
            </div>
          )}

          <ScrollArea className={availableModels.length > 8 ? 'h-[280px]' : undefined}>
            <div className="divide-y divide-border/50">
              {availableModels.map((model) => {
                const category = getEffectiveModelCategory(model, capabilitySummaries[model.id])
                const catMeta = MODEL_CATEGORY_META[category]
                const CatIcon = catMeta.icon
                return (
                  <div
                    key={model.id}
                    className="flex items-center gap-2.5 px-4 py-2.5 group cursor-pointer hover:bg-muted/30 transition-colors"
                    onClick={() => handleToggleModel(model.id)}
                  >
                    <Plus size={14} className="text-muted-foreground group-hover:text-primary shrink-0 transition-colors" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm text-foreground">
                        {model.name}
                      </div>
                      {model.name !== model.id && (
                        <div className="truncate font-mono text-[11px] text-muted-foreground">
                          {model.id}
                        </div>
                      )}
                    </div>
                    {category !== 'chat' && (
                      <span className={cn(
                        'inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium',
                        catMeta.badgeClass,
                      )}>
                        <CatIcon size={10} />
                        {catMeta.label}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); setCapabilitiesModelId(model.id) }}
                      className="rounded-md p-1 text-muted-foreground/70 hover:bg-muted/60 hover:text-foreground transition-colors opacity-0 group-hover:opacity-100 focus:opacity-100"
                      title="模型能力设置"
                    >
                      <SlidersHorizontal size={13} />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); handleRemoveModel(model.id) }}
                      className="rounded-md p-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive transition-colors opacity-0 group-hover:opacity-100 focus:opacity-100"
                      title="删除"
                    >
                      <X size={13} />
                    </button>
                  </div>
                )
              })}

              {/* 搜索无结果提示 */}
              {(modelFilter.trim() || availableCategoryFilter !== 'all') && availableModels.length === 0 && (
                <div className="px-4 py-6 text-center text-sm text-muted-foreground">
                  未找到匹配的模型
                </div>
              )}

              {/* 无可用模型提示 */}
              {!modelFilter.trim() && availableCategoryFilter === 'all' && disabledModels.length === 0 && models.length > 0 && (
                <div className="px-4 py-6 text-center text-sm text-muted-foreground">
                  所有模型已启用
                </div>
              )}
            </div>
          </ScrollArea>

          {/* 手动添加模型 */}
          <div className="flex items-center gap-2 border-t border-border/50 bg-muted/15 px-3.5 py-2.5">
            <div className="relative flex-1">
              <Input
                value={newModelId}
                onChange={(e) => setNewModelId(e.target.value)}
                placeholder="模型 ID（如 claude-opus-4-6 / gpt-image-1 / sora-2 / whisper-1）"
                className="h-8 pr-16 font-mono text-xs"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    handleAddModel()
                  }
                }}
              />
              {newModelPreviewCategory && (
                <span className={cn(
                  'pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded px-1.5 py-0.5 text-[10px] font-medium',
                  MODEL_CATEGORY_META[newModelPreviewCategory].badgeClass,
                )}>
                  {MODEL_CATEGORY_META[newModelPreviewCategory].label}
                </span>
              )}
            </div>
            <Input
              value={newModelName}
              onChange={(e) => setNewModelName(e.target.value)}
              placeholder="显示名称（可选）"
              className="w-40 h-8 text-xs"
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  handleAddModel()
                }
              }}
            />
            <Button
              variant="secondary"
              size="sm"
              type="button"
              onClick={handleAddModel}
              disabled={!newModelId.trim()}
              className="h-8 shrink-0 gap-1 px-2.5 text-xs"
            >
              <Plus size={14} />
              <span>添加</span>
            </Button>
          </div>
        </SettingsCard>
      </SettingsSection>

      {/* 第三方 Base URL 风险确认 */}
      <AlertDialog
        open={showBaseUrlRiskDialog}
        onOpenChange={(open) => {
          setShowBaseUrlRiskDialog(open)
          if (!open) setPendingRiskAction(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认使用第三方中转站？</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2">
                <p>该地址并非当前供应商的官方默认 Base URL。中转站可能存在篡改对话内容和模型响应，存在中间人攻击、凭据泄露与隐私风险。</p>
                <p>其协议适配也可能导致上下文窗口、工具调用、多模态或流式内容显示异常。请仅使用你信赖的服务，并先用非敏感内容测试。</p>
                <p>Proma 仅作为本地 Agent 执行环境：配置、会话等本地数据均存储在你的设备上，Proma 本身不会额外构成数据风险。</p>
                <p>
                  如你正在寻求更好的选择，欢迎使用{' '}
                  <a
                    href="https://proma.cool/download"
                    target="_blank"
                    rel="noreferrer"
                    className="font-medium text-primary underline underline-offset-2 hover:text-primary/80"
                  >
                    Proma 商业版
                  </a>
                  ：提供安全、稳定、优惠的内置模型选择，保证更好的体验，同时保留你自由配置第三方渠道的权利。
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={handleBaseUrlRiskAcknowledgement}>
              知晓并愿意承担风险
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 退出拦截弹窗 */}
      <AlertDialog open={showExitDialog} onOpenChange={setShowExitDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>放弃未保存的更改？</AlertDialogTitle>
            <AlertDialogDescription>
              {hasNoModels
                ? '当前尚未配置模型，建议先配置模型再保存。'
                : '您填写的内容尚未保存，确定要放弃编辑吗？'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={handleDiscard}>放弃编辑</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleSaveAndClose}
              disabled={saving || !name.trim() || !hasRequiredSecret}
            >
              {saving ? <><Loader2 size={14} className="animate-spin" /> 保存中...</> : '保存并关闭'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 模型能力手动设置 */}
      <ModelCapabilitiesDialog
        model={models.find((m) => m.id === capabilitiesModelId) ?? null}
        provider={provider}
        onClose={() => setCapabilitiesModelId(null)}
        onChange={handleModelCapabilitiesChange}
      />
    </div>
  )
}
