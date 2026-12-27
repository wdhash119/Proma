/**
 * 供应商响应事实提取：把 pi-ai 的原始响应头转换为内核可消费的 ProviderResponseFact。
 */
import type { ProviderResponse } from '@earendil-works/pi-ai'
import type { ProviderResponseFact } from '../types/events.ts'

const RETRY_AFTER_MS_HEADER = 'retry-after-ms'
const RETRY_AFTER_HEADER = 'retry-after'

/** 只接受非负十进制数（整数或小数），拒绝 `1e3`、`0x10`、`+5` 等宽松写法。 */
function isNonNegativeDecimal(text: string): boolean {
  return /^\d+(?:\.\d+)?$/.test(text)
}

/** 大小写不敏感地读取响应头字符串值。 */
function readHeaderValue(
  headers: Record<string, string> | undefined,
  name: string,
): string | undefined {
  if (!headers) {
    return undefined
  }
  const lowerName = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.trim().toLowerCase() !== lowerName) {
      continue
    }
    if (typeof value === 'string') {
      return value
    }
  }
  return undefined
}

/**
 * 解析 Retry-After 等待毫秒数。
 *
 * 优先级：`Retry-After-MS`（部分网关扩展，毫秒） > `Retry-After`（秒数或 HTTP 日期）。
 * - 秒数：非负十进制，转换为毫秒（四舍五入取整）
 * - HTTP 日期：仅接受以字母开头的日期串，已过去的时间折算为 0ms
 * - 无法解析：返回 undefined
 */
export function parseRetryAfterMs(
  headers: Record<string, string> | undefined,
  now: number = Date.now(),
): number | undefined {
  const rawMs = readHeaderValue(headers, RETRY_AFTER_MS_HEADER)
  if (rawMs !== undefined) {
    const trimmed = rawMs.trim()
    if (isNonNegativeDecimal(trimmed)) {
      const ms = Number(trimmed)
      if (Number.isFinite(ms) && ms <= Number.MAX_SAFE_INTEGER) {
        return Math.round(ms)
      }
    }
    return undefined
  }

  const raw = readHeaderValue(headers, RETRY_AFTER_HEADER)
  if (raw === undefined) {
    return undefined
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    return undefined
  }
  if (isNonNegativeDecimal(trimmed)) {
    const seconds = Number(trimmed)
    const ms = seconds * 1000
    if (Number.isFinite(ms) && ms <= Number.MAX_SAFE_INTEGER) {
      return Math.round(ms)
    }
    return undefined
  }
  // 仅当字符串以字母开头时才按 HTTP 日期解析，避免把数值残片当成日期。
  if (/^[A-Za-z]/.test(trimmed)) {
    const parsed = Date.parse(trimmed)
    if (!Number.isNaN(parsed)) {
      return Math.max(0, parsed - now)
    }
  }
  return undefined
}

/** 把 pi-ai 的 ProviderResponse 转成内核的纯数据响应事实。 */
export function toProviderResponseFact(
  response: Pick<ProviderResponse, 'status' | 'headers'>,
  now: number = Date.now(),
): ProviderResponseFact {
  const retryAfterMs = parseRetryAfterMs(response.headers, now)
  return {
    status: response.status,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  }
}
