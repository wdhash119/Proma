import {
  retrySourcesForTerminalCategory,
  type RetryTerminalCategory,
} from './retry-patterns'

/**
 * Proma 侧的**终态展示**分类。
 *
 * 这里没有任何重试执行：重试预算、退避、是否重投都由 Pi 决定
 * （`isRetryableAssistantError` / `retryAssistantCall`，见 `retry-patterns.ts` 的补丁单源）。
 * 本文件只回答两个问题：
 *
 * 1. 这次已经失败的错误在 UI 上应该显示成「网络异常」还是「响应解析失败」；
 * 2. 这个错误是否值得用户手动重试（`canRetry`）。
 *
 * 因此这里可以保留一批 Pi 上游数组没有的应用层措辞：它们是历史线上真实出现过的断流文案，
 * 删掉只会让终态提示退化，不会影响重试行为。
 */

/**
 * 应用层独有的瞬时网络错误措辞。
 *
 * 覆盖上游 API 偶发断流/抖动：API SSE 流中途 terminated、TCP 连接被重置、
 * DNS 抖动、fetch 层超时、对端提前关闭等。这些错误无 HTTP 状态码，
 * Pi 的 native retry 消化不掉时会穿透到 Proma 的终态展示。
 *
 * 注意：这里刻意**不含**裸 abort 措辞（`AbortError` / `The operation was aborted`）。
 * Pi 的 retry 循环把 abort 当终态、永不重试（`retryAssistantCall` 遇到 stopReason
 * `aborted` 直接返回）；若 Proma 仍把它显示成「可重试的网络错误」，就会出现
 * 「UI 说能重试、执行器根本不会重试」的矛盾。abort 由下面的 `isAbortError` 单独识别。
 * 只有带超时限定的 abort（`The operation was aborted due to timeout`）才是网络问题。
 */
const APP_LAYER_TRANSIENT_NETWORK_SOURCES: readonly string[] = [
  'terminated',
  'socket hang up',
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNABORTED',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'fetch failed',
  'network error',
  'connection (?:error|closed|reset)',
  'other side closed',
  '(?:request )?timed out',
  'timeout error',
  'TimeoutError',
  'due to timeout',
  'stream (?:closed|ended|disconnected) prematurely',
  'premature close',
  'stream ended before message_stop',
]

/**
 * 应用层独有的上游响应体解析失败措辞。
 *
 * SDK native CLI（Bun/JavaScriptCore）将上游响应解析为 JSON 失败时抛出，
 * 典型形如 "API Error: JSON Parse error: Unable to parse JSON string"。
 * 成因多为网关返回 HTML 错误页、SSE 流被截断、代理注入脏数据等瞬时异常。
 * 同时覆盖 V8 引擎措辞（Unexpected end of JSON input / is not valid JSON）。
 */
const APP_LAYER_MALFORMED_RESPONSE_SOURCES: readonly string[] = [
  'JSON Parse error',
  'Unable to parse JSON',
  'Unexpected end of JSON input',
  'Unexpected token.*JSON',
  'is not valid JSON',
]

/**
 * 由 source 列表拼成分类正则。
 *
 * 补丁单源里的 source 直接参与拼接：这是「同一条知识只写一次」的落点，
 * 上游以后新增/删除补丁条目时，终态分类自动跟着走，不需要手抄第二份。
 */
function buildSourcePattern(sources: readonly string[]): RegExp {
  return new RegExp(sources.join('|'), 'i')
}

function sourcesFor(...categories: RetryTerminalCategory[]): readonly string[] {
  return categories.flatMap((category) => retrySourcesForTerminalCategory(category))
}

/** 瞬时网络错误分类（应用层宽覆盖 + 补丁单源）。 */
export const TRANSIENT_NETWORK_PATTERN = buildSourcePattern([
  ...APP_LAYER_TRANSIENT_NETWORK_SOURCES,
  ...sourcesFor('network'),
])

/** 上游响应体解析失败分类（应用层宽覆盖 + 补丁单源）。 */
export const MALFORMED_RESPONSE_PATTERN = buildSourcePattern([
  ...APP_LAYER_MALFORMED_RESPONSE_SOURCES,
  ...sourcesFor('malformed'),
])

/**
 * 明确的「被中止」措辞。
 *
 * 这类文本在 Pi 里是终态、不重试；只有同时带超时限定时才归为网络异常。
 */
