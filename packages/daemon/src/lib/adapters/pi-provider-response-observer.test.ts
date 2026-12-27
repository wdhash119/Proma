import { describe, expect, test } from 'bun:test'
import {
  createProviderResponseObserverExtension,
  createProviderResponseTracker,
  describeProviderResponse,
  parseRetryAfter,
  type ProviderResponseObserverOptions,
  type ProviderResponseObservation,
  withProviderResponseObservation,
} from './pi-provider-response-observer'

interface AfterProviderResponseEvent {
  type?: string
  status: number
  headers?: Record<string, string>
}

type ExtensionAPI = Parameters<ReturnType<typeof createProviderResponseObserverExtension>>[0]

const NOW = Date.parse('2026-11-28T14:10:00.000Z')

/** 只注册 after_provider_response 的最小 ExtensionAPI 桩，用于验证工厂接线。 */
interface ObserverHostStub {
  emit: (event: AfterProviderResponseEvent) => void
}

function createHostStub(): { api: ExtensionAPI; host: ObserverHostStub } {
  const handlers: Array<(event: AfterProviderResponseEvent) => void> = []
  const api = {
    on(event: string, handler: (event: AfterProviderResponseEvent) => void): () => void {
      if (event !== 'after_provider_response') throw new Error(`unexpected event: ${event}`)
      handlers.push(handler)
      return () => {}
    },
  } as unknown as ExtensionAPI

  return {
    api,
    host: {
      emit: (event) => {
        if (handlers.length !== 1) throw new Error(`expected 1 handler, got ${handlers.length}`)
        handlers[0]?.(event)
      },
    },
  }
}

function observeOnce(
  event: AfterProviderResponseEvent,
  options: Partial<Omit<ProviderResponseObserverOptions, 'onObservation'>> = {},
): ProviderResponseObservation[] {
  const observations: ProviderResponseObservation[] = []
  const { api, host } = createHostStub()
  createProviderResponseObserverExtension({
    runStartedAt: 1_000,
    now: () => NOW,
    ...options,
    onObservation: (observation) => observations.push(observation),
  })(api)
  host.emit(event)
  return observations
}

describe('parseRetryAfter', () => {
  test('Given Retry-After 秒数 When parsing Then returns seconds hint', () => {
    expect(parseRetryAfter({ 'retry-after': '120' }, NOW)).toEqual({
      kind: 'seconds',
      seconds: 120,
      source: 'retry-after',
    })
  })

  test('Given Retry-After 大小写混写 When parsing Then still resolves the header', () => {
    expect(parseRetryAfter({ 'Retry-After': '30' }, NOW)).toEqual({
      kind: 'seconds',
      seconds: 30,
      source: 'retry-after',
    })
    expect(parseRetryAfter({ 'RETRY-AFTER': '45' }, NOW)).toEqual({
      kind: 'seconds',
      seconds: 45,
      source: 'retry-after',
    })
  })

  test('Given 429 响应带 Retry-After When describing Then exposes deterministic wait seconds', () => {
    const [observation] = observeOnce({
      type: 'after_provider_response',
      status: 429,
      headers: {
        'content-type': 'application/json',
        'retry-after': '60',
      },
    })

    expect(observation?.status).toBe(429)
    expect(observation?.statusClass).toBe('client-error')
    expect(observation?.retryAfter).toEqual({ kind: 'seconds', seconds: 60, source: 'retry-after' })
    expect(observation?.retryAfterSeconds).toBe(60)
  })

  test('Given Retry-After 为零 When parsing Then keeps zero instead of treating it as absent', () => {
    expect(parseRetryAfter({ 'retry-after': '0' }, NOW)).toEqual({
      kind: 'seconds',
      seconds: 0,
      source: 'retry-after',
    })
  })

  test('Given Retry-After 毫秒头 When parsing Then converts to seconds', () => {
    expect(parseRetryAfter({ 'retry-after-ms': '1500' }, NOW)).toEqual({
      kind: 'seconds',
      seconds: 1.5,
      source: 'retry-after-ms',
    })
  })

  test('Given 秒数与毫秒头同时存在 When parsing Then prefers the millisecond header', () => {
    expect(parseRetryAfter({ 'retry-after': '5', 'retry-after-ms': '2500' }, NOW)).toEqual({
      kind: 'seconds',
      seconds: 2.5,
      source: 'retry-after-ms',
    })
  })

  test('Given 非法毫秒头加合法标准头 When parsing Then falls back to seconds', () => {
    expect(parseRetryAfter({ 'retry-after-ms': 'abc', 'retry-after': '7' }, NOW)).toEqual({
      kind: 'seconds',
      seconds: 7,
      source: 'retry-after',
    })
  })

  test('Given 未来的 HTTP 日期 When parsing Then returns rounded-up wait and the target time', () => {
    const retryAt = NOW + 95_000
    const hint = parseRetryAfter({ 'retry-after': new Date(retryAt).toUTCString() }, NOW)
    expect(hint).toEqual({ kind: 'http-date', seconds: 95, retryAt })
  })

  test('Given 已过去的 HTTP 日期 When parsing Then reports expired without a wait', () => {
    const retryAt = NOW - 60_000
    expect(parseRetryAfter({ 'retry-after': new Date(retryAt).toUTCString() }, NOW)).toEqual({
      kind: 'expired',
      retryAt,
    })
  })

  test('Given 非日期字符串 When parsing Then reports unparseable without inventing a wait', () => {
    expect(parseRetryAfter({ 'retry-after': 'soon-ish' }, NOW)).toEqual({ kind: 'unparseable' })
    expect(parseRetryAfter({ 'retry-after': '' }, NOW)).toEqual({ kind: 'unparseable' })
    expect(parseRetryAfter({ 'retry-after': '-30' }, NOW)).toEqual({ kind: 'unparseable' })
    expect(parseRetryAfter({ 'retry-after': '1e3' }, NOW)).toEqual({ kind: 'unparseable' })
    expect(parseRetryAfter({ 'retry-after': '+5' }, NOW)).toEqual({ kind: 'unparseable' })
  })

  test('Given 小数秒 When parsing Then keeps the fractional wait instead of guessing a date', () => {
    expect(parseRetryAfter({ 'retry-after': '1.5' }, NOW)).toEqual({
      kind: 'seconds',
      seconds: 1.5,
      source: 'retry-after',
    })
  })

  test('Given 没有等待提示 When parsing Then reports absent', () => {
    expect(parseRetryAfter({ 'content-type': 'application/json' }, NOW)).toEqual({ kind: 'absent' })
    expect(parseRetryAfter(undefined, NOW)).toEqual({ kind: 'absent' })
  })

  test('Given 过期或非法提示 When describing Then retryAfterSeconds stays undefined', () => {
    const expired = describeProviderResponse(
      { status: 429, headers: { 'retry-after': new Date(NOW - 1_000).toUTCString() } },
      { runStartedAt: 1, responseIndex: 1, observedAt: NOW, previous: undefined },
    )
    expect(expired.retryAfter.kind).toBe('expired')
    expect(expired.retryAfterSeconds).toBeUndefined()

    const unparseable = describeProviderResponse(
      { status: 429, headers: { 'retry-after': 'later' } },
      { runStartedAt: 1, responseIndex: 1, observedAt: NOW, previous: undefined },
    )
    expect(unparseable.retryAfter.kind).toBe('unparseable')
    expect(unparseable.retryAfterSeconds).toBeUndefined()
  })
})

