/** Pi 自动压缩开始时的上下文占用比例。 */
const PI_AUTO_COMPACTION_THRESHOLD_RATIO = 0.8

/**
 * Live Compact 开启时，官方自动压缩的**缺省**接管线比例。
 *
 * 实际接线不用这个比例直接换算，而是取本会话的停手线（`bigGateTokens`）：
 * spine 在哪条线停手，官方压缩就从哪条线接手，两者必须同源。这个常量只是停手线缺省值
 * （`LIVE_COMPACT_BIG_GATE_RATIO` 引用它），也是调用方拿不到有效停手线时的回退。
 */
export const PI_LIVE_COMPACT_NATIVE_THRESHOLD_RATIO = 0.9

/**
 * 将目标上下文占用比例换算为 Pi SDK 的 reserveTokens 配置。
 *
 * Pi 在 `contextTokens > contextWindow - reserveTokens` 时自动压缩，
 * 因此预留 20% 的窗口即可在约 80% 占用时开始压缩。
 */
export function calculatePiAutoCompactionReserveTokens(contextWindow: number): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) {
    throw new TypeError('Pi context window must be a positive finite number')
  }

  return Math.ceil(contextWindow * (1 - PI_AUTO_COMPACTION_THRESHOLD_RATIO))
}

/** 返回 Pi SDK 会开始自动压缩的上下文 token 阈值。 */
export function calculatePiAutoCompactionThresholdTokens(contextWindow: number): number {
  return contextWindow - calculatePiAutoCompactionReserveTokens(contextWindow)
}

/**
 * Live Compact 开启时官方自动压缩的触发阈值。
 *
 * 设计约束：Pi 的判定是**严格大于** `contextWindow - reserveTokens`，而 spine 的停手线是
 * “达到即让位”（`hostTokens >= bigGateTokens` 就完全不动手）。所以官方接管线必须**等于**
 * 停手线：落在 `bigGate - 1` 时仍由 spine 处理，到达 `bigGate` 时 spine 退出，官方恰好在
 * 下一次判定（`contextTokens > bigGate`）接手，中间不留缝隙。
 *
 * 入参 `bigGateTokens` 就是本会话生效的停手线，可以是比例值、绝对值或与窗口不成比例的
 * 自定义值；缺省或非法（非有限、<= 0）时回退到 `round(W * 0.9)`。有效停手线若已经
 * 大于等于真实窗口，交接在窗口内不可能发生，此时回退原有 80% 原生安全网，绝不能把
 * reserve 压到 1 而近乎关闭自动压缩。其余结果夹到 `[1, W - 1]`。
 */
export function calculatePiAutoCompactionThresholdTokensWithLiveCompact(
  contextWindow: number,
  bigGateTokens?: number,
): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) {
    throw new TypeError('Pi context window must be a positive finite number')
  }
  // W ≤ 1：没有可预留的整数空间。阈值就是窗口本身（W = 1 时即 1），reserve 0，
  // 让 Pi 的 `contextTokens > threshold` 等价于“只有溢出才交给官方”，不影响正常窗口。
  if (contextWindow <= 1) return contextWindow

  const fallback = Math.round(contextWindow * PI_LIVE_COMPACT_NATIVE_THRESHOLD_RATIO)
  const requested = typeof bigGateTokens === 'number' && Number.isFinite(bigGateTokens) && bigGateTokens > 0
    ? Math.round(bigGateTokens)
    : fallback
  if (requested >= contextWindow) {
    return calculatePiAutoCompactionThresholdTokens(contextWindow)
  }
  const upperBound = Math.max(1, contextWindow - 1)
  return Math.min(Math.max(1, requested), upperBound)
}

/**
 * Live Compact 开启时给 Pi 原生自动压缩用的 reserveTokens。
 *
 * 只由“接管线”反推：`reserve = contextWindow - threshold`，保证 Pi 的
 * `contextTokens > contextWindow - reserveTokens` 恰好在停手线之上成立。
 *
 * 注意这里**不**再承诺 `reserveTokens >= model.maxTokens`。把接管线钉到停手线（缺省 0.9W）
 * 意味着末段实际可用的输出预算可能小于模型的输出上限——这是有意的取舍：spine 在更低的
 * 比例就已经腾出空间，真正写满上下文时由 Pi 的 overflow 压缩恢复兜底，而不是把官方接管线
 * 提前到 0.8W 与 spine 抢线。
 */
export function calculatePiAutoCompactionReserveTokensWithLiveCompact(
  contextWindow: number,
  bigGateTokens?: number,
): number {
  const threshold = calculatePiAutoCompactionThresholdTokensWithLiveCompact(contextWindow, bigGateTokens)
  return Math.max(0, contextWindow - threshold)
}
