import { describe, expect, test } from 'bun:test'
import { createPiRetryTerminalGate, mapPiNativeRetryEvent } from './pi-retry-control'

const RUN_STARTED_AT = 1_700_000_000_000
const MAX_ATTEMPTS = 14

describe('mapPiNativeRetryEvent：从第 1 次尝试起可见', () => {
  test('Given 第 1 次 auto_retry_start Then 立即上报 starting，不再隐藏前五次', () => {
    const updates = mapPiNativeRetryEvent(
      { type: 'auto_retry_start', attempt: 1, maxAttempts: MAX_ATTEMPTS, delayMs: 2_000, errorMessage: 'socket hang up' },
      { runStartedAt: RUN_STARTED_AT, maxAttempts: MAX_ATTEMPTS },
      RUN_STARTED_AT,
    )

    expect(updates).toEqual([{
      status: 'starting',
      attempt: 1,
      maxAttempts: MAX_ATTEMPTS,
      totalAttempt: 1,
      maxTotalAttempts: MAX_ATTEMPTS,
      runStartedAt: RUN_STARTED_AT,
      scheduledAt: RUN_STARTED_AT,
      delaySeconds: 2,
      reason: 'socket hang up',
    }])
  })

  test.each([1, 2, 5, 6, 13, 14])('Given 第 %i 次 auto_retry_start Then 都上报', (attempt) => {
    const updates = mapPiNativeRetryEvent(
      { type: 'auto_retry_start', attempt, maxAttempts: MAX_ATTEMPTS, delayMs: 1_000, errorMessage: 'terminated' },
      { runStartedAt: RUN_STARTED_AT, maxAttempts: MAX_ATTEMPTS },
    )

    expect(updates).toHaveLength(1)
    expect(updates[0]).toMatchObject({ status: 'starting', attempt, maxAttempts: MAX_ATTEMPTS })
  })

  test('Given auto_retry_start 未带 maxAttempts Then 用 context 预算', () => {
    const updates = mapPiNativeRetryEvent(
      { type: 'auto_retry_start', attempt: 3, errorMessage: 'fetch failed' },
      { runStartedAt: RUN_STARTED_AT, maxAttempts: MAX_ATTEMPTS },
    )

    expect(updates[0]).toMatchObject({ status: 'starting', attempt: 3, maxAttempts: MAX_ATTEMPTS })
  })
})

describe('mapPiNativeRetryEvent：终态事件回退到 context.maxAttempts', () => {
  test('Given 第 6 次成功后 auto_retry_end 不带 maxAttempts Then 展示 14 而不是 6/6', () => {
    const updates = mapPiNativeRetryEvent(
      { type: 'auto_retry_end', success: true, attempt: 6 },
      { runStartedAt: RUN_STARTED_AT, maxAttempts: MAX_ATTEMPTS },
    )

    expect(updates).toHaveLength(1)
    expect(updates[0]).toMatchObject({
      status: 'cleared',
      attempt: 6,
      maxAttempts: MAX_ATTEMPTS,
      totalAttempt: 6,
      maxTotalAttempts: MAX_ATTEMPTS,
    })
    // 关键回归：绝不能出现 maxAttempts === attempt（旧的 6/6 显示）。
    expect(updates[0]?.maxAttempts).not.toBe(6)
  })

  test('Given auto_retry_end 失败且不带 maxAttempts Then failed 事件仍带真实预算', () => {
    const updates = mapPiNativeRetryEvent(
      { type: 'auto_retry_end', success: false, attempt: 14, finalError: 'socket hang up' },
      { runStartedAt: RUN_STARTED_AT, maxAttempts: MAX_ATTEMPTS },
      1_700_000_123_456,
    )

    expect(updates).toHaveLength(1)
    expect(updates[0]).toMatchObject({
      status: 'failed',
      attempt: 14,
      maxAttempts: MAX_ATTEMPTS,
      maxTotalAttempts: MAX_ATTEMPTS,
      attemptData: {
        attempt: 14,
        totalAttempt: 14,
        maxTotalAttempts: MAX_ATTEMPTS,
        timestamp: 1_700_000_123_456,
        reason: 'socket hang up',
        errorMessage: 'socket hang up',
        delaySeconds: 0,
      },
    })
  })

  test('Given 事件自带 maxAttempts Then 以事件为准', () => {
    const updates = mapPiNativeRetryEvent(
      { type: 'auto_retry_end', success: true, attempt: 2, maxAttempts: 5 },
      { runStartedAt: RUN_STARTED_AT, maxAttempts: MAX_ATTEMPTS },
    )

    expect(updates[0]).toMatchObject({ status: 'cleared', maxAttempts: 5, maxTotalAttempts: 5 })
  })
})

