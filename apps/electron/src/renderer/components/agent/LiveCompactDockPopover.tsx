/**
 * LiveCompactDockPopover - 会话工具栏实时遥测胶囊与控制浮层
 *
 * 复用 Radix Popover / Badge / Button / Select / Switch，兼顾深浅主题、空状态、键盘操作与加载态：
 * - 工具栏胶囊显示 `<Layers />` + 紧凑状态徽标（水位百分比 / 已暂停 / 只追加 / 已禁用）；
 * - 点击展开浮层面板：头部状态徽标、上下文水位条、KV 缓存命中率、分层统计表、预设覆盖与启用/禁用、
 *   以及带二次防误触确认的「暂停压缩（Freeze）/ 恢复压缩」按钮。
 */

import * as React from 'react'
import { Layers, Pause, Play, ShieldAlert } from 'lucide-react'
import type {
  LiveCompactPenroPreset,
  LiveCompactTelemetryState,
} from '@proma/shared'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import {
  formatCompactTokenCount,
  resolveAppendOnlyLabel,
  resolveModeLabel,
  resolvePresetLabel,
  type LiveCompactButtonState,
} from './live-compact-button'

interface LiveCompactDockPopoverProps {
  buttonState: LiveCompactButtonState
  sessionLiveCompact: boolean | undefined
  sessionFrozen: boolean
  sessionPreset: LiveCompactPenroPreset | undefined
  telemetry: LiveCompactTelemetryState | undefined
  saving: boolean
  onControlChange: (patch: {
    enabled?: boolean
    frozen?: boolean
    preset?: LiveCompactPenroPreset | null
  }) => Promise<void> | void
}

function statText(count: number | undefined, hasData: boolean): string {
  if (!hasData || typeof count !== 'number' || !Number.isFinite(count)) return '—'
  return String(Math.round(count))
}

