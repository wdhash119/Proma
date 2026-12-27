/**
 * 内核独立的瞬时故障分类与退避重试引擎。
 *
 * 语义参考 Proma 的 pi 原生重试策略：provider 层 `maxRetries: 0`，由主循环统一重试；
 * 同一 assistant 流失败后原位重试（复用 assistantUuid），不落盘失败残片。
 */
import type {
  KernelRetryCategory,
  KernelRetryInfo,
  RetryBudgetExhaustedReason,
} from '../types/events.ts'
import type { KernelStopReason } from '../types/message.ts'

export interface RetryPolicy {
  /** 单段连续失败最多重试次数（每次实际发起重试 +1）。 */
  maxRetries: number
  /** 整个 run 累计最多重试次数。 */
  maxTotalRetries: number
  /** 指数退避基础毫秒数。 */
  baseDelayMs: number
  /** 单次退避最大毫秒数（Retry-After 也受它限制）。 */
  maxDelayMs: number
  /** 整个 run 累计退避等待毫秒数上限。 */
  maxTotalDelayMs: number
  /** 退避抖动比例（默认 ±20%）。 */
  jitterRatio?: number
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxRetries: 8,
  maxTotalRetries: 8,
  baseDelayMs: 1_000,
  maxDelayMs: 30_000,
  maxTotalDelayMs: 300_000,
  jitterRatio: 0.2,
}

export function resolveRetryPolicy(overrides?: Partial<RetryPolicy>): RetryPolicy {
  const merged: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...overrides }
  return {
    maxRetries: Math.max(0, Math.floor(merged.maxRetries)),
    maxTotalRetries: Math.max(0, Math.floor(merged.maxTotalRetries)),
    baseDelayMs: Math.max(0, merged.baseDelayMs),
    maxDelayMs: Math.max(0, merged.maxDelayMs),
    maxTotalDelayMs: Math.max(0, merged.maxTotalDelayMs),
    jitterRatio: Math.min(1, Math.max(0, merged.jitterRatio ?? DEFAULT_RETRY_POLICY.jitterRatio ?? 0.2)),
  }
}

