/**
 * Live Compact 的开关解析与查询侧组装（主进程唯一入口）。
 *
 * 数据流：
 *   settings.liveCompact.enabled（全局主闸）+ AgentSessionMeta.liveCompact（会话级单向关闭）
 *     → resolveLiveCompactEnabled（本文件，truth table 可测）
 *     → buildLiveCompactQueryInput（本文件，唯一一处 computeLiveCompactThresholds 求值）
 *     → PiAgentQueryOptions.liveCompact
 *         ├─ pi-utility-adapter fork env 注入（thresholds.env，即同一次求值的 env 记录）
 *         └─ utility 进程的 Pi extension factory（thresholds 的数值部分）
 *
 * 为什么阈值在**主进程**求值而不是 utility 进程：
 * 1. fork env 必须在子进程启动前确定，utility 进程自己算已经来不及；
 * 2. env 记录与胶层参数必须来自同一次求值（P2a 的 thresholds 单源契约），
 *    跨进程各算一次就必然出现两份来源。
 * 因此这里一次求值后整体随查询输入跨进程传递，utility 侧只消费、不再计算。
 */

import { DEFAULT_CONTEXT_WINDOW, inferContextWindow } from '@proma/shared'
import type { AgentSessionMeta, LiveCompactSessionState, ModelCapabilityOverrides } from '@proma/shared'
import type { LiveCompactLineMode, LiveCompactSettings, LiveCompactStrategy } from '../../types'
import {
  computeLiveCompactThresholds,
  DEFAULT_LIVE_COMPACT_LINE_ABSOLUTE,
  DEFAULT_LIVE_COMPACT_LINE_RATIOS,
  type LiveCompactThresholdOverrides,
  type LiveCompactThresholds,
} from './adapters/live-compact-thresholds'

/** 参与开关解析的最小元数据形状（便于 truth table 测试直接构造）。 */
interface LiveCompactMetaCarrier {
  /**
   * 会话级开关：只在全局启用（主闸打开）时参与解析。
   * undefined = 继承全局（默认启用）；false = 本会话单独关闭；true = 与继承等价。
   */
  liveCompact?: boolean
  /** 跨进程持久化的 Live Compact 会话状态。 */
  liveCompactState?: LiveCompactSessionState
}

/** 参与开关解析的最小设置形状。 */
interface LiveCompactSettingsCarrier {
  liveCompact?: LiveCompactSettings
}

/**
 * 解析本轮生效的 Live Compact 开关。
 *
 * **全局开关是主闸（master gate），会话级只做单向关闭**：
 * - 全局未启用（false / 缺省 / 非布尔）→ 一律 false，无论会话 meta 写了什么；
 *   全局关闭必须硬停所有会话，否则用户关掉全局开关后仍有会话在静默改写上下文。
 * - 全局启用 + 会话未设置（undefined）→ true（继承 = 开）。
 * - 全局启用 + 会话 true → true。
 * - 全局启用 + 会话 false → false（会话单独关闭）。
 *
 * 即 effective = globalEnabled && (meta.liveCompact ?? true)，缺少任一条件都不生效。
 * 默认关闭（全局缺省 false）因此仍然保证“未启用时运行链路零变化”。
 */
export function resolveLiveCompactEnabled(
  meta: LiveCompactMetaCarrier | undefined | null,
  settings: LiveCompactSettingsCarrier | undefined | null,
): boolean {
  // 主闸：只有显式 true 才算全局启用，与设置读取侧的容错归一保持一致。
  if (settings?.liveCompact?.enabled !== true) return false
  // 主闸打开后，会话只能显式关闭；undefined 视为继承（开）。
  return meta?.liveCompact !== false
}

