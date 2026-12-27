/**
 * AgentDelegationPanel - 模型选择弹窗内的「思考强度」与「执行模式」配置 UI
 *
 * 导出模块：
 * - ModelThinkingFooter：合并进模型选择弹窗左栏底部的思考强度选择器（一键分段切换 / 自适应开关）；
 * - ExecutionModePanel：模型选择弹窗右栏的执行模式与子 Agent 配置面板，支持四种执行模式：
 *   1. 标准模式（standard）：不干预，让模型自己决定如何完成任务；
 *   2. 委派模式（delegation）：主模型负责规划、协调和审核，子模型负责具体实施；
 *   3. 协作模式（collaboration）：多 Agent 围着共享的实时看板对齐工作，协调器拆分给具名工作 Agent 与 verifier；
 *   4. 深研模式（deep_research）：多 Agent 流水线，依次实现、质疑、修复并重新验证解决方案。
 * - ModelTriggerMetaPills：模型触发按钮内的紧凑状态胶囊（当前思考强度 + 非标准执行模式）。
 */

import * as React from 'react'
import { useAtomValue } from 'jotai'
import {
  AlertTriangle,
  Brain,
  FlaskConical,
  GitFork,
  Kanban,
  Lock,
  Minus,
  Plus,
  ShieldCheck,
  Sparkles,
} from 'lucide-react'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { channelsAtom, channelsLoadedAtom } from '@/atoms/channel-atoms'
import { getModelLogo } from '@/lib/model-logo'
import { cn } from '@/lib/utils'
import {
  resolveAgentExecutionMode,
  type AgentDelegationPolicy,
  type AgentExecutionMode,
  type AgentMultiAgentExecutionMode,
  type AgentThinkingLevel,
  type Channel,
  type ThinkingConfig,
} from '@proma/shared'

/** 未设置子会话思考强度时 Select 的占位值（Radix Select 不接受空字符串 value）。 */
const THINKING_LEVEL_UNSET = '__unset__'
/** 协同模式下验证模型跟随工作模型时的 Select 占位值。 */
const VERIFIER_MODEL_FOLLOW = '__follow_worker__'

/** 思考强度七档的中文标签。 */
export const THINKING_LEVEL_LABELS: Record<AgentThinkingLevel, string> = {
  off: '关闭',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大',
}

