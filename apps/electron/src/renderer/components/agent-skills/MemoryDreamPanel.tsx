/**
 * 工作区记忆 v2 P1-a 控制与 Dreaming 提案审阅面板。
 *
 * - 显式控制本工作区是否向 Agent 开放只读 TranscriptSearch / TranscriptRead（默认关闭）。
 * - 配置离线 Dreaming 自动模式（默认关闭）并支持手动一键触发「整理记忆」。
 * - 实时订阅主进程 DREAM_UPDATED 事件，展示待审提案的修改理由、证据与操作预览，支持逐项批准或忽略。
 */

import * as React from 'react'
import { toast } from 'sonner'
import { Check, Cpu, Database, Link2, Loader2, RefreshCw, Sparkles, Trash2, X } from 'lucide-react'
import type {
  MemoryDreamAutoMode,
  MemoryDreamProposal,
  MemoryDreamProposalItem,
  MemoryEmbeddingSettings,
  MemoryGraphReconciliationReport,
  TranscriptIndexStatus,
  WorkspaceMemorySettings,
} from '@proma/shared'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { SettingsCard } from '@/components/settings/primitives'
import { cn } from '@/lib/utils'

interface MemoryDreamPanelProps {
  workspaceSlug: string
  compact?: boolean
  /** 在设置页已独立展示全局 Embedding 卡片时隐藏此处重复区块。 */
  hideGlobalEmbedding?: boolean
  onApplied?: () => void
}

const DREAM_AUTO_MODE_LABELS: Record<MemoryDreamAutoMode, string> = {
  off: '关闭（仅手动）',
  idle_propose: '空闲生成待审提案',
  idle_auto_safe: '空闲自动应用安全新增',
}

const ITEM_KIND_LABELS: Record<MemoryDreamProposalItem['kind'], string> = {
  add: '新增',
  correct: '纠错',
  merge: '合并',
  archive: '归档',
  index_sync: '同步索引',
}

const DEFAULT_LOCAL_EMBED_ENDPOINT_HINT = 'http://127.0.0.1:8000/v1'

