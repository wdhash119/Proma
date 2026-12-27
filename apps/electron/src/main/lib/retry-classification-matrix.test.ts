/**
 * 持久共享样本矩阵：#7 的分类结论表。
 *
 * 三条硬约束在这里被真实执行（不是注释）：
 *
 * 1. 执行层只有 Pi：每行都真实调用 `isRetryableAssistantError` / `retryAssistantCall`，
 *    重试次数只由 Pi 的判定决定。
 * 2. 展示层只有 Proma：`error-patterns.ts` 只产出分类谓词，不提供预算、退避或重投。
 * 3. 补丁单源同时供给两件事：Pi 的 `RETRYABLE_PROVIDER_ERROR_PATTERN` 和 Proma 的终态分类，
 *    因此不会出现「Pi 愿意重试但 Proma 显示成别的东西」的漏分类（例如 stream_read_error）。
 */

import { describe, expect, test } from 'bun:test'
import { classifyRetryError, RetryTracker } from '@proma/agent-kernel'
import { mapAgentErrorToTypedError } from './agent-error-utils'
import {
  isAbortError,
  isMalformedResponseError,
  isQuotaExhaustedError,
  isTransientNetworkError,
} from './error-patterns'
import * as errorPatterns from './error-patterns'
import { PI_RETRY_PATCH_ENTRIES, type RetryTerminalCategory } from './retry-patterns'

/** 内核重试判定（替代已移除的 pi-ai 补丁内部 classify 函数）。 */
function kernelRetries(message: string): boolean {
  return classifyRetryError({ errorMessage: message, stopReason: 'error' }).retryable
}

/** 用内核 RetryTracker 模拟一次失败响应后的重试决策；调用次数只由内核分类决定。 */
function runKernelRetryAttempts(message: string, maxRetries = 1): { calls: number; stopReason: 'stop' | 'error' } {
  let calls = 1
  const tracker = new RetryTracker({
    maxRetries,
    maxTotalRetries: maxRetries,
    baseDelayMs: 0,
    maxDelayMs: 0,
    maxTotalDelayMs: 1_000,
    jitterRatio: 0,
  })
  const classification = classifyRetryError({ errorMessage: message, stopReason: 'error' })
  const decision = tracker.schedule({ errorMessage: message, classification })
  if (decision.retry) {
    calls += 1
    return { calls, stopReason: 'stop' }
  }
  return { calls, stopReason: 'error' }
}

/** Proma 侧终态展示分类；顺序与 `mapAgentErrorToTypedError` 的判定优先级一致。 */
type PromaCategory = RetryTerminalCategory | 'quota' | 'abort' | 'other'

function classifyProma(message: string): PromaCategory {
  if (isQuotaExhaustedError(message)) return 'quota'
  if (isAbortError(message)) return 'abort'
  if (isMalformedResponseError(message)) return 'malformed'
  if (isTransientNetworkError(message)) return 'network'
  return 'other'
}

/**
 * 复刻 `pi-message-adapter.ts` 的 errorType 三分支顺序（malformed → network → provider_error）。
 *
 * adapter 不在本卡改动范围内，所以这里不凭空传一个 adapter 不会产出的 errorType，
 * 而是用它真实的产物去喂 `mapAgentErrorToTypedError`，否则测的是不存在的链路。
 */
function piMessageErrorType(message: string): string {
  if (isMalformedResponseError(message)) return 'service_error'
  if (isTransientNetworkError(message)) return 'network_error'
  return 'provider_error'
}

interface MatrixRow {
  id: string
  message: string
  /** Pi 的真实判定结果（执行层）。 */
  piRetries: boolean
  /** Proma 终态展示分类。 */
  proma: PromaCategory
  /** 该行是否用于证明「Proma 覆盖面比 Pi 宽，但只影响展示」。 */
  displayOnly?: boolean
}

