/**
 * 智能会话转发记录弹窗。
 *
 * 只展示主进程返回的脱敏 DTO：assignmentId / 项目 / 状态 / 健康度 / 结果摘要 / 更新时间。
 * 来源平台、回复上下文与平台 webhook 等敏感字段永远不会进入 renderer。
 */

import * as React from 'react'
import type { StewardRelayDto, StewardRelayHealth, StewardRelayStatus } from '@proma/shared'
import { ExternalLink, Loader2, RefreshCw, Square } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog'

interface StewardRelaysDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 当前智能会话 ID；主进程会重新核对它属于已启用的智能会话。 */
  originSessionId: string | null
  /** 点击目标转发记录时跳转到对应项目的执行会话。 */
  onOpenSession?: (sessionId: string, title: string) => void
}

type StatusFilter = 'all' | StewardRelayStatus

const STATUS_LABELS: Record<StewardRelayStatus, string> = {
  running: '执行中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
}

const STATUS_CLASSES: Record<StewardRelayStatus, string> = {
  running: 'border-sky-500/30 bg-sky-500/10 text-sky-600 dark:text-sky-400',
  completed: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
  failed: 'border-destructive/30 bg-destructive/10 text-destructive',
  cancelled: 'border-foreground/15 bg-foreground/5 text-foreground/60',
}

const HEALTH_LABELS: Partial<Record<StewardRelayHealth, string>> = {
  slow: '耗时较长',
  stalled: '疑似停滞',
}

const HEALTH_CLASSES: Partial<Record<StewardRelayHealth, string>> = {
  slow: 'border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400',
  stalled: 'border-destructive/30 bg-destructive/10 text-destructive',
}

const FILTER_OPTIONS: Array<{ value: StatusFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'running', label: '执行中' },
  { value: 'completed', label: '已完成' },
  { value: 'failed', label: '失败' },
  { value: 'cancelled', label: '已取消' },
]

function formatTime(timestamp: number): string {
  const date = new Date(timestamp)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getMonth() + 1}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function formatDuration(ms: number | undefined): string | null {
  if (ms === undefined || !Number.isFinite(ms)) return null
  const totalSeconds = Math.max(0, Math.round(ms / 1000))
  if (totalSeconds < 60) return `${totalSeconds}s`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message
  return '未知错误'
}

function relaySummary(relay: StewardRelayDto): string {
  if (relay.status === 'failed' || relay.status === 'cancelled') {
    if (relay.result?.error) return relay.result.error
    if (relay.result?.summary) return relay.result.summary
    return relay.note ?? '暂无结果'
  }
  if (relay.result?.summary) return relay.result.summary
  if (relay.result?.error) return relay.result.error
  return relay.note ?? '暂无结果'
}

