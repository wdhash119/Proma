/**
 * Bridge 日志脱敏 BDD 测试。
 *
 * 验证 redactSensitiveLogText / redactSensitiveLogValue 能正确脱敏
 * 包含 sk- 密钥、api_key、Authorization header 等敏感信息。
 */

import { describe, expect, test } from 'bun:test'
import { redactSensitiveLogText, redactSensitiveLogValue } from './bridge-log-redaction'

describe('Bridge 日志脱敏', () => {
  test('Given 键值、Authorization header 和 query token When 输出文本日志 Then 保留诊断字段并脱敏秘密', () => {
    const log = redactSensitiveLogText(
      'clientId=ding-client clientSecret=ding-secret authorization: Bearer bearer-token https://example.test?access_token=url-token',
    )

    expect(log).toContain('clientId=ding-client')
    expect(log).toContain('clientSecret=[REDACTED]')
    expect(log).toContain('authorization: [REDACTED]')
    expect(log).toContain('access_token=[REDACTED]')
    expect(log).not.toContain('ding-secret')
    expect(log).not.toContain('bearer-token')
    expect(log).not.toContain('url-token')
  })

  test('Given 含凭证的 SDK 错误和回调载荷 When 输出日志 Then 递归脱敏并保留非敏感字段', () => {
    const error = new Error('request failed: apiKey=api-key-value')
    const redacted = redactSensitiveLogValue({
      clientId: 'ding-client',
      clientSecret: 'ding-secret',
      accessToken: 'access-token',
      authorization: 'Bearer bearer-token',
      nested: { sessionWebhook: 'https://example.test/webhook?token=webhook-token' },
      error,
    }) as Record<string, unknown>

    expect(redacted).toMatchObject({
      clientId: 'ding-client',
      clientSecret: '[REDACTED]',
      accessToken: '[REDACTED]',
      authorization: '[REDACTED]',
      nested: { sessionWebhook: '[REDACTED]' },
    })
    expect(JSON.stringify(redacted)).not.toContain('ding-secret')
    expect(JSON.stringify(redacted)).not.toContain('access-token')
    expect(JSON.stringify(redacted)).not.toContain('webhook-token')
    expect(JSON.stringify(redacted)).not.toContain('api-key-value')
  })
})

describe('bridge-log-redaction > Given 包含 sk- 密钥的错误文本 When 脱敏 Then 密钥被替换', () => {
  test('sk-xxx 被替换为 [REDACTED]', () => {
    const input = 'Error: api_key=sk-abc123def456 failed'
    const output = redactSensitiveLogText(input)
    expect(output).not.toContain('sk-abc123def456')
    expect(output).toContain('[REDACTED]')
  })

  test('JSON 中的 api_key 字段被脱敏', () => {
    const input = '{"api_key": "sk-proj-xxxx", "model": "gpt-4"}'
    const output = redactSensitiveLogText(input)
    expect(output).not.toContain('sk-proj-xxxx')
    expect(output).toContain('[REDACTED]')
    expect(output).toContain('gpt-4')
  })
})

describe('bridge-log-redaction > Given 包含 Authorization header When 脱敏 Then Bearer token 被替换', () => {
  test('Authorization: Bearer xxx 被脱敏', () => {
    const input = 'Authorization: Bearer sk-abc123'
    const output = redactSensitiveLogText(input)
    expect(output).not.toContain('sk-abc123')
    expect(output).toContain('[REDACTED]')
  })
})

describe('bridge-log-redaction > Given 包含 URL query token When 脱敏 Then token 被替换', () => {
  test('access_token=xxx 被脱敏', () => {
    const input = 'https://api.example.com?access_token=secret123&foo=bar'
    const output = redactSensitiveLogText(input)
    expect(output).not.toContain('secret123')
    expect(output).toContain('[REDACTED]')
  })
})

describe('bridge-log-redaction > Given 包含 client_secret When 脱敏 Then 值被替换', () => {
  test('client_secret=xxx 被脱敏', () => {
    const input = 'client_secret=supersecret123'
    const output = redactSensitiveLogText(input)
    expect(output).not.toContain('supersecret123')
    expect(output).toContain('[REDACTED]')
  })
})

describe('bridge-log-redaction > Given Error 对象 When redactSensitiveLogValue Then message 被脱敏', () => {
  test('Error.message 中的密钥被脱敏', () => {
    const error = new Error('Failed with api_key=sk-abc123')
    const result = redactSensitiveLogValue(error) as { message: string }
    expect(result.message).not.toContain('sk-abc123')
    expect(result.message).toContain('[REDACTED]')
  })
})

describe('bridge-log-redaction > Given 普通文本 When 脱敏 Then 不变', () => {
  test('无敏感信息时原样返回', () => {
    const input = 'Agent completed successfully in 3.2s'
    expect(redactSensitiveLogText(input)).toBe(input)
  })
})

describe('bridge-log-redaction > Given 嵌套对象 When redactSensitiveLogValue Then 敏感字段被脱敏', () => {
  test('嵌套的 api_key 字段被脱敏', () => {
    const input = { config: { api_key: 'sk-xxx', model: 'gpt-4' }, status: 'ok' }
    const result = redactSensitiveLogValue(input) as { config: { api_key: string; model: string }; status: string }
    expect(result.config.api_key).toBe('[REDACTED]')
    expect(result.config.model).toBe('gpt-4')
    expect(result.status).toBe('ok')
  })
})