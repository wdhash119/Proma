import { describe, expect, test } from 'bun:test'
import {
  OPENCODE_GO_MODELS_URL,
  OPENCODE_GO_PLAN_QUOTA_URL,
  isOfficialOpenCodeGoBaseUrl,
  parseOpenCodeGoPlanQuotaResponse,
  resolveOpenCodeGoModelsUrl,
  resolveOpenCodeGoPlanQuotaUrl,
} from './opencode-go-plan-quota'

const NOW = Date.UTC(2026, 10, 21, 12, 0, 0)

describe('OpenCode Go 端点解析', () => {
  test('仅严格匹配官方 opencode.ai 域名', () => {
    expect(isOfficialOpenCodeGoBaseUrl('https://opencode.ai/inference/go/openai/v1')).toBe(true)
    expect(isOfficialOpenCodeGoBaseUrl('https://opencode.ai/inference/go/anthropic')).toBe(true)
    expect(isOfficialOpenCodeGoBaseUrl('')).toBe(true)
    expect(isOfficialOpenCodeGoBaseUrl('https://opencode.ai.evil.com/inference/go/openai/v1')).toBe(false)
    expect(isOfficialOpenCodeGoBaseUrl('https://proxy.example.com/v1')).toBe(false)
  })

  test('解析官方与代理的额度及模型列表地址', () => {
    expect(resolveOpenCodeGoPlanQuotaUrl('https://opencode.ai/inference/go/openai/v1')).toBe(OPENCODE_GO_PLAN_QUOTA_URL)
    expect(resolveOpenCodeGoPlanQuotaUrl('https://proxy.example.com/inference/go/openai/v1')).toBe(
      'https://proxy.example.com/inference/go/v1/usage',
    )
    expect(resolveOpenCodeGoModelsUrl('https://opencode.ai/inference/go/openai/v1')).toBe(OPENCODE_GO_MODELS_URL)
    expect(resolveOpenCodeGoModelsUrl('https://proxy.example.com/v1')).toBe('https://proxy.example.com/v1/models')
  })
})

describe('OpenCode Go 订阅额度响应解析', () => {
  test('解析官方 rolling / weekly / monthly 三个额度窗口', () => {
    const result = parseOpenCodeGoPlanQuotaResponse({
      usage: {
        rolling: { status: 'ok', percent: 30, resetsAt: '2026-11-21T15:00:00.000Z' },
        weekly: { status: 'rate-limited', percent: 100, resetsAt: '2026-11-23T00:00:00.000Z' },
        monthly: { status: 'ok', percent: 50, resetsAt: '2026-12-01T00:00:00.000Z' },
      },
    }, NOW)

    expect(result).toEqual({
      supported: true,
      provider: 'opencode-go-openai',
      planName: 'OpenCode Go',
      updatedAt: NOW,
      windows: [
        {
          type: '5h',
          label: '每 5 小时',
          usedPercent: 30,
          remainingPercent: 70,
          resetAt: Date.parse('2026-11-21T15:00:00.000Z'),
        },
        {
          type: 'weekly',
          label: '每周额度',
          usedPercent: 100,
          remainingPercent: 0,
          resetAt: Date.parse('2026-11-23T00:00:00.000Z'),
        },
        {
          type: 'custom',
          label: '每月额度',
          usedPercent: 50,
          remainingPercent: 50,
          resetAt: Date.parse('2026-12-01T00:00:00.000Z'),
        },
      ],
    })
  })

  test('响应缺少 usage 字段时透传服务端错误消息', () => {
    const result = parseOpenCodeGoPlanQuotaResponse({
      error: { message: 'Workspace does not have an active Go subscription' },
    }, NOW)

    expect(result.supported).toBe(false)
    expect(result.provider).toBe('opencode-go-openai')
    expect(result.message).toBe('Workspace does not have an active Go subscription')
  })
})
