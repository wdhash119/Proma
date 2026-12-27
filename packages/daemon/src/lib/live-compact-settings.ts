/**
 * Live Compact 的开关解析与查询侧组装（主进程唯一入口）。
 *
 * v0.23.0 统一三层架构收敛：
 *   settings.liveCompact（主闸 + mode / penroPreset / foldConservatism / activeWorkHysteresis / appendOnlyGuard）
 *   + AgentSessionMeta（liveCompact / liveCompactFrozen / liveCompactPreset / liveCompactState）
 *     → resolveLiveCompactEnabled / resolveLiveCompactModeLayers
 *     → buildLiveCompactQueryInput（不再计算旧四条线阈值，也不再注入 SPINE_* fork env）
 *     → PiAgentQueryOptions.liveCompact
 */

import { DEFAULT_CONTEXT_WINDOW, inferContextWindow } from '@proma/shared'
import type {
  AgentSessionMeta,
  LiveCompactAppendOnlyGuard,
  LiveCompactMode,
  LiveCompactPenroPreset,
  LiveCompactSessionState,
  ModelCapabilityOverrides,
} from '@proma/shared'
import type { LiveCompactSettings } from '@proma/shared'

export type { LiveCompactAppendOnlyGuard, LiveCompactMode, LiveCompactPenroPreset }
export type LiveCompactFoldConservatism = 'auto' | 'light' | number

export const DEFAULT_ACTIVE_WORK_HYSTERESIS = 2

/** 参与开关解析的最小元数据形状（便于 truth table 测试直接构造）。 */
interface LiveCompactMetaCarrier {
  /** 会话级开关：undefined = 继承全局（默认启用）；false = 本会话单独关闭；true = 与继承等价。 */
  liveCompact?: boolean
  /** 会话级冻结（Freeze）：true 时暂停 L1/L2/L3 新增压缩，但保留 spine_recall 回读。 */
  liveCompactFrozen?: boolean
  /** 会话级 Penro 预设覆盖；缺失表示跟随全局设置。 */
  liveCompactPreset?: LiveCompactPenroPreset
  /** 跨进程持久化的 Live Compact 会话状态。 */
  liveCompactState?: LiveCompactSessionState
}

/** 参与开关解析的最小设置形状。 */
interface LiveCompactSettingsCarrier {
  liveCompact?: LiveCompactSettings
}

/** 三层架构模式对应的运行开关。 */
export interface LiveCompactLayerFlags {
  ingressOffload: boolean
  localCut: boolean
  stageFold: boolean
}

/**
 * 解析本轮生效的 Live Compact 压缩活跃态。
 *
 * effective = globalEnabled && (meta.liveCompact !== false) && (meta.liveCompactFrozen !== true)
 */
export function resolveLiveCompactEnabled(
  meta: LiveCompactMetaCarrier | undefined | null,
  settings: LiveCompactSettingsCarrier | undefined | null,
): boolean {
  if (settings?.liveCompact?.enabled !== true) return false
  if (meta?.liveCompact === false) return false
  if (meta?.liveCompactFrozen === true) return false
  return true
}

/** 压缩模式归一；脏值落回默认 `'fusion'`。 */
export function normalizeLiveCompactMode(raw: unknown): LiveCompactMode {
  if (raw === 'pure_penro' || raw === 'local_only' || raw === 'fusion') return raw
  return 'fusion'
}

/** 按压缩模式精确映射三层开关。 */
export function resolveLiveCompactModeLayers(mode: LiveCompactMode): LiveCompactLayerFlags {
  switch (mode) {
    case 'pure_penro':
      return { ingressOffload: true, localCut: false, stageFold: true }
    case 'local_only':
      return { ingressOffload: true, localCut: true, stageFold: false }
    case 'fusion':
    default:
      return { ingressOffload: true, localCut: true, stageFold: true }
  }
}

/** Penro 预设归一；脏值回落 `'latest'`。 */
export function normalizePenroPreset(raw: unknown): LiveCompactPenroPreset {
  if (raw === 'vnext' || raw === 'latest') return 'latest'
  if (raw === 'paper-v1' || raw === 'experimental') return raw
  return 'latest'
}

/** 折叠/压缩保守度覆盖；只接受 `'auto'`、`'light'` 或正有限数，其余回落 `'auto'`。 */
export function normalizeFoldConservatism(raw: unknown): LiveCompactFoldConservatism {
  if (raw === 'auto' || raw === 'light') return raw
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
  return 'auto'
}

/** 活跃工作迟滞倍率；只接受正有限数，其余回落默认值 `2`。 */
export function normalizeActiveWorkHysteresis(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
  return DEFAULT_ACTIVE_WORK_HYSTERESIS
}

/** 追加只读保护模式归一；脏值回落 `'auto'`。 */
export function normalizeAppendOnlyGuard(raw: unknown): LiveCompactAppendOnlyGuard {
  if (raw === 'on' || raw === 'off' || raw === 'auto') return raw
  return 'auto'
}

