import { describe, expect, test } from 'bun:test'
import { parseRetryAfterMs, toProviderResponseFact } from './response-fact.ts'

const NOW = Date.UTC(2026, 11, 27, 4, 0, 0) // 2026-12-27T04:00:00Z
const NOW_HTTP_DATE = 'Sun, 27 Dec 2026 04:00:00 GMT'

describe('ProviderResponseFact 与 Retry-After 解析', () => {
  test('Given Retry-After 秒数 When 解析 Then 返回毫秒', () => {
    expect(parseRetryAfterMs({ 'retry-after': '120' }, NOW)).toBe(120_000)
    expect(parseRetryAfterMs({ 'retry-after': '2.5' }, NOW)).toBe(2500)
    expect(parseRetryAfterMs({ 'Retry-After': '30' }, NOW)).toBe(30_000)
    expect(parseRetryAfterMs({ 'retry-after': '0' }, NOW)).toBe(0)
  })

  test('Given Retry-After-MS 优先于 Retry-After When 解析 Then 返回扩展毫秒值', () => {
    expect(parseRetryAfterMs({ 'retry-after-ms': '450', 'retry-after': '10' }, NOW)).toBe(450)
    expect(parseRetryAfterMs({ 'Retry-After-MS': '1200.4' }, NOW)).toBe(1200)
    // 扩展头存在但非法时不再回退到秒数头，避免误用次优先级数据
    expect(parseRetryAfterMs({ 'retry-after-ms': 'abc', 'retry-after': '10' }, NOW)).toBeUndefined()
  })

  test('Given HTTP 日期 When 解析 Then 返回与当前时间差且过去时间归零', () => {
    const future = 'Sun, 27 Dec 2026 04:01:00 GMT'
    expect(parseRetryAfterMs({ 'Retry-After': future }, NOW)).toBe(60_000)
    const past = 'Sun, 27 Dec 2026 03:59:00 GMT'
    expect(parseRetryAfterMs({ 'Retry-After': past }, NOW)).toBe(0)
  })

  test('Given 非法或缺失的 Retry-After When 解析 Then 返回 undefined', () => {
    expect(parseRetryAfterMs(undefined, NOW)).toBeUndefined()
    expect(parseRetryAfterMs({}, NOW)).toBeUndefined()
    expect(parseRetryAfterMs({ 'retry-after': '' }, NOW)).toBeUndefined()
    expect(parseRetryAfterMs({ 'retry-after': '-5' }, NOW)).toBeUndefined()
    expect(parseRetryAfterMs({ 'retry-after': '1e3' }, NOW)).toBeUndefined()
    expect(parseRetryAfterMs({ 'retry-after': '0x10' }, NOW)).toBeUndefined()
    expect(parseRetryAfterMs({ 'retry-after': '+5' }, NOW)).toBeUndefined()
    expect(parseRetryAfterMs({ 'retry-after': 'not-a-date' }, NOW)).toBeUndefined()
  })

  test('Given HTTP 响应 When 转换为 ProviderResponseFact Then 携带 status 与可选 retryAfterMs', () => {
    expect(toProviderResponseFact({
      status: 429,
      headers: { 'Retry-After': '60' },
    }, NOW)).toEqual({ status: 429, retryAfterMs: 60_000 })

    expect(toProviderResponseFact({
      status: 200,
      headers: { date: NOW_HTTP_DATE },
    }, NOW)).toEqual({ status: 200 })

    expect(toProviderResponseFact({
      status: 503,
      headers: {},
    }, NOW)).toEqual({ status: 503 })
  })
})