describe('mapPiNativeRetryEvent：取消不是失败', () => {
  test('Given finalError 为 Retry cancelled Then 映射 cancelled 而不是 failed', () => {
    const updates = mapPiNativeRetryEvent(
      { type: 'auto_retry_end', success: false, attempt: 4, finalError: 'Retry cancelled' },
      { runStartedAt: RUN_STARTED_AT, maxAttempts: MAX_ATTEMPTS },
    )

    expect(updates).toHaveLength(1)
    expect(updates[0]).toMatchObject({
      status: 'cancelled',
      attempt: 4,
      maxAttempts: MAX_ATTEMPTS,
      maxTotalAttempts: MAX_ATTEMPTS,
      reason: 'Retry cancelled',
    })
    // cancelled 事件不带 RetryAttempt，renderer 的 retry_cancelled 分支只需要 attempt/maxAttempts。
    expect(updates[0] && 'attemptData' in updates[0]).toBe(false)
  })

  test('Given 大小写/空白不同的取消文案 Then 仍然识别为 cancelled', () => {
    const updates = mapPiNativeRetryEvent(
      { type: 'auto_retry_end', success: false, attempt: 2, finalError: '  Retry CANCELLED by user ' },
      { runStartedAt: RUN_STARTED_AT, maxAttempts: MAX_ATTEMPTS },
    )

    expect(updates[0]).toMatchObject({ status: 'cancelled' })
  })

  test('Given 其它失败原因 Then 仍然是 failed', () => {
    const updates = mapPiNativeRetryEvent(
      { type: 'auto_retry_end', success: false, attempt: 9, finalError: 'quota exceeded' },
      { runStartedAt: RUN_STARTED_AT, maxAttempts: MAX_ATTEMPTS },
    )

    expect(updates[0]).toMatchObject({ status: 'failed', attemptData: { reason: 'quota exceeded' } })
  })

  test('Given 成功标记为 true 但文案像取消 Then 仍然是 cleared', () => {
    const updates = mapPiNativeRetryEvent(
      { type: 'auto_retry_end', success: true, attempt: 3, finalError: 'Retry cancelled' },
      { runStartedAt: RUN_STARTED_AT, maxAttempts: MAX_ATTEMPTS },
    )

    expect(updates[0]).toMatchObject({ status: 'cleared' })
  })

  test('Given 没有 finalError 的失败 Then 用占位文案而不是取消', () => {
    const updates = mapPiNativeRetryEvent(
      { type: 'auto_retry_end', success: false, attempt: 3 },
      { runStartedAt: RUN_STARTED_AT, maxAttempts: MAX_ATTEMPTS },
    )

    expect(updates[0]).toMatchObject({ status: 'failed', attemptData: { reason: '未知错误' } })
  })
})

describe('createPiRetryTerminalGate', () => {
  test('Given 重试继续 Then 暂存的错误不作为终态', () => {
    const gate = createPiRetryTerminalGate<string>()
    gate.defer('boom')

    expect(gate.peek()).toBe('boom')
    expect(gate.settle(true)).toBeUndefined()
    expect(gate.peek()).toBeUndefined()
  })

  test('Given 重试放弃 Then 暂存的错误作为终态返回且被消费', () => {
    const gate = createPiRetryTerminalGate<string>()
    gate.defer('boom')

    expect(gate.settle(false)).toBe('boom')
    expect(gate.settle(false)).toBeUndefined()
  })

  test('Given 新一轮错误覆盖旧错误 Then 只保留最后一条', () => {
    const gate = createPiRetryTerminalGate<string>()
    gate.defer('first')
    gate.defer('second')

    expect(gate.settle(false)).toBe('second')
  })
})