export function StewardRelaysDialog({
  open,
  onOpenChange,
  originSessionId,
  onOpenSession,
}: StewardRelaysDialogProps): React.ReactElement {
  const [relays, setRelays] = React.useState<StewardRelayDto[]>([])
  const [loading, setLoading] = React.useState(false)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [filter, setFilter] = React.useState<StatusFilter>('all')
  const [cancellingIds, setCancellingIds] = React.useState<Set<string>>(() => new Set())

  const load = React.useCallback(async (): Promise<void> => {
    if (!originSessionId) {
      setRelays([])
      setLoadError('当前没有可用的智能会话')
      return
    }
    setLoading(true)
    setLoadError(null)
    try {
      const result = await window.electronAPI.listStewardRelays(originSessionId, { limit: 50 })
      setRelays(result)
    } catch (error) {
      setLoadError(getErrorMessage(error))
    } finally {
      setLoading(false)
    }
  }, [originSessionId])

  React.useEffect(() => {
    if (!open) return
    void load()
  }, [open, load])

  React.useEffect(() => {
    if (!open) return
    // 主进程落库或回传状态变化时刷新；通知本身不含数据。
    return window.electronAPI.onStewardRelaysChanged(() => {
      void load()
    })
  }, [open, load])

  const handleCancelRelay = React.useCallback(async (relay: StewardRelayDto): Promise<void> => {
    if (!originSessionId) return
    setCancellingIds((prev) => new Set(prev).add(relay.relayId))
    try {
      await window.electronAPI.cancelStewardRelay(originSessionId, relay.relayId, '用户在转发记录中手动停止')
      toast.success(`已停止「${relay.sessionTitle}」`)
      await load()
    } catch (error) {
      toast.error(`停止失败：${getErrorMessage(error)}`)
    } finally {
      setCancellingIds((prev) => {
        const next = new Set(prev)
        next.delete(relay.relayId)
        return next
      })
    }
  }, [originSessionId, load])

  const visibleRelays = React.useMemo(
    () => (filter === 'all' ? relays : relays.filter((item) => item.status === filter)),
    [filter, relays],
  )

  const counts = React.useMemo(() => {
    const summary: Record<StatusFilter, number> = {
      all: relays.length,
      running: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
    }
    for (const item of relays) summary[item.status] += 1
    return summary
  }, [relays])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>智能会话转发记录</DialogTitle>
          <DialogDescription>
            这里只展示转发状态、运行耗时与结果摘要；点击「打开会话」可直接前往目标项目执行会话。
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1">
            {FILTER_OPTIONS.map((option) => {
              const active = filter === option.value
              const count = counts[option.value]
              return (
                <Button
                  key={option.value}
                  type="button"
                  size="sm"
                  variant={active ? 'secondary' : 'ghost'}
                  className="h-7 px-2.5 text-xs"
                  onClick={() => setFilter(option.value)}
                >
                  {option.label}
                  {count > 0 ? <span className="ml-1 text-[11px] opacity-70">{count}</span> : null}
                </Button>
              )
            })}
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="gap-1.5"
            onClick={() => void load()}
            disabled={loading}
          >
            {loading ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
            刷新
          </Button>
        </div>

        <div className="max-h-[380px] overflow-y-auto pr-1">
          {loading && relays.length === 0 ? (
            <div className="flex items-center justify-center gap-2 py-10 text-sm text-foreground/60">
              <Loader2 className="size-4 animate-spin" />
              正在读取转发记录…
            </div>
          ) : loadError ? (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-4 text-sm text-destructive">
              读取失败：{loadError}
            </div>
          ) : visibleRelays.length === 0 ? (
            <div className="rounded-md border border-dashed border-foreground/15 px-3 py-10 text-center text-sm text-foreground/50">
              {relays.length === 0
                ? '还没有转发记录。让智能会话把任务转发到项目后，这里会显示执行状态。'
                : '当前筛选条件下没有转发记录。'}
            </div>
          ) : (
            <ul className="flex flex-col gap-2">
              {visibleRelays.map((relay) => {
                const duration = formatDuration(relay.elapsedMs)
                const healthLabel = relay.status === 'running' && relay.health ? HEALTH_LABELS[relay.health] : undefined
                const healthClass = relay.status === 'running' && relay.health ? HEALTH_CLASSES[relay.health] : undefined
                const cancelling = cancellingIds.has(relay.relayId)
                return (
                  <li
                    key={relay.relayId}
                    className="rounded-lg border border-foreground/10 bg-foreground/[0.02] px-3 py-2.5"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium">{relay.sessionTitle}</div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] text-foreground/45">
                          <span className="truncate">{relay.assignmentId || relay.relayId}</span>
                          {duration ? <span>· {duration}</span> : null}
                          {relay.modelId ? <span className="truncate">· {relay.modelId}</span> : null}
                        </div>
                      </div>
                      <div className="flex shrink-0 flex-col items-end gap-1">
                        <div className="flex items-center gap-1.5">
                          {healthLabel && healthClass ? (
                            <Badge variant="outline" className={healthClass}>
                              {healthLabel}
                            </Badge>
                          ) : null}
                          <Badge variant="outline" className={STATUS_CLASSES[relay.status]}>
                            {STATUS_LABELS[relay.status]}
                          </Badge>
                        </div>
                        <span className="text-[11px] text-foreground/45">{formatTime(relay.updatedAt)}</span>
                      </div>
                    </div>
                    <p className="mt-1.5 line-clamp-2 text-xs text-foreground/65">{relaySummary(relay)}</p>
                    {relay.delivery.status === 'failed' && relay.note && (
                      <p className="mt-1 text-[11px] text-destructive">{relay.note}</p>
                    )}
                    <div className="mt-2 flex items-center justify-end gap-1.5">
                      {relay.status === 'running' ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-6 gap-1 px-2 text-[11px] text-destructive hover:text-destructive"
                          disabled={cancelling}
                          onClick={() => void handleCancelRelay(relay)}
                        >
                          {cancelling ? <Loader2 className="size-3 animate-spin" /> : <Square className="size-3" />}
                          停止
                        </Button>
                      ) : null}
                      {onOpenSession ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-6 gap-1 px-2 text-[11px]"
                          onClick={() => {
                            onOpenSession(relay.sessionId, relay.sessionTitle)
                            onOpenChange(false)
                          }}
                        >
                          <ExternalLink className="size-3" />
                          打开会话
                        </Button>
                      ) : null}
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
