import { describe, expect, test } from 'bun:test'
import {
  computeCompactionRoom,
  DEFAULT_COMPACTION_RESERVE_TOKENS,
  isPhantomLengthThreshold,
  resolveCompactionReserveTokens,
  shouldDeferStaleThresholdCompaction,
} from './live-compact-compaction-guard'

describe('live-compact-compaction-guard: Pi 压缩线对齐与过时阈值压缩取消', () => {
  test('Given modelOverrides/全局/默认配置 When 解析 reserveTokens Then 严格按优先级返回', () => {
    const model = { provider: 'anthropic', id: 'claude-sonnet-4-6', contextWindow: 200_000 }
    expect(resolveCompactionReserveTokens(model, undefined)).toBe(DEFAULT_COMPACTION_RESERVE_TOKENS)
    expect(resolveCompactionReserveTokens(model, { compaction: { reserveTokens: 24_000 } })).toBe(24_000)
    expect(
      resolveCompactionReserveTokens(model, {
        compaction: {
          reserveTokens: 24_000,
          modelOverrides: {
            'anthropic/claude-sonnet-4-6': { reserveTokens: 32_000 },
          },
        },
      }),
    ).toBe(32_000)
    expect(
      resolveCompactionReserveTokens(model, {
        compaction: {
          reserveTokens: -1,
          modelOverrides: {
            'anthropic/claude-sonnet-4-6': { reserveTokens: 1.5 },
          },
        },
      }),
    ).toBe(DEFAULT_COMPACTION_RESERVE_TOKENS)
  })

  test('Given 有效与无效 usage/settings When 计算 compactionRoom Then 精确计算余量且异常时返回 0', () => {
    const model = { provider: 'anthropic', id: 'claude-sonnet-4-6', contextWindow: 200_000 }
    expect(
      computeCompactionRoom(
        model,
        { compaction: { enabled: true, reserveTokens: 20_000 } },
        { tokens: 170_000, contextWindow: 200_000 },
      ),
    ).toBe(10_000)
    expect(
      computeCompactionRoom(
        model,
        { compaction: { enabled: true, reserveTokens: 20_000 } },
        { tokens: 195_000, contextWindow: 200_000 },
      ),
    ).toBe(0)
    // 禁用、窗口不一致、负数、非法 reserveTokens 一律 fail-closed 返回 0
    expect(
      computeCompactionRoom(model, { compaction: { enabled: false } }, { tokens: 10_000, contextWindow: 200_000 }),
    ).toBe(0)
    expect(
      computeCompactionRoom(model, { compaction: { enabled: true } }, { tokens: 10_000, contextWindow: 128_000 }),
    ).toBe(0)
    expect(
      computeCompactionRoom(model, { compaction: { enabled: true } }, { tokens: -5, contextWindow: 200_000 }),
    ).toBe(0)
    expect(
      computeCompactionRoom(
        model,
        { compaction: { enabled: true, reserveTokens: -10 } },
        { tokens: 10_000, contextWindow: 200_000 },
      ),
    ).toBe(0)
  })

  test('Given threshold 压缩且最近有效 assistant 刚提交阶段折叠 When 判定取消 Then 返回 true；手动与溢出永远放行', () => {
    const committed = new Set(['call_fold_1'])
    const branchEntries = [
      { type: 'message', message: { role: 'user', content: 'go' } },
      {
        type: 'message',
        message: {
          role: 'assistant',
          usage: { totalTokens: 150_000 },
          stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: 'call_fold_1', name: 'spine_recall' }],
        },
      },
      // 其后的 aborted assistant 应跳过
      {
        type: 'message',
        message: {
          role: 'assistant',
          usage: { totalTokens: 150_000 },
          stopReason: 'aborted',
          content: [{ type: 'text', text: 'aborted' }],
        },
      },
    ]

    expect(shouldDeferStaleThresholdCompaction({ reason: 'threshold', branchEntries }, committed)).toBe(true)
    expect(shouldDeferStaleThresholdCompaction({ reason: 'manual', branchEntries }, committed)).toBe(false)
    expect(shouldDeferStaleThresholdCompaction({ reason: 'overflow', branchEntries }, committed)).toBe(false)

    // 之后若已有 compaction 条目，说明不是刚提交折叠导致的过时阈值压缩
    const afterCompaction = [...branchEntries, { type: 'compaction' }]
    expect(shouldDeferStaleThresholdCompaction({ reason: 'threshold', branchEntries: afterCompaction }, committed)).toBe(false)

    // 未知 toolCallId 不取消
    expect(shouldDeferStaleThresholdCompaction({ reason: 'threshold', branchEntries }, new Set(['other']))).toBe(false)
  })

  test('Given 末条 assistant 因 length 停轮且内容极短 When 投影总量低于 85% 窗口 Then 识别为幽灵 length 阈值', () => {
    const shortLength = [
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        stopReason: 'length',
        content: [
          { type: 'thinking', thinking: 'short' },
          { type: 'text', text: 'ok' },
        ],
      },
    ]
    expect(isPhantomLengthThreshold(shortLength, 100_000, (t) => Math.ceil(t.length / 4))).toBe(true)

    const longThinking = [
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        stopReason: 'length',
        content: [{ type: 'thinking', thinking: 'x'.repeat(1200) }],
      },
    ]
    expect(isPhantomLengthThreshold(longThinking, 100_000, (t) => Math.ceil(t.length / 4))).toBe(false)

    const nearlyFull = [
      { role: 'user', content: 'a'.repeat(380_000) },
      {
        role: 'assistant',
        stopReason: 'length',
        content: [{ type: 'text', text: 'hi' }],
      },
    ]
    expect(isPhantomLengthThreshold(nearlyFull, 100_000, (t) => Math.ceil(t.length / 4))).toBe(false)
  })
})
