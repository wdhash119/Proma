import type { PiRetryUpdate } from './pi-retry-control'

/**
 * Pi `after_provider_response` 纯观测工厂（Proma 的第六个 inline extension）。
 *
 * 定位：
 * - 只读观测。不修改请求载荷、不修改 headers、不返回替换值（Pi 忽略该事件的返回值），
 *   因此任何 provider/transport 行为都不因本工厂而改变。
 * - 只把确定信息（HTTP 状态、`Retry-After` 语义、本轮响应序号、观测时间）转成结构化回调，
 *   由调用方决定如何呈现；本模块不推断原因、不计算新的重试策略。
 *
 * 事件时序（依据旧 Pi coding-agent 与 pi-ai 源码）：
 * 1. `createAgentSession` 把 `onResponse` 挂到 Agent 配置上（`core/sdk.js`
 *    `handleProviderResponse`），仅当注册了 `after_provider_response` handler 时才 emit。
 * 2. 旧 Pi agent-core 的 `streamAssistantResponse` 以
 *    `streamFunction(model, context, { ...config, ... })` 调用 provider stream，
 *    因此 `onResponse` 会随 options 一起传入自定义 streamFunction（含 Codex Fast Mode 的包装）。
 * 3. provider 传输层在拿到 HTTP 响应时立刻 await `options.onResponse({ status, headers })`，
 *    成功响应在响应流被消费之前；错误响应在 `pi-ai` 内部重试（`retryProviderRequest` 的
 *    `onErrorResponse`）之前。
 * 4. `auto_retry_start` 由 `AgentSession._prepareRetry` 在一次失败的 assistant 结束后才 emit。
 *
 * 结论：对同一次失败尝试，`after_provider_response` 严格早于对应的 `auto_retry_start`；
 * 但一次 `auto_retry_start` 之前可能有多条 `after_provider_response`（`pi-ai` 的 provider
 * 级重试、以及 websocket→SSE 回退）。因此调用方应以 `runStartedAt` + `responseIndex`
 * 定位，并把紧邻 `auto_retry_start` 之前的最后一条观测视为该次重试的有效依据；
 * `repeatOfPrevious` 只标记"连续两条状态与等待提示完全相同"，用于折叠 provider 级重复响应。
 *
 * 传输覆盖：`websocket` 传输成功时不经过 `onResponse`，只有 SSE（含 websocket 在
 * 消息流开始前失败后的 SSE 回退）才会触发本事件。因此本观测是机会性增强，
 * 调用方必须同时保留既有的 `auto_retry_*` 路径，不能把观测缺失当成"没有限流"。
 *
 * 隐私：只读取 `Retry-After` / `Retry-After-MS` 两个响应头，不保存、不记录整个 headers，
 * 避免把 `authorization`、`set-cookie` 等凭据写进日志或 UI 事件。
 */

/** `Retry-After` 的解析结果。非法或已过期一律不给等待秒数。 */
type ProviderRetryAfterHint =
  /** 响应没有该头，或 `Retry-After-MS` 非法且没有标准 `Retry-After`。 */
  | { readonly kind: 'absent' }
  /** 秒或毫秒数值形态：`Retry-After: 30` 或 `Retry-After-MS: 1500`。 */
  | { readonly kind: 'seconds'; readonly seconds: number; readonly source: 'retry-after' | 'retry-after-ms' }
  /** 合法 HTTP 日期形态，且尚未到期；`seconds` 为按当前时间向上取整的等待秒数。 */
  | { readonly kind: 'http-date'; readonly seconds: number; readonly retryAt: number }
  /** 合法 HTTP 日期形态，但时间点已过去：安全行为是不等待、不折算负秒数。 */
  | { readonly kind: 'expired'; readonly retryAt: number }
  /** 非数值、负数、空串或无法解析为日期：安全行为是不猜测等待时间。 */
  | { readonly kind: 'unparseable' }

type ProviderResponseStatusClass = 'success' | 'client-error' | 'server-error' | 'other'

/** 上一条观测的最小子集，仅用于识别 provider 级重复响应；不保留 headers。 */
interface ProviderResponseSnapshot {
  readonly status: number
  readonly retryAfterSeconds: number | undefined
  readonly observedAt: number
}

export interface ProviderResponseObservation {
  readonly type: 'provider_response'
  readonly status: number
  readonly statusClass: ProviderResponseStatusClass
  /** 结构化等待提示；与 `retryAfterSeconds` 同源，便于调用方区分 absent/expired/unparseable。 */
  readonly retryAfter: ProviderRetryAfterHint
  /** 可直接用于倒计时的秒数；`absent`/`expired`/`unparseable` 时为 undefined。 */
  readonly retryAfterSeconds: number | undefined
  /** 观测时刻（毫秒时间戳），由工厂注入的时钟产生。 */
  readonly observedAt: number
  /** 本轮流式请求的标识，与 `onRetry` 的 `runStartedAt` 同语义，用于隔离迟到事件。 */
  readonly runStartedAt: number
  /** 本轮内第几条响应，从 1 开始单调递增；一次 auto_retry_start 前可能有多条。 */
  readonly responseIndex: number
  /** 与上一条观测的状态和等待提示完全相同（通常是 provider 级重试的同一失败）。 */
  readonly repeatOfPrevious: boolean
  readonly previous: ProviderResponseSnapshot | undefined
}

