/**
 * 「记忆管理」设置页：查看记忆来自哪个项目，整理事实、编辑正文、删除与导入导出。
 *
 * 所有写入都走主进程记忆服务（revision 乐观锁 + 历史快照 + 预算校验），
 * 界面只提供操作入口，不直接改文件。
 */

import * as React from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import {
  Download,
  Folder,
  Globe2,
  History,
  Loader2,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import type {
  MemoryDocumentPayload,
  MemoryExportBundle,
  MemoryExportScope,
  MemoryFactOperationPayload,
  MemoryImportDestination,
  MemoryImportPreview,
  MemoryOverviewPayload,
  MemoryRevisionItem,
  MemorySearchResultItem,
  MemoryTargetSummary,
  MemoryWorkspaceSummary,
} from '@proma/shared'
import { currentAgentWorkspaceIdAtom } from '@/atoms/agent-atoms'
import { memoryPageDirtyAtom } from '@/atoms/settings-tab'
import {
  filterSourceMemoryHits,
  shouldReloadMemoryDocumentAfterImport,
  type MemoryImportApplied,
} from '@/lib/memory-settings-logic'
import { Button } from '../ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Badge } from '@/components/ui/badge'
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
import { SettingsCard, SettingsSection } from './primitives'
import { MemoryImportDialog } from './MemoryImportDialog'
import { cn } from '@/lib/utils'

const GLOBAL_PROFILE_TARGET = 'global-profile'

type MemorySource = { kind: 'global' } | { kind: 'workspace'; slug: string }

interface PendingImport {
  bundle: MemoryExportBundle
  preview: MemoryImportPreview
  filePath: string
  defaultDestination: MemoryImportDestination
}

function formatChars(chars: number): string {
  return `${chars.toLocaleString('zh-CN')} 字`
}

function formatTimestamp(value: number): string {
  if (!value) return ''
  return new Date(value).toLocaleString('zh-CN', { hour12: false })
}

/** 与记忆条目契约一致：只有以 `- ` 开头的行才视为可单独整理的事实。 */
function collectFacts(content: string): string[] {
  return content
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- '))
}

function sourceWorkspaceSlug(source: MemorySource): string | undefined {
  return source.kind === 'workspace' ? source.slug : undefined
}

interface MemorySourceCardProps {
  selected: boolean
  title: string
  icon: React.ReactNode
  meta: string
  path: string
  detail?: string
  disabled?: boolean
  onSelect: () => void
  onExport: () => void
  onImport: () => void
}

function MemorySourceCard({
  selected,
  title,
  icon,
  meta,
  path,
  detail,
  disabled,
  onSelect,
  onExport,
  onImport,
}: MemorySourceCardProps): React.ReactElement {
  return (
    <div
      className={cn(
        'rounded-xl border p-3.5 transition-colors',
        selected ? 'border-primary/60 bg-primary/5' : 'border-border/60 hover:bg-muted/30',
        disabled && 'pointer-events-none opacity-60',
      )}
    >
      <button
        type="button"
        aria-pressed={selected}
        onClick={onSelect}
        className="w-full rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <div className="flex items-start gap-2.5">
          <div className="mt-0.5 text-muted-foreground">{icon}</div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="truncate text-sm font-medium">{title}</span>
              {selected && <Badge variant="secondary" className="shrink-0">当前</Badge>}
            </div>
            <div className="mt-0.5 text-xs text-muted-foreground">{meta}</div>
            <div className="mt-1 truncate font-mono text-[11px] text-muted-foreground/80" title={path}>{path}</div>
            {detail && (
              <div className="mt-0.5 truncate text-[11px] text-muted-foreground/80" title={detail}>{detail}</div>
            )}
          </div>
        </div>
      </button>
      <div className="mt-2.5 flex items-center justify-end gap-1">
        <Button size="sm" variant="ghost" onClick={onExport}>
          <Download />
          导出
        </Button>
        <Button size="sm" variant="ghost" onClick={onImport}>
          <Upload />
          导入
        </Button>
      </div>
    </div>
  )
}

export function MemorySettings(): React.ReactElement {
  const currentWorkspaceId = useAtomValue(currentAgentWorkspaceIdAtom)
  const [overview, setOverview] = React.useState<MemoryOverviewPayload | null>(null)
  const [overviewError, setOverviewError] = React.useState('')
  const [source, setSource] = React.useState<MemorySource>({ kind: 'global' })
  const [selectedTarget, setSelectedTarget] = React.useState(GLOBAL_PROFILE_TARGET)
  const [document, setDocument] = React.useState<MemoryDocumentPayload | null>(null)
  const [draft, setDraft] = React.useState('')
  const [history, setHistory] = React.useState<MemoryRevisionItem[]>([])
  const [saving, setSaving] = React.useState(false)
  const [deleting, setDeleting] = React.useState(false)
  const [restoringId, setRestoringId] = React.useState<string | null>(null)
  const [factBusy, setFactBusy] = React.useState(false)
  const [newFact, setNewFact] = React.useState('')
  const [editingFact, setEditingFact] = React.useState<{ match: string; value: string } | null>(null)
  const [factToDelete, setFactToDelete] = React.useState<string | null>(null)
  const [deleteOpen, setDeleteOpen] = React.useState(false)
  // 概览（来源列表、字数）与正文各自一个刷新令牌：导入只需要刷新概览时
  // 不能顺带重读正文，否则会把未保存草稿清掉。
  const [overviewToken, setOverviewToken] = React.useState(0)
  const [reloadToken, setReloadToken] = React.useState(0)
  const [loadedDocumentKey, setLoadedDocumentKey] = React.useState('')
  const [query, setQuery] = React.useState('')
  const [searchScope, setSearchScope] = React.useState<'all' | 'source'>('all')
  const [hits, setHits] = React.useState<MemorySearchResultItem[]>([])
  const [searching, setSearching] = React.useState(false)
  const [transferBusy, setTransferBusy] = React.useState(false)
  const [pendingImport, setPendingImport] = React.useState<PendingImport | null>(null)
  const initializedRef = React.useRef(false)

  const refreshOverview = React.useCallback(() => setOverviewToken((value) => value + 1), [])
  const refreshDocument = React.useCallback(() => setReloadToken((value) => value + 1), [])
  /** 保存 / 删除 / 事实整理 / 恢复历史都会同时改变概览与正文。 */
  const refresh = React.useCallback(() => {
    refreshOverview()
    refreshDocument()
  }, [refreshOverview, refreshDocument])

  React.useEffect(() => {
    let cancelled = false
    window.electronAPI.getMemoryOverview()
      .then((payload) => {
        if (cancelled) return
        setOverview(payload)
        setOverviewError('')
        if (!initializedRef.current) {
          initializedRef.current = true
          const current = payload.projects.find((project) => project.workspaceId === currentWorkspaceId)
          if (current && current.totalChars > 0) {
            setSource({ kind: 'workspace', slug: current.slug })
          }
        }
      })
      .catch((error) => {
        if (cancelled) return
        console.error('[记忆管理] 读取记忆来源失败:', error)
        setOverviewError(error instanceof Error ? error.message : '读取记忆来源失败')
      })
    return () => { cancelled = true }
  }, [overviewToken, currentWorkspaceId])

  // 项目可能在其它窗口被删除；避免停留在已消失的来源上。
  React.useEffect(() => {
    if (!overview || source.kind === 'global') return
    if (!overview.projects.some((project) => project.slug === source.slug)) {
      setSource({ kind: 'global' })
    }
  }, [overview, source])

  const activeProject = React.useMemo<MemoryWorkspaceSummary | undefined>(() => (
    source.kind === 'workspace'
      ? overview?.projects.find((project) => project.slug === source.slug)
      : undefined
  ), [overview, source])

  const targets = React.useMemo<MemoryTargetSummary[]>(() => {
    if (!overview) return []
    return source.kind === 'global'
      ? [overview.globalProfile]
      : (activeProject?.targets ?? [])
  }, [overview, source, activeProject])

  const workspaceSlug = sourceWorkspaceSlug(source)

  // 来源切换后原目标可能不在新来源里；用 effectiveTarget 避免短暂用错误上下文读取。
  const effectiveTarget = React.useMemo(() => (
    targets.some((item) => item.target === selectedTarget)
      ? selectedTarget
      : (targets[0]?.target ?? '')
  ), [targets, selectedTarget])

  const loadedKeyRef = React.useRef('')

  React.useEffect(() => {
    if (!effectiveTarget) {
      setDocument(null)
      setDraft('')
      setHistory([])
      setLoadedDocumentKey('')
      return
    }
    // 来源或目标变化时立即清掉旧正文：否则新目标还没加载完就点保存，
    // 会把上一个文件的内容写进当前项目。
    const loadKey = `${workspaceSlug ?? 'global'}::${effectiveTarget}`
    if (loadedKeyRef.current !== loadKey) {
      loadedKeyRef.current = loadKey
      setDocument(null)
      setDraft('')
      setHistory([])
      setLoadedDocumentKey('')
      setEditingFact(null)
    }
    let cancelled = false
    // 切来源/目标时先卸载旧正文，避免在新上下文里保存上一个文件的内容。
    setDocument(null)
    setDraft('')
    setHistory([])
    setEditingFact(null)
    Promise.all([
      window.electronAPI.readMemoryTarget(effectiveTarget, workspaceSlug),
      window.electronAPI.listMemoryHistory(effectiveTarget, workspaceSlug, 20),
    ]).then(([payload, revisions]) => {
      if (cancelled) return
      setDocument(payload)
      setDraft(payload.content)
      setHistory(revisions)
      setLoadedDocumentKey(loadKey)
      setEditingFact(null)
    }).catch((error) => {
      if (cancelled) return
      console.error('[记忆管理] 读取记忆正文失败:', error)
      setDocument(null)
      setDraft('')
      setHistory([])
      setLoadedDocumentKey('')
    })
    return () => { cancelled = true }
  }, [effectiveTarget, workspaceSlug, reloadToken])

  React.useEffect(() => {
    const trimmed = query.trim()
    if (!trimmed) {
      setHits([])
      setSearching(false)
      return
    }
    let cancelled = false
    setSearching(true)
    const timer = setTimeout(() => {
      const request = searchScope === 'all'
        ? window.electronAPI.searchAllMemory(trimmed, 30)
        : window.electronAPI.searchMemory(trimmed, workspaceSlug, 60)
      request
        .then((items) => {
          if (cancelled) return
          // searchMemory 总是同时覆盖全局画像；「当前来源」只保留当前选中的全局或项目命中。
          setHits(searchScope === 'all' ? items : filterSourceMemoryHits(items, workspaceSlug))
        })
        .catch((error) => { if (!cancelled) console.error('[记忆管理] 检索记忆失败:', error) })
        .finally(() => { if (!cancelled) setSearching(false) })
    }, 250)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [query, searchScope, workspaceSlug])

  const currentDocumentKey = `${workspaceSlug ?? 'global'}::${effectiveTarget}`
  const documentReady = Boolean(document)
    && document!.target === effectiveTarget
    && loadedDocumentKey === currentDocumentKey
  const dirty = documentReady && draft !== document!.content
  const setMemoryPageDirty = useSetAtom(memoryPageDirtyAtom)
  // 页面卸载会丢弃草稿；用全局 atom 让设置面板的切换 / 关闭拦截能看到未保存状态。
  React.useEffect(() => {
    setMemoryPageDirty(dirty)
    return () => setMemoryPageDirty(false)
  }, [dirty, setMemoryPageDirty])

  const dirtyRef = React.useRef(false)
  dirtyRef.current = dirty
  const [pendingNavigation, setPendingNavigation] = React.useState<(() => void) | null>(null)

  /**
   * 页面内部的来源 / 文件切换会替换草稿；由这里确认。
   * 设置面板的切换标签、关闭与 ESC 由父级 AlertDialog 统一拦截，
   * 不能在这里重复拦截，否则同一次关闭会弹出两次确认。
   */
  const confirmDiscard = React.useCallback((action: () => void): void => {
    if (!dirtyRef.current) {
      action()
      return
    }
    setPendingNavigation(() => action)
  }, [])

  const facts = React.useMemo(() => collectFacts(document?.content ?? ''), [document?.content])
  // 项目索引里的 "- " 行是主题路由，不是事实；逐条删除会造成索引与主题文件脱节。
  const factsEnabled = document?.kind === 'global-profile' || document?.kind === 'project-theme'
  const overBudget = Boolean(document?.budgetChars) && (document?.chars ?? 0) > (document?.budgetChars ?? 0)

  const handleSave = React.useCallback(async () => {
    if (!document || !documentReady || !dirty) return
    setSaving(true)
    try {
      await window.electronAPI.updateMemoryTarget({
        target: document.target,
        revision: document.revision,
        content: draft,
        summary: '从记忆管理页编辑正文',
        ...(workspaceSlug ? { workspaceSlug } : {}),
      })
      toast.success('已保存记忆正文')
      refresh()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '保存记忆失败')
    } finally {
      setSaving(false)
    }
  }, [document, documentReady, dirty, draft, refresh, workspaceSlug])

  const handleDelete = React.useCallback(async () => {
    if (!document || !documentReady) return
    setDeleting(true)
    try {
      const result = await window.electronAPI.deleteMemoryTarget({
        target: document.target,
        revision: document.revision,
        ...(workspaceSlug ? { workspaceSlug } : {}),
      })
      toast.success(result.archivedTo ? '已删除并归档记忆主题' : '已清空记忆正文，可在历史版本恢复')
      setDeleteOpen(false)
      refresh()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '删除记忆失败')
    } finally {
      setDeleting(false)
    }
  }, [document, documentReady, refresh, workspaceSlug])

  const runFactOperation = React.useCallback(async (
    operation: MemoryFactOperationPayload,
    summary: string,
    successMessage: string,
  ): Promise<boolean> => {
    if (!document || !documentReady) return false
    setFactBusy(true)
    try {
      await window.electronAPI.updateMemoryTarget({
        target: document.target,
        revision: document.revision,
        operations: [operation],
        summary,
        ...(workspaceSlug ? { workspaceSlug } : {}),
      })
      toast.success(successMessage)
      refresh()
      return true
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '整理记忆事实失败')
      return false
    } finally {
      setFactBusy(false)
    }
  }, [document, documentReady, refresh, workspaceSlug])

  const handleAddFact = React.useCallback(async () => {
    const value = newFact.trim()
    if (!value) return
    const entry = value.startsWith('- ') ? value : `- ${value}`
    const ok = await runFactOperation({ op: 'add', entry }, '从记忆管理页添加事实', '已添加事实')
    if (ok) setNewFact('')
  }, [newFact, runFactOperation])

  const handleSaveFactEdit = React.useCallback(async () => {
    if (!editingFact) return
    const value = editingFact.value.trim()
    if (!value) return
    const entry = value.startsWith('- ') ? value : `- ${value}`
    if (entry === editingFact.match) {
      setEditingFact(null)
      return
    }
    const ok = await runFactOperation(
      { op: 'update', match: editingFact.match, entry },
      '从记忆管理页修改事实',
      '已修改事实',
    )
    if (ok) setEditingFact(null)
  }, [editingFact, runFactOperation])

  const handleDeleteFact = React.useCallback(async () => {
    if (!factToDelete) return
    const ok = await runFactOperation(
      { op: 'remove', match: factToDelete },
      '从记忆管理页删除事实',
      '已删除事实',
    )
    if (ok) setFactToDelete(null)
  }, [factToDelete, runFactOperation])

  const handleRestore = React.useCallback(async (revision: MemoryRevisionItem) => {
    if (!document || document.target !== revision.target || !documentReady) {
      toast.error('当前正文尚未加载完成，请稍后重试')
      return
    }
    setRestoringId(revision.id)
    try {
      // 带上读取时的 revision：若期间 Agent 又写了新内容，主进程会拒绝静默覆盖。
      await window.electronAPI.restoreMemoryRevision({
        target: revision.target,
        id: revision.id,
        expectedCurrentRevision: document.revision,
        ...(workspaceSlug ? { workspaceSlug } : {}),
      })
      toast.success('已恢复到该历史版本')
      refresh()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '恢复历史版本失败')
    } finally {
      setRestoringId(null)
    }
  }, [document, documentReady, refresh, workspaceSlug])

  const handleExport = React.useCallback(async (scope: MemoryExportScope) => {
    setTransferBusy(true)
    try {
      const result = await window.electronAPI.exportMemory(scope)
      if (result.success) {
        toast.success(`已导出 ${result.targetCount ?? 0} 个记忆文件`)
      } else if (result.message) {
        toast.info(result.message)
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '导出记忆失败')
    } finally {
      setTransferBusy(false)
    }
  }, [])

  const handlePickImport = React.useCallback(async (destination: MemoryImportDestination) => {
    setTransferBusy(true)
    try {
      const picked = await window.electronAPI.pickMemoryImport()
      if (!picked.success || !picked.bundle || !picked.preview) {
        if (picked.message) toast.info(picked.message)
        return
      }
      setPendingImport({
        bundle: picked.bundle,
        preview: picked.preview,
        filePath: picked.filePath ?? '',
        defaultDestination: destination,
      })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '读取记忆备份失败')
    } finally {
      setTransferBusy(false)
    }
  }, [])

  /**
   * 导入结束后刷新：概览总会变（字数、主题数、跨项目导入），正文只在草稿干净
   * 且导入写入了当前来源时才重读。草稿未保存时保留正文，保存时由 revision
   * 冲突保护拒绝覆盖他人写入。
   */
  const handleImported = React.useCallback((applied: MemoryImportApplied) => {
    refreshOverview()
    const importedWorkspaceSlug = applied.destination.kind === 'workspace'
      ? applied.destination.workspaceSlug
      : undefined
    const reloadNeeded = shouldReloadMemoryDocumentAfterImport({
      dirty: dirtyRef.current,
      currentWorkspaceSlug: workspaceSlug,
      importedWorkspaceSlug,
    })
    if (reloadNeeded) refreshDocument()
  }, [refreshDocument, refreshOverview, workspaceSlug])

  const openHit = React.useCallback((hit: MemorySearchResultItem) => {
    confirmDiscard(() => {
      setSource(hit.workspaceSlug ? { kind: 'workspace', slug: hit.workspaceSlug } : { kind: 'global' })
      setSelectedTarget(hit.target)
    })
  }, [confirmDiscard])

  const importProjectOptions = React.useMemo(() => overview?.projects ?? [], [overview])

  const currentImportDestination = React.useMemo<MemoryImportDestination>(() => (
    source.kind === 'workspace'
      ? { kind: 'workspace', workspaceSlug: source.slug }
      : { kind: 'global' }
  ), [source])

  const deleteDescription = document?.kind === 'project-theme'
    ? `将从项目索引移除 ${document.target} 的入口，并把主题文件归档到 memory/.archive/；不会直接抹掉正文。`
    : document?.kind === 'project-index'
      ? '将清空项目记忆索引正文，主题文件不会被删除；历史版本仍可恢复。'
      : '将清空全局画像正文；历史版本仍可恢复。'

  return (
    <div className="space-y-8">
      <SettingsSection
        title="记忆管理"
        description="Proma 记住的全局画像与项目记忆。可以查看每条记忆来自哪个项目，整理事实、编辑正文、删除或恢复历史，并按全局或单个项目导入导出。"
        action={(
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={transferBusy}
              onClick={() => handleExport({ kind: 'all' })}
            >
              <Download />
              导出全部
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={transferBusy}
              onClick={() => handlePickImport(currentImportDestination)}
            >
              {transferBusy ? <Loader2 className="animate-spin" /> : <Upload />}
              导入…
            </Button>
          </div>
        )}
      >
        {overviewError && (
          <SettingsCard divided={false} className="border-destructive/30 p-3 text-sm text-destructive">
            {overviewError}
          </SettingsCard>
        )}
        <div className="grid gap-3 md:grid-cols-2">
          <MemorySourceCard
            selected={source.kind === 'global'}
            title="全局画像"
            icon={<Globe2 size={16} />}
            meta={overview ? `${formatChars(overview.globalProfile.chars)} · 跨项目共享` : '加载中…'}
            path={overview?.globalProfilePath ?? '…'}
            disabled={!overview}
            onSelect={() => confirmDiscard(() => setSource({ kind: 'global' }))}
            onExport={() => handleExport({ kind: 'global' })}
            onImport={() => handlePickImport({ kind: 'global' })}
          />
          {overview?.projects.map((project) => (
            <MemorySourceCard
              key={project.slug}
              selected={source.kind === 'workspace' && source.slug === project.slug}
              title={project.name}
              icon={<Folder size={16} />}
              meta={
                project.totalChars > 0
                  ? `${project.themeCount} 个主题 · ${formatChars(project.totalChars)}`
                  : '暂无项目记忆'
              }
              path={project.memoryPath}
              detail={project.projectRootPath ? `项目根：${project.projectRootPath}` : 'Proma 托管项目'}
              onSelect={() => confirmDiscard(() => setSource({ kind: 'workspace', slug: project.slug }))}
              onExport={() => handleExport({ kind: 'workspace', workspaceSlug: project.slug })}
              onImport={() => handlePickImport({ kind: 'workspace', workspaceSlug: project.slug })}
            />
          ))}
        </div>
        {overview && overview.projects.length === 0 && (
          <p className="text-sm text-muted-foreground">还没有创建任何项目；新建项目后，它的记忆会出现在这里。</p>
        )}
      </SettingsSection>

      <SettingsSection
        title="检索"
        description="跨项目检索记忆正文；点击结果可直接跳到对应项目与文件。"
      >
        <SettingsCard divided={false} className="p-4 space-y-3">
          <div className="flex items-center gap-2">
            <div className="relative min-w-0 flex-1">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" size={14} />
              <Input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="检索记忆事实、路径或版本号…"
                className="pl-8"
              />
            </div>
            <div className="inline-flex flex-shrink-0 rounded-lg bg-muted p-1">
              {([
                { value: 'all', label: '全部项目' },
                { value: 'source', label: source.kind === 'global' ? '仅全局画像' : '全局 + 当前项目' },
              ] as const).map((option) => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => setSearchScope(option.value)}
                  className={cn(
                    'rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                    searchScope === option.value
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
          {searching && (
            <p className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="animate-spin" size={12} />
              检索中…
            </p>
          )}
          {!searching && query.trim() && hits.length === 0 && (
            <p className="text-xs text-muted-foreground">没有命中；检索按 2-gram 与完整 token 匹配，不做同义词联想。</p>
          )}
          {hits.length > 0 && (
            <div className="max-h-72 space-y-1.5 overflow-y-auto pr-1">
              {hits.map((hit) => (
                <button
                  key={`${hit.workspaceSlug ?? 'global'}:${hit.target}:${hit.line}`}
                  type="button"
                  onClick={() => openHit(hit)}
                  className="w-full rounded-md border border-border/50 px-2.5 py-2 text-left transition-colors hover:bg-muted/50"
                >
                  <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                    <Badge variant="outline" className="font-normal">{hit.projectName ?? '全局画像'}</Badge>
                    <span className="truncate font-mono">{hit.target}</span>
                    <span className="flex-shrink-0">第 {hit.line} 行</span>
                  </div>
                  <div className="mt-1 line-clamp-2 text-sm">{hit.text}</div>
                </button>
              ))}
            </div>
          )}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title={source.kind === 'global' ? '全局画像' : `${activeProject?.name ?? '项目'} · 记忆文件`}
        description={
          source.kind === 'global'
            ? '全局画像跨项目共享，常驻每轮上下文；建议保持在 5000 字符以内。'
            : `记忆目录：${activeProject?.memoryPath ?? ''}`
        }
      >
        <div className="flex flex-wrap gap-2">
          {targets.map((item) => (
            <button
              key={item.target}
              type="button"
              onClick={() => confirmDiscard(() => setSelectedTarget(item.target))}
              className={cn(
                'inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-sm transition-colors',
                effectiveTarget === item.target
                  ? 'border-primary/60 bg-primary/5 text-foreground'
                  : 'border-border/60 text-muted-foreground hover:bg-muted/40 hover:text-foreground',
              )}
            >
              <span>{item.kind === 'global-profile' ? '全局画像' : item.kind === 'project-index' ? '项目记忆索引' : item.target}</span>
              <span className="text-xs text-muted-foreground">{item.chars} 字</span>
              {item.budgetChars !== undefined && item.chars > item.budgetChars && (
                <span className="text-xs text-destructive">超预算</span>
              )}
            </button>
          ))}
          {targets.length === 0 && <p className="text-sm text-muted-foreground">该来源还没有记忆文件。</p>}
        </div>

        {documentReady && document && (
          <SettingsCard divided={false} className="p-4 space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium">{document.target === GLOBAL_PROFILE_TARGET ? '全局画像正文' : document.target}</span>
                  {document.budgetChars !== undefined && (
                    <Badge variant={overBudget ? 'destructive' : 'secondary'}>
                      {document.chars}/{document.budgetChars} 字符
                    </Badge>
                  )}
                </div>
                <div className="mt-1 truncate font-mono text-[11px] text-muted-foreground" title={document.path}>
                  {document.path}
                </div>
              </div>
              <Button
                size="sm"
                variant="ghost"
                className="flex-shrink-0 text-destructive hover:text-destructive"
                onClick={() => setDeleteOpen(true)}
              >
                <Trash2 />
                删除
              </Button>
            </div>

            <Textarea
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder="这个记忆文件还没有内容。可以直接写入 Markdown 正文，或使用下方的事实条目添加单条事实。"
              className="min-h-[260px] resize-y font-mono text-[13px] leading-relaxed"
            />

            <div className="flex items-center justify-between gap-3">
              <span className="text-xs text-muted-foreground">
                {dirty ? '有未保存的修改' : '已保存'}
                {overBudget && ' · 已超过常驻预算，建议迁移到主题文件'}
              </span>
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!dirty || saving}
                  onClick={() => setDraft(document.content)}
                >
                  <X />
                  放弃修改
                </Button>
                <Button size="sm" disabled={!dirty || saving} onClick={handleSave}>
                  {saving && <Loader2 className="animate-spin" />}
                  保存修改
                </Button>
              </div>
            </div>
          </SettingsCard>
        )}
      </SettingsSection>

      {documentReady && document && factsEnabled && (
        <SettingsSection
          title="事实条目"
          description="逐条整理以 “- ” 开头的记忆事实；修改与删除只影响命中那一行，仍会保留历史快照。"
        >
          <SettingsCard divided={false} className="p-4 space-y-3">
            {dirty && (
              <p className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-700 dark:text-amber-400">
                正文有未保存的修改；先保存或放弃，才能逐条整理事实，避免覆盖你的编辑。
              </p>
            )}
            {facts.length > 0 ? (
              <div className="divide-y divide-border/40">
                {facts.map((fact, index) => (
                  <div key={`${index}:${fact}`} className="flex items-start gap-2 py-2 first:pt-0 last:pb-0">
                    {editingFact?.match === fact ? (
                      <>
                        <Input
                          autoFocus
                          value={editingFact.value}
                          onChange={(event) => setEditingFact({ match: fact, value: event.target.value })}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                              event.preventDefault()
                              void handleSaveFactEdit()
                            }
                            if (event.key === 'Escape') setEditingFact(null)
                          }}
                          disabled={factBusy || dirty}
                          className="h-8 flex-1"
                        />
                        <Button size="sm" disabled={factBusy || dirty} onClick={handleSaveFactEdit}>保存</Button>
                        <Button size="sm" variant="ghost" disabled={factBusy} onClick={() => setEditingFact(null)}>取消</Button>
                      </>
                    ) : (
                      <>
                        <span className="min-w-0 flex-1 break-words text-sm leading-relaxed">{fact}</span>
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          aria-label="编辑这条事实"
                          disabled={factBusy || dirty}
                          onClick={() => setEditingFact({ match: fact, value: fact.slice(2) })}
                        >
                          <Pencil />
                        </Button>
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          aria-label="删除这条事实"
                          className="text-destructive hover:text-destructive"
                          disabled={factBusy || dirty}
                          onClick={() => setFactToDelete(fact)}
                        >
                          <Trash2 />
                        </Button>
                      </>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">这个文件还没有单条事实；可以在下方添加第一条。</p>
            )}

            <div className="flex items-center gap-2 border-t border-border/40 pt-3">
              <Input
                value={newFact}
                onChange={(event) => setNewFact(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    void handleAddFact()
                  }
                }}
                placeholder="添加一条事实：单行、可验证、会影响未来判断…"
                disabled={factBusy || dirty}
              />
              <Button size="sm" disabled={factBusy || dirty || !newFact.trim()} onClick={handleAddFact}>
                {factBusy ? <Loader2 className="animate-spin" /> : <Plus />}
                添加事实
              </Button>
            </div>
          </SettingsCard>
        </SettingsSection>
      )}

      <SettingsSection
        title="历史版本"
        description="每次保存或 Agent 写入前都会生成快照；恢复同样会先为当前正文留一份快照。"
      >
        <SettingsCard divided={false} className="p-2">
          {history.length === 0 ? (
            <p className="px-2 py-4 text-sm text-muted-foreground">这个文件还没有历史版本。</p>
          ) : (
            <div className="divide-y divide-border/40">
              {history.map((revision) => (
                <div key={revision.id} className="flex items-center gap-3 px-2 py-2.5">
                  <History className="flex-shrink-0 text-muted-foreground" size={14} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm">{revision.summary || '未命名快照'}</div>
                    <div className="mt-0.5 text-[11px] text-muted-foreground">
                      {formatTimestamp(revision.createdAt)} · {formatChars(revision.chars)}
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    className="flex-shrink-0"
                    disabled={restoringId !== null || dirty}
                    title={dirty ? '先保存或放弃正文修改，再恢复历史版本' : undefined}
                    onClick={() => handleRestore(revision)}
                  >
                    {restoringId === revision.id ? <Loader2 className="animate-spin" /> : <RotateCcw />}
                    恢复
                  </Button>
                </div>
              ))}
            </div>
          )}
        </SettingsCard>
      </SettingsSection>

      <AlertDialog
        open={pendingNavigation !== null}
        onOpenChange={(open) => { if (!open) setPendingNavigation(null) }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>放弃未保存的记忆修改？</AlertDialogTitle>
            <AlertDialogDescription>
              当前正文有未保存的修改，切换来源或文件后这些修改会丢失。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>留在当前文件</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const action = pendingNavigation
                setPendingNavigation(null)
                action?.()
              }}
            >
              放弃并切换
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除这个记忆目标？</AlertDialogTitle>
            <AlertDialogDescription>{deleteDescription}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>取消</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/92"
              disabled={deleting}
              onClick={(event) => {
                event.preventDefault()
                void handleDelete()
              }}
            >
              {deleting && <Loader2 className="animate-spin" />}
              确认删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={factToDelete !== null} onOpenChange={(open) => { if (!open) setFactToDelete(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除这条事实？</AlertDialogTitle>
            <AlertDialogDescription className="break-words">
              {factToDelete}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={factBusy}>取消</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/92"
              disabled={factBusy}
              onClick={(event) => {
                event.preventDefault()
                void handleDeleteFact()
              }}
            >
              {factBusy && <Loader2 className="animate-spin" />}
              删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <MemoryImportDialog
        open={pendingImport !== null}
        bundle={pendingImport?.bundle ?? null}
        preview={pendingImport?.preview ?? null}
        filePath={pendingImport?.filePath ?? ''}
        defaultDestination={pendingImport?.defaultDestination ?? { kind: 'global' }}
        projects={importProjectOptions}
        onOpenChange={(open) => { if (!open) setPendingImport(null) }}
        onImported={handleImported}
      />
    </div>
  )
}