/**
 * LiveCompactSettings - Live Compact 设置页
 *
 * 三段式布局（顺序即页面顺序）：
 * 1. 开关行：没有卡片外壳，纯 flex 行——「总开关」`liveCompact.enabled`
 *    （关闭即硬停所有会话；开启后会话默认启用，可在会话工具栏单独关）与
 *    「结束轮保护」`liveCompact.protectCurrentTurn`（缺省开，关闭回到上游行为）与
 *    「显示压缩事件」`liveCompact.showEvents`（缺省开，纯渲染层开关，关闭隐藏切割通知与原文召回行）。
 *    主开关关闭时保护开关与显示压缩事件开关都无意义，整格不渲染
 *    （showEvents 取值仍保留在 settings 里，重新开启后原样恢复）。
 * 2. 阈值设置（主开关关闭时整节不渲染）：卡顶是两个无标签分段控件——
 *    「原算法（上游默认）/ 自定义」与「比例 / 绝对值」（原算法生效时后者不渲染）。
 *    自定义生效时单一 `md:grid-cols-2` 网格逐行成对渲染：左 cell 是上游 Origin 只读值，
 *    右 cell 可编辑四条线，比例与绝对值两组输入并排，非生效一侧灰显显示按「参考上下文长度」
 *    实时换算的预览；保存是显式按钮（Enter 同效）。原算法生效时改单列全宽只读行。
 * 3. 算法来源：维护方式与上游出处；算法随 App 发版，运行时不再联网检查或下载。
 *
 * 说明文字一律收进问号 tooltip（`SettingsHelpTip`），页面本身只留标题与控件。
 * 状态管理刻意保持页面内瞬态（与 ComputerUseSettings 一致）：四条线草稿不进全局 atom，
 * 离开设置页后重新挂载再拉一次即可，避免过期状态在其它视图里被误读。
 * 草稿一律留在本组件的 `useState` 里：阈值设置整节按主开关条件渲染会卸载子树，
 * 但草稿不在子树内，重新开启后仍是上次的取值来源、档位与尚未保存的输入。
 * 唯一的例外是主闸：会话工具栏按钮读 `liveCompactGlobalEnabledAtom`，保存成功后必须同步。
 */

import * as React from 'react'
import {
  Check,
  ExternalLink,
  Loader2,
  Package,
  RotateCcw,
} from 'lucide-react'
import { toast } from 'sonner'
import { useSetAtom } from 'jotai'
import type {
  LiveCompactLineMode,
  LiveCompactSettings as LiveCompactSettingsValue,
  LiveCompactStrategy,
} from '@/types/settings'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
import {
  SettingsCard,
  SettingsHelpTip,
  SettingsRow,
  SettingsSection,
  SettingsSegmentedControl,
} from './primitives'
import {
  absoluteToDraft,
  calculateConversionPreview,
  formatTokenCount,
  LIVE_COMPACT_LINE_KEYS,
  LIVE_COMPACT_LINE_LABELS,
  LIVE_COMPACT_ORIGIN_LINE_ROWS,
  parsePreviewWindow,
  PREVIEW_WINDOW_DEFAULT,
  RENDERER_DEFAULT_LINE_ABSOLUTE,
  RENDERER_DEFAULT_LINE_RATIOS,
  ratiosToDraft,
  validateLineDraft,
  type LiveCompactConversionPreview,
  type LiveCompactEffectiveGroup,
  type LiveCompactLineDraft,
  type LiveCompactLineKey,
  type LiveCompactOriginRow,
} from './live-compact-line-model'
import { liveCompactGlobalEnabledAtom, liveCompactShowEventsAtom } from '@/atoms/agent-atoms'

/** 主闸缺省关闭：未启用时运行链路零变化。 */
const DEFAULT_SETTINGS: LiveCompactSettingsValue = { enabled: false }

/** 取值来源：原算法（上游 Origin 只读）或自定义。 */
const SOURCE_OPTIONS = [
  { value: 'origin', label: '原算法（上游默认）' },
  { value: 'custom', label: '自定义' },
]

/** 自定义列的取值方式。 */
const CUSTOM_MODE_OPTIONS = [
  { value: 'ratio', label: '比例' },
  { value: 'absolute', label: '绝对值' },
]

/** 页头问号：工作原理浓缩成一句。 */
const HEADER_HELP =
  '对话变长时把已完成的段落就地压成可回溯的卡片：全程本地完成，不调用模型、不额外消耗 token，被切掉的原文可用 spine_recall 按卡片引用取回。'

/** 全局主闸问号。 */
const MASTER_HELP =
  '主开关，缺省关闭。关闭会立即停止所有会话的上下文改写（包括曾单独开启的会话）；开启后会话默认启用，可在会话工具栏单独关闭。'

/** 结束轮保护问号。 */
const PROTECT_HELP =
  '缺省开启。刚结束的这一轮（末条消息与工具结果）与投影尾部永不被切；关闭则回到上游行为：当前轮也可能被切成卡片，历史上曾在长输出收尾处静默截断任务。保存后下一条消息生效。'

