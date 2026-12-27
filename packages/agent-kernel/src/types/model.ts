/**
 * 内核模型相关的基础类型：思考档位、输入模态、成本与思考档位映射。
 */

/** 思考档位（不含 off）。 */
export type KernelThinkingLevel =
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'

/** 模型支持的完整思考档位（含 off）。 */
export type KernelModelThinkingLevel = 'off' | KernelThinkingLevel

/** 模型输入模态。 */
export type KernelModelInput = 'text' | 'image'

/** 模型每百万 token 的计价费率。 */
export interface KernelModelCostRates {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/** 阶梯计价档位。 */
export interface KernelModelCostTier extends KernelModelCostRates {
  inputTokensAbove: number
}

/** 模型成本配置（与 pi-ai ModelCost 结构一致）。 */
export interface KernelModelCost extends KernelModelCostRates {
  imageOutput?: number
  tiers?: KernelModelCostTier[]
}

/** 思考档位到供应商特定值的映射；null 表示该档位不可用。 */
export interface KernelThinkingLevelMap {
  off?: string | null
  minimal?: string | null
  low?: string | null
  medium?: string | null
  high?: string | null
  xhigh?: string | null
  max?: string | null
}
