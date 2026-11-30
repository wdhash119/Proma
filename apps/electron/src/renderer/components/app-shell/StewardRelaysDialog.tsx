/**
 * 管家转发记录弹窗。
 *
 * 只展示主进程返回的脱敏 DTO：assignmentId / 项目 / 状态 / 结果摘要 / 更新时间。
 * 来源平台、回复上下文与平台 webhook 等敏感字段永远不会进入 renderer。
 */

import * as React from 'react'
import type { StewardRelayDto, StewardRelayStatus } from '@proma/shared'
import { Loader2, RefreshCw } from 'lucide-react'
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
  /** 当前管家会话 ID；主进程会重新核对它属于已启用的管家。 */
  originSessionId: string | null
}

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

function formatTime(timestamp: number): string {
  const date = new Date(timestamp)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getMonth() + 1}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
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
}: StewardRelaysDialogProps): React.ReactElement {
  const [relays, setRelays] = React.useState<StewardRelayDto[]>([])
  const [loading, setLoading] = React.useState(false)
  const [loadError, setLoadError] = React.useState<string | null>(null)

  const load = React.useCallback(async (): Promise<void> => {
    if (!originSessionId) {
      setRelays([])
      setLoadError('当前没有可用的管家会话')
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

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>管家转发记录</DialogTitle>
          <DialogDescription>
            这里只展示转发状态与结果摘要；完整对话请到目标会话查看。
          </DialogDescription>
        </DialogHeader>

        <div className="flex items-center justify-end">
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

        <div className="max-h-[360px] overflow-y-auto pr-1">
          {loading && relays.length === 0 ? (
            <div className="flex items-center justify-center gap-2 py-10 text-sm text-foreground/60">
              <Loader2 className="size-4 animate-spin" />
              正在读取转发记录…
            </div>
          ) : loadError ? (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-4 text-sm text-destructive">
              读取失败：{loadError}
            </div>
          ) : relays.length === 0 ? (
            <div className="rounded-md border border-dashed border-foreground/15 px-3 py-10 text-center text-sm text-foreground/50">
              还没有转发记录。让管家把任务转发到项目后，这里会显示执行状态。
            </div>
          ) : (
            <ul className="flex flex-col gap-2">
              {relays.map((relay) => (
                <li
                  key={relay.relayId}
                  className="rounded-lg border border-foreground/10 bg-foreground/[0.02] px-3 py-2.5"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium">{relay.sessionTitle}</div>
                      <div className="mt-0.5 truncate font-mono text-[11px] text-foreground/45">
                        {relay.assignmentId || relay.relayId}
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-col items-end gap-1">
                      <Badge variant="outline" className={STATUS_CLASSES[relay.status]}>
                        {STATUS_LABELS[relay.status]}
                      </Badge>
                      <span className="text-[11px] text-foreground/45">{formatTime(relay.updatedAt)}</span>
                    </div>
                  </div>
                  <p className="mt-1.5 line-clamp-2 text-xs text-foreground/65">{relaySummary(relay)}</p>
                  {relay.delivery.status === 'failed' && relay.note && (
                    <p className="mt-1 text-[11px] text-destructive">{relay.note}</p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