export function MemoryDreamPanel({
  workspaceSlug,
  compact = false,
  hideGlobalEmbedding = false,
  onApplied,
}: MemoryDreamPanelProps): React.ReactElement {
  const [settings, setSettings] = React.useState<WorkspaceMemorySettings | null>(null)
  const [embeddingSettings, setEmbeddingSettings] = React.useState<MemoryEmbeddingSettings | null>(null)
  const [proposals, setProposals] = React.useState<MemoryDreamProposal[]>([])
  const [indexStatus, setIndexStatus] = React.useState<TranscriptIndexStatus | null>(null)
  const [graphHealth, setGraphHealth] = React.useState<MemoryGraphReconciliationReport | null>(null)
  const [embeddingBaseUrlDraft, setEmbeddingBaseUrlDraft] = React.useState('')
  const [embeddingModelDraft, setEmbeddingModelDraft] = React.useState('')
  const [savingSettings, setSavingSettings] = React.useState(false)
  const [dreaming, setDreaming] = React.useState(false)
  const [graphProposing, setGraphProposing] = React.useState(false)
  const [indexBusy, setIndexBusy] = React.useState(false)
  const [busyKey, setBusyKey] = React.useState<string | null>(null)
  // 记录最近一次从服务端同步的全局 Embedding 配置草稿快照，避免后台刷新覆盖用户尚未保存的输入
  const savedEmbeddingDraftRef = React.useRef<{ baseUrl: string; model: string } | null>(null)

  const loadData = React.useCallback(async () => {
    try {
      const [nextSettings, nextProposals, nextIndexStatus] = await Promise.all([
        window.electronAPI.getWorkspaceMemorySettings(workspaceSlug),
        window.electronAPI.listMemoryDreamProposals(workspaceSlug),
        window.electronAPI.getTranscriptIndexStatus(workspaceSlug),
      ])
      setSettings(nextSettings)
      setProposals(nextProposals)
      setIndexStatus(nextIndexStatus)
    } catch (error) {
      console.error('[MemoryDreamPanel] 加载工作区记忆设置与提案失败:', error)
    }
    // 全局 Embedding 设置独立容错：失败时不影响工作区设置与提案展示
    try {
      const nextEmbedding = await window.electronAPI.getMemoryEmbeddingSettings()
      setEmbeddingSettings(nextEmbedding)
      const savedBaseUrl = nextEmbedding.baseUrl ?? ''
      const savedModel = nextEmbedding.model ?? ''
      const prevSaved = savedEmbeddingDraftRef.current
      // 用户正在编辑（当前输入与上次服务端快照不同）时不覆盖草稿；否则跟随服务端值同步
      setEmbeddingBaseUrlDraft((prev) => (
        !prevSaved || prev === prevSaved.baseUrl ? savedBaseUrl : prev
      ))
      setEmbeddingModelDraft((prev) => (
        !prevSaved || prev === prevSaved.model ? savedModel : prev
      ))
      savedEmbeddingDraftRef.current = { baseUrl: savedBaseUrl, model: savedModel }
    } catch (error) {
      console.error('[MemoryDreamPanel] 加载全局 Embedding 设置失败:', error)
    }
    // 图谱健康诊断独立容错：失败时不影响设置、提案与索引状态展示
    try {
      const nextGraphHealth = await window.electronAPI.getMemoryGraphHealth(workspaceSlug)
      setGraphHealth(nextGraphHealth)
    } catch (error) {
      console.error('[MemoryDreamPanel] 加载记忆图谱健康度失败:', error)
    }
  }, [workspaceSlug])

  React.useEffect(() => {
    void loadData()
  }, [loadData])

  React.useEffect(() => {
    const unsubscribe = window.electronAPI.onMemoryDreamUpdated((event) => {
      if (event.workspaceSlug === workspaceSlug) {
        void loadData()
      }
    })
    return unsubscribe
  }, [workspaceSlug, loadData])

  const handleToggleTranscriptSearch = async (): Promise<void> => {
    if (!settings || savingSettings) return
    setSavingSettings(true)
    try {
      const updated = await window.electronAPI.updateWorkspaceMemorySettings({
        workspaceSlug,
        transcriptSearchEnabled: !settings.transcriptSearchEnabled,
      })
      setSettings(updated)
      toast.success(
        updated.transcriptSearchEnabled
          ? '已授权当前工作区检索历史会话'
          : '已关闭当前工作区历史会话检索授权',
      )
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '更新设置失败')
    } finally {
      setSavingSettings(false)
    }
  }

  const handleAutoModeChange = async (mode: MemoryDreamAutoMode): Promise<void> => {
    if (!settings || savingSettings) return
    setSavingSettings(true)
    try {
      const updated = await window.electronAPI.updateWorkspaceMemorySettings({
        workspaceSlug,
        dreamAutoMode: mode,
      })
      setSettings(updated)
      toast.success(`已切换后台整理模式为：${DREAM_AUTO_MODE_LABELS[mode]}`)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '更新自动整理模式失败')
    } finally {
      setSavingSettings(false)
    }
  }

  const handleToggleLocalEmbedding = async (): Promise<void> => {
    if (!embeddingSettings || savingSettings) return
    setSavingSettings(true)
    try {
      const nextEnabled = embeddingSettings.enabled !== true
      const updated = await window.electronAPI.updateMemoryEmbeddingSettings({ enabled: nextEnabled })
      setEmbeddingSettings(updated)
      toast.success(
        updated.enabled
          ? '已开启全局本地/局域网 Embedding 语义路（所有项目共用，不可用时自动降级）'
          : '已关闭全局本地/局域网 Embedding 语义路',
      )
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '更新全局 Embedding 开关失败')
    } finally {
      setSavingSettings(false)
    }
  }

  const handleSaveLocalEmbeddingConfig = async (): Promise<void> => {
    if (!embeddingSettings || savingSettings) return
    setSavingSettings(true)
    try {
      const updated = await window.electronAPI.updateMemoryEmbeddingSettings({
        baseUrl: embeddingBaseUrlDraft.trim(),
        model: embeddingModelDraft.trim(),
      })
      setEmbeddingSettings(updated)
      const savedBaseUrl = updated.baseUrl ?? ''
      const savedModel = updated.model ?? ''
      setEmbeddingBaseUrlDraft(savedBaseUrl)
      setEmbeddingModelDraft(savedModel)
      savedEmbeddingDraftRef.current = { baseUrl: savedBaseUrl, model: savedModel }
      toast.success('已保存全局 Embedding 服务配置（对所有项目生效）')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '保存全局 Embedding 配置失败')
    } finally {
      setSavingSettings(false)
    }
  }

  const handleToggleOllamaFallback = async (): Promise<void> => {
    if (!embeddingSettings || savingSettings) return
    setSavingSettings(true)
    try {
      const updated = await window.electronAPI.updateMemoryEmbeddingSettings({
        ollamaFallbackEnabled: embeddingSettings.ollamaFallbackEnabled !== true,
      })
      setEmbeddingSettings(updated)
      toast.success(
        updated.ollamaFallbackEnabled
          ? '已开启 OpenAI 兼容端点失败时回退 Ollama /api/embed'
          : '已关闭 Ollama 回退（仅请求 OpenAI 兼容 /v1/embeddings）',
      )
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '更新 Ollama 回退开关失败')
    } finally {
      setSavingSettings(false)
    }
  }

  const handleProposeGraphLinks = async (): Promise<void> => {
    if (graphProposing) return
    setGraphProposing(true)
    try {
      const res = await window.electronAPI.proposeMemoryGraphLinks(workspaceSlug)
      setGraphHealth(res.report)
      if (res.status === 'empty') {
        toast.info('当前主题图谱链接完整，无需生成补链提案')
      } else if (res.status === 'existing') {
        toast.info('已有相同内容的待审补链提案，请在下方审阅')
      } else {
        toast.success(`已生成 ${res.proposal?.items.length ?? 0} 条确定性补链提案，请在下方审阅`)
      }
      await loadData()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '生成图谱补链提案失败')
    } finally {
      setGraphProposing(false)
    }
  }

  const handleTriggerDream = async (): Promise<void> => {
    if (dreaming) return
    setDreaming(true)
    try {
      const result = await window.electronAPI.triggerMemoryDream({
        workspaceSlug,
        trigger: 'manual',
      })
      if (result.status === 'error') {
        toast.error(result.message ?? '记忆整理失败')
      } else if (result.status === 'empty') {
        toast.info(result.message ?? '当前记忆已整洁，无需生成提案')
      } else {
        toast.success(`已生成记忆整理提案（${result.proposal?.items.length ?? 0} 项）`)
      }
      await loadData()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '触发记忆整理失败')
    } finally {
      setDreaming(false)
    }
  }

  const handleApply = async (proposalId: string, itemIds?: string[]): Promise<void> => {
    const key = `${proposalId}:${itemIds?.join(',') ?? 'all'}`
    setBusyKey(key)
    try {
      const res = await window.electronAPI.applyMemoryDreamItems({
        workspaceSlug,
        proposalId,
        ...(itemIds ? { itemIds } : {}),
      })
      if (res.appliedItemIds.length > 0) {
        toast.success(`已应用 ${res.appliedItemIds.length} 条记忆整理项`)
        onApplied?.()
      }
      if (res.staleItemIds.length > 0) {
        toast.warning(`${res.staleItemIds.length} 条因文件已被修改而过期，请重新整理`)
      }
      if (res.errors.length > 0) {
        toast.error(res.errors[0]!.message)
      }
      await loadData()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '应用提案失败')
    } finally {
      setBusyKey(null)
    }
  }

  const handleDismiss = async (proposalId: string): Promise<void> => {
    setBusyKey(`dismiss:${proposalId}`)
    try {
      await window.electronAPI.dismissMemoryDreamProposal({ workspaceSlug, proposalId })
      toast.info('已忽略该记忆整理提案')
      await loadData()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '忽略提案失败')
    } finally {
      setBusyKey(null)
    }
  }

  const handleRebuildIndex = async (): Promise<void> => {
    if (indexBusy) return
    setIndexBusy(true)
    try {
      const result = await window.electronAPI.rebuildTranscriptIndex(workspaceSlug)
      setIndexStatus(result.status)
      if (!result.status.available) {
        toast.warning('当前环境不支持 FTS5，已保持流式扫描降级模式')
      } else {
        toast.success(`已重建检索缓存（${result.indexedSessions} 个会话 / ${result.indexedChunks} 条片段）`)
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '重建检索缓存失败')
    } finally {
      setIndexBusy(false)
    }
  }

  const handleClearIndex = async (): Promise<void> => {
    if (indexBusy) return
    setIndexBusy(true)
    try {
      const status = await window.electronAPI.clearTranscriptIndex(workspaceSlug)
      setIndexStatus(status)
      toast.info('已清空当前工作区历史检索缓存')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '清空检索缓存失败')
    } finally {
      setIndexBusy(false)
    }
  }

  const activeProposals = React.useMemo(
    () => proposals.filter((p) => p.status === 'pending' || p.status === 'partially_applied'),
    [proposals],
  )

  return (
    <div className={cn('flex flex-col gap-3', compact && 'gap-2')}>
      <SettingsCard divided={false}>
        <div className={cn('flex flex-col gap-3 p-4', compact && 'p-3')}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-sm font-medium text-foreground">历史会话检索与后台记忆整理（Dreaming）</div>
              <div className="mt-0.5 text-xs text-muted-foreground">
                默认仅手动整理且不自动写入；开启历史检索后，当前工作区 Agent 可只读查询本工作区主会话。
              </div>
            </div>
            <Button
              size="sm"
              onClick={() => void handleTriggerDream()}
              disabled={dreaming}
            >
              {dreaming ? <Loader2 className="mr-1.5 size-3.5 animate-spin" /> : <Sparkles className="mr-1.5 size-3.5" />}
              {dreaming ? '整理中...' : '整理记忆'}
            </Button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/50 pt-3">
            <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
              <Switch
                checked={settings?.transcriptSearchEnabled === true}
                disabled={savingSettings || !settings}
                aria-label="允许 Agent 只读检索本工作区历史会话"
                onCheckedChange={() => void handleToggleTranscriptSearch()}
              />
              <span>允许 Agent 只读检索本工作区历史会话（TranscriptSearch）</span>
            </label>

            <div className="flex items-center gap-2">
              <span className="text-xs text-muted-foreground">后台整理策略</span>
              <Select
                value={settings?.dreamAutoMode ?? 'off'}
                onValueChange={(value) => void handleAutoModeChange(value as MemoryDreamAutoMode)}
                disabled={savingSettings || !settings}
              >
                <SelectTrigger className="h-8 w-[180px] text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="off">{DREAM_AUTO_MODE_LABELS.off}</SelectItem>
                  <SelectItem value="idle_propose">{DREAM_AUTO_MODE_LABELS.idle_propose}</SelectItem>
                  <SelectItem value="idle_auto_safe">{DREAM_AUTO_MODE_LABELS.idle_auto_safe}</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          {!hideGlobalEmbedding && (
            <div className="flex flex-col gap-2 border-t border-border/50 pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                  <Switch
                    checked={embeddingSettings?.enabled === true}
                    disabled={savingSettings || !embeddingSettings}
                    aria-label="启用全局 Embedding 语义路"
                    onCheckedChange={() => void handleToggleLocalEmbedding()}
                  />
                  <Cpu className="size-3.5 shrink-0 text-muted-foreground" />
                  <span>全局 Embedding 语义路（所有项目共用，默认关闭，OpenAI 兼容 /v1/embeddings）</span>
                </label>
                {embeddingSettings?.enabled === true && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 px-2 text-xs"
                    disabled={savingSettings}
                    onClick={() => void handleSaveLocalEmbeddingConfig()}
                  >
                    保存地址与模型
                  </Button>
                )}
              </div>
              {embeddingSettings?.enabled === true && (
                <div className="grid grid-cols-1 gap-2 pl-5 sm:grid-cols-2">
                  <input
                    type="text"
                    value={embeddingBaseUrlDraft}
                    onChange={(e) => setEmbeddingBaseUrlDraft(e.target.value)}
                    placeholder={`全局本机/局域网 OpenAI 基地址（默认 ${DEFAULT_LOCAL_EMBED_ENDPOINT_HINT}）`}
                    className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                  />
                  <input
                    type="text"
                    value={embeddingModelDraft}
                    onChange={(e) => setEmbeddingModelDraft(e.target.value)}
                    placeholder="全局模型名（默认 bge-m3，如 Qwen3-Embedding-0.6B）"
                    className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                  />
                  <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground sm:col-span-2">
                    <Switch
                      checked={embeddingSettings?.ollamaFallbackEnabled === true}
                      disabled={savingSettings || !embeddingSettings}
                      aria-label="开启 Ollama 回退"
                      onCheckedChange={() => void handleToggleOllamaFallback()}
                    />
                    <span>OpenAI 兼容端点失败时回退 Ollama /api/embed（默认关闭，不自动回退）</span>
                  </label>
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-3">
            <div className="min-w-0 flex-1 text-[11px] text-muted-foreground">
              <div className="flex items-center gap-1.5 text-foreground/90">
                <Link2 className="size-3.5 shrink-0 text-muted-foreground" />
                {graphHealth ? (
                  <span>
                    记忆图谱健康度：已扫描 {graphHealth.scannedThemes} 个主题 · 待补跨主题链接{' '}
                    {graphHealth.missingLinkSuggestions.length} · 单向未回链{' '}
                    {graphHealth.asymmetricLinkSuggestions.length} · 枢纽膨胀告警{' '}
                    {graphHealth.hubWarnings.length}
                  </span>
                ) : (
                  <span>记忆图谱健康度：加载中...</span>
                )}
              </div>
              <div className="mt-0.5">
                {graphHealth && graphHealth.hubWarnings.length > 0
                  ? `枢纽告警：${graphHealth.hubWarnings.map((w) => `${w.target}(出度 ${w.degree})`).join('、')}，建议避免继续向枢纽堆砌外链。`
                  : '基于共享稀疏技术符号与双向 wikilink 的零 LLM 静态诊断，可一键生成待审补链提案。'}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                size="sm"
                variant="outline"
                className="h-7 px-2 text-xs"
                disabled={
                  graphProposing ||
                  !graphHealth ||
                  (graphHealth.missingLinkSuggestions.length === 0 &&
                    graphHealth.asymmetricLinkSuggestions.length === 0)
                }
                onClick={() => void handleProposeGraphLinks()}
              >
                {graphProposing ? <Loader2 className="mr-1 size-3 animate-spin" /> : <Link2 className="mr-1 size-3" />}
                生成补链提案
              </Button>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-3">
            <div className="min-w-0 flex-1 text-[11px] text-muted-foreground">
              <div className="flex items-center gap-1.5 text-foreground/90">
                <Database className="size-3.5 shrink-0 text-muted-foreground" />
                {indexStatus && !indexStatus.available ? (
                  <span>FTS5 检索加速缓存不可用（已自动降级为流式扫描）</span>
                ) : indexStatus?.exists ? (
                  <span>
                    FTS5 检索缓存：当前工作区 {indexStatus.workspaceIndexedSessions ?? 0} 个会话 /{' '}
                    {indexStatus.workspaceIndexedChunks ?? 0} 条片段（总缓存{' '}
                    {Math.max(1, Math.round(indexStatus.dbSizeBytes / 1024))} KB）
                  </span>
                ) : (
                  <span>FTS5 检索缓存：尚未生成（会话达 50 个自动启用，或可手动预建）</span>
                )}
              </div>
              <div className="mt-0.5">
                纯派生缓存，本地保存裁剪后的会话文本片段，不承载记忆事实，可随时清空或重建。
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                size="sm"
                variant="outline"
                className="h-7 px-2 text-xs"
                disabled={indexBusy || (indexStatus !== null && !indexStatus.available)}
                onClick={() => void handleRebuildIndex()}
              >
                {indexBusy ? <Loader2 className="mr-1 size-3 animate-spin" /> : <RefreshCw className="mr-1 size-3" />}
                重建索引
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-xs"
                disabled={indexBusy || !indexStatus?.exists}
                onClick={() => void handleClearIndex()}
              >
                <Trash2 className="mr-1 size-3" />
                清空缓存
              </Button>
            </div>
          </div>
        </div>
      </SettingsCard>

      {activeProposals.length > 0 && (
        <SettingsCard divided={false}>
          <div className={cn('flex flex-col gap-3 p-4', compact && 'p-3')}>
            <div className="text-xs font-semibold text-foreground">
              待审记忆整理提案（{activeProposals.length}）
            </div>
            {activeProposals.map((proposal) => {
              const pendingItems = proposal.items.filter((i) => i.status === 'pending')
              return (
                <div key={proposal.id} className="rounded-lg border border-border/60 bg-muted/20 p-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-medium text-foreground">{proposal.summary}</div>
                      <div className="mt-0.5 text-[11px] text-muted-foreground">
                        {new Date(proposal.createdAt).toLocaleString()} · 共 {proposal.items.length} 项（待审 {pendingItems.length} 项）
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {pendingItems.length > 0 && (
                        <Button
                          size="sm"
                          variant="default"
                          disabled={busyKey !== null}
                          onClick={() => void handleApply(proposal.id)}
                        >
                          <Check className="mr-1 size-3.5" />
                          全部批准
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busyKey !== null}
                        onClick={() => void handleDismiss(proposal.id)}
                      >
                        <X className="mr-1 size-3.5" />
                        忽略
                      </Button>
                    </div>
                  </div>

                  <div className="mt-2.5 flex flex-col gap-2">
                    {proposal.items.map((item) => (
                      <div key={item.itemId} className="rounded-md border border-border/50 bg-background/80 p-2.5 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                              {ITEM_KIND_LABELS[item.kind]}
                            </span>
                            <span className="font-mono text-[11px] font-medium text-foreground">{item.target}</span>
                            {item.status !== 'pending' && (
                              <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                                {item.status === 'applied' ? '已应用' : item.status === 'stale' ? '已过期' : '已拒绝'}
                              </span>
                            )}
                          </div>
                          {item.status === 'pending' && (
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-6 px-2 text-[11px]"
                              disabled={busyKey !== null}
                              onClick={() => void handleApply(proposal.id, [item.itemId])}
                            >
                              批准此项
                            </Button>
                          )}
                        </div>
                        <div className="mt-1 text-muted-foreground">{item.rationale}</div>
                        {item.operations && item.operations.length > 0 && (
                          <div className="mt-1.5 space-y-1 rounded bg-muted/40 p-2 font-mono text-[11px]">
                            {item.operations.map((op, idx) => (
                              <div key={idx} className="truncate">
                                {op.op === 'add' ? `+ ${op.entry ?? ''}` : op.op === 'remove' ? `- ${op.match ?? ''}` : `~ ${op.match ?? ''} → ${op.entry ?? ''}`}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )
            })}
          </div>
        </SettingsCard>
      )}
    </div>
  )
}
