/**
 * ChannelSettings - 渠道配置页
 *
 * 管理所有渠道的添加、编辑、删除与启用状态。
 */

import * as React from 'react'
import { useAtom, useSetAtom } from 'jotai'
import {
  AudioLines,
  CheckCircle2,
  ExternalLink,
  Image as ImageIcon,
  Pencil,
  Plus,
  Trash2,
  Video,
  X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { PROVIDER_LABELS, inferModelCategory } from '@proma/shared'
import type { Channel, ModelCategory } from '@proma/shared'
import { getChannelLogo, PromaLogo } from '@/lib/model-logo'
import { agentChannelIdAtom, agentModelIdAtom } from '@/atoms/agent-atoms'
import { channelsAtom } from '@/atoms/channel-atoms'
import { SettingsSection, SettingsCard, SettingsRow } from './primitives'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { ChannelForm } from './ChannelForm'

/** 组件视图模式 */
type ViewMode = 'list' | 'create' | 'edit'

export function ChannelSettings(): React.ReactElement {
  const [channels, setChannels] = React.useState<Channel[]>([])
  const [viewMode, setViewMode] = React.useState<ViewMode>('list')
  const [editingChannel, setEditingChannel] = React.useState<Channel | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [agentChannelId, setAgentChannelId] = useAtom(agentChannelIdAtom)
  const [, setAgentModelId] = useAtom(agentModelIdAtom)
  const setGlobalChannels = useSetAtom(channelsAtom)
  const [deleteTarget, setDeleteTarget] = React.useState<Channel | null>(null)
  /** 新建订阅渠道后保留成功反馈，避免表单自动返回列表时用户错过短暂 toast。 */
  const [recentlyAuthorizedChannel, setRecentlyAuthorizedChannel] = React.useState<Channel | null>(null)
  const agentChannelIdRef = React.useRef(agentChannelId)

  React.useEffect(() => {
    agentChannelIdRef.current = agentChannelId
  }, [agentChannelId])

  /** 加载渠道列表；isActive 用于 effect 卸载后跳过 setState，避免后到覆盖。 */
  const loadChannels = React.useCallback(async (isActive: () => boolean = () => true): Promise<Channel[]> => {
    try {
      const list = await window.electronAPI.listChannels()
      if (!isActive()) return list
      setChannels(list)
      setGlobalChannels(list) // 同步到全局缓存
      return list
    } catch (error) {
      console.error('[渠道设置] 加载渠道列表失败:', error)
      return []
    } finally {
      if (isActive()) setLoading(false)
    }
  }, [])

  React.useEffect(() => {
    let ignore = false
    void loadChannels(() => !ignore)
    return () => { ignore = true }
  }, [loadChannels])

  /** 删除渠道（通过弹窗确认） */
  const handleDeleteRequest = (channel: Channel): void => {
    setDeleteTarget(channel)
  }

  /** 确认删除 */
  const handleDeleteConfirm = async (): Promise<void> => {
    if (!deleteTarget) return
    const target = deleteTarget
    try {
      await window.electronAPI.deleteChannel(target.id)

      // 如果删除的是当前选中的 Agent 渠道，清空选择
      if (agentChannelId === target.id) {
        setAgentChannelId(null)
        setAgentModelId(null)
      }

      await window.electronAPI.updateSettings({
        ...(agentChannelId === target.id && { agentChannelId: undefined, agentModelId: undefined }),
      })

      await loadChannels()
      setDeleteTarget(null)
    } catch (error) {
      console.error('[渠道设置] 删除渠道失败:', error)
    }
  }

  /** 切换渠道启用状态 */
  const handleToggle = async (channel: Channel): Promise<void> => {
    try {
      await window.electronAPI.updateChannel(channel.id, { enabled: !channel.enabled })
      await loadChannels()
    } catch (error) {
      console.error('[渠道设置] 切换渠道状态失败:', error)
    }
  }

  /** 表单保存回调 */
  const handleFormSaved = async (savedChannel?: Channel): Promise<void> => {
    setViewMode('list')
    setEditingChannel(null)
    const latestChannels = await loadChannels()
    if (savedChannel?.provider === 'github-copilot') {
      // 使用落库后的对象，确保模型计数与 enabled 状态和列表完全一致。
      setRecentlyAuthorizedChannel(latestChannels.find((channel) => channel.id === savedChannel.id) ?? savedChannel)
    }
  }

  /** 取消表单 */
  const handleFormCancel = (): void => {
    setViewMode('list')
    setEditingChannel(null)
  }

  // 表单视图
  if (viewMode === 'create' || viewMode === 'edit') {
    return (
      <ChannelForm
        channel={editingChannel}
        onSaved={handleFormSaved}
        onCancel={handleFormCancel}
      />
    )
  }

  // 列表视图
  return (
    <div className="space-y-8">
      {/* 区块一：模型配置 */}
      <SettingsSection
        title="模型配置"
        description="管理 AI 供应商连接，配置 API Key 和可用模型。"
        action={
          <Button size="sm" onClick={() => setViewMode('create')}>
            <Plus size={16} />
            <span>添加配置</span>
          </Button>
        }
      >
        {recentlyAuthorizedChannel && (
          <AuthorizationSuccessNotice
            channel={recentlyAuthorizedChannel}
            onViewModels={() => {
              setEditingChannel(recentlyAuthorizedChannel)
              setRecentlyAuthorizedChannel(null)
              setViewMode('edit')
            }}
            onDismiss={() => setRecentlyAuthorizedChannel(null)}
          />
        )}
        <SettingsCard>
          <PromaProviderCard />
        </SettingsCard>
        {loading ? (
          <div className="text-sm text-muted-foreground py-8 text-center">加载中...</div>
        ) : channels.length === 0 ? (
          <SettingsCard divided={false}>
            <div className="text-sm text-muted-foreground py-12 text-center">
              还没有配置任何模型，点击上方"添加配置"开始
            </div>
          </SettingsCard>
        ) : (
          <SettingsCard>
            {channels.map((channel) => (
              <ChannelRow
                key={channel.id}
                channel={channel}
                onEdit={() => {
                  setEditingChannel(channel)
                  setViewMode('edit')
                }}
                onDelete={() => handleDeleteRequest(channel)}
                onToggle={() => handleToggle(channel)}
              />
            ))}
          </SettingsCard>
        )}
      </SettingsSection>

      {/* 删除确认弹窗 */}
      <AlertDialog open={deleteTarget !== null} onOpenChange={(open) => { if (!open) setDeleteTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确定删除渠道？</AlertDialogTitle>
            <AlertDialogDescription>
              确定删除渠道「{deleteTarget?.name}」？此操作不可恢复。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setDeleteTarget(null)}>取消</AlertDialogCancel>
            <AlertDialogAction onClick={handleDeleteConfirm}>确认删除</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

function openPromaDownload(): void {
  window.open('https://proma.cool/download', '_blank')
}

// ===== 授权成功反馈 =====

function AuthorizationSuccessNotice({
  channel,
  onViewModels,
  onDismiss,
}: {
  channel: Channel
  onViewModels: () => void
  onDismiss: () => void
}): React.ReactElement {
  const enabledModelCount = channel.models.filter((model) => model.enabled).length
  return (
    <div
      role="status"
      aria-live="polite"
      className="flex items-start gap-3 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.08] px-4 py-3 text-emerald-950 shadow-[0_1px_2px_rgba(16,185,129,0.08)] dark:text-emerald-100"
    >
      <CheckCircle2 size={20} className="mt-0.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-wrap-pretty">GitHub Copilot 已授权并保存</p>
        <p className="mt-0.5 text-xs leading-5 text-emerald-800/80 dark:text-emerald-200/80">
          已启用 <span className="font-medium tabular-nums">{enabledModelCount}</span> 个当前订阅可用模型；现在可在 Agent 的模型选择器中使用。
        </p>
        <Button
          type="button"
          variant="link"
          size="sm"
          onClick={onViewModels}
          className="mt-1 h-7 px-0 text-emerald-800 hover:text-emerald-950 dark:text-emerald-200 dark:hover:text-emerald-50"
        >
          查看已启用模型
        </Button>
      </div>
      <button
        type="button"
        onClick={onDismiss}
        className="-mr-1 -mt-1 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-emerald-800/70 transition-colors hover:bg-emerald-500/10 hover:text-emerald-950 active:scale-[0.96] dark:text-emerald-200/70 dark:hover:text-emerald-50"
        title="关闭授权成功提示"
        aria-label="关闭授权成功提示"
      >
        <X size={16} />
      </button>
    </div>
  )
}

// ===== 渠道行子组件 =====

interface ChannelRowProps {
  channel: Channel
  onEdit: () => void
  onDelete: () => void
  onToggle: () => void
}

export function ChannelRow({ channel, onEdit, onDelete, onToggle }: ChannelRowProps): React.ReactElement {
  const enabledModels = channel.models.filter((m) => m.enabled)
  const categoryCounts = React.useMemo(() => {
    const counts: Record<ModelCategory, number> = { chat: 0, image: 0, video: 0, audio: 0 }
    for (const model of enabledModels) {
      const cat = model.capabilities?.category ?? inferModelCategory(model.id)
      counts[cat] += 1
    }
    return counts
  }, [enabledModels])

  return (
    <div className="group flex items-center justify-between gap-4 px-4 py-3.5 text-left transition-colors hover:bg-muted/35">
      {/* 主操作使用原生 button，避免 role="button" 包裹按钮/Switch 造成交互控件嵌套。 */}
      <button
        type="button"
        onClick={onEdit}
        aria-label={`编辑渠道 ${channel.name}`}
        className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <div className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-background/80 p-1.5 shadow-2xs">
          <img src={getChannelLogo(channel)} alt="" className="h-6 w-6 rounded-sm object-contain" />
          <span
            className={channel.enabled
              ? 'absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-background bg-emerald-500'
              : 'absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-background bg-muted-foreground/40'}
          />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-medium text-foreground">{channel.name}</span>
            <span className="shrink-0 rounded-md bg-muted/70 px-1.5 py-0.5 text-[11px] text-muted-foreground">
              {PROVIDER_LABELS[channel.provider]}
            </span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <span className="tabular-nums">
              {enabledModels.length > 0 ? `${enabledModels.length} 个模型已启用` : '暂未启用模型'}
            </span>
            {categoryCounts.image > 0 && (
              <span className="inline-flex items-center gap-0.5 rounded bg-violet-500/10 px-1.5 py-0.5 text-[10px] font-medium text-violet-600 dark:text-violet-400">
                <ImageIcon size={10} />
                图像 {categoryCounts.image}
              </span>
            )}
            {categoryCounts.video > 0 && (
              <span className="inline-flex items-center gap-0.5 rounded bg-sky-500/10 px-1.5 py-0.5 text-[10px] font-medium text-sky-600 dark:text-sky-400">
                <Video size={10} />
                视频 {categoryCounts.video}
              </span>
            )}
            {categoryCounts.audio > 0 && (
              <span className="inline-flex items-center gap-0.5 rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400">
                <AudioLines size={10} />
                音频 {categoryCounts.audio}
              </span>
            )}
          </div>
        </div>
        <span
          aria-hidden="true"
          className="ml-auto shrink-0 rounded-md p-1.5 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
        >
          <Pencil size={14} />
        </span>
      </button>

      <div
        role="group"
        aria-label={`${channel.name} 操作`}
        className="flex shrink-0 items-center gap-1.5"
      >
        <button
          type="button"
          onClick={onDelete}
          aria-label={`删除渠道 ${channel.name}`}
          title="删除渠道"
          className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive opacity-0 group-hover:opacity-100 focus:opacity-100 focus-visible:opacity-100"
        >
          <Trash2 size={14} />
        </button>
        <Switch
          checked={channel.enabled}
          onCheckedChange={onToggle}
          aria-label={`启用渠道 ${channel.name}`}
        />
      </div>
    </div>
  )
}

// ===== Proma 官方供应商推广卡片 =====

function PromaProviderCard(): React.ReactElement {
  return (
    <SettingsRow
      label="Proma"
      icon={<img src={PromaLogo} alt="Proma" className="w-8 h-8 rounded" />}
      description="Proma 商业版｜安全、稳定、优惠的内置模型｜适用于 Agent 与自动化任务"
    >
      <Button size="sm" variant="outline" className="gap-1.5" onClick={openPromaDownload}>
        <ExternalLink size={13} />
        <span>下载商业版</span>
      </Button>
    </SettingsRow>
  )
}