/** 跨进程随查询输入下发的 Live Compact 参数（必须是结构化可克隆的纯数据）。 */
export interface LiveCompactQueryInput {
  /** 已解析的生效开关；只有 true 时才会加入 extension factory。 */
  enabled: boolean
  /** 按模型窗口换算好的阈值（含 fork env 记录，见 live-compact-thresholds）。 */
  thresholds: LiveCompactThresholds
  /**
   * 当前轮保护开关（设置项 protectCurrentTurn 的生效值）。
   * true = 刚结束的当前轮与投影尾部不可切；false = 恢复上游行为（当前轮也可被切）。
   */
  protectCurrentTurn: boolean
  /** 轮中小切开关（设置项 midTurn 的生效值，缺省 true）。 */
  midTurn: boolean
  /** 入站大工具结果预归档开关（L0 层；origin 档位强制 false）。 */
  ingressOffload: boolean
  /** 费率感知 Cache ROI 与定价悬崖门控开关（L1 层；缺省 true，origin 档位强制 false）。 */
  economicsGate: boolean
  /**
   * Live Compact 的事件日志与 recall sidecar 所在配置目录。
   * utility 进程自己去猜配置目录会踩 PROMA_DEV 与打包态的差异，
   * 所以由已知确切路径的主进程显式传入。
   */
  configDir: string
  /** 压缩策略：origin 档位强制走 spine_cards，其余按设置选择（默认 observation_masking）。 */
  strategy?: LiveCompactStrategy
  /** Penro 策略预设（origin 档位强制 paper-v1 保持旧基线）。 */
  penroPreset?: LiveCompactPenroPreset
  /** 折叠/压缩保守度覆盖（origin 档位强制 auto，由 paper-v1 固定 lambda=1）。 */
  foldConservatism?: LiveCompactFoldConservatism
  /** 阶段折叠（缺省 false；origin 强制 false）。 */
  stageFold?: boolean
  /** 追加只读路由保护（缺省 auto）。 */
  appendOnlyGuard?: 'auto' | 'on' | 'off'
  /** 模型上下文窗口大小（用于自适应门控与事件口径）。 */
  contextWindow?: number
  /** 从会话元数据恢复的跨进程状态。 */
  resumeState?: LiveCompactSessionState
  /** 仅当会话历史上产生过 spine_recall 存档时，即使关闭 Live Compact 也保活 spine_recall 工具注册，稳定工具列表缓存。 */
  keepRecallTool?: boolean
}

export type LiveCompactPenroPreset = 'latest' | 'paper-v1' | 'experimental'
export type LiveCompactFoldConservatism = 'auto' | 'light' | number

/** Penro 预设（PORTING #69），手写脏值安全回落到 latest。 */
export function normalizePenroPreset(raw: unknown): LiveCompactPenroPreset {
  if (raw === 'vnext' || raw === 'latest') return 'latest'
  if (raw === 'paper-v1' || raw === 'experimental') return raw
  return 'latest'
}

/** 折叠/压缩保守度覆盖；只接受 auto、light 或正有限数，其余回落 auto。 */
export function normalizeFoldConservatism(raw: unknown): LiveCompactFoldConservatism {
  if (raw === 'auto' || raw === 'light') return raw
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
  return 'auto'
}

/** 解析生效的压缩策略。origin 档位（完全复现上游）强制使用 spine_cards；其余默认 observation_masking。 */
function resolveLiveCompactStrategy(
  settings: LiveCompactSettings | undefined,
): LiveCompactStrategy {
  if (settings?.lineMode === 'origin') return 'spine_cards'
  return settings?.strategy === 'spine_cards' ? 'spine_cards' : 'observation_masking'
}

/**
 * 解析换算阈值用的模型上下文窗口。
 *
 * 来源优先级：
 * 1. 渠道模型能力的手动覆盖（用户按供应商文档修正过的窗口）；
 * 2. shared 的 inferContextWindow（已验证模型家族；未知模型回落 200K 默认值）。
 *
 * 为什么不在这里查 Pi 模型目录：目录查询只在 utility 进程构建模型时才拿到最终值，
 * 主进程另查一次会多一次目录加载且可能因订阅渠道的补丁路径而得到不同结果。
 * 用不到精确值时按 200K 保守估计——窗口估小只会让 spine 更早触发（仍高于 0.5 倍
 * 真实窗口的触发线），不会让上下文真的溢出；原生接管线随后直接使用同一份 bigGateTokens，
 * 不再另按真实窗口推算一个可能分叉的 90% 阈值。
 */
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
 * 把设置里的四条线换算成阈值 overrides。
 *
 * - 比例模式：用 `窗口 × 比例` 作为覆盖值，取整与夹取留给 computeLiveCompactThresholds
 *   的同一个 toThresholdValue（不在这里重复一份取整逻辑，避免两条路径出现差异）；
 * - 绝对值模式：直接给 token 数，不乘窗口；
 * - `origin` 模式：不走 ratio/absolute 的求值分支，直接把上游 Origin 四值当绝对值下发，
 *   忽略设置里的 ratios/absolute（那一档的定义就是“完全复现上游”，没有用户可调项）。
 * 设置组缺失时用缺省值（与设置归一化边界同一份常量）。
 */