/** 显示压缩事件问号：纯渲染层开关，同时管切割通知与原文召回行。 */
const SHOW_EVENTS_HELP =
  '缺省开启。开启时每次压缩切割在会话流里显示一条通知（切了几段、省多少 token），原文召回（spine_recall）工具行也正常显示；关闭则两者都隐藏（含历史记录）。只影响显示，不影响压缩行为本身，切换即时生效。'

/** 压缩模式问号：L1 大结果瘦身与 Spine 段落卡片的取舍。 */
const STRATEGY_HELP =
  '大结果瘦身只压缩旧工具输出、保留完整对话推理与高缓存命中率；Spine 卡片兼容上游按段落抽取卡片（原算法模式自动使用 Spine 卡片）。'

/** 原算法问号：选段旋钮 + 求值时机。 */
const ORIGIN_COLUMN_HELP =
  '上游 dsh-live-compact 的原值：绝对 token 数，不随模型窗口变化。选段旋钮（单段最小 1000 / 单段最大 32000 / 指针化 32000 / 保留轮数 3 / 冷却窗 0ms）在上游模块加载期求值成常量，运行期再改无效，所以这一列只读。'

/** 参考上下文长度问号：灰框预览的语义边界。 */
const PREVIEW_WINDOW_HELP =
  '只用于灰框的换算预览：灰框显示按这个长度换算出的另一列数值，不是保存值，也不影响实际生效阈值。缺省 200000（200K 窗口）。'

/** 上游出处：设置页只做只读展示，不提供运行时下载。 */
const LIVE_COMPACT_SOURCE_URL = 'https://github.com/MerkyorLynn/pi-live-compact'

/** 四条线的语义（比例谈窗口占比，绝对值谈固定 token）。 */
const LINE_HELP: Readonly<Record<LiveCompactLineKey, { ratio: string; absolute: string }>> = {
  trigger: {
    ratio: '上下文占用低于这条线时整个 turn 直接返回，不选段也不切。缺省 50%。',
    absolute: '上下文占用低于这条线时整个 turn 直接返回。填绝对 token 数，不随窗口变化。',
  },
  keepRound: {
    ratio: '收尾压到的停止水位。最新三个已结束工具轮由「保留轮数」恒定保留，不受这条线限制；不能高于起切线；缺省 35%。',
    absolute: '收尾停止水位（token）。最新三个工具轮按「保留轮数」恒定保留，不受这条线限制；上游 Origin 就是 32000 > 起切线 20000，所以绝对值模式不要求它更低。',
  },
  urgent: {
    ratio: '本地与云端占用达到这条线即强制收尾。缺省 75%，先于官方自动压缩动作；关闭 Live Compact 时官方压缩在 80% 窗口，开启后改为按停手线接手。',
    absolute: '本地与云端占用达到这条线即强制收尾（绝对 token 数）。',
  },
  bigGate: {
    ratio: '总量到这条线即完全让位给官方自动压缩，不再切。缺省 90%：这条线同时就是官方自动压缩的接管线，停手在哪儿，官方就从哪儿接手。',
    absolute: '总量到这条线即完全让位给官方自动压缩（绝对 token 数）。开启 Live Compact 时它也是官方自动压缩的接管线，官方线随它移动。',
  },
}

/** 把异常转换为可读文案。 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Origin 行的 tooltip：这个值的作用 + 能不能改。 */
function describeOriginRow(row: LiveCompactOriginRow): string {
  const configurability = row.configurability === 'env' && row.envKey
    ? `可用环境变量 ${row.envKey} 覆盖`
    : '上游硬编码，不可配'
  return `${row.note}；${configurability}。`
}

/** 只读值框：与输入框同高（h-8），保证同一行左右两列基线对齐。 */
function ReadonlyValue({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <span className="inline-flex h-8 w-32 shrink-0 items-center justify-end rounded-md border border-border/60 bg-muted/40 px-2 text-sm tabular-nums text-muted-foreground">
      {children}
    </span>
  )
}

/**
 * 阈值网格的一行：线名 + 上游 Origin 只读行。
 *
 * 两份常量（LIVE_COMPACT_LINE_KEYS 与 LIVE_COMPACT_ORIGIN_LINE_ROWS）在模型里同序同键；
 * 万一上游行缺失就跳过该行，不渲染空值行（漂移由 live-compact-line-model.test.ts 兜住）。
 */
interface ThresholdLine {
  key: LiveCompactLineKey
  label: string
  origin: LiveCompactOriginRow
}

const THRESHOLD_LINES: readonly ThresholdLine[] = LIVE_COMPACT_LINE_KEYS.flatMap((key) => {
  const origin = LIVE_COMPACT_ORIGIN_LINE_ROWS.find((row) => row.key === key)
  return origin === undefined ? [] : [{ key, label: LIVE_COMPACT_LINE_LABELS[key], origin }]
})