const RETRY_AFTER_MS_HEADER = 'retry-after-ms'
const RETRY_AFTER_HEADER = 'retry-after'

function readHeaderValue(
  headers: Record<string, string> | undefined,
  lowerCaseName: string,
): string | undefined {
  if (!headers) return undefined
  for (const [key, value] of Object.entries(headers)) {
    if (key.trim().toLowerCase() !== lowerCaseName) continue
    if (typeof value !== 'string') return undefined
    return value
  }
  return undefined
}

/**
 * 只接受非负十进制数（整数或小数秒）。刻意不支持 `1e3`、`0x10`、`+5` 等
 * `Number()` 会宽松接受的写法，避免把畸形头解析成意外等待时间。
 */
function isNonNegativeDecimal(text: string): boolean {
  return /^\d+(?:\.\d+)?$/.test(text)
}

/**
 * 解析 `Retry-After`（大小写不敏感），并额外接受 `Retry-After-MS`。
 *
 * 秒数只接受非负十进制数（整数秒，兼容个别网关的小数秒）；其余按 HTTP 日期解析，
 * 且日期必须以字母开头，避免 `1.5`、`1e3` 这类数值残片被 `Date.parse` 当成年份。
 * 无法解析的字符串、负数、空串都归入 `unparseable`，已过去的日期归入 `expired`，
 * 两者都不产生等待秒数，避免下游出现负倒计时或凭空编造的等待时间。
 */
export function parseRetryAfter(
  headers: Record<string, string> | undefined,
  now: number = Date.now(),
): ProviderRetryAfterHint {
  const retryAfterMs = readHeaderValue(headers, RETRY_AFTER_MS_HEADER)
  if (retryAfterMs !== undefined) {
    const trimmedMs = retryAfterMs.trim()
    if (isNonNegativeDecimal(trimmedMs)) {
      const millis = Number(trimmedMs)
      if (Number.isFinite(millis) && millis <= Number.MAX_SAFE_INTEGER) {
        return { kind: 'seconds', seconds: millis / 1_000, source: 'retry-after-ms' }
      }
    }
    // 非法的 retry-after-ms 不阻断标准头：继续按 Retry-After 判定。
  }

  const retryAfter = readHeaderValue(headers, RETRY_AFTER_HEADER)
  if (retryAfter === undefined) return { kind: 'absent' }

  const trimmed = retryAfter.trim()
  if (trimmed === '') return { kind: 'unparseable' }

  if (isNonNegativeDecimal(trimmed)) {
    const seconds = Number(trimmed)
    if (!Number.isFinite(seconds)) return { kind: 'unparseable' }
    return { kind: 'seconds', seconds, source: 'retry-after' }
  }

  // 日期形态必须以字母开头：`1.5`、`12` 之类的数值残片在前面的数字分支已返回，
  // 剩余字符串若仍以数字开头则是畸形头，直接判 unparseable 而不是交给宽松的 Date.parse。
  if (!/^[A-Za-z]/.test(trimmed)) return { kind: 'unparseable' }

  const retryAt = Date.parse(trimmed)
  if (Number.isNaN(retryAt) || !Number.isFinite(retryAt)) return { kind: 'unparseable' }
  if (retryAt <= now) return { kind: 'expired', retryAt }
  return { kind: 'http-date', seconds: Math.ceil((retryAt - now) / 1_000), retryAt }
}

function classifyStatus(status: number): ProviderResponseStatusClass {
  if (!Number.isFinite(status)) return 'other'
  if (status >= 200 && status < 300) return 'success'
  if (status >= 400 && status < 500) return 'client-error'
  if (status >= 500 && status < 600) return 'server-error'
  return 'other'
}

function retryAfterSecondsOf(hint: ProviderRetryAfterHint): number | undefined {
  return hint.kind === 'seconds' || hint.kind === 'http-date' ? hint.seconds : undefined
}

interface ProviderResponseInput {
  readonly status: number
  readonly headers: Record<string, string> | undefined
}

/** 观测所需的本轮上下文；由工厂维护，不在模块内共享状态。 */
interface ProviderResponseSequence {
  readonly runStartedAt: number
  readonly responseIndex: number
  readonly observedAt: number
  readonly previous: ProviderResponseSnapshot | undefined
}

