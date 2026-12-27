import { describe, expect, test } from 'bun:test'
import {
  classifyRetryError,
  computeBackoffDelayMs,
  extractHttpStatusFromMessage,
  resolveRetryPolicy,
  RetryTracker,
} from './retry-engine.ts'

describe('RetryEngine 错误分类', () => {
  test('Given 已知瞬时故障文案 When 分类 Then 可重试且归类正确', () => {
    const cases: Array<[string, string]> = [
      ['429 Too Many Requests', 'rate_limit'],
      ['Overloaded: server is overloaded, please retry', 'rate_limit'],
      ['Error: stream_read_error', 'stream'],
      ['Responses stream ended before a terminal event', 'stream'],
      ['upstream_stream_read_error from gateway', 'stream'],
      ['peer closed connection', 'network'],
      ['undici: incomplete chunked read', 'network'],
      ['TypeError: Failed to fetch', 'network'],
      ['Provider finish_reason: error', 'stream'],
      ['Unexpected non-whitespace character after JSON at position 12', 'malformed'],
      ['read ECONNRESET', 'network'],
      ['HTTP 503 service unavailable', 'server'],
      ['provider returned an error', 'server'],
      ['schema_enforcement_failed: strict tool schema mismatch', 'provider'],
    ]
    for (const [message, category] of cases) {
      const result = classifyRetryError({ errorMessage: message, stopReason: 'error' })
      expect(result.retryable).toBe(true)
      expect(result.category).toBe(category as typeof result.category)
    }
  })

  test('Given HTTP 状态来自 onResponse When 分类 Then 429/5xx 可重试', () => {
    expect(classifyRetryError({ httpStatus: 429, errorMessage: '请求失败' }))
      .toEqual({ retryable: true, category: 'rate_limit' })
    expect(classifyRetryError({ httpStatus: 502, errorMessage: '请求失败' }))
      .toEqual({ retryable: true, category: 'server' })
    expect(classifyRetryError({ httpStatus: 400, errorMessage: 'bad request' }))
      .toEqual({ retryable: false, category: 'non_retryable' })
  })

  test('Given 配额/计费耗尽或无关文案 When 分类 Then 不可重试', () => {
    expect(classifyRetryError({
      errorMessage: '429 insufficient_quota: billing limit reached',
      httpStatus: 429,
    })).toEqual({ retryable: false, category: 'non_retryable' })
    expect(classifyRetryError({
      errorMessage: 'stream ended before the model emitted a local marker',
    }).retryable).toBe(false)
    expect(classifyRetryError({
      errorMessage: 'invalid api key',
      httpStatus: 401,
    }).retryable).toBe(false)
  })

  test('Given 错误消息包含状态码 When 提取 Then 返回 429/5xx 状态码', () => {
    expect(extractHttpStatusFromMessage('HTTP 429: too many requests')).toBe(429)
    expect(extractHttpStatusFromMessage('error (503) retry later')).toBe(503)
    expect(extractHttpStatusFromMessage('request id 1429000')).toBeUndefined()
    expect(extractHttpStatusFromMessage('unknown error')).toBeUndefined()
  })
})

