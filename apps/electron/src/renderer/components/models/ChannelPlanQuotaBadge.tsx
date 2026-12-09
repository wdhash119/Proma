import * as React from 'react'
import { useSetAtom } from 'jotai'
import { toast } from 'sonner'
import { Loader2 } from 'lucide-react'
import type { Channel } from '@proma/shared'
import { cn } from '@/lib/utils'
import { channelsAtom } from '@/atoms/channel-atoms'
import { supportsChannelPlanQuota, fetchChannelPlanQuota, isQianwenQuotaLoginActionable, renewQianwenPlanQuota, invalidateChannelPlanQuota } from '@/lib/channel-plan-quota'
import { currentPlanQuota, getPlanQuotaDisplay, planQuotaChannelKey } from '@/lib/channel-plan-quota-display'
import type { LoadedPlanQuota } from '@/lib/channel-plan-quota-display'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

const QUOTA_REFRESH_INTERVAL_MS = 60_000

interface ChannelPlanQuotaBadgeProps {
  channel: Channel
  /** model-list 用于渠道分组；toolbar 用于 Agent 输入框圆圈旁。 */
  variant?: 'model-list' | 'toolbar'
}

export function ChannelPlanQuotaBadge({
  channel,
  variant = 'model-list',
}: ChannelPlanQuotaBadgeProps): React.ReactElement | null {
  const [loaded, setLoaded] = React.useState<LoadedPlanQuota | null>(null)
  const [renewing, setRenewing] = React.useState(false)
  const setChannels = useSetAtom(channelsAtom)
  const channelKey = planQuotaChannelKey(channel)
  const supported = supportsChannelPlanQuota(channel)

  React.useEffect(() => {
    if (!supported) return

    let cancelled = false
    const load = (): void => {
      void fetchChannelPlanQuota(channel.id, channel.updatedAt)
        .then((result) => {
          if (!cancelled) setLoaded({ channelKey, result })
        })
    }

    load()
    // toolbar 会长期挂载；按统一缓存周期刷新，模型选择器打开时也能取得新值。
    const timer = window.setInterval(load, QUOTA_REFRESH_INTERVAL_MS)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [supported, channel.id, channel.provider, channel.baseUrl, channel.updatedAt, channelKey])

  // 主进程在后台续期成功时没有任何 invoke 回传结果，只改了磁盘上的渠道；
  // 订阅 channel:changed 清缓存并重拉列表，updatedAt 变化会让上面的 effect 立即重查额度，
  // 否则徽标会一直停在「额度不可用」直到用户重新打开模型选择器。
  React.useEffect(() => {
    return window.electronAPI.onChannelChanged((changedId) => {
      if (changedId !== channel.id) return
      invalidateChannelPlanQuota(channel.id)
      window.electronAPI.listChannels().then(setChannels).catch(console.error)
    })
  }, [channel.id, setChannels])

  /** 一键续期：授权在应用内持久 profile 窗口完成，成功后刷新渠道与额度。 */
  const handleRenew = async (event: React.MouseEvent): Promise<void> => {
    // 徽标可能位于渠道选择行内，阻止冒泡避免误触发选中渠道。
    event.preventDefault()
    event.stopPropagation()
    if (renewing) return
    setRenewing(true)
    try {
      const result = await renewQianwenPlanQuota(channel)
      if (!result.success) {
        toast.error(result.message ?? '千问额度续期失败，请重试')
        return
      }
      toast.success('千问额度登录已续期')
      const channels = await window.electronAPI.listChannels()
      setChannels(channels)
    } catch {
      toast.error('千问额度续期失败，请重试')
    } finally {
      setRenewing(false)
    }
  }

  if (!supported) return null
  const quota = currentPlanQuota(loaded, channelKey)
  const display = getPlanQuotaDisplay(quota, channel.provider)
  if (!display) return null
  const actionable = isQianwenQuotaLoginActionable(quota, channel.provider)

  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            tabIndex={0}
            aria-label={display.title}
            className={cn(
              'inline-flex shrink-0 items-center overflow-hidden whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-ring',
              variant === 'toolbar'
                ? 'h-8 max-w-[280px] rounded-md border border-transparent px-2 text-[11px] leading-none hover:bg-muted/50'
                : 'ml-auto rounded border px-1.5 py-0.5 text-[10px] leading-none',
              display.muted
                ? 'bg-transparent text-muted-foreground/70'
                : variant === 'toolbar'
                  ? 'text-foreground/70'
                  : 'border-foreground/10 bg-background/70 text-foreground/70',
            )}
          >
            <span className="min-w-0 truncate">{display.summary}</span>
          </span>
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-sm whitespace-pre-line">{display.title}</TooltipContent>
      </Tooltip>
      {actionable && (
        <button
          type="button"
          onClick={(event) => void handleRenew(event)}
          disabled={renewing}
          aria-label={channel.planQuotaCredential ? '续期千问额度登录' : '登录千问账号'}
          className={cn(
            'inline-flex shrink-0 items-center gap-1 rounded border border-primary/30 px-1.5 text-primary outline-none hover:bg-primary/10 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60',
            variant === 'toolbar' ? 'h-8 text-[11px] leading-none' : 'ml-1 py-0.5 text-[10px] leading-none',
          )}
        >
          {renewing && <Loader2 size={10} className="animate-spin" />}
          <span>{renewing ? '续期中…' : channel.planQuotaCredential ? '续期' : '登录'}</span>
        </button>
      )}
    </>
  )
}