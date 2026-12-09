/**
 * Bridge 日志脱敏 BDD 测试。
 *
 * 覆盖三类规则：
 *   1. 上下文规则（敏感键名 + 值、Authorization header、URL query）；
 *   2. 裸密钥兜底（sk- / ghp_ / github_pat_ / JWT），这是审查复现的 D1 缺陷：
 *      原实现只按键名识别，SDK 把凭证直接拼进错误消息时完全不脱敏；
 *   3. 幂等与不误伤：占位符不能被二次替换（D2 的 `[REDACTED]]` 畸形输出），
 *      含 `sk-` 的普通单词也不能被当成密钥。
 */

import { describe, expect, test } from 'bun:test'
import { redactSensitiveLogText, redactSensitiveLogValue } from './bridge-log-redaction'

describe('Bridge 日志脱敏 > 上下文规则', () => {
  test('Given 键值、Authorization header 和 query token When 输出文本日志 Then 全部替换且保留诊断字段', () => {
    const log = redactSensitiveLogText(
      'clientId=ding-client clientSecret=ding-secret authorization: Bearer bearer-token https://example.test?access_token=url-token',
    )

    expect(log).toBe(
      'clientId=ding-client clientSecret=[REDACTED] authorization: [REDACTED] https://example.test?access_token=[REDACTED]',
    )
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

    expect(redacted).toEqual({
      clientId: 'ding-client',
      clientSecret: '[REDACTED]',
      accessToken: '[REDACTED]',
      authorization: '[REDACTED]',
      nested: { sessionWebhook: '[REDACTED]' },
      error: {
        name: 'Error',
        message: 'request failed: apiKey=[REDACTED]',
        // stack 内含消息首行，同样被脱敏；只断言不泄露凭证。
        stack: expect.stringContaining('apiKey=[REDACTED]'),
        cause: undefined,
      },
    })
    expect(JSON.stringify(redacted)).not.toContain('ding-secret')
    expect(JSON.stringify(redacted)).not.toContain('access-token')
    expect(JSON.stringify(redacted)).not.toContain('webhook-token')
    expect(JSON.stringify(redacted)).not.toContain('api-key-value')
  })

  test('Given Authorization: Bearer 值为普通短 token When 脱敏 Then 输出精确等于占位符且没有多余方括号', () => {
    expect(redactSensitiveLogText('Authorization: Bearer abc.def')).toBe('Authorization: [REDACTED]')
  })

  test('Given 同一行同时有 Authorization 与 password When 脱敏 Then 两处都是干净占位符', () => {
    expect(redactSensitiveLogText('Authorization: Bearer abc password=xyz')).toBe(
      'Authorization: [REDACTED] password=[REDACTED]',
    )
  })

  test('Given 已脱敏文本 When 再次脱敏 Then 结果不变（幂等）', () => {
    const once = redactSensitiveLogText('Authorization: Bearer x')
    expect(redactSensitiveLogText(once)).toBe(once)
  })

  test('Given 模型名等非敏感 JSON 字段 When 脱敏 Then 只保留诊断字段', () => {
    expect(redactSensitiveLogText('{"api_key": "sk-proj-xxxx", "model": "gpt-4"}')).toBe(
      '{"api_key": [REDACTED], "model": "gpt-4"}',
    )
  })

  test('Given URL query 与键值混排 When 脱敏 Then 只替换值', () => {
    expect(redactSensitiveLogText('https://api.example.com?access_token=secret123&foo=bar')).toBe(
      'https://api.example.com?access_token=[REDACTED]',
    )
    expect(redactSensitiveLogText('client_secret=supersecret123')).toBe('client_secret=[REDACTED]')
  })
})

describe('Bridge 日志脱敏 > 裸密钥兜底', () => {
  test('Given 错误消息里没有键名只有 sk- 密钥 When 脱敏 Then 密钥被替换', () => {
    expect(redactSensitiveLogText('failed with key sk-1234567890abcdefghijklmn done')).toBe(
      'failed with key [REDACTED] done',
    )
  })

  test('Given GitHub 经典 token When 脱敏 Then 被替换', () => {
    expect(redactSensitiveLogText('token ghp_abcdefghijklmnopqrstuvwx leaked')).toBe('token [REDACTED] leaked')
  })

  test('Given GitHub fine-grained token When 脱敏 Then 被替换', () => {
    expect(redactSensitiveLogText('github_pat_11ABCDEFG0123456789_abcdefghijklmnop')).toBe('[REDACTED]')
  })

  test('Given 三段式 JWT When 脱敏 Then 整段被替换', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop'
    expect(redactSensitiveLogText(`jwt ${jwt} here`)).toBe('jwt [REDACTED] here')
  })

  test('Given 裸密钥出现在 Error.stack When 递归脱敏 Then stack 不含凭证', () => {
    const error = new Error('connect failed: sk-abcdefghijklmnop1234')
    const redacted = redactSensitiveLogValue(error) as { message: string; stack: string }
    expect(redacted.message).toBe('connect failed: [REDACTED]')
    expect(redacted.stack).not.toContain('sk-abcdefghijklmnop1234')
  })
})

describe('Bridge 日志脱敏 > 不误伤普通文本', () => {
  test('Given 没有敏感信息 When 脱敏 Then 原样返回', () => {
    const input = 'Agent completed successfully in 3.2s'
    expect(redactSensitiveLogText(input)).toBe(input)
  })

  test('Given 含 sk- 的普通单词与连字符短语 When 脱敏 Then 保持不变', () => {
    for (const input of [
      'task-scheduler-identifier resolved',
      'risk-assessment completed',
      'desk-organizer-tool',
      'Task scheduler: ok',
    ]) {
      expect(redactSensitiveLogText(input)).toBe(input)
    }
  })

  test('Given 过短的 sk- 片段（不足密钥长度）When 脱敏 Then 不替换', () => {
    // 真实密钥远长于 16 位；短片段更可能是占位符或文档示例，误杀会丢排障信息。
    expect(redactSensitiveLogText('key sk-abc failed')).toBe('key sk-abc failed')
  })
})

describe('Bridge 日志脱敏 > 嵌套对象', () => {
  test('Given 嵌套对象 When redactSensitiveLogValue Then 敏感字段被脱敏', () => {
    const input = { config: { api_key: 'sk-xxx', model: 'gpt-4' }, status: 'ok' }
    expect(redactSensitiveLogValue(input)).toEqual({
      config: { api_key: '[REDACTED]', model: 'gpt-4' },
      status: 'ok',
    })
  })

  test('Given 循环引用 When 脱敏 Then 不递归爆炸', () => {
    const input: Record<string, unknown> = { id: 'ding-client' }
    input.self = input
    expect(redactSensitiveLogValue(input)).toEqual({ id: 'ding-client', self: '[Circular]' })
  })
})
