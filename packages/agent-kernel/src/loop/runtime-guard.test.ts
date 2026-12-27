import { describe, expect, test } from 'bun:test'
import { RuntimeGuard } from './runtime-guard.ts'
import { makeUsage } from './test-helpers.ts'

describe('RuntimeGuard 硬限制', () => {
  test('Given maxTurns=2 When 检查第 3 轮 Then 返回 max_turns', () => {
    const guard = new RuntimeGuard({ maxTurns: 2 })
    guard.beginRun()
    expect(guard.checkBeforeTurn(1)).toBeNull()
    guard.recordTurn()
    expect(guard.checkBeforeTurn(2)).toBeNull()
    guard.recordTurn()
    expect(guard.checkBeforeTurn(3)).toBe('max_turns')
  })

  test('Given maxBudgetUsd=0.05 When 累计费用达到预算 Then 返回 max_budget_usd', () => {
    const guard = new RuntimeGuard({ maxBudgetUsd: 0.05 })
    guard.beginRun()
    expect(guard.checkBeforeTurn(1)).toBeNull()
    guard.recordUsage(makeUsage(0.02))
    expect(guard.checkBudget()).toBeNull()
    guard.recordUsage(makeUsage(0.03))
    expect(guard.checkBudget()).toBe('max_budget_usd')
    expect(guard.checkBeforeTurn(2)).toBe('max_budget_usd')
    expect(guard.snapshot.costUsd).toBeCloseTo(0.05)
  })

  test('Given 开始新 run When beginRun Then 计数归零', () => {
    const guard = new RuntimeGuard({ maxTurns: 1, maxBudgetUsd: 1 })
    guard.beginRun()
    guard.recordTurn()
    guard.recordUsage(makeUsage(2))
    expect(guard.checkBeforeTurn(2)).toBe('max_turns')
    guard.beginRun()
    expect(guard.snapshot).toEqual({ turns: 0, costUsd: 0 })
    expect(guard.checkBeforeTurn(1)).toBeNull()
  })
})
