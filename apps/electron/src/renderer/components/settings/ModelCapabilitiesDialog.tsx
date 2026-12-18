/**
 * ModelCapabilitiesDialog - 模型能力设置弹窗
 *
 * 展示自动检测结果（内置模型目录 / 家族规则推断 / 保守回落），支持手动修正：
 * - 模型类型（对话 / 图像 / 视频 / 音频）
 * - 上下文长度与最大输出（含常用档位快捷填充）
 * - 输入模态与输出模态（文本 / 图像 / 视频 / 音频）
 * - 推理（思考）能力
 *
 * 修改即时写回渠道配置（编辑模式由表单 auto-save 持久化）；
 * 留空或切回「自动」即跟随自动检测。
 */

import * as React from 'react'
import {
  AudioLines,
  CheckCircle2,
  Image as ImageIcon,
  Loader2,
  MessageSquare,
  RotateCcw,
  Sparkles,
  Type,
  Video,
  AlertTriangle,
  type LucideIcon,
} from 'lucide-react'
import {
  formatCompactTokenCount,
  normalizeModelCapabilityOverrides,
} from '@proma/shared'
import type {
  ChannelModel,
  ModelCapabilityOverrides,
  ModelCapabilitySummary,
  ModelCategory,
  ModelModality,
  ProviderType,
} from '@proma/shared'
import { cn } from '@/lib/utils'
import { getCachedModelCapabilitySummary, loadModelCapabilitySummaries } from '@/lib/model-capability-summary-cache'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { SettingsSegmentedControl } from './primitives'

interface ModelCapabilitiesDialogProps {
  /** 当前编辑的模型；null 表示关闭 */
  model: ChannelModel | null
  provider: ProviderType
  onClose: () => void
  /** 写回能力覆盖；undefined 表示恢复完全自动检测 */
  onChange: (modelId: string, capabilities: ModelCapabilityOverrides | undefined) => void
}

type TriStateMode = 'auto' | 'on' | 'off'

const REASONING_STATE_OPTIONS = [
  { value: 'auto', label: '自动' },
  { value: 'on', label: '支持' },
  { value: 'off', label: '不支持' },
]

const CATEGORY_OPTIONS: Array<{
  value: ModelCategory
  label: string
  icon: LucideIcon
  activeClass: string
}> = [
  {
    value: 'chat',
    label: '对话',
    icon: MessageSquare,
    activeClass: 'border-primary/40 bg-primary/10 text-primary',
  },
  {
    value: 'image',
    label: '图像',
    icon: ImageIcon,
    activeClass: 'border-violet-500/40 bg-violet-500/10 text-violet-600 dark:text-violet-400',
  },
  {
    value: 'video',
    label: '视频',
    icon: Video,
    activeClass: 'border-sky-500/40 bg-sky-500/10 text-sky-600 dark:text-sky-400',
  },
  {
    value: 'audio',
    label: '音频',
    icon: AudioLines,
    activeClass: 'border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400',
  },
]

const MODALITY_OPTIONS: Array<{
  value: ModelModality
  label: string
  icon: LucideIcon
}> = [
  { value: 'text', label: '文本', icon: Type },
  { value: 'image', label: '图像', icon: ImageIcon },
  { value: 'video', label: '视频', icon: Video },
  { value: 'audio', label: '音频', icon: AudioLines },
]

const CONTEXT_PRESETS = [
  { label: '32K', value: 32_768 },
  { label: '128K', value: 128_000 },
  { label: '200K', value: 200_000 },
  { label: '1M', value: 1_000_000 },
] as const

const OUTPUT_PRESETS = [
  { label: '8K', value: 8_192 },
  { label: '16K', value: 16_384 },
  { label: '64K', value: 65_536 },
  { label: '128K', value: 128_000 },
] as const

/** token 数上限，与 shared 规范化保持一致。 */
const MAX_TOKEN_VALUE = 100_000_000

function formatTokenCount(value: number): string {
  return value.toLocaleString('en-US')
}

function toMode(value: boolean | undefined): TriStateMode {
  if (value === undefined) return 'auto'
  return value ? 'on' : 'off'
}