/** 跨进程随查询输入下发的精简 Live Compact 参数（结构化可克隆）。 */
export interface LiveCompactQueryInput {
  /** 全局主闸且本会话未显式禁用（不包含 frozen；frozen 单独透传以便保活 spine_recall）。 */
  enabled: boolean
  /** 本会话是否处于 Freeze 暂停态；true 时暂停新增压缩但保持 spine_recall 可用。 */
  frozen?: boolean
  /** 生效压缩模式。 */
  mode: LiveCompactMode
  /** L1 入站预归档开关。 */
  ingressOffload: boolean
  /** L2 自适应局部裁剪开关。 */
  localCut: boolean
  /** L3 阶段折叠开关。 */
  stageFold: boolean
  /** 生效 Penro 预设（会话覆盖优先于全局设置）。 */
  penroPreset: LiveCompactPenroPreset
  /** 折叠保守度覆盖。 */
  foldConservatism: LiveCompactFoldConservatism
  /** 活跃工作迟滞倍率（paper-v1 固定 2）。 */
  activeWorkHysteresis: number
  /** 追加只读推理前缀保护模式。 */
  appendOnlyGuard: LiveCompactAppendOnlyGuard
  /** 模型上下文窗口大小（用于自适应 L2/L3 策略与遥测）。 */
  contextWindow: number
  /** Live Compact 事件日志与 recall sidecar 所在配置目录。 */
  configDir: string
  /** 从会话元数据恢复的跨进程状态。 */
  resumeState?: LiveCompactSessionState
  /** 会话被禁用但存在历史 recall 存档时，仅保活 spine_recall 工具注册。 */
  keepRecallTool?: boolean
}

/** 解析用于策略计算的模型上下文窗口：渠道能力覆盖优先 → 模型名推断 → 200K 兜底。 */
export function resolveLiveCompactContextWindow(input: {
  modelId?: string
  modelCapabilities?: ModelCapabilityOverrides
}): number {
  const override = input.modelCapabilities?.contextWindow
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return Math.round(override)
  }
  return inferContextWindow(input.modelId) ?? DEFAULT_CONTEXT_WINDOW
}

/**
 * 组装本轮查询用的精简 Live Compact 参数；全局关闭（或会话禁用且无历史存档）时返回 undefined。
 */
export function buildLiveCompactQueryInput(input: {
  meta: Pick<AgentSessionMeta, 'liveCompact' | 'liveCompactFrozen' | 'liveCompactPreset' | 'liveCompactState'> | undefined | null
  settings: LiveCompactSettingsCarrier | undefined | null
  modelId?: string
  modelCapabilities?: ModelCapabilityOverrides
  configDir: string
}): LiveCompactQueryInput | undefined {
  const globalEnabled = input.settings?.liveCompact?.enabled === true
  const sessionEnabled = globalEnabled && input.meta?.liveCompact !== false
  const frozen = input.meta?.liveCompactFrozen === true
  const hasRecallHistory = input.meta?.liveCompactState?.hasActiveRecallHistory === true
  const keepRecallTool = !sessionEnabled && hasRecallHistory

  // 全局关闭且无历史召回存档：零行为变化。
  // 会话被冻结时若全局开启仍下发，以保活 spine_recall 并暂停新增压缩。
  if (!sessionEnabled && !keepRecallTool) return undefined

  const mode = normalizeLiveCompactMode(input.settings?.liveCompact?.mode)
  const layers = resolveLiveCompactModeLayers(mode)
  const penroPreset = normalizePenroPreset(
    input.meta?.liveCompactPreset ?? input.settings?.liveCompact?.penroPreset,
  )
  const foldConservatism = normalizeFoldConservatism(input.settings?.liveCompact?.foldConservatism)
  const activeWorkHysteresis = penroPreset === 'paper-v1'
    ? DEFAULT_ACTIVE_WORK_HYSTERESIS
    : normalizeActiveWorkHysteresis(input.settings?.liveCompact?.activeWorkHysteresis)
  const appendOnlyGuard = normalizeAppendOnlyGuard(input.settings?.liveCompact?.appendOnlyGuard)
  const contextWindow = resolveLiveCompactContextWindow({
    modelId: input.modelId,
    modelCapabilities: input.modelCapabilities,
  })

  return {
    enabled: sessionEnabled,
    ...(frozen ? { frozen: true } : {}),
    mode,
    ingressOffload: layers.ingressOffload,
    localCut: layers.localCut,
    stageFold: layers.stageFold,
    penroPreset,
    foldConservatism,
    activeWorkHysteresis,
    appendOnlyGuard,
    contextWindow,
    configDir: input.configDir,
    ...(input.meta?.liveCompactState ? { resumeState: input.meta.liveCompactState } : {}),
    ...(keepRecallTool ? { keepRecallTool: true } : {}),
  }
}
