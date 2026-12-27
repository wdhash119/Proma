/** token 用量分项成本。 */
export interface KernelUsageCost {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
  /** true 表示 total 来自供应商账单；false/缺省表示目录估算。 */
  totalFromProvider?: boolean
}

/** 一次模型响应的 token 用量（与 pi-ai Usage 结构一致）。 */
export interface KernelUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** cacheWrite 中以 1h 保留写入的部分（仅 Anthropic 报告）。 */
  cacheWrite1h?: number
  /** 推理 token（已包含在 output 中）。 */
  reasoning?: number
  /** 图片输出 token（已包含在 output 中）。 */
  imageOutput?: number
  totalTokens: number
  cost: KernelUsageCost
}
