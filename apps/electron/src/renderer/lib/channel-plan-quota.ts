import type { Channel, ChannelPlanQuotaResult, ProviderType, QianwenOAuthLoginResult } from '@proma/shared'

const PLAN_QUOTA_PROVIDERS = new Set<ProviderType>([
  'anthropic',
  'openai',
  'openai-responses',
  'deepseek',
  'google',
  'kimi-api',
  'kimi-coding',
  'opencode-go-openai',
  'minimax',
  'doubao-api',
  'qwen',
  'qwen-anthropic',
  'qwen-token-plan',
  'qianwen',
  'qianwen-anthropic',
  'qianwen-token-plan',
  'qianwen-token-plan-openai',
  'xiaomi',
  'xiaomi-token-plan',
  'zhipu',
  'zhipu-coding',
  'zhipu-coding-team',
  'openai-codex',
  'github-copilot',
  'xai',
])

/**
 * 内置付费/订阅渠道都展示独立额度状态。
 * 有官方查询接口的渠道返回真实余额；其余渠道由主进程返回明确的不可用原因，
 * 不根据本地用量伪造余额。custom/兼容网关无法判断是否计费，默认不展示。
 */

export function supportsChannelPlanQuota(channel: Pick<Channel, 'provider' | 'baseUrl'> | null | undefined): boolean {
  if (!channel) return false
  if (PLAN_QUOTA_PROVIDERS.has(channel.provider)) return true
  return channel.baseUrl.includes('api.kimi.com/coding')
}

/**
 * 千问额度失败是否可经重新登录恢复（驱动徽标「续期/登录」入口）。
 * 只认主进程的结构化 requiresLogin 标记，不做文案匹配；
 * 网络/限流等非登录失败不展示入口，避免误导用户反复授权。
 */
export function isQianwenQuotaLoginActionable(
  quota: ChannelPlanQuotaResult | null,
  provider: ProviderType,
): boolean {
  if (provider !== 'qianwen-token-plan' && provider !== 'qianwen-token-plan-openai') return false
  return quota !== null && !quota.supported && quota.requiresLogin === true
}

/**
 * 一键续期千问额度登录：重跑 device-code 授权（主进程在应用内持久 profile
 * 窗口打开授权页，网页登录态存活时自动完成），成功后只更新额度凭据，
 * 不触碰推理用的 sk-sp Key；同时清除额度缓存让徽标立即重查。
 */
export async function renewQianwenPlanQuota(channel: Pick<Channel, 'id'>): Promise<QianwenOAuthLoginResult> {
  const result = await window.electronAPI.qianwenOAuthLogin()
  if (!result.success || !result.credentials) return result
  await window.electronAPI.updateChannel(channel.id, { planQuotaCredential: result.credentials })
  invalidateChannelPlanQuota(channel.id)
  return result
}

const PLAN_QUOTA_CACHE_MS = 60 * 1000
const PLAN_QUOTA_ERROR_CACHE_MS = 15 * 1000

interface CachedPlanQuota {
  result: ChannelPlanQuotaResult
  /** 渠道凭据更新时递增，避免同一 channelId 换号后沿用旧账号额度。 */
  channelUpdatedAt?: number
}

const quotaCache = new Map<string, CachedPlanQuota>()
const inflightRequests = new Map<string, Promise<ChannelPlanQuotaResult>>()
const currentVersions = new Map<string, number | undefined>()

/**
 * 丢弃某渠道的额度缓存。
 *
 * 主进程在后台换了凭据（自动续期）时没有任何 IPC 返回值带回新额度，
 * 订阅 channel:changed 的界面要先清缓存再重查，否则会命中 60s 内的旧结果。
 */
export function invalidateChannelPlanQuota(channelId: string): void {
  quotaCache.delete(channelId)
}

function getCacheTtl(result: ChannelPlanQuotaResult): number {
  return result.supported ? PLAN_QUOTA_CACHE_MS : PLAN_QUOTA_ERROR_CACHE_MS
}

function getCachedPlanQuota(channelId: string, channelUpdatedAt?: number): ChannelPlanQuotaResult | null {
  const cached = quotaCache.get(channelId)
  if (!cached || cached.channelUpdatedAt !== channelUpdatedAt) return null
  if (Date.now() - cached.result.updatedAt >= getCacheTtl(cached.result)) return null
  return cached.result
}

export async function fetchChannelPlanQuota(
  channelId: string,
  channelUpdatedAt?: number,
): Promise<ChannelPlanQuotaResult> {
  currentVersions.set(channelId, channelUpdatedAt)
  const cached = getCachedPlanQuota(channelId, channelUpdatedAt)
  if (cached) return cached
  quotaCache.delete(channelId)

  // 同一渠道换号后不能复用旧凭据发起的 in-flight 请求。
  const requestKey = `${channelId}:${channelUpdatedAt ?? ''}`
  const inflight = inflightRequests.get(requestKey)
  if (inflight) return inflight

  const cacheIfCurrent = (result: ChannelPlanQuotaResult): ChannelPlanQuotaResult => {
    if (currentVersions.get(channelId) === channelUpdatedAt) {
      quotaCache.set(channelId, { result, channelUpdatedAt })
    }
    return result
  }

  const request = Promise.resolve()
    .then(() => window.electronAPI.getChannelPlanQuota(channelId))
    .then(cacheIfCurrent)
    .catch(() => {
      const result: ChannelPlanQuotaResult = {
        supported: false,
        provider: 'custom',
        windows: [],
        updatedAt: Date.now(),
        message: '订阅额度查询失败，请稍后重试',
      }
      return cacheIfCurrent(result)
    })
    .finally(() => {
      inflightRequests.delete(requestKey)
    })

  inflightRequests.set(requestKey, request)
  return request
}
