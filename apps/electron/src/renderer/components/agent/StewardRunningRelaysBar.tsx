/**
 * StewardRunningRelaysBar — 智能会话后台运行中的派发状态条。
 *
 * 仅在智能会话（isStewardWorkspace）中挂载于输入区上方，且只在存在 running 派发时显示；
 * 空闲时返回 null 零占位。每条运行中任务渲染为紧凑胶囊：
 * 健康度圆点、会话标题、执行模式标签、运行耗时、一键打开会话与一键停止。
 */

import * as React from 'react'
import { useStore } from 'jotai'
import type { AgentExecutionMode, StewardRelayDto, StewardRelayHealth } from '@proma/shared'
import { Clock, ExternalLink, Loader2, Square } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import {
  activeTabIdAtom,
  openTab,
  tabsAtom,
} from '@/atoms/tab-atoms'
import { currentAgentSessionIdAtom, currentAgentWorkspaceIdAtom } from '@/atoms/agent-atoms'

interface StewardRunningRelaysBarProps {
  sessionId: string
  /** 仅智能会话工作区启用；其他会话完全不请求、不占位。 */
  enabled: boolean
}

interface HealthMeta {
  dotClass: string
  label: string
}

const HEALTH_META: Record<StewardRelayHealth, HealthMeta> = {
  healthy: { dotClass: 'bg-emerald-500', label: '运行正常' },
  slow: { dotClass: 'bg-amber-500', label: '耗时较长' },
  stalled: { dotClass: 'bg-destructive', label: '疑似停滞' },
}

const EXECUTION_MODE_LABELS: Partial<Record<AgentExecutionMode, string>> = {
  delegation: '委派',
  collaboration: '协同',
  deep_research: '深研',
}

function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000))
  if (totalSeconds < 60) return `${totalSeconds}s`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return seconds > 0 ? `${minutes}m${seconds}s` : `${minutes}m`
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message
  return '未知错误'
}