/** 开关行的一格：标签 + 问号 + 开关，无卡片外壳（水平内边距由页面内容容器提供）。 */
function ToggleInline({
  label,
  help,
  helpLabel,
  checked,
  disabled,
  onCheckedChange,
}: {
  label: string
  help: string
  helpLabel: string
  checked: boolean
  disabled: boolean
  onCheckedChange: (checked: boolean) => void
}): React.ReactElement {
  return (
    <div className="flex items-center gap-2">
      <span className="text-sm font-medium text-foreground">{label}</span>
      <SettingsHelpTip content={help} label={helpLabel} />
      <Switch checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} />
    </div>
  )
}

export function LiveCompactSettings(): React.ReactElement {
  const [settings, setSettings] = React.useState<LiveCompactSettingsValue>(DEFAULT_SETTINGS)
  const [saving, setSaving] = React.useState(false)
  const [protectSaving, setProtectSaving] = React.useState(false)
  const [midTurnSaving, setMidTurnSaving] = React.useState(false)
  const [ingressSaving, setIngressSaving] = React.useState(false)
  const [stageFoldSaving, setStageFoldSaving] = React.useState(false)
  const [showEventsSaving, setShowEventsSaving] = React.useState(false)
  const [strategySaving, setStrategySaving] = React.useState(false)
  /** 四条线与取值来源用显式保存按钮：数值型设置不做即时保存，避免半截输入被写盘。 */
  const [lineSaving, setLineSaving] = React.useState(false)
  /** 取值来源：origin = 上游原算法（只读），custom = 用户自定义四条线。 */
  const [source, setSource] = React.useState<'origin' | 'custom'>('custom')
  /** 自定义列内的比例 / 绝对值。与 source 分开存：origin 时仍记住上次选的那一档。 */
  const [customMode, setCustomMode] = React.useState<'ratio' | 'absolute'>('ratio')
  /** 比例草稿是百分数串（'50' = 50% 窗口），存储域仍是 fraction。 */
  const [ratioDraft, setRatioDraft] = React.useState<LiveCompactLineDraft>(
    () => ratiosToDraft(RENDERER_DEFAULT_LINE_RATIOS),
  )
  const [absoluteDraft, setAbsoluteDraft] = React.useState<LiveCompactLineDraft>(
    () => absoluteToDraft(RENDERER_DEFAULT_LINE_ABSOLUTE),
  )
  const [previewWindowDraft, setPreviewWindowDraft] = React.useState(
    () => String(PREVIEW_WINDOW_DEFAULT),
  )
  // 会话工具栏按钮读的是这个 atom；设置页保存成功后同步写入，
  // 否则已经挂载的 AgentView 会一直拿启动时的旧值。
  const setGlobalEnabledAtom = useSetAtom(liveCompactGlobalEnabledAtom)
  const setShowEventsAtom = useSetAtom(liveCompactShowEventsAtom)

  const [loading, setLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState<string | null>(null)

  /**
   * 用主进程返回的设置整页刷新（首次加载与保存四条线成功后共用）。
   *
   * 只在这里重置四条线草稿：主闸/保护开关的保存走 `patchSettings`，
   * 不能让它们把用户还没保存的四条线输入顺手清掉。
   */
  const applySettings = React.useCallback((next: LiveCompactSettingsValue): void => {
    setSettings(next)
    setGlobalEnabledAtom(next.enabled === true)
    setShowEventsAtom(next.showEvents !== false)
    const mode: LiveCompactLineMode = next.lineMode ?? 'ratio'
    setSource(mode === 'origin' ? 'origin' : 'custom')
    // origin 不携带自定义档位：保留用户上次选的 ratio/absolute，切回自定义才有落点。
    if (mode === 'ratio' || mode === 'absolute') setCustomMode(mode)
    setRatioDraft(ratiosToDraft(next.ratios ?? RENDERER_DEFAULT_LINE_RATIOS))
    setAbsoluteDraft(absoluteToDraft(next.absolute ?? RENDERER_DEFAULT_LINE_ABSOLUTE))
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

  /** 只改已落盘字段，不动四条线草稿。 */
  const patchSettings = (patch: Partial<LiveCompactSettingsValue>): void => {
    setSettings((prev) => ({ ...prev, ...patch }))
  }

  /** 主闸落盘：乐观更新，失败回滚并提示。 */
  const updateEnabled = async (enabled: boolean): Promise<void> => {
    const previous = settings
    patchSettings({ enabled })
    setSaving(true)
    try {
      await window.electronAPI.updateSettings({ liveCompact: { enabled } })
      // 落盘成功后再同步 atom：失败路径要保留工具栏原状态。
      setGlobalEnabledAtom(enabled)
    } catch (error) {
      console.error('[Live Compact 设置] 保存主闸失败:', error)
      setSettings(previous)
      toast.error('保存 Live Compact 开关失败', { description: describeError(error) })
    } finally {
      setSaving(false)
    }
  }

  /** 轮中小切开关：同样乐观更新 + 失败回滚；保存后下一条消息生效。 */
  const updateMidTurn = async (midTurn: boolean): Promise<void> => {
    const previous = settings
    patchSettings({ midTurn })
    setMidTurnSaving(true)
    try {
      const result = await window.electronAPI.updateSettings({
        liveCompact: { midTurn },
      })
      patchSettings({ midTurn: result.liveCompact?.midTurn ?? midTurn })
      toast.success(
        midTurn ? '已开启轮中小切' : '已关闭轮中小切',
        { description: '下一条消息生效，当前进行中的那一轮不受影响。' },
      )
    } catch (error) {
      console.error('[Live Compact 设置] 保存轮中小切失败:', error)
      setSettings(previous)
      toast.error('保存轮中小切开关失败', { description: describeError(error) })
    } finally {
      setMidTurnSaving(false)
    }
  }

  /** 阶段折叠开关（P2 实验，缺省关）：乐观更新 + 失败回滚。 */
  const updateStageFold = async (stageFold: boolean): Promise<void> => {
    const previous = settings
    patchSettings({ stageFold })
    setStageFoldSaving(true)
    try {
      const result = await window.electronAPI.updateSettings({
        liveCompact: { stageFold },
      })
      patchSettings({ stageFold: result.liveCompact?.stageFold ?? stageFold })
      toast.success(
        stageFold ? '已开启阶段折叠（实验）' : '已关闭阶段折叠',
        { description: '下一条消息生效；Origin 档位下仍会强制关闭。' },
      )
    } catch (error) {
      console.error('[Live Compact 设置] 保存阶段折叠失败:', error)
      setSettings(previous)
      toast.error('保存阶段折叠开关失败', { description: describeError(error) })
    } finally {
      setStageFoldSaving(false)
    }
  }

  /** 入站大结果预归档开关（L0 层灰度，缺省关）：乐观更新 + 失败回滚。 */
  const updateIngressOffload = async (ingressOffload: boolean): Promise<void> => {
    const previous = settings
    patchSettings({ ingressOffload })
    setIngressSaving(true)
    try {
      const result = await window.electronAPI.updateSettings({
        liveCompact: { ingressOffload },
      })
      patchSettings({ ingressOffload: result.liveCompact?.ingressOffload ?? ingressOffload })
      toast.success(
        ingressOffload ? '已开启入站大结果预归档' : '已关闭入站大结果预归档',
        { description: '下一条消息生效；Origin 档位下仍会强制关闭。' },
      )
    } catch (error) {
      console.error('[Live Compact 设置] 保存入站大结果预归档失败:', error)
      setSettings(previous)
      toast.error('保存入站大结果预归档开关失败', { description: describeError(error) })
    } finally {
      setIngressSaving(false)
    }
  }

  /** 结束轮保护开关：同样乐观更新 + 失败回滚；保存后下一条消息生效。 */
  const updateProtectCurrentTurn = async (protectCurrentTurn: boolean): Promise<void> => {
    const previous = settings
    patchSettings({ protectCurrentTurn })
    setProtectSaving(true)
    try {
      // 只发这一个字段：主进程把补丁合到磁盘现值上，页面加载时的旧主闸值不会回写。
      const result = await window.electronAPI.updateSettings({
        liveCompact: { protectCurrentTurn },
      })
      // 主进程归一化后的值才是真值（例如未来收紧语义时），以返回值为准。
      patchSettings({ protectCurrentTurn: result.liveCompact?.protectCurrentTurn ?? protectCurrentTurn })
      toast.success(
        protectCurrentTurn ? '已开启结束轮保护' : '已关闭结束轮保护',
        { description: '下一条消息生效，当前进行中的那一轮不受影响。' },
      )
    } catch (error) {
      console.error('[Live Compact 设置] 保存结束轮保护失败:', error)
      setSettings(previous)
      toast.error('保存结束轮保护开关失败', { description: describeError(error) })
    } finally {
      setProtectSaving(false)
    }
  }

  const updateShowEvents = async (showEvents: boolean): Promise<void> => {
    const previous = settings
    patchSettings({ showEvents })
    setShowEventsSaving(true)
    try {
      // 只发这一个字段：纯渲染层开关，主进程合到磁盘现值上，不回写其它字段。
      const result = await window.electronAPI.updateSettings({
        liveCompact: { showEvents },
      })
      const saved = result.liveCompact?.showEvents ?? showEvents
      patchSettings({ showEvents: saved })
      // 同步渲染层 atom：会话界面立即按新开关显示/隐藏切割通知与原文召回行。
      setShowEventsAtom(saved !== false)
      toast.success(saved !== false ? '已开启压缩事件显示' : '已关闭压缩事件显示')
    } catch (error) {
      console.error('[Live Compact 设置] 保存显示压缩事件失败:', error)
      setSettings(previous)
      toast.error('保存显示压缩事件开关失败', { description: describeError(error) })
    } finally {
      setShowEventsSaving(false)
    }
  }

  /**
   * 取值来源切换：原算法 / 自定义是模式开关（不是数值），立即落盘。
   *
   * 这里只发 `lineMode`，不重发 ratios/absolute：主进程把补丁合到磁盘现值上，
   * 另一窗口刚保存的四条线不会被本页的旧草稿覆盖。切回自定义时沿用上次选的档位。
   */
  const updateLineSource = async (value: string): Promise<void> => {
    const next: 'origin' | 'custom' = value === 'origin' ? 'origin' : 'custom'
    if (next === source || lineSaving) return
    const previous = source
    const nextMode: LiveCompactLineMode = next === 'origin' ? 'origin' : customMode
    setSource(next)
    setLineSaving(true)
    try {
      const result = await window.electronAPI.updateSettings({ liveCompact: { lineMode: nextMode } })
      const savedMode: LiveCompactLineMode = result.liveCompact?.lineMode ?? nextMode
      patchSettings({ lineMode: savedMode })
      setSource(savedMode === 'origin' ? 'origin' : 'custom')
      if (savedMode === 'ratio' || savedMode === 'absolute') setCustomMode(savedMode)
    } catch (error) {
      console.error('[Live Compact 设置] 保存取值来源失败:', error)
      setSource(previous)
      toast.error('保存取值来源失败', { description: describeError(error) })
    } finally {
      setLineSaving(false)
    }
  }

  const currentDraft = customMode === 'ratio' ? ratioDraft : absoluteDraft
  /** 草稿按各自模式写回：非生效列显示的是换算预览，不参与草稿。 */
  const setDraft = (mode: 'ratio' | 'absolute', key: LiveCompactLineKey, value: string): void => {
    if (mode === 'ratio') {
      setRatioDraft((prev) => ({ ...prev, [key]: value }))
      return
    }
    setAbsoluteDraft((prev) => ({ ...prev, [key]: value }))
  }

  // 校验与换算都在渲染期算：输入框是受控的，重算成本只有四条乘除。
  const validation = React.useMemo(
    () => validateLineDraft(customMode, currentDraft),
    [customMode, currentDraft],
  )
  const effectiveGroup = React.useMemo<LiveCompactEffectiveGroup | null>(() => {
    if (!validation.ok) return null
    return validation.mode === 'ratio'
      ? { mode: 'ratio', ratios: validation.ratios }
      : { mode: 'absolute', absolute: validation.absolute }
  }, [validation])
  const previewWindow = React.useMemo(() => parsePreviewWindow(previewWindowDraft), [previewWindowDraft])
  // 非生效列的灰框内容：按「参考上下文长度」把生效组实时换算过去。
  const conversion = React.useMemo<LiveCompactConversionPreview | null>(() => {
    if (effectiveGroup === null || previewWindow.value === null) return null
    return calculateConversionPreview(effectiveGroup, previewWindow.value)
  }, [effectiveGroup, previewWindow.value])

  /** 取某条线的换算预览文案；生效组非法或窗口非法时显示破折号。 */
  const conversionText = (key: LiveCompactLineKey): string => {
    if (conversion === null) return '—'
    return conversion.rows.find((row) => row.key === key)?.text ?? '—'
  }

  /** Enter 保存：与点「保存」等价，只作用于可编辑的那一列。 */
  const handleLineKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter') void saveLines()
  }

  /** 保存四条线：输入框字符串先转 number，`Number.isFinite` 不通过就不发请求。 */
  const saveLines = async (): Promise<void> => {
    if (lineSaving || !validation.ok || source === 'origin') return
    // 校验通过时判别联合只剩当前模式那一组值，这里按模式取用即可（不需要非空断言）。
    const payload = validation.mode === 'ratio'
      ? { lineMode: 'ratio' as const, ratios: validation.ratios }
      : { lineMode: 'absolute' as const, absolute: validation.absolute }
    setLineSaving(true)
    try {
      // 只发四条线：`enabled` 等无关字段省略后由主进程保留磁盘现值，
      // 因此这里不会用页面加载时的旧主闸值覆盖其它窗口刚改过的开关。
      const result = await window.electronAPI.updateSettings({
        liveCompact: payload,
      })
      // 以主进程归一化后的结果回刷页面：界面上剩下的就是真正生效的值。
      applySettings(result.liveCompact ?? settings)
      toast.success('已保存四条线', { description: '下一条消息生效，当前进行中的那一轮不受影响。' })
    } catch (error) {
      console.error('[Live Compact 设置] 保存四条线失败:', error)
      toast.error('保存四条线失败', { description: describeError(error) })
    } finally {
      setLineSaving(false)
    }
  }

  /** 恢复默认值：只把生效组的草稿重置为缺省，不落盘；点保存后才写设置。 */
  const resetLineDrafts = (): void => {
    if (customMode === 'ratio') {
      setRatioDraft(ratiosToDraft(RENDERER_DEFAULT_LINE_RATIOS))
      return
    }
    setAbsoluteDraft(absoluteToDraft(RENDERER_DEFAULT_LINE_ABSOLUTE))
  }

  /** 打开上游仓库：设置页只做只读来源展示，不运行时下载。 */
  const openSource = (): void => {
    void window.electronAPI.openExternal(LIVE_COMPACT_SOURCE_URL).catch((error: unknown) => {
      console.error('[Live Compact 设置] 打开来源链接失败:', error)
      toast.error('打开来源链接失败', { description: describeError(error) })
    })
  }

  /** 缺省保护：只有显式 false 才算关闭（与主进程归一化一致）。 */
  const protectCurrentTurn = settings.protectCurrentTurn !== false
  const showEvents = settings.showEvents !== false
  const midTurn = settings.midTurn !== false
  const ingressOffload = settings.ingressOffload === true
  const stageFold = settings.stageFold === true
  const effectiveStrategy: LiveCompactStrategy = settings.strategy === 'spine_cards' ? 'spine_cards' : 'observation_masking'
  const isCustom = source === 'custom'
  const ratioActive = customMode === 'ratio'

  const updateStrategy = async (strategy: LiveCompactStrategy): Promise<void> => {
    if (strategy === effectiveStrategy || strategySaving) return
    const previous = settings
    patchSettings({ strategy })
    setStrategySaving(true)
    try {
      const result = await window.electronAPI.updateSettings({
        liveCompact: { strategy },
      })
      const saved: LiveCompactStrategy = result.liveCompact?.strategy === 'spine_cards' ? 'spine_cards' : 'observation_masking'
      patchSettings({ strategy: saved })
      toast.success(
        saved === 'observation_masking' ? '已切换为「大结果瘦身」模式' : '已切换为「Spine 段落卡片」模式',
        { description: '下一条消息生效。' },
      )
    } catch (error) {
      console.error('[Live Compact 设置] 保存压缩模式失败:', error)
      setSettings(previous)
      toast.error('保存压缩模式失败', { description: describeError(error) })
    } finally {
      setStrategySaving(false)
    }
  }

  return (
    <div className="w-full space-y-8">
      {/* 页头：标题 + 一个问号，说明全部收进 tooltip */}
      <div className="flex items-center gap-2">
        <h2 className="text-xl font-semibold tracking-tight">Live Compact</h2>
        <SettingsHelpTip content={HEADER_HELP} label="Live Compact 工作原理" />
      </div>

      {/* 开关行：无卡片外壳，与页面内容左对齐；主开关关闭时保护开关无意义，整格不渲染 */}
      <div className="flex flex-wrap items-center gap-x-8 gap-y-3">
        <ToggleInline
          label="总开关"
          help={MASTER_HELP}
          helpLabel="全局主闸说明"
          checked={settings.enabled}
          disabled={saving || loading}
          onCheckedChange={(checked) => void updateEnabled(checked)}
        />
        {settings.enabled && (
          <ToggleInline
            label="结束轮保护"
            help={PROTECT_HELP}
            helpLabel="结束轮保护说明"
            checked={protectCurrentTurn}
            disabled={protectSaving || loading}
            onCheckedChange={(checked) => void updateProtectCurrentTurn(checked)}
          />
        )}
        {settings.enabled && (
          <ToggleInline
            label="显示压缩事件"
            help={SHOW_EVENTS_HELP}
            helpLabel="显示压缩事件说明"
            checked={showEvents}
            disabled={showEventsSaving || loading}
            onCheckedChange={(checked) => void updateShowEvents(checked)}
          />
        )}
      </div>

      {/* 阈值设置：主开关关闭时整节不渲染；草稿状态在父组件里，重新开启后原样恢复 */}
      {settings.enabled && (
        <SettingsSection title="阈值设置">
          <SettingsCard divided={false}>
            {/* 顶行：两个无标签分段控件并排（文案自解释），行尾一个问题号讲原算法语义 */}
            <div className="flex items-center gap-2">
              <SettingsSegmentedControl
                value={source}
                onValueChange={(value) => void updateLineSource(value)}
                options={SOURCE_OPTIONS}
                disabled={loading || lineSaving}
              />
              {isCustom && (
                <SettingsSegmentedControl
                  value={customMode}
                  onValueChange={(value) => setCustomMode(value === 'absolute' ? 'absolute' : 'ratio')}
                  options={CUSTOM_MODE_OPTIONS}
                  disabled={loading}
                />
              )}
              <span className="ml-auto pr-4">
                <SettingsHelpTip content={ORIGIN_COLUMN_HELP} label="原算法取值说明" />
              </span>
            </div>

            {isCustom ? (
              /* 主体（自定义）：单一 grid，四条线逐行成对；窄屏堆叠成单列 */
              <div className="grid border-t border-border/25 md:grid-cols-2">
                {THRESHOLD_LINES.map((line, index) => {
                  const error = validation.errors[line.key]
                  return (
                    <React.Fragment key={line.key}>
                      {/* 左 cell：上游 Origin 只读值，自定义生效时整列 dim 作参照 */}
                      <div
                        className={cn(
                          'flex items-center justify-between gap-3 px-4 py-2 opacity-55 transition-opacity',
                          index > 0 && 'border-t border-border/25',
                        )}
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate text-sm text-foreground">{line.label}</span>
                          <SettingsHelpTip
                            content={describeOriginRow(line.origin)}
                            label={`${line.label}原算法说明`}
                          />
                        </div>
                        <ReadonlyValue>
                          {formatTokenCount(line.origin.value)} {line.origin.unit}
                        </ReadonlyValue>
                      </div>

                      {/* 右 cell：可编辑列，比例 / 绝对值两个输入并排，非生效侧灰框换算预览 */}
                      <div
                        className={cn(
                          'flex flex-col justify-center gap-1 border-t border-border/25 px-4 py-2 md:border-l',
                          index === 0 && 'md:border-t-0',
                        )}
                      >
                        <div className="flex items-center justify-between gap-3">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate text-sm text-foreground">{line.label}</span>
                            <SettingsHelpTip
                              content={LINE_HELP[line.key][customMode]}
                              label={`${line.label}自定义说明`}
                            />
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <Input
                              aria-label={`${line.label}比例（%）`}
                              inputMode="decimal"
                              className="h-8 w-20 px-2 text-right text-sm tabular-nums"
                              value={ratioActive ? ratioDraft[line.key] : conversionText(line.key)}
                              onChange={(event) => setDraft('ratio', line.key, event.target.value)}
                              onKeyDown={handleLineKeyDown}
                              placeholder="50"
                              readOnly={!ratioActive}
                              disabled={loading || !ratioActive}
                              title="比例（%）"
                            />
                            <Input
                              aria-label={`${line.label}绝对值（token）`}
                              inputMode="numeric"
                              className="h-8 w-24 px-2 text-right text-sm tabular-nums"
                              value={ratioActive ? conversionText(line.key) : absoluteDraft[line.key]}
                              onChange={(event) => setDraft('absolute', line.key, event.target.value)}
                              onKeyDown={handleLineKeyDown}
                              placeholder="20000"
                              readOnly={ratioActive}
                              disabled={loading || ratioActive}
                              title="绝对值（token）"
                            />
                          </div>
                        </div>
                        {error && <p className="text-right text-xs text-destructive">{error}</p>}
                      </div>
                    </React.Fragment>
                  )
                })}

                {/* 参考上下文长度：只服务灰框换算预览，不参与保存；左列留空占位保持行结构 */}
                <div aria-hidden="true" className="hidden border-t border-border/25 md:block" />
                <div className="border-t border-border/25 px-4 py-2 md:border-l">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-sm text-foreground">参考上下文长度</span>
                      <SettingsHelpTip content={PREVIEW_WINDOW_HELP} label="参考上下文长度说明" />
                    </div>
                    <Input
                      aria-label="参考上下文长度（token）"
                      inputMode="numeric"
                      className="h-8 w-32 shrink-0 px-2 text-right text-sm tabular-nums"
                      value={previewWindowDraft}
                      onChange={(event) => setPreviewWindowDraft(event.target.value)}
                      placeholder={String(PREVIEW_WINDOW_DEFAULT)}
                      disabled={loading}
                    />
                  </div>
                  {previewWindow.error && (
                    <p className="mt-1 text-right text-xs text-destructive">{previewWindow.error}</p>
                  )}
                </div>

                {/* 底行：文案在按钮左侧，按钮靠右 */}
                <div aria-hidden="true" className="hidden border-t border-border/25 md:block" />
                <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/25 px-4 py-3 md:border-l">
                  <span className="text-xs text-muted-foreground">保存后下一条消息生效</span>
                  <Button
                    type="button"
                    size="sm"
                    disabled={loading || lineSaving || !validation.ok}
                    onClick={() => void saveLines()}
                  >
                    {lineSaving
                      ? <><Loader2 className="animate-spin" />正在保存…</>
                      : <><Check />保存</>}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={loading || lineSaving}
                    onClick={resetLineDrafts}
                  >
                    <RotateCcw />
                    恢复默认值
                  </Button>
                </div>
              </div>
            ) : (
              /* 主体（原算法）：单列全宽只读行，不 dim、不渲染自定义列 */
              <div className="divide-y divide-border/25 border-t border-border/25">
                {THRESHOLD_LINES.map((line) => (
                  <div key={line.key} className="flex items-center justify-between gap-3 px-4 py-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-sm text-foreground">{line.label}</span>
                      <SettingsHelpTip
                        content={describeOriginRow(line.origin)}
                        label={`${line.label}原算法说明`}
                      />
                    </div>
                    <ReadonlyValue>
                      {formatTokenCount(line.origin.value)} {line.origin.unit}
                    </ReadonlyValue>
                  </div>
                ))}
              </div>
            )}
          </SettingsCard>
        </SettingsSection>
      )}

      {/* 压缩模式：主开关开启时展示；origin 阈值档位下自动回落 Spine 段落卡片 */}
      {settings.enabled && (
        <SettingsSection title="压缩模式">
          <SettingsCard>
            <SettingsRow
              label="策略选择"
              description={
                isCustom
                  ? '控制上下文变长时的压缩粒度与缓存保护策略。'
                  : '当前使用「原算法（上游默认）」，运行时自动启用 Spine 段落卡片；切回自定义可启用大结果瘦身。'
              }
            >
              <div className="flex items-center gap-1.5">
                <SettingsHelpTip content={STRATEGY_HELP} label="压缩模式说明" />
                <Button
                  type="button"
                  size="sm"
                  variant={isCustom && effectiveStrategy === 'observation_masking' ? 'default' : 'outline'}
                  disabled={!isCustom || loading || strategySaving}
                  onClick={() => void updateStrategy('observation_masking')}
                >
                  大结果瘦身（推荐）
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={!isCustom || effectiveStrategy === 'spine_cards' ? 'default' : 'outline'}
                  disabled={!isCustom || loading || strategySaving}
                  onClick={() => void updateStrategy('spine_cards')}
                >
                  Spine 段落卡片
                </Button>
              </div>
            </SettingsRow>
            <SettingsRow
              label="轮中小切"
              description="Spine 段落卡片模式下，在完整工具步骤结束后、下一次模型请求前允许受限的单刀小切；受步间隔、重写预算与缓存前缀门约束，轮末仍执行完整维护。大结果瘦身模式沿用既有步骤级瘦身逻辑。"
            >
              <div className="flex items-center gap-2">
                <SettingsHelpTip
                  content="缺省开启，只影响 Spine 段落卡片模式的轮中步骤边界；关闭或环境变量 SPINE_MID_TURN=0 时轮中不再切割。观测状态仍在每次轮中 turn_end 更新。"
                  label="轮中小切说明"
                />
                <Switch
                  checked={midTurn}
                  disabled={loading || midTurnSaving}
                  onCheckedChange={(checked) => void updateMidTurn(checked)}
                  aria-label="轮中小切"
                />
              </div>
            </SettingsRow>
            <SettingsRow
              label="入站大结果预归档"
              description="灰度功能（缺省关）。工具结果首次进入上下文前，按经济核判断收益；大结果先原子存档，再以结构化/诊断预览与分页回读提示入站。"
            >
              <div className="flex items-center gap-2">
                <SettingsHelpTip
                  content="Origin 档位下强制关闭；环境变量 SPINE_INGRESS_OFFLOAD=0 可急停。存档失败或预览未变小时自动 fail-open 原样放行。"
                  label="入站大结果预归档说明"
                />
                <Switch
                  checked={isCustom && ingressOffload}
                  disabled={!isCustom || loading || ingressSaving}
                  onCheckedChange={(checked) => void updateIngressOffload(checked)}
                  aria-label="入站大结果预归档"
                />
              </div>
            </SettingsRow>
            <SettingsRow
              label="阶段折叠（实验）"
              description="缺省关。模型按 Penro 经济学在请求前收到临时折叠提示时，可单独调用 spine_recall(action=fold) 把已完成阶段压成摘要 + 目录；turn_end 才落地，归档失败或范围失效时 fail-closed 拒绝。"
            >
              <div className="flex items-center gap-2">
                <SettingsHelpTip
                  content="Origin 档位下强制关闭；签名 thinking / 加密 reasoning 或 Responses 新模型会触发追加只读保护而暂停折叠。建议先在非关键会话灰度。"
                  label="阶段折叠说明"
                />
                <Switch
                  checked={isCustom && stageFold}
                  disabled={!isCustom || loading || stageFoldSaving}
                  onCheckedChange={(checked) => void updateStageFold(checked)}
                  aria-label="阶段折叠"
                />
              </div>
            </SettingsRow>
          </SettingsCard>
        </SettingsSection>
      )}

      {/* 算法来源：只读展示；运行时不再检查/下载上游算法 */}
      <SettingsSection title="算法来源">
        <SettingsCard>
          <SettingsRow
            label="维护方式"
            icon={<Package className="size-4 text-muted-foreground" />}
            description="算法层随 App 发版，由 Proma 直接维护；不再在运行时联网检查或下载上游代码。"
          >
            <span className="text-xs text-muted-foreground">随 App 发版</span>
          </SettingsRow>
          <SettingsRow
            label="上游出处"
            icon={<ExternalLink className="size-4 text-muted-foreground" />}
            description="算法源自 MerkyorLynn 的 Live Compact 项目（MIT）：dsh-live-compact 与 pi-live-compact。Proma 使用并维护 Pi 适配分支，语义差异见 PORTING。"
          >
            <Button type="button" variant="outline" size="sm" onClick={openSource}>
              <ExternalLink />
              在 GitHub 查看
            </Button>
          </SettingsRow>
          <SettingsRow
            label="升级策略"
            icon={<RotateCcw className="size-4 text-muted-foreground" />}
            description="算法随 App 升级，避免用户目录里的旧算法与新胶层错配；已同步过旧覆盖层的用户升级后直接使用随包算法。"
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