const THINKING_LEVEL_OPTIONS: readonly { value: AgentThinkingLevel; label: string }[] = [
  { value: 'off', label: '关闭' },
  { value: 'minimal', label: '极低' },
  { value: 'low', label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' },
  { value: 'xhigh', label: '极高' },
  { value: 'max', label: '最大' },
]

/** 同时运行上限的允许区间，与主进程钳制口径一致。 */
const MAX_CONCURRENT_MIN = 1
const MAX_CONCURRENT_MAX = 50

const SECTION_LABEL_CLASS = 'text-xs font-medium text-muted-foreground/85'

interface ExecutionModeMeta {
  id: AgentExecutionMode
  label: string
  shortDesc: string
  detailDesc: string
  workflowHint?: string
  icon: React.ComponentType<{ className?: string }>
  accentTextClass: string
  activeCardClass: string
  pillClass: string
}

export const EXECUTION_MODE_META: Record<AgentExecutionMode, ExecutionModeMeta> = {
  standard: {
    id: 'standard',
    label: '标准',
    shortDesc: '不干预，模型自主决策',
    detailDesc: '不额外干预执行策略，由模型根据任务复杂度自主选择直接完成或按需调用工具。',
    icon: Sparkles,
    accentTextClass: 'text-foreground',
    activeCardClass: 'border-primary/60 bg-primary/[0.06] text-foreground shadow-2xs',
    pillClass: 'bg-muted/70 text-muted-foreground',
  },
  delegation: {
    id: 'delegation',
    label: '委派',
    shortDesc: '主模型规划审核，子模型实施',
    detailDesc: '主模型负责需求拆解、协调与最终审核，具体实现与调研默认委派给子会话执行。',
    workflowHint: '主模型规划 → 派发子模型实施 → 收敛审核交付',
    icon: GitFork,
    accentTextClass: 'text-indigo-600 dark:text-indigo-400',
    activeCardClass: 'border-indigo-500/60 bg-indigo-500/[0.07] text-foreground shadow-2xs',
    pillClass: 'bg-indigo-500/12 text-indigo-600 dark:text-indigo-400',
  },
  collaboration: {
    id: 'collaboration',
    label: '协同',
    shortDesc: 'Swarm 共享看板，并行实施 + 独立验收',
    detailDesc: '参考 Swarm 多 Agent 协同：协调器按无冲突边界拆分看板任务，具名工作 Agent 并行实施并在看板同步动态，独立 verifier 跨模型验收闭环。',
    workflowHint: '协调器拆无冲突看板 → 具名 Worker 并行 → Verifier 跨模型验收',
    icon: Kanban,
    accentTextClass: 'text-emerald-600 dark:text-emerald-400',
    activeCardClass: 'border-emerald-500/60 bg-emerald-500/[0.07] text-foreground shadow-2xs',
    pillClass: 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400',
  },
  deep_research: {
    id: 'deep_research',
    label: '深研',
    shortDesc: 'Boost 深度推理，多轮对抗与主控抽检',
    detailDesc: '对齐 Boost 多 Agent 深度推理流水线：先定性 DeepCoder（实现重构）或 DeepInvestigator（只读根因排查），在隔离上下文中多轮执行「实现/排查 → 对抗质疑 → 定向修复 → 独立重验」，最终由主控独立抽检后交付。',
    workflowHint: '定性选轨 → 多轮 实现/质疑/修复/重验 → 主控独立抽检交付',
    icon: FlaskConical,
    accentTextClass: 'text-violet-600 dark:text-violet-400',
    activeCardClass: 'border-violet-500/60 bg-violet-500/[0.07] text-foreground shadow-2xs',
    pillClass: 'bg-violet-500/12 text-violet-600 dark:text-violet-400',
  },
}

const EXECUTION_MODE_ORDER: readonly AgentExecutionMode[] = [
  'standard',
  'delegation',
  'collaboration',
  'deep_research',
]

function isChannelSelectable(channel: Channel): boolean {
  return channel.enabled && channel.models.some((model) => model.enabled)
}

function isPolicyTargetAvailable(policy: AgentDelegationPolicy, channels: Channel[]): boolean {
  if (policy.mode !== 'specified' || !policy.channelId || !policy.modelId) return false
  const channel = channels.find((item) => item.id === policy.channelId)
  if (!channel || !channel.enabled) return false
  return channel.models.some((model) => model.id === policy.modelId && model.enabled)
}

function isVerifierTargetAvailable(policy: AgentDelegationPolicy, channels: Channel[]): boolean {
  if (!policy.verifierChannelId || !policy.verifierModelId) return false
  const channel = channels.find((item) => item.id === policy.verifierChannelId)
  if (!channel || !channel.enabled) return false
  return channel.models.some((model) => model.id === policy.verifierModelId && model.enabled)
}

function encodeModelValue(channelId: string, modelId: string): string {
  return `${channelId}::${modelId}`
}

function decodeModelValue(value: string): { channelId: string; modelId: string } | undefined {
  const separator = value.indexOf('::')
  if (separator <= 0) return undefined
  return { channelId: value.slice(0, separator), modelId: value.slice(separator + 2) }
}

// ===== 1. 触发按钮内状态胶囊 =====

interface ModelTriggerMetaPillsProps {
  /** 当前模型是否支持分档思考强度 */
  supportsLeveledThinking: boolean
  /** 分档思考当前有效值 */
  thinkingLevel: AgentThinkingLevel
  /** 仅自适应开关模型时的思考状态 */
  adaptiveThinkingEnabled: boolean
  /** 当前执行模式 */
  executionMode: AgentExecutionMode
  /** 执行模式作用域：self=当前会话；dispatched=智能会话派出的项目会话 */
  targetScope?: 'self' | 'dispatched'
}

function resolveThinkingBarCount(
  supportsLeveledThinking: boolean,
  thinkingLevel: AgentThinkingLevel,
  adaptiveThinkingEnabled: boolean,
): number {
  if (!supportsLeveledThinking) return adaptiveThinkingEnabled ? 5 : 0
  switch (thinkingLevel) {
    case 'off':
      return 0
    case 'minimal':
      return 1
    case 'low':
      return 2
    case 'medium':
      return 3
    case 'high':
      return 4
    case 'xhigh':
    case 'max':
      return 5
  }
}

export function ModelTriggerMetaPills({
  supportsLeveledThinking,
  thinkingLevel,
  adaptiveThinkingEnabled,
  executionMode,
  targetScope = 'self',
}: ModelTriggerMetaPillsProps): React.ReactElement {
  const isDispatched = targetScope === 'dispatched'
  const executionModeAriaLabel = isDispatched
    ? `派出执行模式：${EXECUTION_MODE_META[executionMode].label}模式`
    : `执行模式：${EXECUTION_MODE_META[executionMode].label}模式`
  const thinkingActive = supportsLeveledThinking
    ? thinkingLevel !== 'off'
    : adaptiveThinkingEnabled
  const activeBars = resolveThinkingBarCount(supportsLeveledThinking, thinkingLevel, adaptiveThinkingEnabled)
  const thinkingText = supportsLeveledThinking
    ? THINKING_LEVEL_LABELS[thinkingLevel]
    : (adaptiveThinkingEnabled ? '思考' : '关')
  const modeMeta = EXECUTION_MODE_META[executionMode]
  const ModeIcon = modeMeta.icon

  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 pl-0.5">
      <span className="h-2.5 w-px bg-border/60" aria-hidden="true" />
      <span
        aria-label={`思考强度：${thinkingText}`}
        className={cn(
          'inline-flex items-center leading-none transition-colors',
          thinkingActive ? 'text-foreground/85' : 'text-muted-foreground/55',
        )}
      >
        <span className="inline-flex h-[11px] items-end gap-[1.5px]" aria-hidden="true">
          {[0, 1, 2, 3, 4].map((index) => {
            const heights = ['h-[3px]', 'h-[5px]', 'h-[7px]', 'h-[9px]', 'h-[11px]']
            const lit = index < activeBars
            return (
              <span
                key={index}
                className={cn(
                  'w-[1.5px] rounded-full transition-colors',
                  heights[index],
                  lit ? 'bg-current' : 'bg-current/25',
                )}
              />
            )
          })}
        </span>
      </span>
      <span className="h-2.5 w-px bg-border/60" aria-hidden="true" />
      <span
        aria-label={executionModeAriaLabel}
        title={isDispatched ? `派出执行模式：${modeMeta.label}模式（智能会话自身保持标准模式）` : undefined}
        className={cn(
          'inline-flex items-center leading-none',
          executionMode === 'standard' ? 'text-muted-foreground/80' : modeMeta.accentTextClass,
        )}
      >
        <ModeIcon className="size-3 shrink-0" aria-hidden="true" />
      </span>
    </span>
  )
}