function savedText(tokens: number | undefined, hasData: boolean): string {
  if (!hasData || typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return '—'
  return `-${formatCompactTokenCount(tokens)}`
}

export function LiveCompactDockPopover({
  buttonState,
  sessionLiveCompact,
  sessionFrozen,
  sessionPreset,
  telemetry,
  saving,
  onControlChange,
}: LiveCompactDockPopoverProps): React.ReactElement {
  const [open, setOpen] = React.useState(false)
  const [confirmingFreeze, setConfirmingFreeze] = React.useState(false)

  React.useEffect(() => {
    if (!open || sessionFrozen) setConfirmingFreeze(false)
  }, [open, sessionFrozen])

  const appendOnlyLabel = resolveAppendOnlyLabel(telemetry?.appendOnlyReason)
  const hasTelemetry = telemetry !== undefined
  const contextWindow = telemetry?.contextWindow && telemetry.contextWindow > 0 ? telemetry.contextWindow : undefined
  const activeTokens = telemetry?.activeTokens
  const peakTokens = telemetry?.peakTokens && telemetry.peakTokens > 0 ? telemetry.peakTokens : undefined
  const usageRatio = contextWindow && typeof activeTokens === 'number'
    ? Math.min(100, Math.max(0, Math.round((activeTokens / contextWindow) * 100)))
    : null
  const peakRatio = contextWindow && peakTokens
    ? Math.min(100, Math.max(0, Math.round((peakTokens / contextWindow) * 100)))
    : null

  const statusBadgeVariant = buttonState.status === 'active'
    ? 'default'
    : buttonState.status === 'frozen'
      ? 'secondary'
      : 'outline'

  const statusBadgeText = buttonState.status === 'active'
    ? '运行中'
    : buttonState.status === 'frozen'
      ? '已暂停'
      : buttonState.status === 'disabled'
        ? '已禁用'
        : '全局关闭'

  const sessionEnabled = sessionLiveCompact !== false
  const presetSelectValue = sessionPreset ?? '__inherit__'

  const handlePresetChange = (value: string): void => {
    if (value === '__inherit__') {
      void onControlChange({ preset: null })
      return
    }
    if (value === 'latest' || value === 'paper-v1' || value === 'experimental') {
      void onControlChange({ preset: value })
    }
  }

  return (
    <Popover open={open} onOpenChange={(next) => {
      if (buttonState.status === 'globalOff' && next) return
      setOpen(next)
    }}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={buttonState.status === 'globalOff'}
              aria-label={buttonState.ariaLabel}
              aria-expanded={open}
              className={cn(
                'h-7 gap-1.5 rounded-full px-2 text-xs font-medium tabular-nums transition-colors',
                buttonState.status === 'active' && 'bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary',
                buttonState.status === 'frozen' && 'bg-amber-500/10 text-amber-600 hover:bg-amber-500/15 dark:text-amber-400',
                buttonState.status === 'disabled' && 'text-muted-foreground hover:text-foreground',
                buttonState.status === 'globalOff' && 'opacity-50',
              )}
            >
              <Layers className="size-3.5 shrink-0" />
              <span className="max-w-[72px] truncate">{buttonState.pillLabel}</span>
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        {!open && (
          <TooltipContent side="top">
            <p>{buttonState.tooltip}</p>
          </TooltipContent>
        )}
      </Tooltip>

      <PopoverContent
        align="end"
        side="top"
        sideOffset={8}
        className="w-80 space-y-3 p-3.5 text-xs"
      >
        {/* 头部状态 */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Layers className="size-4 text-muted-foreground" />
            <span className="text-sm font-semibold text-foreground">Live Compact</span>
          </div>
          <div className="flex items-center gap-1.5">
            {appendOnlyLabel && (
              <Badge variant="outline" className="gap-1 border-amber-500/40 px-1.5 py-0 text-[10px] font-medium text-amber-600 dark:text-amber-400">
                <ShieldAlert className="size-3" />
                {appendOnlyLabel}
              </Badge>
            )}
            <Badge variant={statusBadgeVariant} className="px-2 py-0 text-[10px]">
              {statusBadgeText}
            </Badge>
          </div>
        </div>

        {/* 上下文水位条 + 缓存命中率 */}
        <div className="space-y-2 rounded-md border border-border/50 bg-muted/30 p-2.5">
          <div className="flex items-center justify-between text-[11px]">
            <span className="text-muted-foreground">上下文水位</span>
            <span className="font-medium tabular-nums text-foreground">
              {formatCompactTokenCount(activeTokens)} / {formatCompactTokenCount(contextWindow)}
              {usageRatio !== null ? ` (${usageRatio}%)` : ''}
            </span>
          </div>
          <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-border/60">
            {peakRatio !== null && (
              <div
                className="absolute inset-y-0 left-0 bg-muted-foreground/25 transition-all"
                style={{ width: `${peakRatio}%` }}
              />
            )}
            {usageRatio !== null && (
              <div
                className={cn(
                  'absolute inset-y-0 left-0 rounded-full transition-all',
                  usageRatio >= 85 ? 'bg-destructive' : usageRatio >= 65 ? 'bg-amber-500' : 'bg-primary',
                )}
                style={{ width: `${usageRatio}%` }}
              />
            )}
          </div>
          <div className="grid grid-cols-2 gap-2 pt-0.5 text-[11px]">
            <div className="flex items-center justify-between">
              <span className="text-muted-foreground">峰值</span>
              <span className="tabular-nums text-foreground">{formatCompactTokenCount(peakTokens)}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-muted-foreground">KV 命中率</span>
              <span className="tabular-nums text-foreground">
                {buttonState.cacheHitRate !== null ? `${buttonState.cacheHitRate}%` : '—'}
              </span>
            </div>
          </div>
        </div>

        {/* 分层统计表 */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-[11px] text-muted-foreground">
            <span>分层统计（{resolveModeLabel(telemetry?.mode)}）</span>
            <span className="tabular-nums">
              净省 {buttonState.totalSavedTokens > 0 ? formatCompactTokenCount(buttonState.totalSavedTokens) : '—'}
            </span>
          </div>
          <table className="w-full border-collapse text-[11px] tabular-nums">
            <thead>
              <tr className="border-b border-border/40 text-muted-foreground">
                <th className="py-1 text-left font-normal">处理层</th>
                <th className="py-1 text-right font-normal">次数</th>
                <th className="py-1 text-right font-normal">预计净省</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/25 text-foreground">
              <tr>
                <td className="py-1">L1 入站归档</td>
                <td className="py-1 text-right">{statText(telemetry?.ingressCount, hasTelemetry)}</td>
                <td className="py-1 text-right text-muted-foreground">{savedText(telemetry?.ingressSaved, hasTelemetry)}</td>
              </tr>
              <tr>
                <td className="py-1">L2 局部裁剪</td>
                <td className="py-1 text-right">{statText(telemetry?.localCutCount, hasTelemetry)}</td>
                <td className="py-1 text-right text-muted-foreground">{savedText(telemetry?.localCutSaved, hasTelemetry)}</td>
              </tr>
              <tr>
                <td className="py-1">L3 阶段折叠</td>
                <td className="py-1 text-right">{statText(telemetry?.stageFoldCount, hasTelemetry)}</td>
                <td className="py-1 text-right text-muted-foreground">{savedText(telemetry?.stageFoldSaved, hasTelemetry)}</td>
              </tr>
              <tr>
                <td className="py-1">原生大压缩</td>
                <td className="py-1 text-right">{statText(telemetry?.nativeCompactionCount, hasTelemetry)}</td>
                <td className="py-1 text-right text-muted-foreground">—</td>
              </tr>
            </tbody>
          </table>
          {(telemetry?.tau !== undefined || telemetry?.offloadQ !== undefined) && (
            <div className="flex items-center justify-between pt-0.5 text-[10px] text-muted-foreground tabular-nums">
              <span>复用 τ: {telemetry.tau ?? '—'}</span>
              <span>归档收益 q: {telemetry.offloadQ !== undefined ? telemetry.offloadQ.toFixed(3) : '—'}</span>
              <span>预设: {resolvePresetLabel(telemetry.preset)}</span>
            </div>
          )}
        </div>

        {/* 会话控制区 */}
        <div className="space-y-2.5 border-t border-border/50 pt-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">会话预设覆盖</span>
            <Select
              value={presetSelectValue}
              disabled={saving}
              onValueChange={handlePresetChange}
            >
              <SelectTrigger className="h-7 w-36 text-xs" aria-label="会话预设覆盖">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__inherit__">跟随全局</SelectItem>
                <SelectItem value="latest">latest</SelectItem>
                <SelectItem value="paper-v1">paper-v1</SelectItem>
                <SelectItem value="experimental">experimental</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="text-foreground">启用本会话</div>
              <div className="text-[10px] text-muted-foreground">关闭后仍可回读历史原文</div>
            </div>
            <Switch
              checked={sessionEnabled}
              disabled={saving}
              aria-label="启用本会话 Live Compact"
              onCheckedChange={(checked) => void onControlChange({ enabled: checked })}
            />
          </div>

          {/* Freeze 二次防误触 */}
          <div className="pt-0.5">
            {sessionFrozen ? (
              <Button
                type="button"
                variant="default"
                size="sm"
                className="h-8 w-full gap-1.5 text-xs"
                disabled={saving}
                onClick={() => void onControlChange({ frozen: false })}
              >
                <Play className="size-3.5" />
                恢复压缩
              </Button>
            ) : confirmingFreeze ? (
              <div className="space-y-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-2">
                <p className="text-[11px] leading-snug text-foreground">
                  暂停本会话的 L1/L2/L3 新增压缩？仍可回读原文与使用原生压缩。
                </p>
                <div className="flex items-center justify-end gap-1.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2.5 text-xs"
                    disabled={saving}
                    onClick={() => setConfirmingFreeze(false)}
                  >
                    取消
                  </Button>
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    className="h-7 px-2.5 text-xs"
                    disabled={saving}
                    onClick={() => {
                      setConfirmingFreeze(false)
                      void onControlChange({ frozen: true })
                    }}
                  >
                    确认暂停
                  </Button>
                </div>
              </div>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 w-full gap-1.5 text-xs"
                disabled={saving || !sessionEnabled}
                onClick={() => setConfirmingFreeze(true)}
              >
                <Pause className="size-3.5" />
                暂停压缩（Freeze）
              </Button>
            )}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}
