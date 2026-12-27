/**
 * 内核重试分类器回归（迁移自旧 Pi native retry 测试）。
 *
 * 旧 Pi 补丁已移除；重试判定统一由 @proma/agent-kernel 的 RetryTracker/classifyRetryError 负责。
 */
import { describe, expect, test } from 'bun:test'
import { classifyRetryError, RetryTracker } from '@proma/agent-kernel'

function retryable(message: string): boolean {
  return classifyRetryError({ errorMessage: message, stopReason: 'error' }).retryable
}

function classify(message: string) {
  return classifyRetryError({ errorMessage: message, stopReason: 'error' })
}

function runOnce(message: string) {
  let calls = 1
  const tracker = new RetryTracker({
    maxRetries: 1,
    maxTotalRetries: 1,
    baseDelayMs: 0,
    maxDelayMs: 0,
    maxTotalDelayMs: 1_000,
    jitterRatio: 0,
  })
  const decision = tracker.schedule({ errorMessage: message, classification: classify(message) })
  if (decision.retry) {
    calls += 1
    return { calls, stopReason: 'stop' as const }
  }
  return { calls, stopReason: 'error' as const }
}

describe('内核 retry classifier', () => {
  test('classifies an OpenAI Responses terminal-event stream interruption as retryable', () => {
    expect(retryable('OpenAI Responses stream ended before a terminal response event')).toBe(true)
  })

  test('classifies an OpenAI-compatible terminal-event stream interruption as retryable', () => {
    const c = classify('Error Code undefined: Upstream Responses stream ended before a terminal event')
    expect(c.retryable).toBe(true)
    expect(c.category).toBe('stream')
  })

  test('classifies a corrupted upstream JSON response as retryable', () => {
    const c = classify('Unexpected non-whitespace character after JSON at position 199 (line 2 column 1)')
    expect(c.retryable).toBe(true)
    expect(c.category).toBe('malformed')
  })

  test.each([
    'peer closed connection',
    'incomplete chunked read',
    'peer closed connection without sending complete message body (incomplete chunked read)',
    'Connection error. Failed to fetch',
    'TypeError: Failed to fetch',
  ])('classifies transient transport interruption "%s" as retryable', (errorMessage) => {
    expect(retryable(errorMessage)).toBe(true)
  })

  test('retries Failed to fetch through kernel retry loop', () => {
    const result = runOnce('TypeError: Failed to fetch')
    expect(result.calls).toBe(2)
    expect(result.stopReason).toBe('stop')
  })

  test('does not broadly retry unrelated stream-ended errors', () => {
    expect(retryable('stream ended before the model emitted a local marker')).toBe(false)
  })

  test('keeps non-transient quota failures non-retryable', () => {
    const c = classify('429 insufficient_quota: billing limit reached')
    expect(c.retryable).toBe(false)
    expect(c.category).toBe('non_retryable')
  })
})
