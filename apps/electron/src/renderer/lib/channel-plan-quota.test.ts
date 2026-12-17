import { describe, expect, test } from 'bun:test'
import { PROVIDER_DEFAULT_URLS, type ChannelPlanQuotaResult, type ProviderType } from '@proma/shared'
import { supportsChannelPlanQuota, isQianwenQuotaLoginActionable } from './channel-plan-quota'

const PAID_PROVIDERS: ProviderType[] = [
  'anthropic',
  'openai',
  'openai-responses',
  'deepseek',
  'google',
  'kimi-api',
  'kimi-coding',
  'opencode-go-openai',
  'zhipu',
  'zhipu-coding',
  'zhipu-coding-team',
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
  'openai-codex',
  'github-copilot',
  'xai',
]

describe('付费与订阅渠道额度入口覆盖', () => {
  test.each(PAID_PROVIDERS)('Given 内置付费渠道 %s When 检查额度入口 Then 显示独立额度状态', (provider) => {
    expect(supportsChannelPlanQuota({ provider, baseUrl: PROVIDER_DEFAULT_URLS[provider] })).toBe(true)
  })

  test('Given 无法确认计费方式的自定义/兼容渠道 When 检查 Then 不显示无意义额度徽标', () => {
    expect(supportsChannelPlanQuota({ provider: 'custom', baseUrl: 'http://localhost:8080/v1' })).toBe(false)
    expect(supportsChannelPlanQuota({ provider: 'anthropic-compatible', baseUrl: 'https://gateway.example.com' })).toBe(false)
  })

  test('Given 自定义协议但明确使用 Kimi Coding 地址 When 检查 Then 保留真实额度查询入口', () => {
    expect(supportsChannelPlanQuota({ provider: 'custom', baseUrl: 'https://api.kimi.com/coding/v1' })).toBe(true)
  })
})

/**
 * 徽标续期入口的展示契约：只认结构化 requiresLogin 标记，
 * 只属于千问 Token Plan 两个 provider，不做失败文案匹配。
 */

function quota(overrides: Partial<ChannelPlanQuotaResult> = {}): ChannelPlanQuotaResult {
  return {
    supported: false,
    provider: 'qianwen-token-plan',
    windows: [],
    updatedAt: 0,
    ...overrides,
  }
}

describe('isQianwenQuotaLoginActionable', () => {
  test('Given 千问渠道凭据过期 When 判断 Then 展示续期入口', () => {
    for (const provider of ['qianwen-token-plan', 'qianwen-token-plan-openai'] as ProviderType[]) {
      expect(isQianwenQuotaLoginActionable(quota({ requiresLogin: true }), provider)).toBe(true)
    }
  })

  test('Given 额度尚未返回 When 判断 Then 不展示入口', () => {
    expect(isQianwenQuotaLoginActionable(null, 'qianwen-token-plan')).toBe(false)
  })

  test('Given 查询成功 When 判断 Then 不展示入口', () => {
    expect(isQianwenQuotaLoginActionable(quota({ supported: true, requiresLogin: true }), 'qianwen-token-plan')).toBe(false)
  })

  test('Given 网络失败而非登录失效 When 判断 Then 不展示入口', () => {
    expect(isQianwenQuotaLoginActionable(quota({ message: '千问额度查询失败，请检查网络或代理后重试' }), 'qianwen-token-plan')).toBe(false)
  })

  test('Given 非千问 Token Plan 渠道 When 判断 Then 不展示入口', () => {
    for (const provider of ['qianwen', 'qianwen-anthropic', 'qwen-token-plan', 'openai'] as ProviderType[]) {
      expect(isQianwenQuotaLoginActionable(quota({ requiresLogin: true }), provider)).toBe(false)
    }
  })
})