describe('describeProviderResponse', () => {
  test('Given 状态码 When describing Then classifies success, client, server and abnormal ranges', () => {
    const statuses: Array<[number, string]> = [
      [200, 'success'],
      [204, 'success'],
      [404, 'client-error'],
      [429, 'client-error'],
      [503, 'server-error'],
      [101, 'other'],
    ]
    for (const [status, expected] of statuses) {
      const observation = describeProviderResponse(
        { status, headers: {} },
        { runStartedAt: 0, responseIndex: 1, observedAt: NOW, previous: undefined },
      )
      expect(observation.statusClass).toBe(expected as ProviderResponseObservation['statusClass'])
    }
  })

  test('Given 带凭据的完整响应头 When describing Then observation keeps only retry-after facts', () => {
    const observation = observeOnce({
      type: 'after_provider_response',
      status: 429,
      headers: {
        authorization: 'Bearer sk-secret-token',
        'set-cookie': 'session=abc',
        'x-request-id': 'req-1',
        'retry-after': '15',
      },
    })[0]

    expect(observation).toBeDefined()
    expect(Object.keys(observation ?? {})).not.toContain('headers')
    const serialized = JSON.stringify(observation)
    expect(serialized).not.toContain('sk-secret-token')
    expect(serialized).not.toContain('session=abc')
    expect(serialized).not.toContain('authorization')
  })
})

describe('createProviderResponseTracker', () => {
  test('Given 最近一次响应 When auto_retry_start 消费 Then 仅使用一次', () => {
    const tracker = createProviderResponseTracker(() => NOW)
    const observation = observeOnce({
      type: 'after_provider_response',
      status: 429,
      headers: { 'retry-after': '30' },
    })[0]
    expect(observation).toBeDefined()
    if (!observation) return
    tracker.record(observation)
    expect(tracker.consume()).toBe(observation)
    expect(tracker.consume()).toBeUndefined()
  })

  test('Given 过期观测或新 loop 重置 When 消费 Then 不使用旧提示', () => {
    const staleTracker = createProviderResponseTracker(() => NOW + 60_001)
    const observation = observeOnce({
      type: 'after_provider_response',
      status: 429,
      headers: { 'retry-after': '30' },
    })[0]
    expect(observation).toBeDefined()
    if (!observation) return
    staleTracker.record(observation)
    expect(staleTracker.consume()).toBeUndefined()

    const resetTracker = createProviderResponseTracker(() => NOW)
    resetTracker.record(observation)
    resetTracker.reset()
    expect(resetTracker.consume()).toBeUndefined()
  })
})