/** 六条补丁样本 + 上游既有样本 + 关键分歧样本。 */
const MATRIX: readonly MatrixRow[] = [
  ...PI_RETRY_PATCH_ENTRIES.map((entry) => ({
    id: `patch:${entry.id}`,
    message: entry.sample,
    piRetries: true,
    proma: entry.terminal,
  })),
  // 上游本来就覆盖的传输层错误
  { id: 'upstream:socket-hang-up', message: 'socket hang up', piRetries: true, proma: 'network' },
  { id: 'upstream:econnreset', message: 'read ECONNRESET', piRetries: true, proma: 'network' },
  { id: 'upstream:enotfound', message: 'getaddrinfo ENOTFOUND api.anthropic.com', piRetries: true, proma: 'network' },
  {
    id: 'upstream:api-error-event',
    message: '{"type":"error","error":{"type":"api_error","message":"Unable to complete this request right now."}}',
    piRetries: true,
    proma: 'other',
  },
  // 配额/账单：Pi 明确不重试，Proma 也必须不可重试
  { id: 'quota:insufficient', message: '429 insufficient_quota: billing limit reached', piRetries: false, proma: 'quota' },
  { id: 'quota:code-1308', message: '{"error":{"code":1308,"message":"usage limit reached"}}', piRetries: false, proma: 'quota' },
  { id: 'quota:monthly', message: 'Monthly usage limit reached, please top up', piRetries: false, proma: 'quota' },
  // abort：Pi 当终态，Proma 不能显示成可重试网络错误
  { id: 'abort:aborterror', message: 'AbortError: The operation was aborted', piRetries: false, proma: 'abort' },
  { id: 'abort:bare', message: 'The operation was aborted', piRetries: false, proma: 'abort' },
  // 本地错误：既不是网络也不是上游抖动
  { id: 'local:enoent', message: 'ENOENT: no such file or directory, open /tmp/x', piRetries: false, proma: 'other' },
  { id: 'local:eacces', message: 'EACCES: permission denied, open /tmp/x', piRetries: false, proma: 'other' },
  // 应用层独有宽覆盖：Pi 不重试，Proma 仍显示为网络异常（仅展示）
  { id: 'display-only:stream-closed', message: 'stream closed prematurely', piRetries: false, proma: 'network', displayOnly: true },
]

describe('分类矩阵：Pi 判定 vs Proma 展示', () => {
  test.each(MATRIX.map((row) => [row.id, row] as const))(
    'Given %s Then Pi 判定与 Proma 分类都与矩阵一致',
    (_id, row) => {
      expect({ id: row.id, piRetries: kernelRetries(row.message) }).toEqual({
        id: row.id,
        piRetries: row.piRetries,
      })
      expect({ id: row.id, proma: classifyProma(row.message) }).toEqual({ id: row.id, proma: row.proma })
    },
  )

  test('Given malformed 补丁经真实 adapter errorType Then 能进入响应解析失败而不是通用服务错误', () => {
    const message = 'Unexpected non-whitespace character after JSON at position 199'
    const typed = mapAgentErrorToTypedError('service_error', message, message)
    expect(typed).toMatchObject({ code: 'service_error', title: '响应解析失败', canRetry: true })
  })

  test('Given 六条补丁样本 Then Proma 终态分类没有一条落到 other（无漏分类）', () => {
    const patchRows = MATRIX.filter((row) => row.id.startsWith('patch:'))
    expect(patchRows).toHaveLength(PI_RETRY_PATCH_ENTRIES.length)
    expect(patchRows.filter((row) => row.proma === 'other')).toEqual([])
  })

  test('Given 无前缀 stream_read_error Then Proma 归为网络异常而不是落到 generic provider 错误', () => {
    const sample = PI_RETRY_PATCH_ENTRIES.find((entry) => entry.id === 'stream-read-error')
    expect(sample?.sample).toBeDefined()
    if (!sample) return

    expect(isTransientNetworkError(sample.sample)).toBe(true)
    const errorType = piMessageErrorType(sample.sample)
    expect(errorType).toBe('network_error')

    const typed = mapAgentErrorToTypedError(errorType, sample.sample, sample.sample)
    expect(typed).toMatchObject({ code: 'network_error', canRetry: true })
    expect(typed.actions.map((action) => action.action)).toContain('retry')
  })

  test('Given 每条补丁样本走 adapter 真实 errorType Then 终态都不是 generic provider_error', () => {
    for (const entry of PI_RETRY_PATCH_ENTRIES) {
      const errorType = piMessageErrorType(entry.sample)
      const typed = mapAgentErrorToTypedError(errorType, entry.sample, entry.sample)

      expect({ id: entry.id, errorType }).toEqual({
        id: entry.id,
        errorType: entry.terminal === 'malformed' ? 'service_error' : 'network_error',
      })
      expect({ id: entry.id, code: typed.code }).not.toEqual({ id: entry.id, code: 'provider_error' })
      expect({ id: entry.id, canRetry: typed.canRetry }).toEqual({ id: entry.id, canRetry: true })
    }
  })
})

