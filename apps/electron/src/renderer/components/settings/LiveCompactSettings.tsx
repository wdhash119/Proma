/**
 * LiveCompactSettings - Live Compact 设置页（v0.23.0 统一三层架构收敛版）
 *
 * 精简为 4 块高可读卡片：
 * 1. 总开关：全局主闸 `liveCompact.enabled` + 显示压缩事件与召回工具行 `liveCompact.showEvents`；
 * 2. 压缩模式（三选一卡片）：`fusion`（三层融合，推荐）/ `pure_penro`（原生 Penro Loop）/ `local_only`（仅本地裁剪）；
 * 3. 策略与安全护栏：`penroPreset` / `appendOnlyGuard` / `foldConservatism` / `activeWorkHysteresis`（paper-v1 只读固定 2）；
 * 4. 架构来源说明：紧凑只读说明卡片。
 */

import * as React from 'react'
import {
  Check,
  ExternalLink,
  Layers,
  Package,
  RotateCcw,
  ShieldCheck,
  Sliders,
} from 'lucide-react'
import { toast } from 'sonner'
import { useSetAtom } from 'jotai'
import type {
  LiveCompactAppendOnlyGuard,
  LiveCompactMode,
  LiveCompactPenroPreset,
  LiveCompactSettings as LiveCompactSettingsValue,
} from '@/types/settings'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
import {
  SettingsCard,
  SettingsHelpTip,
  SettingsRow,
  SettingsSection,
} from './primitives'
import { liveCompactGlobalEnabledAtom, liveCompactShowEventsAtom } from '@/atoms/agent-atoms'

const DEFAULT_SETTINGS: LiveCompactSettingsValue = {
  enabled: false,
  mode: 'fusion',
  penroPreset: 'latest',
  foldConservatism: 'auto',
  activeWorkHysteresis: 2,
  appendOnlyGuard: 'auto',
  showEvents: true,
}

const LIVE_COMPACT_SOURCE_URL = 'https://github.com/MerkyorLynn/pi-live-compact'

const HEADER_HELP =
  '对话变长时自动对旧工具输出与已完成阶段做分层压缩，全程可经 spine_recall 回读原文（含原生大压缩前的 official:<id> 备份）。'

const MASTER_HELP =
  '主开关，缺省关闭。关闭会立即停止所有会话的动态压缩；开启后每个会话默认启用，可在会话工具栏胶囊中单独禁用或暂停（Freeze）。'

const SHOW_EVENTS_HELP =
  '缺省开启。控制会话流里是否显示压缩切割通知与 spine_recall 工具行（含历史记录）。只影响显示，不影响压缩行为，切换即时生效。'

interface ModeCardOption {
  value: LiveCompactMode
  title: string
  badge?: string
  description: string
  layers: string
}

const MODE_OPTIONS: readonly ModeCardOption[] = [
  {
    value: 'fusion',
    title: '三层融合',
    badge: '推荐',
    description: '兼顾长会话水位控制与 KV 缓存命中率，适合绝大多数工程任务。',
    layers: 'L1 入站归档 + L2 自适应裁剪 + L3 阶段折叠',
  },
  {
    value: 'pure_penro',
    title: '原生 Penro Loop',
    description: '仅使用入站归档与模型阶段折叠，关闭 L2 局部裁剪，尽量保持原对话结构。',
    layers: 'L1 入站归档 + L3 阶段折叠',
  },
  {
    value: 'local_only',
    title: '仅本地裁剪',
    description: '全程纯本地规则完成，不触发模型阶段折叠请求，零额外模型调用开销。',
    layers: 'L1 入站归档 + L2 自适应裁剪',
  },
]

const PRESET_OPTIONS: ReadonlyArray<{ value: LiveCompactPenroPreset; label: string }> = [
  { value: 'latest', label: 'latest（自动调节）' },
  { value: 'paper-v1', label: 'paper-v1（论文基准）' },
  { value: 'experimental', label: 'experimental（实验特性）' },
]

const GUARD_OPTIONS: ReadonlyArray<{ value: LiveCompactAppendOnlyGuard; label: string }> = [
  { value: 'auto', label: 'auto（自动保护）' },
  { value: 'on', label: 'on（强制保护）' },
  { value: 'off', label: 'off（关闭保护）' },
]

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function normalizeMode(mode: unknown): LiveCompactMode {
  if (mode === 'pure_penro' || mode === 'local_only' || mode === 'fusion') return mode
  return 'fusion'
}

