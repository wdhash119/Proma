import { describe, expect, test } from 'bun:test'
import {
  isAbortError,
  isMalformedResponseError,
  isQuotaExhaustedError,
  isSessionNotFoundError,
  isTransientNetworkError,
} from './error-patterns'

describe('isTransientNetworkError', () => {
  // 原有覆盖：确保扩展正则未回归
  test.each([
    'terminated',
    'socket hang up',
    'read ECONNRESET',
    'connect ETIMEDOUT 1.2.3.4:443',
    'write EPIPE',
    'getaddrinfo ENOTFOUND api.anthropic.com',
    'getaddrinfo EAI_AGAIN api.anthropic.com',
    'connect ECONNREFUSED 127.0.0.1:443',
    'TypeError: fetch failed',
    'TypeError: Failed to fetch',
    'network error',
    'stream closed prematurely',
    'premature close',
    'OpenAI Responses stream ended before a terminal response event',
    'Error Code undefined: Upstream Responses stream ended before a terminal event',
    'Anthropic stream ended before message_stop',
    'peer closed connection',
    'incomplete chunked read',
    'peer closed connection without sending complete message body (incomplete chunked read)',
    // 补丁单源里的无前缀断流错误码：曾经因为不在分类正则里而漏成「服务繁忙」。
    'Error: stream_read_error',
  ])('Given 已知瞬时网络错误 "%s" Then 判定为可重试', (msg) => {
    expect(isTransientNetworkError(msg)).toBe(true)
  })

  // #903 新增覆盖：这些断连此前会绕过自动重试、误入终止分支并清除 sdkSessionId
  test.each([
    'Connection error.',
    'connection closed',
    'Connection reset by peer',
    'other side closed',
    'request timed out',
    'connect ECONNABORTED',
    // 超时 abort 是网络故障（undici TimeoutError / “due to timeout”），Pi 也会重试。
    'The operation was aborted due to timeout',
    'TimeoutError: Headers Timeout Error',
  ])('Given #903 断连错误 "%s" Then 也判定为可重试', (msg) => {
    expect(isTransientNetworkError(msg)).toBe(true)
  })

  // 与 Pi 对齐：abort 是终态、永不重试，不能显示成可重试的网络错误。
  test.each([
    'The operation was aborted',
    'This operation was aborted',
    'AbortError: The operation was aborted',
    'request was aborted',
  ])('Given 裸中止措辞 "%s" Then 不判定为瞬时网络错误', (msg) => {
    expect(isTransientNetworkError(msg)).toBe(false)
    expect(isAbortError(msg)).toBe(true)
  })

  test('Given stderr 含瞬时网络错误 Then 判定为可重试', () => {
    expect(isTransientNetworkError(undefined, 'undici: other side closed')).toBe(true)
  })

  test('Given 普通错误 Then 不判定为瞬时网络错误', () => {
    expect(isTransientNetworkError('invalid api key')).toBe(false)
    expect(isTransientNetworkError('400 Bad Request: model not found')).toBe(false)
    expect(isTransientNetworkError('stream ended before an unrelated local marker')).toBe(false)
    expect(isTransientNetworkError()).toBe(false)
  })

  test('Given 本地文件/进程错误 Then 不判定为瞬时网络错误', () => {
    expect(isTransientNetworkError('ENOENT: no such file or directory, open /tmp/x')).toBe(false)
    expect(isTransientNetworkError('EACCES: permission denied, open /tmp/x')).toBe(false)
    expect(isTransientNetworkError('spawn claude ENOENT')).toBe(false)
  })
})

describe('isMalformedResponseError', () => {
  test('Given JSON 解析失败 Then 判定为响应体解析失败', () => {
    expect(isMalformedResponseError('API Error: JSON Parse error: Unable to parse JSON string')).toBe(true)
    expect(isMalformedResponseError('Unexpected end of JSON input')).toBe(true)
    expect(isMalformedResponseError('Unexpected non-whitespace character after JSON at position 199 (line 2 column 1)')).toBe(true)
  })

  test('Given 普通错误 Then 不判定为响应体解析失败', () => {
    expect(isMalformedResponseError('socket hang up')).toBe(false)
    expect(isMalformedResponseError('Unexpected non-whitespace character in local config')).toBe(false)
  })

  test('Given abort 文案 Then 不判定为响应体解析失败', () => {
    expect(isMalformedResponseError('AbortError: The operation was aborted')).toBe(false)
  })
})

describe('isQuotaExhaustedError', () => {
  test.each([
    '429 insufficient_quota: billing limit reached',
    'quota exceeded',
    'Monthly usage limit reached',
    'GoUsageLimitError: free tier exhausted',
    '{"error":{"code":1308,"message":"usage limit reached"}}',
    '{"code": 1308, "message": "plan limit"}',
  ])('Given 额度耗尽文案 "%s" Then 判定为额度耗尽', (msg) => {
    expect(isQuotaExhaustedError(msg)).toBe(true)
  })

  test('Given 普通错误 Then 不判定为额度耗尽', () => {
    expect(isQuotaExhaustedError('invalid api key')).toBe(false)
    expect(isQuotaExhaustedError('at position 1308 in the JSON body')).toBe(false)
    expect(isQuotaExhaustedError('status_code=1308')).toBe(false)
    expect(isQuotaExhaustedError('code=1308')).toBe(false)
    expect(isQuotaExhaustedError()).toBe(false)
  })
})

describe('isSessionNotFoundError', () => {
  test.each([
    'No conversation found with session ID: 4465917d-d054-4a5e-b29e-cc9f7d571810',
    'No conversation found withsessionID:4465917d-d054-4a5e-b29e-cc9f7d571810',
    '任务执行出错：No conversation found withsessionID:4465917d-d054-4a5e-b29e-cc9f7d571810',
    'No conversation found sessionID: 4465917d-d054-4a5e-b29e-cc9f7d571810',
  ])('Given SDK resume 会话丢失文案 "%s" Then 判定为 session-not-found', (msg) => {
    expect(isSessionNotFoundError(msg)).toBe(true)
  })

  test('Given stderr 含 session-not-found Then 判定为 session-not-found', () => {
    expect(isSessionNotFoundError(undefined, 'No conversation found withsessionID:abc')).toBe(true)
  })

  test('Given 普通错误 Then 不判定为 session-not-found', () => {
    expect(isSessionNotFoundError('conversation request failed with 502')).toBe(false)
    expect(isSessionNotFoundError('No model found with id claude')).toBe(false)
    expect(isSessionNotFoundError()).toBe(false)
  })
})