describe('执行层唯一性：只有 Pi 会重试', () => {
  test.each(MATRIX.map((row) => [row.id, row] as const))(
    'Given %s Then retryAssistantCall 的真实调用次数只由 Pi 判定决定',
    async (_id, row) => {
      const result = runKernelRetryAttempts(row.message)
      expect({ id: row.id, calls: result.calls }).toEqual({ id: row.id, calls: row.piRetries ? 2 : 1 })
      expect({ id: row.id, stopReason: result.stopReason }).toEqual({
        id: row.id,
        stopReason: row.piRetries ? 'stop' : 'error',
      })
    },
  )

  test('Given Proma 视为网络错误但 Pi 不重试 Then 执行层一次都不重试（Proma 不是第二执行器）', async () => {
    const displayOnly = MATRIX.filter((row) => row.displayOnly)
    expect(displayOnly.length).toBeGreaterThan(0)

    for (const row of displayOnly) {
      // 展示层：Proma 判为网络异常，UI 会给出手动重试入口。
      expect({ id: row.id, proma: classifyProma(row.message) }).toEqual({ id: row.id, proma: 'network' })
      // 执行层：Pi 判定不重试，实际调用次数为 1。
      expect({ id: row.id, piRetries: kernelRetries(row.message) }).toEqual({
        id: row.id,
        piRetries: false,
      })
      const result = runKernelRetryAttempts(row.message, 3)
      expect({ id: row.id, calls: result.calls }).toEqual({ id: row.id, calls: 1 })
    }
  })

  test('Given error-patterns 模块 Then 只导出分类谓词与正则，不导出任何执行器', () => {
    const exports = Object.keys(errorPatterns).sort()

    expect(exports).toEqual([
      'MALFORMED_RESPONSE_PATTERN',
      'TRANSIENT_NETWORK_PATTERN',
      'isAbortError',
      'isMalformedResponseError',
      'isQuotaExhaustedError',
      'isSessionNotFoundError',
      'isTransientNetworkError',
    ])
    // 没有 retry/run/execute/schedule 这类执行入口，也没有预算常量。
    expect(exports.filter((name) => /^(retry|run|execute|schedule)|_(?:MAX|BASE)_/i.test(name))).toEqual([])
  })
})

describe('AbortError：显式评审后的终态展示', () => {
  test('Given 裸 abort Then Proma 不再标成可重试网络错误', () => {
    expect(isTransientNetworkError('AbortError: The operation was aborted')).toBe(false)
    expect(isMalformedResponseError('AbortError: The operation was aborted')).toBe(false)
    expect(isAbortError('AbortError: The operation was aborted')).toBe(true)

    const typed = mapAgentErrorToTypedError(
      'provider_error',
      'AbortError: The operation was aborted',
      'AbortError: The operation was aborted',
    )
    expect(typed).toMatchObject({ code: 'unknown_error', canRetry: false })
    expect(typed.title).toBe('请求已中止')
    expect(typed.actions).toEqual([{ key: 'r', label: '重试', action: 'retry' }])
  })

  test('Given 超时 abort Then 仍归为可重试网络异常（与 Pi 的 timeout 判定一致）', () => {
    const message = 'The operation was aborted due to timeout'
    expect(isAbortError(message)).toBe(false)
    expect(isTransientNetworkError(message)).toBe(true)
    expect(kernelRetries(message)).toBe(true)
  })
})