export function resolveLiveCompactLineOverrides(
  settings: LiveCompactSettings | undefined,
  contextWindow: number,
): { lineMode: LiveCompactLineMode; overrides: LiveCompactThresholdOverrides } {
  const configuredMode = settings?.lineMode
  // origin 档对外仍是“绝对值语义”：computeLiveCompactThresholds 只认 ratio/absolute，
  // 这里显式降成 'absolute'，同时放开“收尾目标 ≤ 触发线”（上游 Origin 就是 32000 > 20000）。
  if (configuredMode === 'origin') {
    return {
      lineMode: 'absolute',
      overrides: {
        minPressureTokens: DEFAULT_LIVE_COMPACT_LINE_ABSOLUTE.triggerTokens,
        keepRoundTokens: DEFAULT_LIVE_COMPACT_LINE_ABSOLUTE.keepRoundTokens,
        urgentTokens: DEFAULT_LIVE_COMPACT_LINE_ABSOLUTE.urgentTokens,
        bigGateTokens: DEFAULT_LIVE_COMPACT_LINE_ABSOLUTE.bigGateTokens,
      },
    }
  }
  const lineMode: LiveCompactLineMode = configuredMode === 'absolute' ? 'absolute' : 'ratio'
  if (lineMode === 'absolute') {
    const absolute = settings?.absolute ?? DEFAULT_LIVE_COMPACT_LINE_ABSOLUTE
    return {
      lineMode,
      overrides: {
        minPressureTokens: absolute.triggerTokens,
        keepRoundTokens: absolute.keepRoundTokens,
        urgentTokens: absolute.urgentTokens,
        bigGateTokens: absolute.bigGateTokens,
      },
    }
  }
  const ratios = settings?.ratios ?? DEFAULT_LIVE_COMPACT_LINE_RATIOS
  return {
    lineMode,
    overrides: {
      minPressureTokens: contextWindow * ratios.trigger,
      keepRoundTokens: contextWindow * ratios.keepRound,
      urgentTokens: contextWindow * ratios.urgent,
      bigGateTokens: contextWindow * ratios.bigGate,
    },
  }
}

/**
 * 组装本轮查询用的 Live Compact 参数；关闭或求值失败时返回 undefined。
 *
 * 返回 undefined 是"零行为变化"的唯一保证：查询输入不带字段、fork env 不注入、
 * extensionFactories 不加入第五个工厂。
 */
export function buildLiveCompactQueryInput(input: {
  meta: Pick<AgentSessionMeta, 'liveCompact' | 'liveCompactState'> | undefined | null
  settings: LiveCompactSettingsCarrier | undefined | null
  modelId?: string
  modelCapabilities?: ModelCapabilityOverrides
  configDir: string
}): LiveCompactQueryInput | undefined {
  const enabled = resolveLiveCompactEnabled(input.meta, input.settings)
  const keepRecallTool = !enabled && input.meta?.liveCompactState?.hasActiveRecallHistory === true
  if (!enabled && !keepRecallTool) return undefined

  const contextWindow = resolveLiveCompactContextWindow({
    modelId: input.modelId,
    modelCapabilities: input.modelCapabilities,
  })
  const strategy = resolveLiveCompactStrategy(input.settings?.liveCompact)
  try {
    const { lineMode, overrides } = resolveLiveCompactLineOverrides(input.settings?.liveCompact, contextWindow)
    const thresholds = computeLiveCompactThresholds(contextWindow, overrides, { lineMode })
    return {
      enabled,
      thresholds,
      // 缺省保护：只有设置里显式 false 才关。
      protectCurrentTurn: input.settings?.liveCompact?.protectCurrentTurn !== false,
      midTurn: input.settings?.liveCompact?.midTurn !== false,
      // origin 强制关必须看设置里的原始 lineMode：resolveLiveCompactLineOverrides 会把
      // origin 降级成 'absolute' 返回，用降级后的 lineMode 判断永远为真（死代码）。
      ingressOffload: input.settings?.liveCompact?.ingressOffload === true
        && input.settings?.liveCompact?.lineMode !== 'origin',
      economicsGate: input.settings?.liveCompact?.economicsGate !== false
        && input.settings?.liveCompact?.lineMode !== 'origin',
      configDir: input.configDir,
      strategy,
      penroPreset: input.settings?.liveCompact?.lineMode === 'origin'
        ? 'paper-v1'
        : normalizePenroPreset(input.settings?.liveCompact?.penroPreset),
      foldConservatism: input.settings?.liveCompact?.lineMode === 'origin'
        ? 'auto'
        : normalizeFoldConservatism(input.settings?.liveCompact?.foldConservatism),
      stageFold: input.settings?.liveCompact?.stageFold === true
        && input.settings?.liveCompact?.lineMode !== 'origin',
      appendOnlyGuard: input.settings?.liveCompact?.appendOnlyGuard === 'on' || input.settings?.liveCompact?.appendOnlyGuard === 'off'
        ? input.settings.liveCompact.appendOnlyGuard
        : 'auto',
      contextWindow,
      ...(input.meta?.liveCompactState ? { resumeState: input.meta.liveCompactState } : {}),
      ...(keepRecallTool ? { keepRecallTool: true } : {}),
    }
  } catch (error) {
    // 阈值不变式失败（例如窗口估算异常、手写比例顺序非法）时宁可本轮不启用，
    // 也不要把错误 env 下发到子进程。
    console.warn('[Live Compact] 阈值求值失败，本轮不启用:', error)
    return undefined
  }
}
