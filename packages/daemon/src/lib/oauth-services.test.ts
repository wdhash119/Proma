/**
 * OAuth 服务纯逻辑 BDD 测试：凭据归一化、模型策略去重与取消接口幂等。
 *
 * 登录/刷新网络流程依赖真实 pi-ai Provider，这里不触网；先注册统一 electron mock，
 * 再动态加载服务模块，避免静态 import 抢占模块缓存。
 */
import { describe, expect, test } from 'bun:test'
import { reclaimEnvMocks } from './test-support/env-mocks'

reclaimEnvMocks()

const {
  normalizeCodexOAuthCredentials,
  cancelCodexOAuthLogin,
} = await import('./codex-oauth-service')
const {
  normalizeGithubCopilotOAuthCredentials,
  cancelGithubCopilotOAuthLogin,
} = await import('./github-copilot-oauth-service')
const {
  normalizeXaiOAuthCredentials,
  cancelXaiOAuthLogin,
} = await import('./xai-oauth-service')

describe('Codex OAuth 凭据归一化', () => {
  test('Given 完整 OAuth 字段 When normalize Then 保留 access/refresh/expires/accountId', () => {
    const normalized = normalizeCodexOAuthCredentials({
      type: 'oauth',
      access: 'a',
      refresh: 'r',
      expires: 123,
      accountId: 'acc',
      extra: 'ignored',
    })
    expect(normalized).toEqual({ access: 'a', refresh: 'r', expires: 123, accountId: 'acc' })
  })

  test('Given 缺少必要字段 When normalize Then 抛出中文错误', () => {
    expect(() => normalizeCodexOAuthCredentials({ access: 'a', refresh: 'r' })).toThrow('缺少 access、refresh 或 expires')
    expect(() => normalizeCodexOAuthCredentials(null)).toThrow('未返回有效凭据')
  })
})

describe('GitHub Copilot OAuth 凭据归一化', () => {
  test('Given 重复 availableModelIds When normalize Then 去重并保留可选 enterpriseUrl', () => {
    const normalized = normalizeGithubCopilotOAuthCredentials({
      type: 'oauth',
      access: 'a',
      refresh: 'r',
      expires: 10,
      availableModelIds: ['gpt-4o', 'claude-sonnet', 'gpt-4o'],
      enterpriseUrl: 'https://ghe.example.com',
    })
    expect(normalized.availableModelIds).toEqual(['gpt-4o', 'claude-sonnet'])
    expect(normalized.enterpriseUrl).toBe('https://ghe.example.com')
  })

  test('Given availableModelIds 缺失 When normalize Then 抛出不完整错误', () => {
    expect(() => normalizeGithubCopilotOAuthCredentials({
      type: 'oauth',
      access: 'a',
      refresh: 'r',
      expires: 10,
    })).toThrow('凭据不完整')
  })
})

describe('xAI OAuth 凭据归一化与取消接口', () => {
  test('Given 完整 OAuth 字段 When normalize Then 只返回 access/refresh/expires', () => {
    const normalized = normalizeXaiOAuthCredentials({
      type: 'oauth',
      access: 'a',
      refresh: 'r',
      expires: 99,
      scope: 'ignored',
    })
    expect(normalized).toEqual({ access: 'a', refresh: 'r', expires: 99 })
    expect(() => normalizeXaiOAuthCredentials({ access: 'a' })).toThrow('缺少 access、refresh 或 expires')
  })

  test('Given 没有进行中的登录 When 调用各 cancel Then 幂等不抛错', () => {
    expect(() => cancelCodexOAuthLogin()).not.toThrow()
    expect(() => cancelGithubCopilotOAuthLogin()).not.toThrow()
    expect(() => cancelXaiOAuthLogin()).not.toThrow()
  })
})