describe('RetryEngine 退避与预算', () => {
  const policy = resolveRetryPolicy({
    maxRetries: 3,
    maxTotalRetries: 4,
    baseDelayMs: 100,
    maxDelayMs: 500,
    maxTotalDelayMs: 1000,
    jitterRatio: 0,
  })

  test('Given 指数退避策略 When 计算延迟 Then 逐次翻倍并受 maxDelayMs 限制', () => {
    expect(computeBackoffDelayMs(policy, 1)).toBe(100)
    expect(computeBackoffDelayMs(policy, 2)).toBe(200)
    expect(computeBackoffDelayMs(policy, 3)).toBe(400)
    expect(computeBackoffDelayMs(policy, 4)).toBe(500)
  })

  test('Given ±20% 抖动 When random 取边界 Then 延迟落在抖动区间内并受上限约束', () => {
    const jitterPolicy = resolveRetryPolicy({
      baseDelayMs: 100,
      maxDelayMs: 1000,
      jitterRatio: 0.2,
    })
    expect(computeBackoffDelayMs(jitterPolicy, 1, () => 0)).toBe(80)
    expect(computeBackoffDelayMs(jitterPolicy, 1, () => 1)).toBe(120)
    expect(computeBackoffDelayMs(jitterPolicy, 1, () => 0.5)).toBe(100)
  })

  test('Given 单段重试上限 When 超过 maxRetries Then 返回 max_retries', () => {
    const tracker = new RetryTracker(policy, () => 0.5)
    const classification = classifyRetryError({ errorMessage: 'stream_read_error' })
    const first = tracker.schedule({ errorMessage: 'stream_read_error', classification })
    const second = tracker.schedule({ errorMessage: 'stream_read_error', classification })
    const third = tracker.schedule({ errorMessage: 'stream_read_error', classification })
    expect(first.retry && second.retry && third.retry).toBe(true)
    const fourth = tracker.schedule({ errorMessage: 'stream_read_error', classification })
    expect(fourth).toEqual({ retry: false, reason: 'max_retries' })
    expect(tracker.stats.segmentAttempts).toBe(3)
  })

  test('Given 整轮总重试预算 When 跨段成功后继续失败 Then 超过 maxTotalRetries 即耗尽', () => {
    const tracker = new RetryTracker(policy, () => 0.5)
    const classification = classifyRetryError({ errorMessage: 'overloaded' })
    expect(tracker.schedule({ errorMessage: 'overloaded', classification }).retry).toBe(true)
    expect(tracker.schedule({ errorMessage: 'overloaded', classification }).retry).toBe(true)
    expect(tracker.schedule({ errorMessage: 'overloaded', classification }).retry).toBe(true)
    tracker.resetSegment()
    expect(tracker.schedule({ errorMessage: 'overloaded', classification }).retry).toBe(true)
    tracker.resetSegment()
    expect(tracker.schedule({ errorMessage: 'overloaded', classification }))
      .toEqual({ retry: false, reason: 'max_total_retries' })
  })

  test('Given Retry-After 提示 When 调度重试 Then 优先采用但在 maxDelayMs 与剩余总预算内截断', () => {
    const delayPolicy = resolveRetryPolicy({
      maxRetries: 5,
      maxTotalRetries: 5,
      baseDelayMs: 100,
      maxDelayMs: 500,
      maxTotalDelayMs: 1000,
      jitterRatio: 0,
    })
    const tracker = new RetryTracker(delayPolicy, () => 0.5)
    const classification = classifyRetryError({ errorMessage: '429 too many requests' })
    const withHint = tracker.schedule({
      errorMessage: '429',
      classification,
      retryAfterMs: 250,
      httpStatus: 429,
    })
    expect(withHint.retry).toBe(true)
    if (withHint.retry) {
      expect(withHint.info.delayMs).toBe(250)
      expect(withHint.info.retryAfterMs).toBe(250)
      expect(withHint.info.httpStatus).toBe(429)
    }
    const capped = tracker.schedule({
      errorMessage: '429',
      classification,
      retryAfterMs: 99_999,
    })
    expect(capped.retry).toBe(true)
    if (capped.retry) {
      // maxDelayMs=500 截断；同时剩余总预算 750，取 500
      expect(capped.info.delayMs).toBe(500)
    }
    const remaining = tracker.schedule({
      errorMessage: '429',
      classification,
      retryAfterMs: 400,
    })
    expect(remaining.retry).toBe(true)
    if (remaining.retry) {
      // 总预算 1000 - 250 - 500 = 250
      expect(remaining.info.delayMs).toBe(250)
    }
    const exhausted = tracker.schedule({
      errorMessage: '429',
      classification,
    })
    expect(exhausted).toEqual({ retry: false, reason: 'max_total_delay' })
  })

  test('Given 不可重试分类 When 调度 Then 直接返回 non_retryable 且不消耗预算', () => {
    const tracker = new RetryTracker(policy, () => 0.5)
    const classification = classifyRetryError({ errorMessage: 'insufficient_quota' })
    expect(tracker.schedule({ errorMessage: 'insufficient_quota', classification }))
      .toEqual({ retry: false, reason: 'non_retryable' })
    expect(tracker.stats.totalAttempts).toBe(0)
  })
})
