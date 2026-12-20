/**
 * Live Compact 算法加载器：只加载随 App 发版的 bundled 算法。
 *
 * 2026-11-29 起取消运行时「检测 / 同步上游」与覆盖层：
 * - 算法四件固定在 `@proma/live-compact`，由 esbuild 打进 `agent-runtime.cjs`；
 * - 不再读取 `active.json`，不再用 jiti 现场编译用户目录里的 TS；
 * - 唯一的运行期校验是导出形状闸：打包事故导致缺导出时直接抛错，不静默降级。
 *
 * 这样算法只有一份，Proma 的卡片落点补丁（PORTING.md #43）与胶层始终同版本；
 * 算法层与宿主的分层仍由独立包保留，类型消费走 `types/` 声明（见包 README）。
 */

/**
 * 胶层实际消费的算法导出清单。
 *
 * 用途：
 * 1. 编译期：下面 `LiveCompactAlgorithm` 用 `Pick` 逐个校验这些名字确实存在于
 *    `@proma/live-compact` 的声明里，写错名字直接 typecheck 失败；
 * 2. 运行期：加载 bundled 模块后按这份清单校验，防止打包缺件在第一次切段时才炸。
 */
export const REQUIRED_ALGORITHM_EXPORTS = [
  'backgroundJobId',
  'callCommand',
  'callFilePath',
  'createOfficialCompactionTracker',
  'estimateTokens',
  'fallbackProviderURL',
  'inCooldownWindow',
  'insertCardUsageLine',
  'isCheckpointEntry',
  'latestOfficialCompaction',
  'lookupProviderURL',
  'midTurnSkipReason',
  'recallHint',
  'recallResult',
  'resolveEngine',
  'selectNewestChunk',
  'RecallStore',
] as const

/** 胶层消费的算法常量（轮中预算，上游 1.1.20；仍必须是有限数字）。 */
export const REQUIRED_ALGORITHM_CONSTANT_EXPORTS = [
  'MID_TURN_MAX_CUTS',
  'MID_TURN_MIN_GAIN',
  'MID_TURN_REWRITE_LIMIT',
  'MID_TURN_STEP_GAP',
  'MID_TURN_WINDOW',
] as const

export type LiveCompactAlgorithmExportName =
  | (typeof REQUIRED_ALGORITHM_EXPORTS)[number]
  | (typeof REQUIRED_ALGORITHM_CONSTANT_EXPORTS)[number]

/**
 * 胶层持有的算法表面（结构类型，不复制签名）。
 * `Pick` 的键来自 REQUIRED_ALGORITHM_EXPORTS，因此清单与类型强绑定。
 */
export type LiveCompactAlgorithm = Pick<
  typeof import('@proma/live-compact'),
  LiveCompactAlgorithmExportName
>

/**
 * 形状闸：逐项确认必需导出存在。
 * `RecallStore` 是类，另外确认原型上真的带 bind/put/get —— 只有函数导出但方法缺失
 * 的模块会在第一次切段时炸掉 turn，必须在加载期拦住。
 */
export function validateAlgorithmShape(
  candidate: unknown,
): { algorithm: LiveCompactAlgorithm } | { missing: string[] } {
  if (typeof candidate !== 'object' || candidate === null) {
    return { missing: [...REQUIRED_ALGORITHM_EXPORTS, ...REQUIRED_ALGORITHM_CONSTANT_EXPORTS] }
  }
  const record = candidate as Record<string, unknown>
  const missing: string[] = []
  for (const name of REQUIRED_ALGORITHM_EXPORTS) {
    const value = record[name]
    if (typeof value !== 'function') {
      missing.push(name)
      continue
    }
    if (name === 'RecallStore') {
      const prototype = (value as { prototype?: Record<string, unknown> }).prototype
      const requiredMethods = ['bind', 'put', 'get']
      const absent = requiredMethods.filter((method) => typeof prototype?.[method] !== 'function')
      if (absent.length > 0) missing.push(`${name}.${absent.join('/')}`)
    }
  }
  for (const name of REQUIRED_ALGORITHM_CONSTANT_EXPORTS) {
    const value = record[name]
    if (typeof value !== 'number' || !Number.isFinite(value)) missing.push(name)
  }
  if (missing.length > 0) return { missing }
  return { algorithm: record as unknown as LiveCompactAlgorithm }
}

/** 默认实现：加载随包算法（esbuild 打包时静态内联）。 */
async function loadBundledModule(): Promise<unknown> {
  return await import('@proma/live-compact')
}

/**
 * 加载 bundled 算法并过形状闸。
 *
 * 打包事故（缺导出、`RecallStore` 方法缺失）属于构建错误，直接抛错比静默降级安全：
 * Live Compact 是可选的上下文优化，宁可本会话不启用，也不要带着半套算法改写上下文。
 */
export async function loadLiveCompactAlgorithm(): Promise<LiveCompactAlgorithm> {
  const bundled = await loadBundledModule()
  const validation = validateAlgorithmShape(bundled)
  if ('missing' in validation) {
    throw new Error(
      `内置 @proma/live-compact 缺少必需导出：${validation.missing.join(', ')}`,
    )
  }
  return validation.algorithm
}