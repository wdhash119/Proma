import { describe, expect, test } from 'bun:test'
import {
  MINIMAX_PLAN_QUOTA_CN_URL,
  MINIMAX_PLAN_QUOTA_GLOBAL_URL,
  parseMiniMaxPlanQuotaResponse,
  resolveMiniMaxPlanQuotaUrl,
} from './minimax-plan-quota'

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0)

describe('MiniMax M Plan 额度查询地址解析', () => {
  test('国内站与旧域名默认走 api.minimax.cn 额度接口', () => {
    expect(resolveMiniMaxPlanQuotaUrl('https://api.minimax.cn/anthropic')).toBe(MINIMAX_PLAN_QUOTA_CN_URL)
    expect(resolveMiniMaxPlanQuotaUrl('https://api.minimaxi.com/anthropic')).toBe(MINIMAX_PLAN_QUOTA_CN_URL)
    expect(resolveMiniMaxPlanQuotaUrl('')).toBe(MINIMAX_PLAN_QUOTA_CN_URL)
  })

  test('国际站 minimax.io 走 api.minimax.io 额度接口', () => {
    expect(resolveMiniMaxPlanQuotaUrl('https://api.minimax.io/anthropic')).toBe(MINIMAX_PLAN_QUOTA_GLOBAL_URL)
    expect(resolveMiniMaxPlanQuotaUrl('https://api.minimax.io/v1')).toBe(MINIMAX_PLAN_QUOTA_GLOBAL_URL)
  })
})

describe('MiniMax M Plan 额度响应解析', () => {
  test('解析官方 remains_percent 响应中的 5 小时与每周额度窗口', () => {
    const result = parseMiniMaxPlanQuotaResponse({
      model_remains: [
        {
          model_name: 'general',
          current_interval_used_percent: '8%',
          current_interval_total_percent: '100%',
          current_interval_status: 1,
          end_time: 1796731215319,
          remains_time: 1553506,
          current_weekly_used_percent: '19%',
          current_weekly_total_percent: '100%',
          current_weekly_status: 1,
          weekly_end_time: 1797274352477,
          weekly_remains_time: 544690664,
        },
      ],
      base_resp: {
        status_code: 0,
        status_msg: 'success',
      },
    }, NOW)

    expect(result).toEqual({
      supported: true,
      provider: 'minimax',
      planName: 'MiniMax M Plan',
      updatedAt: NOW,
      windows: [
        {
          type: '5h',
          label: '每 5 小时',
          usedPercent: 8,
          remainingPercent: 92,
          resetAt: 1796731215319,
        },
        {
          type: 'weekly',
          label: '每周额度',
          usedPercent: 19,
          remainingPercent: 81,
          resetAt: 1797274352477,
        },
      ],
    })
  })

  test('Scale 档位 5 小时窗口 status=3（无此限制）时仅返回周额度窗口', () => {
    const result = parseMiniMaxPlanQuotaResponse({
      model_remains: [
        {
          model_name: 'general',
          current_interval_used_percent: '0%',
          current_interval_total_percent: '100%',
          current_interval_status: 3,
          current_weekly_used_percent: '27%',
          current_weekly_total_percent: '100%',
          current_weekly_status: 1,
          weekly_remains_time: 3 * 24 * 60 * 60 * 1000,
        },
      ],
      base_resp: { status_code: 0, status_msg: 'success' },
    }, NOW)

    expect(result.supported).toBe(true)
    expect(result.windows).toEqual([
      {
        type: 'weekly',
        label: '每周额度',
        usedPercent: 27,
        remainingPercent: 73,
        resetAt: NOW + 3 * 24 * 60 * 60 * 1000,
      },
    ])
  })

  test('status=2（已用尽）时返回剩余 0%', () => {
    const result = parseMiniMaxPlanQuotaResponse({
      model_remains: [
        {
          model_name: 'general',
          current_interval_used_percent: '100%',
          current_interval_status: 2,
          end_time: NOW + 3600_000,
          current_weekly_used_percent: '100%',
          current_weekly_status: 2,
          weekly_end_time: NOW + 86_400_000,
        },
      ],
      base_resp: { status_code: 0, status_msg: 'success' },
    }, NOW)

    expect(result.supported).toBe(true)
    expect(result.windows.map((w) => ({ type: w.type, remaining: w.remainingPercent, used: w.usedPercent }))).toEqual([
      { type: '5h', remaining: 0, used: 100 },
      { type: 'weekly', remaining: 0, used: 100 },
    ])
  })

  test('兼容旧版 Token Plan 数值型 remaining_percent 响应', () => {
    const result = parseMiniMaxPlanQuotaResponse({
      model_remains: [
        {
          model_name: 'general',
          current_interval_remaining_percent: 64,
          end_time: NOW + 7200_000,
          current_weekly_total_count: 1000,
          current_weekly_remaining_percent: 45,
          weekly_end_time: NOW + 5 * 86_400_000,
        },
      ],
      base_resp: { status_code: 0, status_msg: 'success' },
    }, NOW)

    expect(result.supported).toBe(true)
    expect(result.windows).toEqual([
      { type: '5h', label: '每 5 小时', remainingPercent: 64, usedPercent: 36, resetAt: NOW + 7200_000 },
      { type: 'weekly', label: '每周额度', remainingPercent: 45, usedPercent: 55, resetAt: NOW + 5 * 86_400_000 },
    ])
  })

  test('base_resp 返回错误码时返回不可用与原因', () => {
    const result = parseMiniMaxPlanQuotaResponse({
      base_resp: { status_code: 1016, status_msg: '' },
    }, NOW)

    expect(result.supported).toBe(false)
    expect(result.message).toContain('无效')
  })
})