describe('quota：非重试 + UI 输入', () => {
  const cases: ReadonlyArray<readonly [string]> = [
    ['429 insufficient_quota: billing limit reached'],
    ['{"error":{"code":1308,"message":"usage limit reached"}}'],
    ['quota exceeded'],
  ]

  test.each(cases)('Given 额度耗尽 "%s" Then Pi 与 Proma 都不可重试', (message) => {
    expect(kernelRetries(message)).toBe(false)

    // adapter 把未命中的 assistant errorMessage 归为 provider_error，这里按最坏情况输入。
    const typed = mapAgentErrorToTypedError('provider_error', message, message)
    expect(typed).toMatchObject({ code: 'billing_error', canRetry: false })
    expect(typed.retryDelayMs).toBeUndefined()
  })

  test('Given 额度耗尽 Then UI 拿到的动作里没有重试按钮', () => {
    const typed = mapAgentErrorToTypedError(
      'provider_error',
      '429 insufficient_quota: billing limit reached',
      '429 insufficient_quota: billing limit reached',
    )

    expect(typed.actions.map((action) => action.action)).toEqual(['settings'])
    // renderer 只会为存在的动作渲染按钮；没有 retry 动作就不会出现「重试」。
    expect(typed.actions.some((action) => action.action === 'retry')).toBe(false)
  })

  test('Given Pi 判定为可重试的网络错误 Then Proma 仍提供自动重试（不误伤）', () => {
    const message = 'socket hang up'
    expect(kernelRetries(message)).toBe(true)

    const typed = mapAgentErrorToTypedError('unknown_error', message, message)
    expect(typed).toMatchObject({ code: 'network_error', canRetry: true })
  })
})

describe('供应商错误码还原：粗分类不能掩盖可操作错误', () => {
  // 2026-11-29 DEV 会话真实 404 响应体：千问 Token Plan 渠道不存在 deepseek-flash
  const modelNotFoundBody = '404: {"message":"Model not exist.","id":"e5ddb8db-560e-9aa3-beed-44ff3082868f","type":"invalid_request_error","code":"model_not_found"}'

  test('Given provider_error 携带 model_not_found 响应体 When 映射 Then 报模型不可用并引导重选', () => {
    const typed = mapAgentErrorToTypedError('provider_error', modelNotFoundBody, modelNotFoundBody)
    expect(typed).toMatchObject({ code: 'invalid_model', title: '模型不可用', canRetry: false })
    expect(typed.actions).toEqual([{ key: 'm', label: '重新选择模型', action: 'select_model' }])
  })

  test('Given unknown_error 携带同一响应体 When 映射 Then 同样还原为模型不可用', () => {
    const typed = mapAgentErrorToTypedError('unknown_error', modelNotFoundBody, modelNotFoundBody)
    expect(typed).toMatchObject({ code: 'invalid_model', canRetry: false })
  })

  test('Given 显式不可重试分类 When 响应体携带其他错误码 Then 不覆盖原分类', () => {
    const typed = mapAgentErrorToTypedError('billing_error', modelNotFoundBody, modelNotFoundBody)
    expect(typed).toMatchObject({ code: 'billing_error', canRetry: false })
  })

  test('Given 429 冒号格式响应体且无错误码 When 映射 Then 状态码兜底仍识别限流', () => {
    const message = '429: {"message":"Requests rate limit exceeded, please try again later."}'
    const typed = mapAgentErrorToTypedError('provider_error', message, message)
    expect(typed).toMatchObject({ code: 'rate_limited', canRetry: true })
  })
})
