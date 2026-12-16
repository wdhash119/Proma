/**
 * ModelSelector - 模型选择器（锚定 Popover + 搜索）
 *
 * 现代化设计：
 * - 非模态 Popover 锚定触发按钮，向上展开（右对齐），避免 Dialog 全屏遮罩
 * - 按渠道分组，标题与模型项使用统一栅格对齐
 * - 选中项使用柔和底色与右侧勾选标记
 * - 触发按钮：模型 logo + 模型名 + Chevron
 */

import * as React from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import { Check, ChevronDown, Cpu, Search } from 'lucide-react'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import {
  channelsAtom,
  channelsLoadedAtom,
  modelSelectorOpenAtom,
} from '@/atoms/channel-atoms'
import { inputToolbarControlHeightClass } from '@/components/ai-elements/input-toolbar-styles'
import { getModelLogo, getChannelLogo, DefaultLogo } from '@/lib/model-logo'
import { cn } from '@/lib/utils'
import type { Channel, ModelOption, ProviderType } from '@proma/shared'
import { ChannelPlanQuotaBadge } from './ChannelPlanQuotaBadge'
import { getModelSelectorOptionVisualState } from './model-selector-visual-state'

/** 渠道标题与模型项共享的三列栅格，确保左右边距和文字起点一致。 */
const MODEL_SELECTOR_ROW_LAYOUT =
  'mx-1 grid w-[calc(100%-0.5rem)] grid-cols-[1.5rem_minmax(0,1fr)_auto] items-center gap-x-2 px-3'

interface ModelSelectorListIconProps {
  src: string
}

/** 使用固定外框吸收不同 Logo 素材的透明留白差异，保持列表中的视觉尺寸稳定。 */
function ModelSelectorListIcon({ src }: ModelSelectorListIconProps): React.ReactElement {
  return (
    <span
      className="flex size-6 shrink-0 items-center justify-center justify-self-center overflow-hidden rounded-md bg-muted/50"
      aria-hidden="true"
    >
      <img src={src} alt="" className="size-5 rounded-md object-contain" />
    </span>
  )
}

/** 从渠道列表构建扁平化的模型选项 */
function buildModelOptions(
  channels: Channel[],
  filterChannelId?: string,
  filterChannelIds?: string[],
  excludedProviders?: readonly ProviderType[],
): ModelOption[] {
  const options: ModelOption[] = []

  for (const channel of channels) {
    if (!channel.enabled) continue
    if (filterChannelId && channel.id !== filterChannelId) continue
    if (filterChannelIds && !filterChannelIds.includes(channel.id)) continue
    if (excludedProviders?.includes(channel.provider)) continue

    for (const model of channel.models) {
      if (!model.enabled) continue

      options.push({
        channelId: channel.id,
        channelName: channel.name,
        modelId: model.id,
        modelName: model.name,
        provider: channel.provider,
      })
    }
  }

  return options
}

/** 按渠道分组模型选项 */
function groupByChannel(options: ModelOption[]): Map<string, ModelOption[]> {
  const groups = new Map<string, ModelOption[]>()

  for (const option of options) {
    const key = option.channelId
    const group = groups.get(key) ?? []
    group.push(option)
    groups.set(key, group)
  }

  return groups
}

/** ModelSelector 可选属性 */
interface ModelSelectorProps {
  /** 仅显示此渠道的模型 */
  filterChannelId?: string
  /** 仅显示这些渠道的模型（多渠道过滤） */
  filterChannelIds?: string[]
  /** 外部选中模型；由宿主会话或表单提供，本组件不再持有自己的选择状态 */
  externalSelectedModel?: { channelId: string; modelId: string } | null
  /** 外部选择回调 */
  onModelSelect?: (option: ModelOption) => void
  /** 触发按钮是否显示「渠道 · 模型」（默认只显示模型名） */
  showChannelInTrigger?: boolean
  /** 不在此选择器中显示的供应商（例如当前入口不支持的协议） */
  excludedProviders?: readonly ProviderType[]
  /** 是否使用全局 modelSelectorOpenAtom 控制打开状态（用于外部拉起，如错误提示按钮） */
  useSharedOpenState?: boolean
  /** 渲染在搜索行最右端的节点（可选） */
  searchRowEnd?: React.ReactNode
  /** 渲染在左栏模型列表底部的节点（如思考强度选择栏） */
  footer?: React.ReactNode
  /** 提供时弹层扩展为双栏，此节点渲染为右栏（如执行模式设置面板） */
  sidePanel?: React.ReactNode
  /** 触发按钮内模型名与下拉箭头之间的紧凑状态标识（如思考强度 / 执行模式胶囊） */
  triggerSuffix?: React.ReactNode
  /** 触发按钮右上角的状态小标识（可选） */
  triggerBadge?: React.ReactNode
  /** 悬浮提示的补充说明（可选） */
  tooltipExtra?: string
}