// ===== 1.5 搜索行右侧「高级」复选框 =====

interface AdvancedModeToggleProps {
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  activeExecutionMode?: AgentExecutionMode
}

export function AdvancedModeToggle({
  checked,
  onCheckedChange,
  activeExecutionMode = 'standard',
}: AdvancedModeToggleProps): React.ReactElement {
  const hasNonStandardMode = activeExecutionMode !== 'standard'
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <label className="inline-flex shrink-0 cursor-pointer select-none items-center gap-1.5 rounded px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground">
          <input
            type="checkbox"
            checked={checked}
            onChange={(e) => onCheckedChange(e.target.checked)}
            className="size-3.5 cursor-pointer rounded border-border accent-primary"
          />
          <span>高级</span>
          {!checked && hasNonStandardMode ? (
            <span className="size-1.5 rounded-full bg-primary" aria-hidden="true" />
          ) : null}
        </label>
      </TooltipTrigger>
      <TooltipContent side="top">
        展开执行模式与子 Agent 高级设置
      </TooltipContent>
    </Tooltip>
  )
}

// ===== 2. 合并进模型选择弹窗底部的思考强度栏 =====

interface ModelThinkingFooterProps {
  agentThinking: ThinkingConfig | undefined
  onAdaptiveToggle: () => void
  leveledConfig?: {
    thinkingLevel: AgentThinkingLevel
    levels: readonly AgentThinkingLevel[]
    onThinkingLevelChange: (level: AgentThinkingLevel) => void
  }
}

