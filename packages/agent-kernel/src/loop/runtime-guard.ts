/**
 * RuntimeGuard：主循环硬性运行时护栏（最大 turn 数与最大费用预算）。
 */
import type { KernelUsage } from '../types/usage.ts'

export interface RuntimeGuardLimits {
  /** 单次 run 最多允许发起的 LLM turn 数。 */
  maxTurns?: number
  /** 单次 run 累计费用预算上限（USD）。 */
  maxBudgetUsd?: number
}

export type RuntimeGuardViolation = 'max_turns' | 'max_budget_usd'

export class RuntimeGuard {
  private turns = 0
  private costUsd = 0

  constructor(private readonly limits: RuntimeGuardLimits = {}) {}

  /** 每次 run 开始时重置计数。 */
  beginRun(): void {
    this.turns = 0
    this.costUsd = 0
  }

  /** 记录已开始的 turn（在真正发起请求前调用）。 */
  recordTurn(): void {
    this.turns += 1
  }

  /** 累计一次助手消息 usage 的费用。 */
  recordUsage(usage: KernelUsage): void {
    const total = usage.cost.total
    if (Number.isFinite(total) && total > 0) {
      this.costUsd += total
    }
  }

  get snapshot(): { turns: number; costUsd: number } {
    return { turns: this.turns, costUsd: this.costUsd }
  }

  /** 在发起下一轮（1-based）之前检查限制；返回 null 表示允许。 */
  checkBeforeTurn(nextTurn: number = this.turns + 1): RuntimeGuardViolation | null {
    if (this.limits.maxTurns !== undefined && nextTurn > this.limits.maxTurns) {
      return 'max_turns'
    }
    return this.checkBudget()
  }

  /** 当前累计费用是否已达到/超过预算。 */
  checkBudget(): 'max_budget_usd' | null {
    if (this.limits.maxBudgetUsd !== undefined && this.costUsd >= this.limits.maxBudgetUsd) {
      return 'max_budget_usd'
    }
    return null
  }
}