export function ModelSelector({
  filterChannelId,
  filterChannelIds,
  externalSelectedModel,
  onModelSelect,
  showChannelInTrigger = false,
  excludedProviders,
  useSharedOpenState = false,
  searchRowEnd,
  footer,
  sidePanel,
  triggerSuffix,
  triggerBadge,
  tooltipExtra,
}: ModelSelectorProps = {}): React.ReactElement {
  const channels = useAtomValue(channelsAtom)
  const channelsLoaded = useAtomValue(channelsLoadedAtom)
  const setChannels = useSetAtom(channelsAtom)
  const [localOpen, setLocalOpen] = React.useState(false)
  const [sharedOpen, setSharedOpen] = useAtom(modelSelectorOpenAtom)
  const open = useSharedOpenState ? sharedOpen : localOpen
  const setOpen = useSharedOpenState ? setSharedOpen : setLocalOpen
  const [tooltipOpen, setTooltipOpen] = React.useState(false)
  const [search, setSearch] = React.useState('')

  const selectedModel = externalSelectedModel ?? null

  // 每次打开 Popover 时刷新渠道列表，确保最新
  React.useEffect(() => {
    if (open) {
      window.electronAPI.listChannels().then(setChannels).catch(console.error)
      setSearch('')
    }
  }, [open, setChannels])

  const modelOptions = React.useMemo(
    () => buildModelOptions(channels, filterChannelId, filterChannelIds, excludedProviders),
    [channels, filterChannelId, filterChannelIds, excludedProviders],
  )
  const grouped = React.useMemo(() => groupByChannel(modelOptions), [modelOptions])

  // 搜索过滤
  const filteredGrouped = React.useMemo(() => {
    if (!search.trim()) return grouped

    const query = search.toLowerCase()
    const filtered = new Map<string, ModelOption[]>()

    for (const [channelId, options] of grouped.entries()) {
      const matchedOptions = options.filter(
        (o) =>
          o.modelName.toLowerCase().includes(query) ||
          o.channelName.toLowerCase().includes(query)
      )
      if (matchedOptions.length > 0) {
        filtered.set(channelId, matchedOptions)
      }
    }

    return filtered
  }, [grouped, search])

  // 扁平化过滤后的模型列表，用于键盘导航
  const flatOptions = React.useMemo(() => {
    const result: ModelOption[] = []
    for (const options of filteredGrouped.values()) {
      result.push(...options)
    }
    return result
  }, [filteredGrouped])

  // 键盘高亮索引
  const [highlightIndex, setHighlightIndex] = React.useState(-1)
  const itemRefs = React.useRef<Map<number, HTMLButtonElement>>(new Map())

  // 搜索变化时重置高亮
  React.useEffect(() => {
    setHighlightIndex(-1)
  }, [search])

  // 高亮项变化时滚动到可见区域
  React.useEffect(() => {
    if (highlightIndex < 0) return
    const el = itemRefs.current.get(highlightIndex)
    el?.scrollIntoView({ block: 'nearest' })
  }, [highlightIndex])

  // 查找当前选中的模型信息
  const currentModelInfo = React.useMemo(() => {
    if (!selectedModel) return null
    return modelOptions.find(
      (o) => o.channelId === selectedModel.channelId && o.modelId === selectedModel.modelId
    ) ?? null
  }, [selectedModel, modelOptions])

  // 保持上次有效的模型信息，避免渠道未加载时闪烁"选择模型"
  const stableModelInfoRef = React.useRef(currentModelInfo)
  if (currentModelInfo) stableModelInfoRef.current = currentModelInfo
  const displayModelInfo = currentModelInfo ?? stableModelInfoRef.current

  // Tooltip 必须始终保持 controlled 或 uncontrolled 之一。此前在 Popover 打开时传 false、关闭时传
  // undefined，Radix 会发出 controlled/uncontrolled 告警，且与模型 Popover 的 trigger 竞争焦点。
  React.useEffect(() => {
    if (open || !displayModelInfo) setTooltipOpen(false)
  }, [displayModelInfo, open])

  /** 选择模型：持久化责任交给宿主（Agent 会话、自动化表单、视觉中继设置各自写入） */
  const handleSelect = (option: ModelOption): void => {
    onModelSelect?.(option)
    setOpen(false)
  }

  /** 搜索框键盘导航 */
  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (flatOptions.length === 0) return

    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setHighlightIndex((prev) => (prev < flatOptions.length - 1 ? prev + 1 : 0))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setHighlightIndex((prev) => (prev > 0 ? prev - 1 : flatOptions.length - 1))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const target = flatOptions[highlightIndex >= 0 ? highlightIndex : 0]
      if (target) handleSelect(target)
    }
  }

  // 搜索行：输入框之后追加 searchRowEnd，flex 行内自然落到最右端。
  const searchRow = (
    <div className="flex items-center gap-2 px-3.5 py-2.5 border-b border-border/60">
      <Search className="size-4 text-muted-foreground/60 flex-shrink-0" />
      <input
        type="text"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        onKeyDown={handleSearchKeyDown}
        placeholder="搜索模型..."
        className="flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground/50"
        autoFocus
      />
      {searchRowEnd}
    </div>
  )

  // 模型列表：单栏与双栏布局共用，避免两份拷贝。
  const modelList = (
    <div
      className={cn(
        'overflow-y-auto scrollbar-thin',
        sidePanel
          ? 'min-h-0 flex-1'
          : footer
            ? 'max-h-[min(320px,46vh)] flex-1 min-h-0'
            : 'max-h-[min(360px,55vh)]',
      )}
    >
      {filteredGrouped.size === 0 ? (
        <div className="py-8 text-center text-sm text-muted-foreground">
          未找到模型
        </div>
      ) : (
        (() => {
          let flatIndex = 0
          return Array.from(filteredGrouped.entries()).map(([channelId, options]) => {
            const first = options[0]
            if (!first) return null
            const channel = channels.find((c) => c.id === channelId)

            return (
              <div
                key={channelId}
                role="group"
                aria-label={first.channelName}
                className="border-b border-border/40 py-1 last:border-b-0"
              >
                {/* 渠道标题与模型行共用栅格，仅通过字号和色阶区分层级。 */}
                <div className={cn(MODEL_SELECTOR_ROW_LAYOUT, 'min-h-7 py-0.5')}>
                  <ModelSelectorListIcon
                    src={channel ? getChannelLogo(channel) : DefaultLogo}
                  />
                  <span className="min-w-0 truncate text-xs font-medium text-muted-foreground/80">
                    {first.channelName}
                  </span>
                  {channel ? <ChannelPlanQuotaBadge channel={channel} /> : null}
                </div>

                {/* 该渠道下的模型列表 */}
                {options.map((option) => {
                  const isSelected =
                    selectedModel?.channelId === option.channelId &&
                    selectedModel?.modelId === option.modelId
                  const currentFlatIndex = flatIndex++
                  const isHighlighted = currentFlatIndex === highlightIndex
                  const visualState = getModelSelectorOptionVisualState(isSelected, isHighlighted)

                  return (
                    <button
                      key={`${option.channelId}:${option.modelId}`}
                      ref={(el) => {
                        if (el) itemRefs.current.set(currentFlatIndex, el)
                        else itemRefs.current.delete(currentFlatIndex)
                      }}
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() => handleSelect(option)}
                      onMouseEnter={() => setHighlightIndex(currentFlatIndex)}
                      className={cn(
                        MODEL_SELECTOR_ROW_LAYOUT,
                        'min-h-9 rounded-lg py-1.5 text-left transition-colors',
                        'hover:bg-accent/60 focus:outline-none focus-visible:bg-accent/70',
                        visualState === 'highlighted' && 'bg-accent/60',
                        visualState === 'selected' && 'bg-accent',
                      )}
                    >
                      <ModelSelectorListIcon
                        src={getModelLogo(option.modelId, option.provider)}
                      />
                      <span className={cn(
                        'min-w-0 truncate text-sm',
                        isSelected ? 'font-medium text-foreground' : 'text-foreground/80',
                      )}>
                        {option.modelName}
                      </span>
                      <span className="flex size-5 items-center justify-center" aria-hidden="true">
                        {isSelected ? <Check className="size-4 text-primary" strokeWidth={2.5} /> : null}
                      </span>
                    </button>
                  )
                })}
              </div>
            )
          })
        })()
      )}
    </div>
  )

  if (channelsLoaded && modelOptions.length === 0) {
    return (
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground px-2 py-1">
        <Cpu className="size-3.5" />
        <span>暂无可用模型</span>
      </div>
    )
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      {/* 触发按钮 */}
      <Tooltip
        open={tooltipOpen}
        onOpenChange={(nextOpen) => setTooltipOpen(nextOpen && !open && Boolean(displayModelInfo))}
      >
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <button
              type="button"
              className={cn(
                // relative 供 triggerBadge 在右上角绝对定位。
                'model-selector-trigger relative flex items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors',
                'hover:bg-accent hover:text-foreground focus:outline-none focus-visible:bg-accent focus-visible:text-foreground',
                inputToolbarControlHeightClass,
              )}
            >
              {displayModelInfo ? (
                <img
                  src={getModelLogo(displayModelInfo.modelId, displayModelInfo.provider)}
                  alt={displayModelInfo.modelName}
                  className="size-4 rounded object-cover"
                />
              ) : (
                <Cpu className="size-3.5" />
              )}
              <span className="max-w-[200px] truncate">
                {displayModelInfo
                  ? (showChannelInTrigger ? `${displayModelInfo.channelName} · ${displayModelInfo.modelName}` : displayModelInfo.modelName)
                  : '选择模型'}
              </span>
              {triggerSuffix}
              <ChevronDown className="size-3 shrink-0" />
              {triggerBadge}
            </button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="top">
          渠道：{displayModelInfo?.channelName}{tooltipExtra ? ` · ${tooltipExtra}` : ''}
        </TooltipContent>
      </Tooltip>

      {/* 模型选择 Popover — 锚定触发按钮，向上展开（end 对齐，内容向左上延伸）。
          宽度优先让模型名称完整显示，并在窄窗口内保留 12px 的安全边距。
          提供 sidePanel 时扩展为双栏：左栏模型列表 + 底部思考强度，右栏执行模式与子 Agent 配置。 */}
      <PopoverContent
        side="top"
        align="end"
        sideOffset={8}
        collisionPadding={12}
        className={cn('p-0', sidePanel ? 'w-[min(720px,calc(100vw-24px))]' : 'w-[min(400px,calc(100vw-24px))]')}
        aria-label="选择模型"
      >
        {sidePanel ? (
          <div className="flex h-[min(452px,72vh)] items-stretch">
            {/* 左栏：固定双栏高度内伸展，窄窗口下允许收缩（min-w-0），底部固定承载思考强度栏。 */}
            <div className="flex h-full min-h-0 min-w-0 w-[388px] max-w-full shrink flex-col">
              {searchRow}
              {modelList}
              {footer}
            </div>
            {/* 右栏：固定与左栏等高，避免切换执行模式或子模型来源时弹窗整体高度跳动。 */}
            <div className="h-full min-h-0 w-[332px] shrink-0 overflow-hidden border-l border-border/60">{sidePanel}</div>
          </div>
        ) : (
          <div className="flex flex-col">
            {searchRow}
            {modelList}
            {footer}
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