/** 不可重试的配额/计费耗尽类错误（即使出现 429 也不应重试）。 */
const NON_RETRYABLE_PATTERNS: readonly RegExp[] = [
  /GoUsageLimitError/i,
  /FreeUsageLimitError/i,
  /Monthly usage limit reached/i,
  /available balance/i,
  /insufficient_quota/i,
  /out of budget/i,
  /quota exceeded/i,
  /\bbilling\b/i,
  /subscription_sharing_usage_limit_exceeded/i,
  /subscription_sharing_workplace_individual_usage_limit_exceeded/i,
  /"code"\s*:\s*"?1308(?![0-9])/i,
  /reached (?:your monthly|today's) .*?(?:allowance|limit)/i,
  /Monthly Google AI Ultra allowance reached/i,
  /is not available on the Google AI Ultra plan/i,
]

const RATE_LIMIT_PATTERNS: readonly RegExp[] = [
  /rate.?limit/i,
  /too many requests/i,
  /overloaded/i,
  /server_busy/i,
  /servers are currently busy/i,
  /currently experiencing high demand/i,
  /model is at capacity/i,
  /admission ceiling/i,
  /^throttling error:/i,
  /rate increased too quickly/i,
  /slow_down/i,
  /ResourceExhausted/i,
]

const SERVER_PATTERNS: readonly RegExp[] = [
  /service.?(?:is.?)?(?:temporarily.?)?unavailable/i,
  /provider.?(?:is.?)?temporarily.?unavailable/i,
  /server.?error/i,
  /internal.?error/i,
  /provider.?returned.?(?:an.?)?error/i,
  /"type"\s*:\s*"api_error"/i,
  /exceeded request buffer limit while retrying upstream/i,
  /unable to forward upstream/i,
  /upstream.?request.?failed/i,
]

const NETWORK_PATTERNS: readonly RegExp[] = [
  /network.?error/i,
  /connection.?error/i,
  /connection.?refused/i,
  /connection.?lost/i,
  /connection.?closed/i,
  /other side closed/i,
  /fetch failed/i,
  /failed to fetch/i,
  /request to \S+ failed, reason:/i,
  /getaddrinfo/i,
  /(?<![a-z0-9_])(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE)(?![a-z0-9_])/i,
  /connection reset by peer/i,
  /ENOTFOUND/i,
  /EAI_AGAIN/i,
  /upstream.?connect/i,
  /reset before headers/i,
  /socket hang up/i,
  /socket connection was closed/i,
  /timed? out/i,
  /\btimeout\b/i,
  /peer closed connection/i,
  /incomplete chunked read/i,
  /websocket.?(?:closed|error|connection.?limit.?reached)/i,
  /connection to the provider was reset/i,
  /pending stream has been canceled/i,
]

const MALFORMED_PATTERNS: readonly RegExp[] = [
  /unexpected non-whitespace character after JSON/i,
]

const STREAM_PATTERNS: readonly RegExp[] = [
  /stream_read_error/i,
  /upstream_stream_read_error/i,
  /stream ended before (?:a )?terminal(?: response)? event/i,
  /stream ended before message_stop/i,
  /http2 request did not get a response/i,
  /http\/?2 stream failed/i,
  /upstream.?sse.?stream.?failed/i,
  /stream was interrupted/i,
  /ended without/i,
  /provider finish_reason: error/i,
  /provider stopped with: error/i,
  /provider stopped with: malformed_response/i,
  /returned an empty response/i,
  /stopped before completing the response/i,
  /stream disconnected before completion/i,
  /cut short after the reply had begun/i,
  /ended the response before it was complete/i,
  /reported a failure while generating the response/i,
]

const PROVIDER_PATTERNS: readonly RegExp[] = [
  /retry delay/i,
  /you can retry your request/i,
  /try your request again/i,
  /please retry your request/i,
  /repeat the request later/i,
  /subscription_sharing_usage_unavailable/i,
  /subscription_sharing_user_unavailable/i,
  // Claude 5.6+ strict tool schema 未命中时的可重试服务错误（同步自 pi-ai 1.12.0）。
  /schema_enforcement_failed/i,
  /\bterminated\b/i,
]

export interface RetryClassificationInput {
  errorMessage?: string
  stopReason?: KernelStopReason
  httpStatus?: number
}

export interface RetryClassification {
  retryable: boolean
  category: KernelRetryCategory
}

function matchesAny(patterns: readonly RegExp[], text: string): boolean {
  return patterns.some((pattern) => pattern.test(text))
}

/** 从错误文案里提取常见 HTTP 状态码（429/5xx）。 */
export function extractHttpStatusFromMessage(message: string | undefined): number | undefined {
  if (!message) {
    return undefined
  }
  const match = message.match(/(?<![a-z0-9])(429|500|502|503|504|520|524|525)(?![a-z0-9])/i)
  if (!match?.[1]) {
    return undefined
  }
  return Number(match[1])
}

/**
 * 对错误进行分类。
 * 规则：
 * 1. 配额/计费耗尽类错误永远不可重试；
 * 2. HTTP 429 → rate_limit；5xx → server；
 * 3. 按文案依次匹配 rate_limit / malformed / stream / network / server / provider。
 */
export function classifyRetryError(input: RetryClassificationInput): RetryClassification {
  const message = input.errorMessage ?? ''
  if (message && matchesAny(NON_RETRYABLE_PATTERNS, message)) {
    return { retryable: false, category: 'non_retryable' }
  }
  const status = input.httpStatus ?? extractHttpStatusFromMessage(message)
  if (status === 429) {
    return { retryable: true, category: 'rate_limit' }
  }
  if (status !== undefined && status >= 500 && status < 600) {
    return { retryable: true, category: 'server' }
  }
  if (message) {
    if (matchesAny(RATE_LIMIT_PATTERNS, message)) {
      return { retryable: true, category: 'rate_limit' }
    }
    if (matchesAny(MALFORMED_PATTERNS, message)) {
      return { retryable: true, category: 'malformed' }
    }
    if (matchesAny(STREAM_PATTERNS, message)) {
      return { retryable: true, category: 'stream' }
    }
    if (matchesAny(NETWORK_PATTERNS, message)) {
      return { retryable: true, category: 'network' }
    }
    if (matchesAny(SERVER_PATTERNS, message)) {
      return { retryable: true, category: 'server' }
    }
    if (matchesAny(PROVIDER_PATTERNS, message)) {
      return { retryable: true, category: 'provider' }
    }
  }
  return { retryable: false, category: 'non_retryable' }
}

/** 计算第 attempt 次（1-based）指数退避毫秒数，含 ±jitter 抖动并受 maxDelayMs 限制。 */
export function computeBackoffDelayMs(
  policy: RetryPolicy,
  attempt: number,
  random: () => number = Math.random,
): number {
  const exponent = Math.max(0, attempt - 1)
  const exponential = policy.baseDelayMs * 2 ** exponent
  const capped = Math.min(
    Number.isFinite(exponential) ? exponential : policy.maxDelayMs,
    policy.maxDelayMs,
  )
  const jitterRatio = Math.min(1, Math.max(0, policy.jitterRatio ?? 0))
  if (jitterRatio === 0) {
    return Math.max(0, Math.round(capped))
  }
  const sample = Math.min(1, Math.max(0, random()))
  const jittered = capped * (1 - jitterRatio + 2 * jitterRatio * sample)
  return Math.max(0, Math.round(Math.min(jittered, policy.maxDelayMs)))
}

export interface RetryPlanInput {
  errorMessage: string
  classification: RetryClassification
  retryAfterMs?: number
  httpStatus?: number
}

export type RetryPlanDecision =
  | { retry: true; info: KernelRetryInfo }
  | {
      retry: false
      reason: 'non_retryable' | RetryBudgetExhaustedReason
    }

/**
 * 有状态重试预算跟踪器：维护单段重试次数、整轮累计重试次数与累计退避耗时。
 * `schedule()` 一旦返回 retry=true 即消耗预算并返回本次调度信息。
 */
export class RetryTracker {
  private segmentAttempts = 0
  private totalAttempts = 0
  private totalDelayMs = 0
  private lastInfo: KernelRetryInfo | undefined

  constructor(
    private readonly policy: RetryPolicy,
    private readonly random: () => number = Math.random,
  ) {}

  get stats(): {
    segmentAttempts: number
    totalAttempts: number
    totalDelayMs: number
    lastInfo: KernelRetryInfo | undefined
  } {
    return {
      segmentAttempts: this.segmentAttempts,
      totalAttempts: this.totalAttempts,
      totalDelayMs: this.totalDelayMs,
      lastInfo: this.lastInfo,
    }
  }

  /** 进入新的连续失败段（例如新的 turn 或一次成功响应后）时重置单段计数。 */
  resetSegment(): void {
    this.segmentAttempts = 0
  }

  resetAll(): void {
    this.segmentAttempts = 0
    this.totalAttempts = 0
    this.totalDelayMs = 0
    this.lastInfo = undefined
  }

  /** 规划并提交一次重试；返回 retry=false 时表示不可重试或预算耗尽。 */
  schedule(input: RetryPlanInput): RetryPlanDecision {
    if (!input.classification.retryable) {
      return { retry: false, reason: 'non_retryable' }
    }
    if (this.segmentAttempts >= this.policy.maxRetries) {
      return { retry: false, reason: 'max_retries' }
    }
    if (this.totalAttempts >= this.policy.maxTotalRetries) {
      return { retry: false, reason: 'max_total_retries' }
    }
    const remainingDelayBudget = this.policy.maxTotalDelayMs - this.totalDelayMs
    if (remainingDelayBudget <= 0) {
      return { retry: false, reason: 'max_total_delay' }
    }

    const nextAttempt = this.segmentAttempts + 1
    const nextTotalAttempt = this.totalAttempts + 1
    let delayMs: number
    if (input.retryAfterMs !== undefined && Number.isFinite(input.retryAfterMs)) {
      // 优先尊重 Retry-After，但受单次最大延迟预算限制。
      delayMs = Math.min(Math.max(0, input.retryAfterMs), this.policy.maxDelayMs)
    } else {
      delayMs = computeBackoffDelayMs(this.policy, nextAttempt, this.random)
    }
    // 累计退避预算内截断。
    delayMs = Math.max(0, Math.round(Math.min(delayMs, remainingDelayBudget)))

    const httpStatus = input.httpStatus
      ?? extractHttpStatusFromMessage(input.errorMessage)
    const info: KernelRetryInfo = {
      attempt: nextAttempt,
      maxRetries: this.policy.maxRetries,
      totalAttempt: nextTotalAttempt,
      maxTotalRetries: this.policy.maxTotalRetries,
      delayMs,
      category: input.classification.category,
      errorMessage: input.errorMessage,
      ...(input.retryAfterMs !== undefined ? { retryAfterMs: input.retryAfterMs } : {}),
      ...(httpStatus !== undefined ? { httpStatus } : {}),
    }
    this.segmentAttempts = nextAttempt
    this.totalAttempts = nextTotalAttempt
    this.totalDelayMs += delayMs
    this.lastInfo = info
    return { retry: true, info }
  }
}