const ABORT_SOURCES: readonly string[] = [
  'AbortError',
  '(?:the |this )?(?:operation|request) was aborted',
]

/** 让 abort 重新归入网络异常的限定词：undici 的超时 abort 属于瞬时故障。 */
const ABORT_TIMEOUT_QUALIFIER = /timeout|timed out|due to timeout/i

const ABORT_PATTERN = buildSourcePattern(ABORT_SOURCES)

/**
 * 是否是被中止而非网络故障。
 *
 * 与 Pi 行为对齐：`retryAssistantCall` 明确不重试 abort，所以终态展示也不能承诺自动重试。
 * 判定顺序上「超时」优先于「中止」：`The operation was aborted due to timeout`
 * 是 undici 的超时 abort，Pi 会按 `timeout` 重试，这里仍归网络异常。
 */
export function isAbortError(...messages: Array<string | undefined>): boolean {
  const texts = messages.filter((message): message is string => typeof message === 'string' && message.length > 0)
  if (!texts.some((text) => ABORT_PATTERN.test(text))) return false
  return !texts.some((text) => ABORT_TIMEOUT_QUALIFIER.test(text))
}

/** 判断错误消息/stderr 是否为瞬时网络错误（仅终态展示用）。 */
export function isTransientNetworkError(message?: string, stderr?: string): boolean {
  if (isAbortError(message, stderr)) return false
  if (!message && !stderr) return false
  return (
    (!!message && TRANSIENT_NETWORK_PATTERN.test(message)) ||
    (!!stderr && TRANSIENT_NETWORK_PATTERN.test(stderr))
  )
}

/** 判断错误消息/stderr 是否为上游响应体解析失败（仅终态展示用）。 */
export function isMalformedResponseError(message?: string, stderr?: string): boolean {
  if (isAbortError(message, stderr)) return false
  if (!message && !stderr) return false
  return (
    (!!message && MALFORMED_RESPONSE_PATTERN.test(message)) ||
    (!!stderr && MALFORMED_RESPONSE_PATTERN.test(stderr))
  )
}

/**
 * 配额/账单额度耗尽措辞。
 *
 * 对齐 Pi 的 `NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN`：这些是订阅/账户级别的限制，
 * 几秒内重试不会恢复，Pi 明确不重试。Proma 终态展示必须同样给出「不可自动重试」，
 * 否则 UI 会反复提示「服务繁忙」并给出无效的重试按钮。
 *
 * 覆盖：OpenCode Go/free-tier、OpenAI `insufficient_quota`、常见网关 `quota exceeded` /
 * `out of budget` / `billing`、ChatGPT 订阅共享额度，以及智谱/open.bigmodel.cn 的 1308。
 */
const QUOTA_EXHAUSTED_SOURCES: readonly string[] = [
  'GoUsageLimitError',
  'FreeUsageLimitError',
  'Monthly usage limit reached',
  'available balance',
  'insufficient_quota',
  'out of budget',
  'quota exceeded',
  'billing',
  'subscription_sharing_usage_limit_exceeded',
  'subscription_sharing_workplace_individual_usage_limit_exceeded',
  String.raw`"code"\s*:\s*"?1308(?![0-9])`,
]

const QUOTA_EXHAUSTED_PATTERN = buildSourcePattern(QUOTA_EXHAUSTED_SOURCES)

/** 判断错误消息/stderr 是否为配额/账单额度耗尽（仅终态展示用）。 */
export function isQuotaExhaustedError(message?: string, stderr?: string): boolean {
  if (!message && !stderr) return false
  return (
    (!!message && QUOTA_EXHAUSTED_PATTERN.test(message)) ||
    (!!stderr && QUOTA_EXHAUSTED_PATTERN.test(stderr))
  )
}

/**
 * SDK resume 指向的会话不存在。
 *
 * Claude Agent SDK 不同版本/路径的错误文案不完全一致，线上已见到：
 * - "No conversation found with session ID: ..."
 * - "No conversation found withsessionID: ..."
 * 第二种少了空格，不能依赖逐字匹配。
 */
export function isSessionNotFoundError(...messages: Array<string | undefined>): boolean {
  return messages.some((message) => {
    if (!message) return false
    const compact = message.replace(/\s+/g, '').toLowerCase()
    return /noconversationfound(?:with)?session(?:id)?/.test(compact)
  })
}
