/**
 * ContextUsageBadge — 上下文使用量 + Live Compact 合并入口
 *
 * 输入框工具栏上的一个 32×32 圆环按钮：
 * - 圆环按 displayTokens / displayWindow 比例渲染，并按 Live Compact 状态着色
 *   （正常主色 / 只追加保护琥珀色 / 冻结天蓝色 / 禁用弱化色；高水位警告优先变琥珀色）；
 * - 点击弹出 Popover：上下文 token 明细 + 手动压缩按钮（点击两次确认触发）
 *   + Live Compact 遥测与冻结/启用/预设控制；
 * - 压缩中时按钮位置显示 Loader2 旋转图标；
 * - 既无上下文数据且 Live Compact 全局关闭时不显示。
 */

import * as React from 'react'
import { useAtomValue } from 'jotai'
import { Loader2, Minimize2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { inputToolbarButtonClass } from '@/components/ai-elements/input-toolbar-styles'
import { agentSessionViewStreamStateAtomFamily } from '@/atoms/agent-atoms'
import { cn } from '@/lib/utils'
import {
  calculatePiAutoCompactionThresholdTokens,
} from '@proma/shared'
import { LiveCompactPanel, type LiveCompactPanelProps } from './LiveCompactPanel'
import { resolveAppendOnlyLabel } from './live-compact-button'

/** 显示警告的阈值（压缩阈值的 80%） */
const WARNING_RATIO = 0.80
/** 手动压缩二次确认后自动重置确认态的超时（ms），与归档按钮一致 */
const CONFIRM_RESET_DELAY = 3000

interface ContextUsageBadgeProps {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheCreationTokens?: number
  costUsd?: number
  contextWindow?: number
  /** 当前上下文 token 是否为 Pi 手动压缩后的预估值 */
  isEstimated?: boolean
  isCompacting?: boolean
  isProcessing: boolean
  onCompact: () => void
  /**
   * 当前会话 ID，用于在切换会话时清空 stableRef，
   * 避免新会话尚未发消息时仍显示上一个会话的 token 数。
   */
  sessionId?: string
  /** Live Compact 遥测与控制；传入后与上下文明细合并进同一个浮层。 */
  liveCompact?: LiveCompactPanelProps
}

/** 格式化 token 数为可读字符串（如 1234 → "1.2k"） */
function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1)}M`
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(1)}k`
  }
  return `${tokens}`
}

/** 圆环进度指示器 — 16×16 SVG，描边 2px */
interface UsageRingProps {
  ratio: number
  toneClass: string
}
function UsageRing({ ratio, toneClass }: UsageRingProps): React.ReactElement {
  const radius = 8
  const circumference = 2 * Math.PI * radius
  const clamped = Math.max(0, Math.min(1, ratio))
  const dashOffset = circumference * (1 - clamped)

  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 20 20"
      className={cn('shrink-0 transition-colors', toneClass)}
      aria-hidden="true"
    >
      <circle
        cx="10"
        cy="10"
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeOpacity="0.2"
        strokeWidth="2"
      />
      <circle
        cx="10"
        cy="10"
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={dashOffset}
        transform="rotate(-90 10 10)"
        style={{ transition: 'stroke-dashoffset 300ms ease-out' }}
      />
    </svg>
  )
}

/** Popover 里的一行 key/value */
interface DetailRowProps {
  label: string
  value: string
  emphasized?: boolean
}
function DetailRow({ label, value, emphasized }: DetailRowProps): React.ReactElement {
  return (
    <div className="flex items-center justify-between gap-4 text-xs">
      <span className="text-foreground/70">{label}</span>
      <span className={cn('tabular-nums', emphasized ? 'font-medium text-foreground' : 'text-foreground/90')}>
        {value}
      </span>
    </div>
  )
}