export function ModelThinkingFooter({
  agentThinking,
  onAdaptiveToggle,
  leveledConfig,
}: ModelThinkingFooterProps): React.ReactElement {
  if (!leveledConfig) {
    const isEnabled = agentThinking?.type === 'adaptive'
    return (
      <div className="flex items-center justify-between gap-3 border-t border-border/60 bg-muted/20 px-3.5 py-2.5">
        <div className="flex items-center gap-1.5">
          <Brain className="size-3.5 text-muted-foreground" aria-hidden="true" />
          <span className="text-xs font-medium text-foreground/85">思考模式</span>
        </div>
        <Switch
          checked={isEnabled}
          onCheckedChange={onAdaptiveToggle}
          aria-label="切换思考模式"
          className="h-4 w-7 [&>span]:size-3 [&>span]:data-[state=checked]:translate-x-3"
        />
      </div>
    )
  }

  const { thinkingLevel, levels, onThinkingLevelChange } = leveledConfig
  const effectiveLevel = levels.includes(thinkingLevel)
    ? thinkingLevel
    : (thinkingLevel === 'max' && levels.includes('xhigh') ? 'xhigh' : levels[0] ?? 'off')

  return (
    <div className="flex flex-col gap-2 border-t border-border/60 bg-muted/20 px-3.5 py-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground/85">
          <Brain className="size-3.5 text-primary/80" aria-hidden="true" />
          <span>思考强度</span>
        </span>
        <span className="text-[11px] font-medium tabular-nums text-muted-foreground">
          {THINKING_LEVEL_LABELS[effectiveLevel]}
        </span>
      </div>
      <div
        role="radiogroup"
        aria-label="思考强度"
        className="grid gap-1 rounded-lg bg-muted/70 p-0.5"
        style={{ gridTemplateColumns: `repeat(${levels.length}, minmax(0, 1fr))` }}
      >
        {levels.map((level) => {
          const active = effectiveLevel === level
          return (
            <button
              key={level}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => onThinkingLevelChange(level)}
              className={cn(
                'rounded-md px-1.5 py-1 text-[11px] leading-none transition-all',
                'focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/30',
                active
                  ? 'bg-background font-medium text-foreground shadow-xs'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {THINKING_LEVEL_LABELS[level]}
            </button>
          )
        })}
      </div>
    </div>
  )
}

// ===== 3. 右栏：执行模式与子 Agent 策略面板 =====

interface ExecutionModePanelProps {
  /** 当前策略；null 表示标准模式 */
  policy: AgentDelegationPolicy | null
  onChange: (policy: AgentDelegationPolicy | null) => void
  /** 当前会话的主模型（继承模式展示为禁用值） */
  currentModel?: { channelId: string; modelId: string; modelName: string }
  /** 协作子会话内禁止切换执行模式 */
  disabled?: boolean
  disabledReason?: string
  /** 执行模式作用域：self=当前会话；dispatched=智能会话派出的项目会话 */
  targetScope?: 'self' | 'dispatched'
}

export function ExecutionModePanel({
  policy,
  onChange,
  currentModel,
  disabled = false,
  disabledReason,
  targetScope = 'self',
}: ExecutionModePanelProps): React.ReactElement {
  const isDispatched = targetScope === 'dispatched'
  const channels = useAtomValue(channelsAtom)
  const channelsLoaded = useAtomValue(channelsLoadedAtom)

  const executionMode = resolveAgentExecutionMode(policy)
  const activeModeMeta = EXECUTION_MODE_META[executionMode]
  const isMultiAgent = executionMode !== 'standard' && policy !== null
  const isCollaboration = executionMode === 'collaboration' && policy !== null
  const isAuto = policy?.mode === 'default'
  const isSpecified = policy?.mode === 'specified'
  const isInherit = policy?.mode === 'inherit'

  const targetMissing = channelsLoaded
    && isMultiAgent
    && isSpecified
    && Boolean(policy.channelId && policy.modelId)
    && !isPolicyTargetAvailable(policy, channels)

  const verifierTargetMissing = channelsLoaded
    && isCollaboration
    && Boolean(policy.verifierChannelId && policy.verifierModelId)
    && !isVerifierTargetAvailable(policy, channels)

  const selectableChannels = React.useMemo(
    () => channels.filter(isChannelSelectable),
    [channels],
  )

  const handleExecutionModeSelect = (nextMode: AgentExecutionMode): void => {
    if (disabled || nextMode === executionMode) return
    if (nextMode === 'standard') {
      onChange(null)
      return
    }
    const targetExecutionMode: AgentMultiAgentExecutionMode = nextMode
    if (policy) {
      const next: AgentDelegationPolicy = { ...policy, executionMode: targetExecutionMode }
      if (targetExecutionMode !== 'collaboration') {
        delete next.verifierChannelId
        delete next.verifierModelId
        delete next.verifierThinkingLevel
        delete next.verifierMaxConcurrent
      }
      onChange(next)
    } else {
      onChange({ executionMode: targetExecutionMode, mode: 'default' })
    }
  }

  const handleSubModelSourceChange = (mode: 'default' | 'inherit' | 'specified'): void => {
    if (!policy || mode === policy.mode) return
    if (mode === 'specified') {
      if (policy.channelId && policy.modelId) {
        onChange({ ...policy, mode })
        return
      }
      if (currentModel) {
        onChange({ ...policy, mode, channelId: currentModel.channelId, modelId: currentModel.modelId })
        return
      }
      const firstChannel = selectableChannels[0]
      const firstModel = firstChannel?.models.find((model) => model.enabled)
      if (firstChannel && firstModel) {
        onChange({ ...policy, mode, channelId: firstChannel.id, modelId: firstModel.id })
      }
      return
    }
    onChange({ ...policy, mode })
  }

  const handleSelectModel = (value: string): void => {
    if (!policy) return
    const decoded = decodeModelValue(value)
    if (!decoded) return
    onChange({ ...policy, mode: 'specified', channelId: decoded.channelId, modelId: decoded.modelId })
  }

  const handleSelectVerifierModel = (value: string): void => {
    if (!policy) return
    if (value === VERIFIER_MODEL_FOLLOW) {
      const next = { ...policy }
      delete next.verifierChannelId
      delete next.verifierModelId
      onChange(next)
      return
    }
    const decoded = decodeModelValue(value)
    if (!decoded) return
    onChange({
      ...policy,
      verifierChannelId: decoded.channelId,
      verifierModelId: decoded.modelId,
    })
  }

  const handleMaxConcurrentChange = (raw: string): void => {
    if (!policy) return
    const trimmed = raw.trim()
    if (trimmed === '') {
      const next = { ...policy }
      delete next.maxConcurrent
      onChange(next)
      return
    }
    const parsed = Number.parseInt(trimmed, 10)
    if (!Number.isFinite(parsed)) return
    const clamped = Math.min(MAX_CONCURRENT_MAX, Math.max(MAX_CONCURRENT_MIN, parsed))
    onChange({ ...policy, maxConcurrent: clamped })
  }

  const handleMaxConcurrentStep = (delta: number): void => {
    if (!policy) return
    const base = policy.maxConcurrent ?? MAX_CONCURRENT_MAX
    const clamped = Math.min(MAX_CONCURRENT_MAX, Math.max(MAX_CONCURRENT_MIN, base + delta))
    if (clamped === policy.maxConcurrent) return
    onChange({ ...policy, maxConcurrent: clamped })
  }

  const handleSubThinkingLevelChange = (value: string): void => {
    if (!policy) return
    if (value === THINKING_LEVEL_UNSET) {
      const next = { ...policy }
      delete next.thinkingLevel
      onChange(next)
      return
    }
    const level = THINKING_LEVEL_OPTIONS.find((option) => option.value === value)
    if (!level) return
    onChange({ ...policy, thinkingLevel: level.value })
  }

  const handleVerifierThinkingLevelChange = (value: string): void => {
    if (!policy) return
    if (value === THINKING_LEVEL_UNSET) {
      const next = { ...policy }
      delete next.verifierThinkingLevel
      onChange(next)
      return
    }
    const level = THINKING_LEVEL_OPTIONS.find((option) => option.value === value)
    if (!level) return
    onChange({ ...policy, verifierThinkingLevel: level.value })
  }

  const handleVerifierMaxConcurrentChange = (raw: string): void => {
    if (!policy) return
    const trimmed = raw.trim()
    if (trimmed === '') {
      const next = { ...policy }
      delete next.verifierMaxConcurrent
      onChange(next)
      return
    }
    const parsed = Number.parseInt(trimmed, 10)
    if (!Number.isFinite(parsed)) return
    const clamped = Math.min(MAX_CONCURRENT_MAX, Math.max(MAX_CONCURRENT_MIN, parsed))
    onChange({ ...policy, verifierMaxConcurrent: clamped })
  }

  const handleVerifierMaxConcurrentStep = (delta: number): void => {
    if (!policy) return
    const base = policy.verifierMaxConcurrent ?? MAX_CONCURRENT_MAX
    const clamped = Math.min(MAX_CONCURRENT_MAX, Math.max(MAX_CONCURRENT_MIN, base + delta))
    if (clamped === policy.verifierMaxConcurrent) return
    onChange({ ...policy, verifierMaxConcurrent: clamped })
  }

  const specifiedValue = policy?.channelId && policy?.modelId && !targetMissing
    ? encodeModelValue(policy.channelId, policy.modelId)
    : undefined
  const missingTargetName = targetMissing ? (policy?.modelId ?? '') : undefined
  const verifierSelectValue = policy?.verifierChannelId && policy?.verifierModelId && !verifierTargetMissing
    ? encodeModelValue(policy.verifierChannelId, policy.verifierModelId)
    : VERIFIER_MODEL_FOLLOW
  const missingVerifierName = verifierTargetMissing ? (policy?.verifierModelId ?? '') : undefined

  return (
    <div className="flex h-full min-h-0 flex-col text-left">
      {/* 头部：仅保留标题与当前模式徽标，说明统一通过悬浮提示呈现 */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3.5 py-2.5">
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="cursor-default text-sm font-medium text-foreground">
              {isDispatched ? '派出执行模式' : '执行模式'}
            </span>
          </TooltipTrigger>
          <TooltipContent side="top" className="max-w-[240px]">
            {isDispatched
              ? '智能会话自身保持标准模式调度，此处配置将自动应用于派出的项目会话'
              : '执行模式修改于下一轮生效；悬浮各模式可查看分工说明'}
          </TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <span
              className={cn(
                'cursor-default rounded-full px-2 py-0.5 text-[10px] font-medium',
                activeModeMeta.pillClass,
              )}
            >
              {activeModeMeta.label}模式
            </span>
          </TooltipTrigger>
          <TooltipContent side="top" className="max-w-[240px]">
            {activeModeMeta.detailDesc}
          </TooltipContent>
        </Tooltip>
      </div>

      {isDispatched ? (
        <div className="shrink-0 border-b border-border/60 bg-muted/30 px-3.5 py-1.5 text-[11px] leading-relaxed text-muted-foreground">
          智能会话自身保持标准模式调度，此处配置将自动应用于派出的项目会话
        </div>
      ) : null}

      {/* 主体：固定高度内可滚动，紧凑间距确保各模式下尽量无需滚动 */}
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto scrollbar-thin px-3.5 py-2.5">
        {disabled ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <div className="flex items-center gap-1.5 rounded-lg border border-border/60 bg-muted/40 px-2.5 py-1.5 text-[11px] text-muted-foreground">
                <Lock className="size-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">子会话已锁定</span>
              </div>
            </TooltipTrigger>
            <TooltipContent side="top" className="max-w-[240px]">
              {disabledReason ?? '当前子会话不可切换执行模式'}
            </TooltipContent>
          </Tooltip>
        ) : null}

        {/* 1 行 4 列执行模式选择器（说明采用悬浮提示，保持界面简洁） */}
        <div
          role="radiogroup"
          aria-label={isDispatched ? '派出执行模式' : '执行模式'}
          className="grid grid-cols-4 gap-1.5"
        >
          {EXECUTION_MODE_ORDER.map((modeId) => {
            const meta = EXECUTION_MODE_META[modeId]
            const Icon = meta.icon
            const active = executionMode === modeId
            return (
              <Tooltip key={modeId}>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={disabled}
                    onClick={() => handleExecutionModeSelect(modeId)}
                    className={cn(
                      'group flex flex-col items-center justify-center gap-1 rounded-lg border px-1.5 py-2 text-center transition-all',
                      'focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/30',
                      disabled && 'cursor-not-allowed opacity-55',
                      active
                        ? meta.activeCardClass
                        : 'border-border/50 bg-background/50 text-muted-foreground hover:border-border hover:bg-accent/50 hover:text-foreground',
                    )}
                  >
                    <Icon
                      className={cn(
                        'size-3.5 shrink-0 transition-colors',
                        active ? meta.accentTextClass : 'text-muted-foreground group-hover:text-foreground',
                      )}
                      aria-hidden="true"
                    />
                    <span className="text-[11px] font-medium leading-none text-foreground">
                      {meta.label}
                    </span>
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top" className="max-w-[240px] space-y-1">
                  <div className="font-medium">{meta.label}模式 · {meta.shortDesc}</div>
                  <div className="text-muted-foreground">{meta.detailDesc}</div>
                </TooltipContent>
              </Tooltip>
            )
          })}
        </div>

        {/* 非标准模式下的子 Agent 配置 */}
        {isMultiAgent && policy ? (
          <>
            {/* 子模型来源 */}
            <div className="flex flex-col gap-1.5">
              <span className={SECTION_LABEL_CLASS}>子 Agent 模型来源</span>
              <div
                role="radiogroup"
                aria-label="委派模型来源"
                className="flex items-center gap-1 rounded-md bg-muted/60 p-0.5"
              >
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={isAuto}
                      disabled={disabled}
                      onClick={() => handleSubModelSourceChange('default')}
                      className={cn(
                        'flex-1 rounded-[5px] px-2 py-1 text-xs transition-colors',
                        'focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/30',
                        isAuto
                          ? 'bg-background font-medium text-foreground shadow-xs'
                          : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      自动
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top" className="max-w-[220px]">
                    不干预主模型派发，由主模型按需沿用当前模型或自主选择其他可用模型
                  </TooltipContent>
                </Tooltip>
                <button
                  type="button"
                  role="radio"
                  aria-checked={isInherit}
                  disabled={disabled}
                  onClick={() => handleSubModelSourceChange('inherit')}
                  className={cn(
                    'flex-1 rounded-[5px] px-2 py-1 text-xs transition-colors',
                    'focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/30',
                    isInherit
                      ? 'bg-background font-medium text-foreground shadow-xs'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  继承主模型
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={isSpecified}
                  disabled={disabled}
                  onClick={() => handleSubModelSourceChange('specified')}
                  className={cn(
                    'flex-1 rounded-[5px] px-2 py-1 text-xs transition-colors',
                    'focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/30',
                    isSpecified
                      ? 'bg-background font-medium text-foreground shadow-xs'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  指定模型
                </button>
              </div>
            </div>

            {/* 委派模型下拉：自动模式不做干预，不展示锁定下拉 */}
            {!isAuto ? (
              <div className="flex flex-col gap-1.5">
                <span className={SECTION_LABEL_CLASS}>子 Agent 模型</span>
                {isInherit ? (
                <Select disabled value={currentModel ? encodeModelValue(currentModel.channelId, currentModel.modelId) : undefined}>
                  <SelectTrigger
                    aria-label="委派模型（继承当前对话模型）"
                    className="h-8 w-full text-xs [&>span]:flex [&>span]:min-w-0 [&>span]:items-center [&>span]:gap-1.5"
                  >
                    <SelectValue placeholder="当前对话模型">
                      {currentModel ? (
                        <>
                          <img
                            src={getModelLogo(currentModel.modelId, channels.find((c) => c.id === currentModel.channelId)?.provider ?? 'openai')}
                            alt=""
                            className="size-3.5 shrink-0 rounded object-contain"
                          />
                          <span className="min-w-0 truncate">{currentModel.modelName}</span>
                        </>
                      ) : '当前对话模型'}
                    </SelectValue>
                  </SelectTrigger>
                  {currentModel ? (
                    <SelectContent>
                      <SelectItem value={encodeModelValue(currentModel.channelId, currentModel.modelId)}>
                        {currentModel.modelName}
                      </SelectItem>
                    </SelectContent>
                  ) : null}
                </Select>
              ) : (
                <>
                  {targetMissing ? (
                    <div className="flex items-start gap-1.5 rounded-md bg-yellow-500/10 px-2 py-1.5 text-[11px] leading-relaxed text-yellow-600 dark:text-yellow-400">
                      <AlertTriangle className="mt-px size-3 shrink-0" aria-hidden="true" />
                      <span>指定的模型已被禁用或删除，委派时将回落默认模式</span>
                    </div>
                  ) : null}
                  {!channelsLoaded ? (
                    <div className="flex h-8 items-center rounded-md border border-border/60 px-2.5 text-xs text-muted-foreground/70">
                      加载渠道中…
                    </div>
                  ) : selectableChannels.length === 0 ? (
                    <div className="rounded-md border border-dashed border-border/60 px-2.5 py-2 text-[11px] leading-relaxed text-muted-foreground/70">
                      没有可用模型，请先在渠道设置中启用
                    </div>
                  ) : (
                    <Select value={specifiedValue} onValueChange={handleSelectModel} disabled={disabled}>
                      <SelectTrigger
                        aria-label="选择委派模型"
                        className={cn(
                          'h-8 w-full text-xs [&>span]:flex [&>span]:min-w-0 [&>span]:items-center [&>span]:gap-1.5',
                          !specifiedValue && 'text-muted-foreground/70',
                        )}
                      >
                        <SelectValue placeholder={missingTargetName ? `${missingTargetName}（已不可用）` : '选择委派模型'}>
                          <ModelTriggerLabel
                            channelId={policy.channelId}
                            modelId={policy.modelId}
                            channels={channels}
                          />
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent className="max-h-[280px]">
                        {selectableChannels.map((channel) => (
                          <SelectGroup key={channel.id}>
                            <SelectLabel className="text-[11px]">{channel.name}</SelectLabel>
                            {channel.models.filter((model) => model.enabled).map((model) => (
                              <SelectItem
                                key={`${channel.id}:${model.id}`}
                                value={encodeModelValue(channel.id, model.id)}
                                className="text-xs"
                              >
                                <span className="flex min-w-0 items-center gap-1.5">
                                  <img
                                    src={getModelLogo(model.id, channel.provider)}
                                    alt=""
                                    className="size-3.5 shrink-0 rounded object-contain"
                                  />
                                  <span className="min-w-0 truncate">{model.name}</span>
                                </span>
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                </>
              )}
              </div>
            ) : null}

            {/* 子 Agent 并发上限 & 子思考强度：紧挨着子 Agent 模型配置，语义上专属于工作子 Agent */}
            <div className="grid grid-cols-2 gap-2">
              <div className="flex flex-col gap-1.5">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <label htmlFor="delegation-max-concurrent" className={cn(SECTION_LABEL_CLASS, 'w-fit cursor-default')}>
                      子 Agent 并发
                    </label>
                  </TooltipTrigger>
                  <TooltipContent side="top" className="max-w-[230px]">
                    同时运行的最大工作子 Agent 数量上限{isCollaboration ? '（不含独立验证者）' : ''}，留空默认 50
                  </TooltipContent>
                </Tooltip>
                <div
                  className={cn(
                    'flex h-8 w-full items-center rounded-md border border-border/60 bg-background/40 shadow-xs',
                    'transition-[border-color,box-shadow,background-color] duration-150 ease-out',
                    'hover:border-border focus-within:border-ring focus-within:bg-background focus-within:ring-4 focus-within:ring-ring/15',
                  )}
                >
                  <input
                    id="delegation-max-concurrent"
                    type="text"
                    inputMode="numeric"
                    placeholder="50"
                    disabled={disabled}
                    value={policy.maxConcurrent ?? ''}
                    onChange={(event) => {
                      const digits = event.target.value.replace(/[^0-9]/g, '')
                      handleMaxConcurrentChange(digits)
                    }}
                    className={cn(
                      'h-full min-w-0 flex-1 bg-transparent px-2 text-xs outline-none',
                      'placeholder:text-muted-foreground/70',
                    )}
                  />
                  <div className="flex h-full shrink-0 items-center border-l border-border/40">
                    <button
                      type="button"
                      aria-label="减少子 Agent 并发上限"
                      disabled={disabled || (policy.maxConcurrent ?? MAX_CONCURRENT_MAX) <= MAX_CONCURRENT_MIN}
                      onClick={() => handleMaxConcurrentStep(-1)}
                      className={cn(
                        'flex h-full w-6 items-center justify-center text-muted-foreground/70 transition-colors',
                        'hover:bg-accent/60 hover:text-foreground disabled:pointer-events-none disabled:opacity-30',
                      )}
                    >
                      <Minus className="size-3" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      aria-label="增加子 Agent 并发上限"
                      disabled={disabled || (policy.maxConcurrent ?? MAX_CONCURRENT_MAX) >= MAX_CONCURRENT_MAX}
                      onClick={() => handleMaxConcurrentStep(1)}
                      className={cn(
                        'flex h-full w-6 items-center justify-center rounded-r-md text-muted-foreground/70 transition-colors',
                        'hover:bg-accent/60 hover:text-foreground disabled:pointer-events-none disabled:opacity-30',
                      )}
                    >
                      <Plus className="size-3" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <label htmlFor="delegation-thinking-level" className={cn(SECTION_LABEL_CLASS, 'w-fit cursor-default')}>
                      子思考强度
                    </label>
                  </TooltipTrigger>
                  <TooltipContent side="top" className="max-w-[220px]">
                    固定后工作子 Agent 无法覆盖，不支持思考的模型建议选「关闭」
                  </TooltipContent>
                </Tooltip>
                <Select
                  disabled={disabled}
                  value={policy.thinkingLevel ?? THINKING_LEVEL_UNSET}
                  onValueChange={handleSubThinkingLevelChange}
                >
                  <SelectTrigger id="delegation-thinking-level" className="h-8 text-xs">
                    <SelectValue placeholder="跟随" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={THINKING_LEVEL_UNSET}>跟随 Agent</SelectItem>
                    {THINKING_LEVEL_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            {/* 协同模式专属：独立验证模型、验证并发与验证思考强度（与上方子 Agent 区块对称排布） */}
            {isCollaboration ? (
              <div className="flex flex-col gap-2 border-t border-border/50 pt-2">
                {verifierTargetMissing ? (
                  <div className="flex items-start gap-1.5 rounded-md bg-yellow-500/10 px-2 py-1.5 text-[11px] leading-relaxed text-yellow-600 dark:text-yellow-400">
                    <AlertTriangle className="mt-px size-3 shrink-0" aria-hidden="true" />
                    <span>指定的验证模型已被禁用或删除，验收时将回落至工作模型</span>
                  </div>
                ) : null}
                <div className="flex flex-col gap-1.5">
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className={cn(SECTION_LABEL_CLASS, 'inline-flex w-fit cursor-default items-center gap-1')}>
                        <ShieldCheck className="size-3 text-violet-500 dark:text-violet-400" aria-hidden="true" />
                        <span>验证模型</span>
                      </span>
                    </TooltipTrigger>
                    <TooltipContent side="top" className="max-w-[230px]">
                      协同模式下为独立 verifier 指定专用验证模型（支持并行派出多个验证者），选「跟随工作模型」则与上方子 Agent 保持一致
                    </TooltipContent>
                  </Tooltip>
                  {!channelsLoaded ? (
                    <div className="flex h-8 items-center rounded-md border border-border/60 px-2.5 text-xs text-muted-foreground/70">
                      加载渠道中…
                    </div>
                  ) : (
                    <Select
                      value={verifierSelectValue}
                      onValueChange={handleSelectVerifierModel}
                      disabled={disabled}
                    >
                      <SelectTrigger
                        aria-label="选择验证模型"
                        className="h-8 w-full text-xs [&>span]:flex [&>span]:min-w-0 [&>span]:items-center [&>span]:gap-1.5"
                      >
                        <SelectValue placeholder={missingVerifierName ? `${missingVerifierName}（已不可用）` : '跟随工作模型'}>
                          {verifierSelectValue === VERIFIER_MODEL_FOLLOW ? (
                            <span className="truncate text-muted-foreground">跟随工作模型</span>
                          ) : (
                            <ModelTriggerLabel
                              channelId={policy.verifierChannelId}
                              modelId={policy.verifierModelId}
                              channels={channels}
                            />
                          )}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent className="max-h-[280px]">
                        <SelectItem value={VERIFIER_MODEL_FOLLOW} className="text-xs">
                          跟随工作模型
                        </SelectItem>
                        {selectableChannels.map((channel) => (
                          <SelectGroup key={`verifier-${channel.id}`}>
                            <SelectLabel className="text-[11px]">{channel.name}</SelectLabel>
                            {channel.models.filter((model) => model.enabled).map((model) => (
                              <SelectItem
                                key={`verifier-${channel.id}:${model.id}`}
                                value={encodeModelValue(channel.id, model.id)}
                                className="text-xs"
                              >
                                <span className="flex min-w-0 items-center gap-1.5">
                                  <img
                                    src={getModelLogo(model.id, channel.provider)}
                                    alt=""
                                    className="size-3.5 shrink-0 rounded object-contain"
                                  />
                                  <span className="min-w-0 truncate">{model.name}</span>
                                </span>
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div className="flex flex-col gap-1.5">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <label htmlFor="delegation-verifier-max-concurrent" className={cn(SECTION_LABEL_CLASS, 'w-fit cursor-default')}>
                          验证并发
                        </label>
                      </TooltipTrigger>
                      <TooltipContent side="top" className="max-w-[230px]">
                        同时运行的独立验证者（verifier）数量上限，留空默认 50；协调器可按需并行派出多个验证工作
                      </TooltipContent>
                    </Tooltip>
                    <div
                      className={cn(
                        'flex h-8 w-full items-center rounded-md border border-border/60 bg-background/40 shadow-xs',
                        'transition-[border-color,box-shadow,background-color] duration-150 ease-out',
                        'hover:border-border focus-within:border-ring focus-within:bg-background focus-within:ring-4 focus-within:ring-ring/15',
                      )}
                    >
                      <input
                        id="delegation-verifier-max-concurrent"
                        type="text"
                        inputMode="numeric"
                        placeholder="50"
                        disabled={disabled}
                        value={policy.verifierMaxConcurrent ?? ''}
                        onChange={(event) => {
                          const digits = event.target.value.replace(/[^0-9]/g, '')
                          handleVerifierMaxConcurrentChange(digits)
                        }}
                        className={cn(
                          'h-full min-w-0 flex-1 bg-transparent px-2 text-xs outline-none',
                          'placeholder:text-muted-foreground/70',
                        )}
                      />
                      <div className="flex h-full shrink-0 items-center border-l border-border/40">
                        <button
                          type="button"
                          aria-label="减少验证并发上限"
                          disabled={disabled || (policy.verifierMaxConcurrent ?? MAX_CONCURRENT_MAX) <= MAX_CONCURRENT_MIN}
                          onClick={() => handleVerifierMaxConcurrentStep(-1)}
                          className={cn(
                            'flex h-full w-6 items-center justify-center text-muted-foreground/70 transition-colors',
                            'hover:bg-accent/60 hover:text-foreground disabled:pointer-events-none disabled:opacity-30',
                          )}
                        >
                          <Minus className="size-3" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          aria-label="增加验证并发上限"
                          disabled={disabled || (policy.verifierMaxConcurrent ?? MAX_CONCURRENT_MAX) >= MAX_CONCURRENT_MAX}
                          onClick={() => handleVerifierMaxConcurrentStep(1)}
                          className={cn(
                            'flex h-full w-6 items-center justify-center rounded-r-md text-muted-foreground/70 transition-colors',
                            'hover:bg-accent/60 hover:text-foreground disabled:pointer-events-none disabled:opacity-30',
                          )}
                        >
                          <Plus className="size-3" aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <label htmlFor="delegation-verifier-thinking-level" className={cn(SECTION_LABEL_CLASS, 'w-fit cursor-default')}>
                          验证思考
                        </label>
                      </TooltipTrigger>
                      <TooltipContent side="top" className="max-w-[220px]">
                        为独立验证者（verifier）单独指定思考强度；选「跟随」则沿用子 Agent 思考强度
                      </TooltipContent>
                    </Tooltip>
                    <Select
                      disabled={disabled}
                      value={policy.verifierThinkingLevel ?? THINKING_LEVEL_UNSET}
                      onValueChange={handleVerifierThinkingLevelChange}
                    >
                      <SelectTrigger id="delegation-verifier-thinking-level" className="h-8 text-xs">
                        <SelectValue placeholder="跟随" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={THINKING_LEVEL_UNSET}>跟随</SelectItem>
                        {THINKING_LEVEL_OPTIONS.map((option) => (
                          <SelectItem key={`verifier-thinking-${option.value}`} value={option.value}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  )
}

/** 指定模式下拉触发器内的「logo + 模型名」回显；目标缺失时返回 null 交给 placeholder。 */
function ModelTriggerLabel({
  channelId,
  modelId,
  channels,
}: {
  channelId?: string
  modelId?: string
  channels: Channel[]
}): React.ReactElement | null {
  if (!channelId || !modelId) return null
  const channel = channels.find((item) => item.id === channelId)
  const model = channel?.models.find((item) => item.id === modelId)
  if (!channel || !model) return null
  return (
    <>
      <img
        src={getModelLogo(model.id, channel.provider)}
        alt=""
        className="size-3.5 shrink-0 rounded object-contain"
      />
      <span className="min-w-0 truncate">{model.name}</span>
    </>
  )
}
