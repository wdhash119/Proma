import type { RetryAttempt } from '@proma/shared'

/**
 * Pi 在取消重试时写入 `auto_retry_end.finalError` 的固定文案。
 *
 * 见 `pi-coding-agent` 的 `_finishCancelledRetry()`：取消不是失败，
 * 它是用户/上层主动结束重试段，UI 必须显示 cancelled 而不是「重试失败」。
 */
const CANCELLED_RETRY_REASON = 'Retry cancelled'

/**
 * 与当前 renderer stream 绑定的 Pi native retry 上下文。
 *
 * - `runStartedAt`：拒绝迟到事件污染下一轮。
 * - `maxAttempts`：本次运行的 Pi native retry 预算（adapter 的 `PI_NATIVE_MAX_RETRIES`）。
 *   Pi 只在 `auto_retry_start` 里带 `maxAttempts`，`auto_retry_end` 不带，
 *   因此终态事件必须回退到这里，否则 UI 会把「第 6 次 / 上限 6 次」当成预算耗尽。
 */
export interface PiRetryEventContext {
  runStartedAt: number
  maxAttempts: number
}

interface PiRetryMetadata {
  attempt: number
  maxAttempts: number
  totalAttempt: number
  maxTotalAttempts: number
  runStartedAt: number
}

export type PiRetryUpdate =
  | ({ status: 'starting'; delaySeconds: number; reason: string; scheduledAt: number } & PiRetryMetadata)
  | ({ status: 'attempt'; attemptData: RetryAttempt } & PiRetryMetadata)
  | ({ status: 'cleared' } & PiRetryMetadata)
  | ({ status: 'failed'; attemptData: RetryAttempt } & PiRetryMetadata)
  | ({ status: 'cancelled'; reason: string } & PiRetryMetadata)

type PiNativeRetryDetails = {
  attempt: number
  maxAttempts?: number
  delayMs?: number
  errorMessage?: string
}

type PiNativeRetryEvent =
  | ({ type: 'auto_retry_start' } & PiNativeRetryDetails)
  | ({ type: 'auto_retry_end'; success: boolean; finalError?: string } & PiNativeRetryDetails)

/**
 * Pi native retry 的终态事件门控。
 *
 * Pi 在判定可重试时会先结束一次失败的 agent loop，再在同一 transcript 上 continue。
 * 在确认 `willRetry` 前，调用方不能把 error 或 result 当作最终状态交给外层编排器。
 */
export function createPiRetryTerminalGate<T>(): {
  defer: (error: T) => void
  peek: () => T | undefined
  settle: (willRetry: boolean) => T | undefined
} {
  let pendingError: T | undefined

  return {
    defer(error) {
      pendingError = error
    },
    peek() {
      return pendingError
    },
    settle(willRetry) {
      const terminalError = willRetry ? undefined : pendingError
      pendingError = undefined
      return terminalError
    },
  }
}

/** 事件自带的预算优先；终态事件没有该字段时回退到本次运行的固定预算。 */
function resolveMaxAttempts(event: PiNativeRetryDetails, context: PiRetryEventContext): number {
  return event.maxAttempts ?? context.maxAttempts
}

function retryMetadata(event: PiNativeRetryDetails, context: PiRetryEventContext): PiRetryMetadata {
  const maxAttempts = resolveMaxAttempts(event, context)
  return {
    attempt: event.attempt,
    maxAttempts,
    totalAttempt: event.attempt,
    maxTotalAttempts: maxAttempts,
    runStartedAt: context.runStartedAt,
  }
}

function retryAttempt(
  event: PiNativeRetryDetails,
  context: PiRetryEventContext,
  timestamp: number,
  errorMessage: string,
): RetryAttempt {
  return {
    attempt: event.attempt,
    totalAttempt: event.attempt,
    maxTotalAttempts: resolveMaxAttempts(event, context),
    timestamp,
    reason: errorMessage,
    errorMessage,
    // 这里记录的是本次 retry 实际开始前已经等待的退避时间。
    delaySeconds: (event.delayMs ?? 0) / 1_000,
  }
}

/** Pi 在取消重试时会用成功标记为 false 的终态事件 + 固定文案报告。 */
function isCancelledRetry(event: PiNativeRetryEvent): boolean {
  if (event.type !== 'auto_retry_end' || event.success) return false
  return (event.finalError ?? '').trim().toLowerCase().startsWith(CANCELLED_RETRY_REASON.toLowerCase())
}

/**
 * 将 Pi native retry 生命周期转换为 Proma UI 已识别的 retry 事件。
 *
 * 从第 1 次尝试起就上报：Pi 的 retry 预算（`PI_NATIVE_MAX_RETRIES = 14`）与退避节奏不变，
 * 只是不再隐藏前几次恢复过程，用户能立即看到「正在重试」。
 */
export function mapPiNativeRetryEvent(
  event: PiNativeRetryEvent,
  context: PiRetryEventContext,
  timestamp = Date.now(),
): PiRetryUpdate[] {
  const metadata = retryMetadata(event, context)

  if (event.type === 'auto_retry_start') {
    return [{
      status: 'starting',
      ...metadata,
      scheduledAt: timestamp,
      delaySeconds: (event.delayMs ?? 0) / 1_000,
      reason: event.errorMessage ?? '未知错误',
    }]
  }

  if (event.success) {
    return [{ status: 'cleared', ...metadata }]
  }

  if (isCancelledRetry(event)) {
    return [{ status: 'cancelled', ...metadata, reason: CANCELLED_RETRY_REASON }]
  }

  return [{
    status: 'failed',
    ...metadata,
    attemptData: retryAttempt(event, context, timestamp, event.finalError ?? '未知错误'),
  }]
}