export function ModelCapabilitiesDialog({
  model,
  provider,
  onClose,
  onChange,
}: ModelCapabilitiesDialogProps): React.ReactElement {
  const modelId = model?.id ?? null
  const [summary, setSummary] = React.useState<ModelCapabilitySummary | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [contextWindowInput, setContextWindowInput] = React.useState('')
  const [maxOutputInput, setMaxOutputInput] = React.useState('')
  const [reasoningMode, setReasoningMode] = React.useState<TriStateMode>('auto')
  const [tokenError, setTokenError] = React.useState<string | null>(null)

  // 切换模型时重置草稿并拉取自动检测摘要。
  React.useEffect(() => {
    if (!modelId) return
    const capabilities = model?.capabilities
    setContextWindowInput(capabilities?.contextWindow !== undefined ? String(capabilities.contextWindow) : '')
    setMaxOutputInput(capabilities?.maxOutputTokens !== undefined ? String(capabilities.maxOutputTokens) : '')
    setReasoningMode(toMode(capabilities?.reasoning))
    setTokenError(null)
    const cached = getCachedModelCapabilitySummary(provider, modelId)
    if (cached) {
      setSummary(cached)
      setLoading(false)
      return
    }
    setSummary(null)
    setLoading(true)
    let cancelled = false
    void loadModelCapabilitySummaries(provider, [modelId]).then((summaries) => {
      if (cancelled) return
      const result = summaries[modelId] ?? null
      if (!result) {
        console.warn('[模型能力设置] 读取自动检测摘要失败或为空:', provider, modelId)
      }
      setSummary(result)
    }).finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
    // 仅在切换模型时重置草稿；能力写回引起的 model 更新不重置输入。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelId, provider])

  /** 合并单个或多个字段到当前覆盖并写回；undefined 值表示移除该字段。 */
  const commitPatch = (
    patch: Partial<Record<keyof ModelCapabilityOverrides, unknown>>,
  ): void => {
    if (!model) return
    const next: Record<string, unknown> = { ...model.capabilities }
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete next[key]
      else next[key] = value
    }
    onChange(model.id, normalizeModelCapabilityOverrides(next))
  }

  /** 数值输入失焦/回车时提交；非法值保留输入并提示，不写回。 */
  const commitTokenField = (field: 'contextWindow' | 'maxOutputTokens', raw: string): void => {
    const trimmed = raw.trim()
    if (trimmed === '') {
      setTokenError(null)
      commitPatch({ [field]: undefined })
      return
    }
    const value = Number(trimmed)
    if (!Number.isFinite(value) || value <= 0 || value > MAX_TOKEN_VALUE) {
      setTokenError('请输入不超过 100,000,000 的正整数（token 数）')
      return
    }
    setTokenError(null)
    commitPatch({ [field]: Math.floor(value) })
  }

  const applyTokenPreset = (field: 'contextWindow' | 'maxOutputTokens', value: number): void => {
    setTokenError(null)
    if (field === 'contextWindow') setContextWindowInput(String(value))
    else setMaxOutputInput(String(value))
    commitPatch({ [field]: value })
  }

  const handleRestoreAuto = (): void => {
    if (!model) return
    setContextWindowInput('')
    setMaxOutputInput('')
    setReasoningMode('auto')
    setTokenError(null)
    onChange(model.id, undefined)
  }

  const overrides = normalizeModelCapabilityOverrides(model?.capabilities)
  const hasOverrides = overrides !== undefined

  const effectiveCategory: ModelCategory = overrides?.category ?? summary?.category ?? 'chat'
  const categoryOverridden = overrides?.category !== undefined

  const autoInputModalities: ModelModality[] = summary?.inputModalities
    ?? (summary?.imageInput === true ? ['text', 'image'] : ['text'])
  const effectiveInputModalities: ModelModality[] = overrides?.inputModalities
    ?? (overrides?.imageInput !== undefined
      ? (overrides.imageInput
          ? Array.from(new Set<ModelModality>([...autoInputModalities, 'image']))
          : autoInputModalities.filter((m) => m !== 'image'))
      : autoInputModalities)
  const inputModalitiesOverridden = overrides?.inputModalities !== undefined || overrides?.imageInput !== undefined

  const autoOutputModalities: ModelModality[] = summary?.outputModalities ?? ['text']
  const effectiveOutputModalities: ModelModality[] = overrides?.outputModalities ?? autoOutputModalities
  const outputModalitiesOverridden = overrides?.outputModalities !== undefined

  const toggleModality = (direction: 'input' | 'output', modality: ModelModality): void => {
    const current = direction === 'input' ? effectiveInputModalities : effectiveOutputModalities
    const exists = current.includes(modality)
    // 至少保留一个模态，避免清空成无效数组。
    if (exists && current.length <= 1) return
    const next = exists
      ? current.filter((m) => m !== modality)
      : [...current, modality]
    if (direction === 'input') {
      commitPatch({
        inputModalities: next,
        imageInput: next.includes('image'),
      })
    } else {
      commitPatch({ outputModalities: next })
    }
  }

  const autoContextLabel = summary
    ? `自动：${formatCompactTokenCount(summary.contextWindow)} (${formatTokenCount(summary.contextWindow)})`
    : '自动检测'
  const autoMaxOutputLabel = summary
    ? `自动：${formatCompactTokenCount(summary.maxOutputTokens)} (${formatTokenCount(summary.maxOutputTokens)})`
    : '自动检测'
  const reasoningAutoDescription = summary
    ? summary.reasoning === undefined
      ? '自动检测无法确认，可按供应商文档手动指定'
      : `自动检测：${summary.reasoning ? '支持深度思考' : '常规对话（无思考）'}`
    : undefined

  const ActiveCategoryMeta = CATEGORY_OPTIONS.find((c) => c.value === effectiveCategory) ?? CATEGORY_OPTIONS[0]!
  const ActiveCategoryIcon = ActiveCategoryMeta.icon

  return (
    <Dialog open={model !== null} onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent className="max-w-lg gap-4">
        <DialogHeader className="space-y-1.5">
          <div className="flex items-center gap-2.5 pr-6">
            <div className={cn(
              'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border',
              ActiveCategoryMeta.activeClass,
            )}>
              <ActiveCategoryIcon size={16} />
            </div>
            <div className="min-w-0 flex-1">
              <DialogTitle className="truncate text-base">
                {model?.name ?? '模型能力设置'}
              </DialogTitle>
              {model && (
                <DialogDescription className="truncate font-mono text-[11px] text-muted-foreground">
                  {model.id}
                </DialogDescription>
              )}
            </div>
          </div>
        </DialogHeader>

        <div className="space-y-3.5">
          {/* 自动检测状态条 */}
          <div className={cn(
            'flex items-center gap-2 rounded-lg border px-3 py-2 text-xs',
            loading
              ? 'border-border/60 bg-muted/30 text-muted-foreground'
              : summary?.detectionSource === 'catalog'
                ? 'border-emerald-500/25 bg-emerald-500/[0.06] text-emerald-700 dark:text-emerald-300'
                : summary?.detectionSource === 'inferred'
                  ? 'border-sky-500/25 bg-sky-500/[0.06] text-sky-700 dark:text-sky-300'
                  : 'border-amber-500/25 bg-amber-500/[0.06] text-amber-700 dark:text-amber-300',
          )}>
            {loading ? (
              <>
                <Loader2 size={13} className="shrink-0 animate-spin" />
                <span>正在检测模型能力…</span>
              </>
            ) : summary?.detectionSource === 'catalog' ? (
              <>
                <CheckCircle2 size={13} className="shrink-0" />
                <span>已命中内置模型目录，以下为自动识别值，支持按需覆盖。</span>
              </>
            ) : summary?.detectionSource === 'inferred' ? (
              <>
                <Sparkles size={13} className="shrink-0" />
                <span>已按模型家族规则自动推断类型与能力，可对照文档微调。</span>
              </>
            ) : (
              <>
                <AlertTriangle size={13} className="shrink-0" />
                <span>未收录于内置目录与规则表，当前使用回落默认值，建议手动核对。</span>
              </>
            )}
          </div>

          {/* 1. 模型类型 */}
          <div className="rounded-lg border border-border/70 bg-muted/15 p-3 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-foreground">模型类型</span>
              {categoryOverridden ? (
                <button
                  type="button"
                  onClick={() => commitPatch({ category: undefined })}
                  className="text-[11px] text-primary hover:underline"
                >
                  恢复自动（{CATEGORY_OPTIONS.find((c) => c.value === (summary?.category ?? 'chat'))?.label}）
                </button>
              ) : (
                <span className="text-[11px] text-muted-foreground">自动识别</span>
              )}
            </div>
            <div className="grid grid-cols-4 gap-1.5">
              {CATEGORY_OPTIONS.map((option) => {
                const Icon = option.icon
                const selected = effectiveCategory === option.value
                return (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => commitPatch({ category: option.value })}
                    className={cn(
                      'flex items-center justify-center gap-1.5 rounded-md border px-2 py-1.5 text-xs font-medium transition-colors',
                      selected
                        ? option.activeClass
                        : 'border-border/60 bg-background/60 text-muted-foreground hover:bg-muted/50 hover:text-foreground',
                    )}
                  >
                    <Icon size={13} />
                    <span>{option.label}</span>
                  </button>
                )
              })}
            </div>
          </div>

          {/* 2. 上下文与最大输出（双列紧凑卡片） */}
          <div className="rounded-lg border border-border/70 bg-muted/15 p-3 space-y-2.5">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-medium text-foreground">上下文长度</label>
                  {overrides?.contextWindow !== undefined && (
                    <span className="text-[10px] font-medium text-primary">手动</span>
                  )}
                </div>
                <Input
                  value={contextWindowInput}
                  onChange={(e) => setContextWindowInput(e.target.value)}
                  onBlur={() => commitTokenField('contextWindow', contextWindowInput)}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur() } }}
                  placeholder={autoContextLabel}
                  className="h-8 font-mono text-xs"
                />
                <div className="flex flex-wrap gap-1">
                  {CONTEXT_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() => applyTokenPreset('contextWindow', preset.value)}
                      className={cn(
                        'rounded border px-1.5 py-0.5 font-mono text-[10px] transition-colors',
                        overrides?.contextWindow === preset.value
                          ? 'border-primary/40 bg-primary/10 text-primary'
                          : 'border-border/60 bg-background/60 text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                      )}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-medium text-foreground">最大输出</label>
                  {overrides?.maxOutputTokens !== undefined && (
                    <span className="text-[10px] font-medium text-primary">手动</span>
                  )}
                </div>
                <Input
                  value={maxOutputInput}
                  onChange={(e) => setMaxOutputInput(e.target.value)}
                  onBlur={() => commitTokenField('maxOutputTokens', maxOutputInput)}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur() } }}
                  placeholder={autoMaxOutputLabel}
                  className="h-8 font-mono text-xs"
                />
                <div className="flex flex-wrap gap-1">
                  {OUTPUT_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() => applyTokenPreset('maxOutputTokens', preset.value)}
                      className={cn(
                        'rounded border px-1.5 py-0.5 font-mono text-[10px] transition-colors',
                        overrides?.maxOutputTokens === preset.value
                          ? 'border-primary/40 bg-primary/10 text-primary'
                          : 'border-border/60 bg-background/60 text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                      )}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            {tokenError && (
              <p className="text-[11px] text-destructive">{tokenError}</p>
            )}
          </div>

          {/* 3. 输入 / 输出模态 */}
          <div className="rounded-lg border border-border/70 bg-muted/15 p-3 space-y-2.5">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-foreground">输入模态</span>
                {inputModalitiesOverridden ? (
                  <button
                    type="button"
                    onClick={() => commitPatch({ inputModalities: undefined, imageInput: undefined })}
                    className="text-[11px] text-primary hover:underline"
                  >
                    恢复自动
                  </button>
                ) : (
                  <span className="text-[11px] text-muted-foreground">自动识别</span>
                )}
              </div>
              <div className="grid grid-cols-4 gap-1.5">
                {MODALITY_OPTIONS.map((option) => {
                  const Icon = option.icon
                  const active = effectiveInputModalities.includes(option.value)
                  return (
                    <button
                      key={`in-${option.value}`}
                      type="button"
                      onClick={() => toggleModality('input', option.value)}
                      className={cn(
                        'flex items-center justify-center gap-1.5 rounded-md border px-2 py-1.5 text-xs transition-colors',
                        active
                          ? 'border-primary/40 bg-primary/10 font-medium text-primary'
                          : 'border-border/60 bg-background/60 text-muted-foreground hover:bg-muted/50 hover:text-foreground',
                      )}
                    >
                      <Icon size={12} />
                      <span>{option.label}</span>
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="border-t border-border/50 pt-2.5 space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-foreground">输出模态</span>
                {outputModalitiesOverridden ? (
                  <button
                    type="button"
                    onClick={() => commitPatch({ outputModalities: undefined })}
                    className="text-[11px] text-primary hover:underline"
                  >
                    恢复自动
                  </button>
                ) : (
                  <span className="text-[11px] text-muted-foreground">自动识别</span>
                )}
              </div>
              <div className="grid grid-cols-4 gap-1.5">
                {MODALITY_OPTIONS.map((option) => {
                  const Icon = option.icon
                  const active = effectiveOutputModalities.includes(option.value)
                  return (
                    <button
                      key={`out-${option.value}`}
                      type="button"
                      onClick={() => toggleModality('output', option.value)}
                      className={cn(
                        'flex items-center justify-center gap-1.5 rounded-md border px-2 py-1.5 text-xs transition-colors',
                        active
                          ? 'border-primary/40 bg-primary/10 font-medium text-primary'
                          : 'border-border/60 bg-background/60 text-muted-foreground hover:bg-muted/50 hover:text-foreground',
                      )}
                    >
                      <Icon size={12} />
                      <span>{option.label}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          </div>

          {/* 4. 推理（思考）能力 */}
          <div className="rounded-lg border border-border/70 bg-muted/15 overflow-hidden">
            <SettingsSegmentedControl
              label="推理（思考）能力"
              description={reasoningAutoDescription}
              value={reasoningMode}
              onValueChange={(value) => {
                const mode = value as TriStateMode
                setReasoningMode(mode)
                commitPatch({ reasoning: mode === 'auto' ? undefined : mode === 'on' })
              }}
              options={REASONING_STATE_OPTIONS}
            />
          </div>
        </div>

        <DialogFooter className="flex-row items-center justify-between sm:justify-between pt-1">
          <Button
            variant="ghost"
            size="sm"
            type="button"
            onClick={handleRestoreAuto}
            disabled={!hasOverrides}
            className="gap-1.5 text-muted-foreground"
          >
            <RotateCcw size={13} />
            <span>恢复自动检测</span>
          </Button>
          <Button size="sm" type="button" onClick={onClose}>
            <span>完成</span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