describe('withProviderResponseObservation', () => {
  test('Given 429 确定等待提示 When 映射现有 retry UI Then 保留真实倒计时并补充状态与秒数', () => {
    const observation = observeOnce({
      type: 'after_provider_response',
      status: 429,
      headers: { 'retry-after': '60' },
    })[0]
    const update = withProviderResponseObservation({
      status: 'starting',
      delaySeconds: 3,
      reason: 'API 429',
      scheduledAt: NOW,
      attempt: 1,
      maxAttempts: 10,
      totalAttempt: 1,
      maxTotalAttempts: 30,
      runStartedAt: 1,
    }, observation)

    expect(update.status).toBe('starting')
    if (update.status !== 'starting') return
    expect(update.delaySeconds).toBe(3)
    expect(update.reason).toContain('HTTP 429')
    expect(update.reason).toContain('Retry-After: 60 秒')
  })

  test('Given 成功响应或没有观测 When 映射 Then 原通知不变', () => {
    const update = {
      status: 'starting',
      delaySeconds: 3,
      reason: 'stream interrupted',
      scheduledAt: NOW,
      attempt: 1,
      maxAttempts: 10,
      totalAttempt: 1,
      maxTotalAttempts: 30,
      runStartedAt: 1,
    } as const
    expect(withProviderResponseObservation(update, undefined)).toBe(update)
    const success = observeOnce({ type: 'after_provider_response', status: 200, headers: {} })[0]
    expect(withProviderResponseObservation(update, success)).toBe(update)
  })
})

describe('createProviderResponseObserverExtension', () => {
  test('Given 连续重复的 429 When observing Then marks repeat and keeps monotonic indexes', () => {
    const observations: ProviderResponseObservation[] = []
    const { api, host } = createHostStub()
    createProviderResponseObserverExtension({
      runStartedAt: 4_242,
      now: () => NOW,
      onObservation: (observation) => observations.push(observation),
    })(api)

    const repeated: AfterProviderResponseEvent = {
      type: 'after_provider_response',
      status: 429,
      headers: { 'retry-after': '30' },
    }
    host.emit(repeated)
    host.emit(repeated)
    host.emit({ type: 'after_provider_response', status: 200, headers: {} })

    expect(observations.map((item) => item.responseIndex)).toEqual([1, 2, 3])
    expect(observations.map((item) => item.repeatOfPrevious)).toEqual([false, true, false])
    expect(observations.map((item) => item.runStartedAt)).toEqual([4_242, 4_242, 4_242])
    expect(observations[1]?.previous).toEqual({
      status: 429,
      retryAfterSeconds: 30,
      observedAt: NOW,
    })
    expect(observations[2]?.previous).toEqual({
      status: 429,
      retryAfterSeconds: 30,
      observedAt: NOW,
    })
  })

  test('Given 回调抛错 When provider 发出响应 Then handler 不向 stream 抛出且走兜底通道', () => {
    const errors: unknown[] = []
    const { api, host } = createHostStub()
    createProviderResponseObserverExtension({
      runStartedAt: 1,
      now: () => NOW,
      onObservation: () => {
        throw new Error('renderer down')
      },
      onObserverError: (error) => errors.push(error),
    })(api)

    expect(() => host.emit({ type: 'after_provider_response', status: 500, headers: {} })).not.toThrow()
    expect(errors).toHaveLength(1)
  })

  test('Given 时钟抛错 When provider 发出响应 Then handler 依旧不向 stream 抛出', () => {
    const errors: unknown[] = []
    const { api, host } = createHostStub()
    createProviderResponseObserverExtension({
      runStartedAt: 1,
      now: () => {
        throw new Error('clock failure')
      },
      onObservation: () => {},
      onObserverError: (error) => errors.push(error),
    })(api)

    expect(() => host.emit({ type: 'after_provider_response', status: 429, headers: {} })).not.toThrow()
    expect(errors).toHaveLength(1)
  })

  test('Given 错误报告器自身抛错 When provider 发出响应 Then 仍不影响 stream', () => {
    const { api, host } = createHostStub()
    createProviderResponseObserverExtension({
      runStartedAt: 1,
      now: () => { throw new Error('clock failure') },
      onObservation: () => {},
      onObserverError: () => { throw new Error('logger down') },
    })(api)

    expect(() => host.emit({ type: 'after_provider_response', status: 429, headers: {} })).not.toThrow()
  })
})