export function ContextUsageBadge({
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheCreationTokens,
  contextWindow,
  isEstimated,
  isCompacting,
  isProcessing,
  onCompact,
  sessionId,
  liveCompact,
}: ContextUsageBadgeProps): React.ReactElement | null {
  // usage 高频更新只唤醒这个小组件，不再让 AgentView 和输入框参与 reconciliation。
  const sessionStreamState = useAtomValue(agentSessionViewStreamStateAtomFamily(sessionId ?? ''))
  const displayInputTokens = sessionId ? sessionStreamState.inputTokens : inputTokens
  const displayOutputTokens = sessionId ? sessionStreamState.outputTokens : outputTokens
  const displayCacheReadTokens = sessionId ? sessionStreamState.cacheReadTokens : cacheReadTokens
  const displayCacheCreationTokens = sessionId ? sessionStreamState.cacheCreationTokens : cacheCreationTokens
  const displayContextWindow = sessionId ? sessionStreamState.contextWindow : contextWindow
  const displayIsEstimated = sessionId
    ? sessionStreamState.contextUsageIsEstimated === true
    : isEstimated === true
  const displayIsCompacting = sessionId
    ? sessionStreamState.isCompacting === true
    : isCompacting === true

  // 保留最近一次有效的 token 值，避免切换会话时闪烁消失
  const stableRef = React.useRef<{
    inputTokens: number
    outputTokens?: number
    cacheReadTokens?: number
    cacheCreationTokens?: number
    contextWindow?: number
  } | null>(null)
  // 会话切换时清空陈旧值，避免新会话尚未上报 usage 时显示上个会话的数字
  const lastSessionRef = React.useRef<string | undefined>(sessionId)
  React.useEffect(() => {
    if (lastSessionRef.current !== sessionId) {
      stableRef.current = null
      lastSessionRef.current = sessionId
    }
  }, [sessionId])
  if (displayInputTokens && displayInputTokens > 0) {
    stableRef.current = {
      inputTokens: displayInputTokens,
      outputTokens: displayOutputTokens,
      cacheReadTokens: displayCacheReadTokens,
      cacheCreationTokens: displayCacheCreationTokens,
      contextWindow: displayContextWindow,
    }
  }

  const [open, setOpen] = React.useState(false)

  // 二次确认压缩状态：第一次点击进入确认态，再次点击才触发压缩
  const [confirming, setConfirming] = React.useState(false)

  // 确认态超时后自动重置，避免按钮长时间停留在确认态
  React.useEffect(() => {
    if (!confirming) return
    const timer = window.setTimeout(() => setConfirming(false), CONFIRM_RESET_DELAY)
    return () => window.clearTimeout(timer)
  }, [confirming])

  // Popover 关闭时同步重置确认态
  const handleOpenChange = (nextOpen: boolean): void => {
    if (!nextOpen) setConfirming(false)
    setOpen(nextOpen)
  }

  // 压缩中 → 按钮位置显示 spinner
  if (displayIsCompacting) {
    return (
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className={cn(inputToolbarButtonClass, 'text-muted-foreground cursor-default')}
        disabled
      >
        <Loader2 className="size-4 animate-spin" />
      </Button>
    )
  }

  // 使用稳定值：优先当前数据，回退到上次有效数据
  const stable = stableRef.current
  const hasCurrent = displayInputTokens != null && displayInputTokens > 0
  const displayTokens = hasCurrent ? displayInputTokens : stable?.inputTokens
  const displayWindow = hasCurrent ? displayContextWindow : stable?.contextWindow
  const displayOutput = hasCurrent ? displayOutputTokens : stable?.outputTokens
  const displayCacheRead = hasCurrent ? displayCacheReadTokens : stable?.cacheReadTokens
  const displayCacheCreation = hasCurrent ? displayCacheCreationTokens : stable?.cacheCreationTokens

  const hasUsage = typeof displayTokens === 'number' && displayTokens > 0
  const liveStatus = liveCompact?.buttonState.status
  const hasLiveCompactEntry = liveStatus !== undefined && liveStatus !== 'globalOff'
  // 既无上下文数据、Live Compact 全局也关闭时保持隐藏
  if (!hasUsage && !hasLiveCompactEntry) return null

  // 警告阈值：Pi 在自动压缩阈值的 80% 时预警。
  const compactThreshold = hasUsage && displayWindow
    ? calculatePiAutoCompactionThresholdTokens(displayWindow)
    : undefined
  const isWarning = compactThreshold && displayTokens
    ? displayTokens / compactThreshold >= WARNING_RATIO
    : false

  const ratio = hasUsage && displayWindow ? displayTokens / displayWindow : 0

  const percent = hasUsage && displayWindow
    ? Math.round((displayTokens / displayWindow) * 100)
    : undefined

  // Live Compact 状态并入圆环配色：只追加保护琥珀色、冻结天蓝色、禁用弱化色；
  // 上下文高水位警告优先（同样为琥珀色）。
  const liveGuardActive = liveStatus === 'active'
    && resolveAppendOnlyLabel(liveCompact?.telemetry?.appendOnlyReason) !== null
  const ringToneClass = isWarning || liveGuardActive
    ? 'text-amber-500 dark:text-amber-400'
    : liveStatus === 'active'
      ? 'text-primary'
      : liveStatus === 'frozen'
        ? 'text-sky-600 dark:text-sky-400'
        : liveStatus === 'disabled'
          ? 'text-muted-foreground'
          : 'text-foreground/70'

  const contextAriaLabel = hasUsage
    ? `上下文已用 ${percent ?? 0}%`
    : '上下文使用量'
  const triggerAriaLabel = liveCompact
    ? `${contextAriaLabel} · ${liveCompact.buttonState.ariaLabel}`
    : contextAriaLabel

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={triggerAriaLabel}
          className={cn(inputToolbarButtonClass)}
        >
          <UsageRing ratio={ratio} toneClass={ringToneClass} />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="center"
        sideOffset={8}
        className="max-h-[min(70vh,640px)] w-80 space-y-3 overflow-y-auto p-3.5 text-xs"
      >
        {hasUsage && (
          <>
            <div className="flex flex-col gap-1.5">
              {displayIsEstimated ? (
                <DetailRow
                  label="压缩后"
                  value={`预估 ${formatTokens(displayTokens!)} tokens${percent != null ? `（${percent}%）` : ''}`}
                  emphasized
                />
              ) : (
                <>
                  {displayOutput ? <DetailRow label="输出" value={displayOutput.toLocaleString()} /> : null}
                  {displayCacheCreation ? <DetailRow label="缓存写入" value={displayCacheCreation.toLocaleString()} /> : null}
                  {displayCacheRead ? <DetailRow label="缓存读取" value={displayCacheRead.toLocaleString()} /> : null}

                  {displayWindow ? (
                    <>
                      <DetailRow
                        label="上下文"
                        value={`${formatTokens(displayTokens!)} / ${formatTokens(displayWindow)}`}
                        emphasized
                      />
                      {percent != null && (
                        <DetailRow
                          label="占用"
                          value={`${percent}%`}
                          emphasized={isWarning}
                        />
                      )}
                    </>
                  ) : null}
                </>
              )}
            </div>

            <div className="h-px bg-border my-0.5" />
            <Button
              type="button"
              variant={confirming ? 'destructive' : isWarning ? 'default' : 'outline'}
              size="sm"
              className={cn(
                'h-7 w-full text-xs gap-1.5 select-none',
                isWarning && !confirming && 'bg-amber-500 hover:bg-amber-600 text-white',
              )}
              onClick={() => {
                if (isProcessing) return
                if (confirming) {
                  setConfirming(false)
                  onCompact()
                  setOpen(false)
                  return
                }
                setConfirming(true)
              }}
              disabled={isProcessing}
            >
              <Minimize2 className="size-3.5" />
              {isProcessing ? '对话进行中' : confirming ? '再次点击确认压缩' : '手动压缩'}
            </Button>
          </>
        )}

        {liveCompact && (
          <>
            <div className="h-px bg-border my-0.5" />
            <LiveCompactPanel {...liveCompact} />
          </>
        )}
      </PopoverContent>
    </Popover>
  )
}