export function StewardRunningRelaysBar({
  sessionId,
  enabled,
}: StewardRunningRelaysBarProps): React.ReactElement | null {
  const store = useStore()
  const [relays, setRelays] = React.useState<StewardRelayDto[]>([])
  const [cancellingIds, setCancellingIds] = React.useState<Set<string>>(() => new Set())
  const [now, setNow] = React.useState(() => Date.now())
  const requestSeqRef = React.useRef(0)

  const refresh = React.useCallback(async (): Promise<void> => {
    if (!enabled || !sessionId) {
      setRelays([])
      return
    }
    const seq = ++requestSeqRef.current
    try {
      const result = await window.electronAPI.listStewardRelays(sessionId, { status: 'running' })
      // 仅采用最后一次请求结果，避免切换会话或并发刷新时旧响应覆盖新状态。
      if (seq !== requestSeqRef.current) return
      setRelays(result.filter((relay) => relay.status === 'running'))
      setNow(Date.now())
    } catch (error) {
      if (seq === requestSeqRef.current) {
        console.error('[StewardRunningRelaysBar] 读取运行中派发失败:', error)
      }
    }
  }, [enabled, sessionId])

  React.useEffect(() => {
    requestSeqRef.current += 1
    if (!enabled || !sessionId) {
      setRelays([])
      setCancellingIds(new Set())
      return
    }
    void refresh()
    // 主进程在派发创建 / 终态 / 取消时广播；通知本身不含数据，统一重新拉取运行中 DTO。
    const unsubscribe = window.electronAPI.onStewardRelaysChanged(() => {
      void refresh()
    })
    return () => {
      unsubscribe()
    }
  }, [enabled, sessionId, refresh])

  // 有运行中任务时每秒推进本地耗时显示；空闲或禁用时不启动定时器。
  React.useEffect(() => {
    if (!enabled || relays.length === 0) return
    const timer = window.setInterval(() => setNow(Date.now()), 1_000)
    return () => {
      window.clearInterval(timer)
    }
  }, [enabled, relays.length])

  const openRelaySession = React.useCallback((relay: StewardRelayDto): void => {
    const tabs = store.get(tabsAtom)
    const result = openTab(tabs, {
      type: 'agent',
      sessionId: relay.sessionId,
      title: relay.sessionTitle,
    })
    store.set(tabsAtom, result.tabs)
    store.set(activeTabIdAtom, result.activeTabId)
    store.set(currentAgentSessionIdAtom, relay.sessionId)
    store.set(currentAgentWorkspaceIdAtom, relay.workspaceId)
  }, [store])

  const handleCancelRelay = React.useCallback(async (relay: StewardRelayDto): Promise<void> => {
    setCancellingIds((prev) => new Set(prev).add(relay.relayId))
    try {
      await window.electronAPI.cancelStewardRelay(sessionId, relay.relayId, '用户在运行状态条中手动停止')
      toast.success(`已停止「${relay.sessionTitle}」`)
      await refresh()
    } catch (error) {
      toast.error(`停止失败：${getErrorMessage(error)}`)
    } finally {
      setCancellingIds((prev) => {
        const next = new Set(prev)
        next.delete(relay.relayId)
        return next
      })
    }
  }, [refresh, sessionId])

  if (!enabled || relays.length === 0) return null

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label="后台运行中的派发任务"
      className="mx-2.5 mb-1.5 flex flex-wrap items-center gap-1.5 md:mx-[18px]"
    >
      {relays.map((relay) => {
        const health = relay.health ?? 'healthy'
        const healthMeta = HEALTH_META[health]
        const modeLabel = relay.executionMode && relay.executionMode !== 'standard'
          ? EXECUTION_MODE_LABELS[relay.executionMode]
          : undefined
        const elapsedBase = Number.isFinite(relay.createdAt) ? Math.max(0, now - relay.createdAt) : (relay.elapsedMs ?? 0)
        const elapsed = formatElapsed(Number.isFinite(elapsedBase) ? elapsedBase : (relay.elapsedMs ?? 0))
        const cancelling = cancellingIds.has(relay.relayId)
        return (
          <div
            key={relay.relayId}
            className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full border-[0.5px] border-border/80 bg-background/80 py-0.5 pl-2 pr-1 shadow-2xs backdrop-blur-sm"
          >
            <span
              className={cn('size-2 shrink-0 rounded-full', healthMeta.dotClass)}
              title={healthMeta.label}
            >
              <span className="sr-only">{healthMeta.label}</span>
            </span>
            <span className="truncate text-[11px] font-medium text-foreground/85" title={relay.sessionTitle}>
              {relay.sessionTitle}
            </span>
            {modeLabel ? (
              <Badge
                variant="outline"
                className="h-4 shrink-0 px-1 py-0 text-[9px] font-medium text-muted-foreground"
              >
                {modeLabel}
              </Badge>
            ) : null}
            <span
              className="inline-flex shrink-0 items-center gap-0.5 font-mono text-[10px] tabular-nums text-muted-foreground/75"
              title={`已运行 ${elapsed}`}
            >
              <Clock className="size-2.5" aria-hidden="true" />
              {elapsed}
            </span>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-5 shrink-0 gap-1 px-1.5 text-[10px]"
              onClick={() => openRelaySession(relay)}
            >
              <ExternalLink className="size-2.5" aria-hidden="true" />
              打开会话
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-5 shrink-0 gap-1 px-1.5 text-[10px] text-destructive hover:text-destructive"
              disabled={cancelling}
              onClick={() => void handleCancelRelay(relay)}
            >
              {cancelling
                ? <Loader2 className="size-2.5 animate-spin" aria-hidden="true" />
                : <Square className="size-2.5" aria-hidden="true" />}
              停止
            </Button>
          </div>
        )
      })}
    </div>
  )
}