/** 纯函数：把一次 `after_provider_response` 事件转成结构化观测，不做任何 I/O。 */
export function describeProviderResponse(
  input: ProviderResponseInput,
  sequence: ProviderResponseSequence,
): ProviderResponseObservation {
  const status = input.status
  const retryAfter = parseRetryAfter(input.headers, sequence.observedAt)
  const retryAfterSeconds = retryAfterSecondsOf(retryAfter)
  const previous = sequence.previous

  return {
    type: 'provider_response',
    status,
    statusClass: classifyStatus(status),
    retryAfter,
    retryAfterSeconds,
    observedAt: sequence.observedAt,
    runStartedAt: sequence.runStartedAt,
    responseIndex: sequence.responseIndex,
    // 只比较"确定信息"：同一状态 + 同一等待提示。时间不参与，避免把真实的第二次限流误折叠。
    repeatOfPrevious: previous !== undefined
      && previous.status === status
      && previous.retryAfterSeconds === retryAfterSeconds,
    previous,
  }
}

/**
 * 把确定的服务方响应信息附加到现有重试通知。
 *
 * 只改 reason，不覆盖 Pi 实际使用的 delaySeconds：Pi 原生退避当前不会执行 Retry-After，
 * 若把服务方建议值当成真实倒计时会让 UI 说谎。
 */
export function withProviderResponseObservation(
  update: PiRetryUpdate,
  observation: ProviderResponseObservation | undefined,
): PiRetryUpdate {
  if (update.status !== 'starting' || !observation || observation.status < 400) return update
  const facts = [`HTTP ${observation.status}`]
  if (observation.retryAfterSeconds !== undefined) {
    facts.push(`服务方 Retry-After: ${observation.retryAfterSeconds} 秒`)
  }
  const detail = facts.join('，')
  return {
    ...update,
    reason: update.reason ? `${update.reason}（${detail}）` : detail,
  }
}

/** 每个 query 独占一份；新 agent loop 清空，auto_retry_start 一次性消费。 */
export function createProviderResponseTracker(now: () => number = Date.now): {
  record: (observation: ProviderResponseObservation) => void
  reset: () => void
  consume: () => ProviderResponseObservation | undefined
} {
  let latest: ProviderResponseObservation | undefined
  return {
    record: (observation) => { latest = observation },
    reset: () => { latest = undefined },
    consume: () => {
      const observation = latest
      latest = undefined
      if (!observation || now() - observation.observedAt > 60_000) return undefined
      return observation
    },
  }
}

interface AfterProviderResponseEvent {
  readonly status: number
  readonly headers: Record<string, string> | undefined
}

interface ProviderResponseObserverApi {
  on(event: 'after_provider_response', handler: (event: AfterProviderResponseEvent) => void): unknown
}

export interface ProviderResponseObserverOptions {
  /** 本轮标识，供调用方关联观测；当前 renderer 不直接接收该字段。 */
  readonly runStartedAt: number
  /** 结构化观测回调；本模块只调用一次/响应，不重放、不合并。 */
  readonly onObservation: (observation: ProviderResponseObservation) => void
  /** 观测回调查错（默认打印一条警告）；绝不能让它中断 provider stream。 */
  readonly onObserverError?: (error: unknown) => void
  /** 可注入时钟，测试用。 */
  readonly now?: () => number
}

/**
 * 创建第六个 inline extension 工厂：注册 `after_provider_response` 观测 handler。
 *
 * 该工厂不注册其它事件、不改写 payload/headers，因此可无条件加入 factories 列表；
 * 未注册 handler 时 Pi 根本不会 emit 该事件，本工厂本身也不会产生额外开销。
 */
export function createProviderResponseObserverExtension(
  options: ProviderResponseObserverOptions,
): (pi: ProviderResponseObserverApi) => void {
  const readNow = options.now ?? ((): number => Date.now())
  const reportError = options.onObserverError ?? ((error: unknown): void => {
    console.warn('[provider-response-observer] 观测回调失败:', error)
  })

  return (pi: ProviderResponseObserverApi): void => {
    let responseIndex = 0
    let previous: ProviderResponseSnapshot | undefined

    pi.on('after_provider_response', (event: AfterProviderResponseEvent): void => {
      // 整个 handler 必须自吞异常：该事件在 provider stream 内被 await，
      // 任何抛出都会把一次可观测的观测变成真实的请求失败。
      try {
        responseIndex += 1
        const observation = describeProviderResponse(
          { status: event.status, headers: event.headers },
          {
            runStartedAt: options.runStartedAt,
            responseIndex,
            observedAt: readNow(),
            previous,
          },
        )
        previous = {
          status: observation.status,
          retryAfterSeconds: observation.retryAfterSeconds,
          observedAt: observation.observedAt,
        }
        try {
          options.onObservation(observation)
        } catch (error) {
          try { reportError(error) } catch { /* 观测报告器自身也不得影响 provider stream。 */ }
        }
      } catch (error) {
        try { reportError(error) } catch { /* 观测报告器自身也不得影响 provider stream。 */ }
      }
    })
  }
}