function normalizePreset(preset: unknown): LiveCompactPenroPreset {
  if (preset === 'paper-v1' || preset === 'experimental' || preset === 'latest') return preset
  return 'latest'
}

function normalizeGuard(guard: unknown): LiveCompactAppendOnlyGuard {
  if (guard === 'on' || guard === 'off' || guard === 'auto') return guard
  return 'auto'
}

export function LiveCompactSettings(): React.ReactElement {
  const [settings, setSettings] = React.useState<LiveCompactSettingsValue>(DEFAULT_SETTINGS)
  const [loading, setLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [savingField, setSavingField] = React.useState<string | null>(null)
  const [conservatismCustomDraft, setConservatismCustomDraft] = React.useState('1.5')
  const [hysteresisDraft, setHysteresisDraft] = React.useState('2')

  const setGlobalEnabledAtom = useSetAtom(liveCompactGlobalEnabledAtom)
  const setShowEventsAtom = useSetAtom(liveCompactShowEventsAtom)

  const applySettings = React.useCallback((next: LiveCompactSettingsValue): void => {
    setSettings(next)
    setGlobalEnabledAtom(next.enabled === true)
    setShowEventsAtom(next.showEvents !== false)
    if (typeof next.foldConservatism === 'number' && Number.isFinite(next.foldConservatism) && next.foldConservatism > 0) {
      setConservatismCustomDraft(String(next.foldConservatism))
    }
    const nextHysteresis = typeof next.activeWorkHysteresis === 'number' && Number.isFinite(next.activeWorkHysteresis) && next.activeWorkHysteresis > 0
      ? next.activeWorkHysteresis
      : 2
    setHysteresisDraft(String(nextHysteresis))
  }, [setGlobalEnabledAtom, setShowEventsAtom])

  React.useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const appSettings = await window.electronAPI.getSettings()
        if (cancelled) return
        applySettings(appSettings.liveCompact ?? DEFAULT_SETTINGS)
      } catch (error) {
        console.error('[Live Compact 设置] 加载失败:', error)
        if (!cancelled) setLoadError(describeError(error))
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [applySettings])

  const commitPatch = async (
    field: string,
    patch: Partial<LiveCompactSettingsValue>,
    successMessage?: string,
  ): Promise<void> => {
    const previous = settings
    setSettings((prev) => ({ ...prev, ...patch }))
    setSavingField(field)
    try {
      const result = await window.electronAPI.updateSettings({ liveCompact: patch })
      if (result.liveCompact) {
        applySettings(result.liveCompact)
      } else {
        if (patch.enabled !== undefined) setGlobalEnabledAtom(patch.enabled === true)
        if (patch.showEvents !== undefined) setShowEventsAtom(patch.showEvents !== false)
      }
      if (successMessage) toast.success(successMessage)
    } catch (error) {
      console.error(`[Live Compact 设置] 保存 ${field} 失败:`, error)
      setSettings(previous)
      toast.error('保存 Live Compact 设置失败', { description: describeError(error) })
    } finally {
      setSavingField(null)
    }
  }

  const effectiveMode = normalizeMode(settings.mode)
  const effectivePreset = normalizePreset(settings.penroPreset)
  const effectiveGuard = normalizeGuard(settings.appendOnlyGuard)
  const showEvents = settings.showEvents !== false
  const isPaperV1 = effectivePreset === 'paper-v1'
  const conservatismSelectValue = settings.foldConservatism === 'light'
    ? 'light'
    : typeof settings.foldConservatism === 'number'
      ? 'custom'
      : 'auto'

  const handleConservatismModeChange = (value: string): void => {
    if (value === 'auto' || value === 'light') {
      void commitPatch('foldConservatism', { foldConservatism: value })
      return
    }
    const parsed = Number(conservatismCustomDraft)
    const nextValue = Number.isFinite(parsed) && parsed > 0 ? parsed : 1.5
    setConservatismCustomDraft(String(nextValue))
    void commitPatch('foldConservatism', { foldConservatism: nextValue })
  }

  const commitCustomConservatism = (): void => {
    const parsed = Number(conservatismCustomDraft.trim())
    if (!Number.isFinite(parsed) || parsed <= 0) {
      toast.error('折叠保守度必须是大于 0 的数字')
      return
    }
    void commitPatch('foldConservatism', { foldConservatism: parsed }, '已更新折叠保守度')
  }

  const commitHysteresis = (): void => {
    if (isPaperV1) return
    const parsed = Number(hysteresisDraft.trim())
    if (!Number.isFinite(parsed) || parsed <= 0) {
      toast.error('活跃工作迟滞倍率必须是大于 0 的数字')
      return
    }
    void commitPatch('activeWorkHysteresis', { activeWorkHysteresis: parsed }, '已更新活跃工作迟滞倍率')
  }

  const openSource = (): void => {
    void window.electronAPI.openExternal(LIVE_COMPACT_SOURCE_URL).catch((error: unknown) => {
      console.error('[Live Compact 设置] 打开来源链接失败:', error)
      toast.error('打开来源链接失败', { description: describeError(error) })
    })
  }

  const busy = loading || savingField !== null

  return (
    <div className="w-full space-y-8">
      <div className="flex items-center gap-2">
        <h2 className="text-xl font-semibold tracking-tight">Live Compact</h2>
        <SettingsHelpTip content={HEADER_HELP} label="Live Compact 工作原理" />
      </div>

      {/* 卡片 1：总开关 */}
      <SettingsSection title="总开关">
        <SettingsCard>
          <SettingsRow
            label="启用 Live Compact"
            icon={<Layers className="size-4 text-muted-foreground" />}
            description="全局主闸（缺省关闭）。开启后每个会话默认生效，可在会话工具栏胶囊中单独禁用或暂停（Freeze）。"
          >
            <div className="flex items-center gap-2">
              <SettingsHelpTip content={MASTER_HELP} label="全局主闸说明" />
              <Switch
                checked={settings.enabled}
                disabled={busy}
                aria-label="启用 Live Compact"
                onCheckedChange={(checked) => void commitPatch('enabled', { enabled: checked })}
              />
            </div>
          </SettingsRow>
          <SettingsRow
            label="显示压缩事件与召回工具行"
            description="控制会话流中是否显示压缩切割通知与 spine_recall 工具行（含历史记录）。只影响显示，不影响压缩行为。"
          >
            <div className="flex items-center gap-2">
              <SettingsHelpTip content={SHOW_EVENTS_HELP} label="显示压缩事件说明" />
              <Switch
                checked={showEvents}
                disabled={busy || !settings.enabled}
                aria-label="显示压缩事件"
                onCheckedChange={(checked) => void commitPatch('showEvents', { showEvents: checked })}
              />
            </div>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      {/* 卡片 2：压缩模式（三选一卡片） */}
      {settings.enabled && (
        <SettingsSection title="压缩模式">
          <div className="grid gap-3 md:grid-cols-3">
            {MODE_OPTIONS.map((option) => {
              const selected = effectiveMode === option.value
              return (
                <button
                  key={option.value}
                  type="button"
                  disabled={busy}
                  aria-pressed={selected}
                  onClick={() => {
                    if (!selected) void commitPatch('mode', { mode: option.value }, `已切换为「${option.title}」模式`)
                  }}
                  className={cn(
                    'flex flex-col items-start gap-2 rounded-xl border p-4 text-left transition-colors',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
                    'disabled:cursor-not-allowed disabled:opacity-60',
                    selected
                      ? 'border-primary bg-primary/5 shadow-xs'
                      : 'border-border/60 bg-card hover:border-border hover:bg-accent/40',
                  )}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold text-foreground">{option.title}</span>
                      {option.badge && (
                        <span className="rounded-full bg-primary/15 px-2 py-0.5 text-[11px] font-medium text-primary">
                          {option.badge}
                        </span>
                      )}
                    </div>
                    {selected && <Check className="size-4 shrink-0 text-primary" />}
                  </div>
                  <p className="text-xs leading-relaxed text-muted-foreground">{option.description}</p>
                  <span className="mt-auto rounded-md bg-muted/70 px-2 py-1 text-[11px] font-medium text-muted-foreground">
                    {option.layers}
                  </span>
                </button>
              )
            })}
          </div>
        </SettingsSection>
      )}

      {/* 卡片 3：策略与安全护栏 */}
      {settings.enabled && (
        <SettingsSection title="策略与安全护栏">
          <SettingsCard>
            <SettingsRow
              label="Penro 预设"
              icon={<Sliders className="size-4 text-muted-foreground" />}
              description="可在会话胶囊中针对单个会话覆盖预设；paper-v1 会固定 λ=1 与迟滞倍率 2。"
            >
              <Select
                value={effectivePreset}
                disabled={busy}
                onValueChange={(value) => void commitPatch('penroPreset', { penroPreset: normalizePreset(value) })}
              >
                <SelectTrigger className="w-52" aria-label="Penro 预设">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PRESET_OPTIONS.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </SettingsRow>
            <SettingsRow
              label="追加式推理前缀保护"
              icon={<ShieldCheck className="size-4 text-muted-foreground" />}
              description="auto 对签名 thinking / 加密 reasoning 或 Responses 新模型暂停历史改写，避免破坏前缀校验。"
            >
              <Select
                value={effectiveGuard}
                disabled={busy}
                onValueChange={(value) => void commitPatch('appendOnlyGuard', { appendOnlyGuard: normalizeGuard(value) })}
              >
                <SelectTrigger className="w-52" aria-label="追加式推理前缀保护">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {GUARD_OPTIONS.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </SettingsRow>
            <SettingsRow
              label="折叠保守度"
              description="auto 按模型自动识别（轻量模型 λ=2）；light 或自定义正数可手动调整触发保守程度。"
            >
              <div className="flex items-center gap-2">
                <Select
                  value={conservatismSelectValue}
                  disabled={busy}
                  onValueChange={handleConservatismModeChange}
                >
                  <SelectTrigger className="w-36" aria-label="折叠保守度">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="auto">auto（自动）</SelectItem>
                    <SelectItem value="light">light（保守）</SelectItem>
                    <SelectItem value="custom">自定义正数</SelectItem>
                  </SelectContent>
                </Select>
                {conservatismSelectValue === 'custom' && (
                  <>
                    <Input
                      aria-label="自定义折叠保守度"
                      inputMode="decimal"
                      className="h-9 w-24 text-right tabular-nums"
                      value={conservatismCustomDraft}
                      disabled={busy}
                      onChange={(event) => setConservatismCustomDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') commitCustomConservatism()
                      }}
                    />
                    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={commitCustomConservatism}>
                      应用
                    </Button>
                  </>
                )}
              </div>
            </SettingsRow>
            <SettingsRow
              label="活跃工作迟滞倍率"
              description={
                isPaperV1
                  ? 'paper-v1 论文基准下固定为 2（只读）。'
                  : '控制活跃工作池的 Ski-Rental 迟滞门槛；默认 2，仅接受正有限数。'
              }
            >
              <div className="flex items-center gap-2">
                <Input
                  aria-label="活跃工作迟滞倍率"
                  inputMode="decimal"
                  className="h-9 w-24 text-right tabular-nums"
                  value={isPaperV1 ? '2' : hysteresisDraft}
                  readOnly={isPaperV1}
                  disabled={busy || isPaperV1}
                  onChange={(event) => setHysteresisDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') commitHysteresis()
                  }}
                />
                {!isPaperV1 && (
                  <Button type="button" size="sm" variant="outline" disabled={busy} onClick={commitHysteresis}>
                    应用
                  </Button>
                )}
              </div>
            </SettingsRow>
          </SettingsCard>
        </SettingsSection>
      )}

      {/* 卡片 4：架构来源说明 */}
      <SettingsSection title="架构来源说明">
        <SettingsCard>
          <SettingsRow
            label="单核三层架构（v0.23.0）"
            icon={<Package className="size-4 text-muted-foreground" />}
            description="已收敛为单一 PolicyController + 自适应窗口边界，不再依赖旧四条线阈值或 SPINE_* 环境变量注入；算法随 App 发版，运行时零联网同步。"
          >
            <span className="text-xs text-muted-foreground">随 App 发版</span>
          </SettingsRow>
          <SettingsRow
            label="上游出处"
            icon={<ExternalLink className="size-4 text-muted-foreground" />}
            description="衍生自 Penro Loop v1.2.0（Apache-2.0）与 MerkyorLynn 的 Live Compact（MIT），结构化回读视图与原生大压缩前 official:<id> 备份均为本地无损实现。"
          >
            <Button type="button" variant="outline" size="sm" onClick={openSource}>
              <ExternalLink />
              在 GitHub 查看
            </Button>
          </SettingsRow>
          <SettingsRow
            label="升级策略"
            icon={<RotateCcw className="size-4 text-muted-foreground" />}
            description="策略核与扩展胶层同包发版升级，避免算法与宿主版本错配。"
          >
            <span className="text-xs text-muted-foreground">随 App 更新</span>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      {loadError && (
        <p className="text-xs text-muted-foreground">读取 Live Compact 设置失败：{loadError}</p>
      )}
    </div>
  )
}
