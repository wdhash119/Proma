/**
 * 「记忆管理」设置页：查看记忆来自哪个项目，编辑正文、删除与导入导出。
 *
 * 所有写入都走主进程记忆服务（revision 乐观锁 + 历史快照 + 预算校验），
 * 界面只提供操作入口，不直接改文件。
 */

import * as React from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import {
  Code2,
  Download,
  History,
  List,
  Loader2,
  MoreHorizontal,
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { SettingsCard, SettingsSection } from './primitives'
import { MemoryImportDialog } from './MemoryImportDialog'
import { MemoryMcpSetupCard } from './MemoryMcpSetupCard'
import { MemoryEntryEditor } from './MemoryEntryEditor'
import { GlobalMemoryEmbeddingCard } from './GlobalMemoryEmbeddingCard'
import { MemoryDreamPanel } from '@/components/agent-skills/MemoryDreamPanel'
import { cn } from '@/lib/utils'

const GLOBAL_PROFILE_TARGET = 'global-profile'
const WORKSPACE_SOURCE_PREFIX = 'workspace:'

type MemorySource = { kind: 'global' } | { kind: 'workspace'; slug: string }

interface PendingImport {
  bundle: MemoryExportBundle
  preview: MemoryImportPreview
  filePath: string
  defaultDestination: MemoryImportDestination
}

interface PendingDeleteRevision {
  revision: MemoryRevisionItem
  /** 打开确认弹窗时锁定的来源，避免来源切换后删错项目的历史版本。 */
  workspaceSlug?: string
}

function formatChars(chars: number): string {
  return `${chars.toLocaleString('zh-CN')} 字`
}

function formatTimestamp(value: number): string {
  if (!value) return ''
  return new Date(value).toLocaleString('zh-CN', { hour12: false })
}

function sourceWorkspaceSlug(source: MemorySource): string | undefined {
  return source.kind === 'workspace' ? source.slug : undefined
}

function sourceKey(source: MemorySource): string {
  return source.kind === 'workspace' ? `${WORKSPACE_SOURCE_PREFIX}${source.slug}` : 'global'
}

function parseSourceKey(key: string): MemorySource {
  if (key.startsWith(WORKSPACE_SOURCE_PREFIX)) {
    return { kind: 'workspace', slug: key.slice(WORKSPACE_SOURCE_PREFIX.length) }
  }
  return { kind: 'global' }
}

function targetLabel(target: MemoryTargetSummary): string {
  return target.target === GLOBAL_PROFILE_TARGET ? '全局画像' : target.target
}

function targetOverBudget(target: MemoryTargetSummary): boolean {
  return target.budgetChars !== undefined && target.chars > target.budgetChars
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
  const [deletingRevisionId, setDeletingRevisionId] = React.useState<string | null>(null)
  const [pendingDeleteRevision, setPendingDeleteRevision] = React.useState<PendingDeleteRevision | null>(null)
  const [deleteOpen, setDeleteOpen] = React.useState(false)
  const [historyOpen, setHistoryOpen] = React.useState(false)
  const [editorMode, setEditorMode] = React.useState<'entries' | 'raw'>('entries')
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
  const lastOverviewTokenRef = React.useRef(-1)

  const refreshOverview = React.useCallback(() => setOverviewToken((value) => value + 1), [])
  const refreshDocument = React.useCallback(() => setReloadToken((value) => value + 1), [])
  /** 保存 / 删除 / 恢复历史都会同时改变概览与正文。 */
  const refresh = React.useCallback(() => {
    refreshOverview()
    refreshDocument()
  }, [refreshOverview, refreshDocument])

  React.useEffect(() => {
    // 切换当前工作区不再重复全量拉取所有项目概览，仅在首次初始化或 overviewToken 推进时刷新。
    if (initializedRef.current && lastOverviewTokenRef.current === overviewToken) return
    lastOverviewTokenRef.current = overviewToken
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
    }
    let cancelled = false
    Promise.all([
      window.electronAPI.readMemoryTarget(effectiveTarget, workspaceSlug),
      window.electronAPI.listMemoryHistory(effectiveTarget, workspaceSlug, 20),
    ]).then(([payload, revisions]) => {
      if (cancelled) return
      setDocument(payload)
      setDraft(payload.content)
      setHistory(revisions)
      setLoadedDocumentKey(loadKey)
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

  /** 手动删除历史版本后仅刷新历史列表；不重读当前正文，保留未保存草稿。 */
  const refreshHistory = React.useCallback(async (): Promise<void> => {
    if (!effectiveTarget) {
      setHistory([])
      return
    }
    const requestKey = `${workspaceSlug ?? 'global'}::${effectiveTarget}`
    try {
      const revisions = await window.electronAPI.listMemoryHistory(effectiveTarget, workspaceSlug, 20)
      if (loadedKeyRef.current === requestKey) setHistory(revisions)
    } catch (error) {
      console.error('[记忆管理] 刷新历史版本失败:', error)
    }
  }, [effectiveTarget, workspaceSlug])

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

  const handleDeleteRevision = React.useCallback(async () => {
    if (!pendingDeleteRevision || deletingRevisionId !== null) return
    const { revision, workspaceSlug: revisionWorkspaceSlug } = pendingDeleteRevision
    setDeletingRevisionId(revision.id)
    try {
      await window.electronAPI.deleteMemoryRevision({
        target: revision.target,
        id: revision.id,
        ...(revisionWorkspaceSlug ? { workspaceSlug: revisionWorkspaceSlug } : {}),
      })
      setHistory((prev) => prev.filter((item) => item.id !== revision.id))
      setPendingDeleteRevision(null)
      toast.success('已删除该历史版本')
      // 仅当弹窗锁定的来源仍是当前来源时重拉历史；不触碰正文/草稿。
      if ((revisionWorkspaceSlug ?? '') === (workspaceSlug ?? '') && revision.target === effectiveTarget) {
        void refreshHistory()
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '删除历史版本失败')
    } finally {
      setDeletingRevisionId(null)
    }
  }, [pendingDeleteRevision, deletingRevisionId, workspaceSlug, effectiveTarget, refreshHistory])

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

  const handleSourceChange = React.useCallback((key: string) => {
    // 选回当前来源不会替换草稿，不应该弹「放弃未保存修改」。
    if (key === sourceKey(source)) return
    confirmDiscard(() => setSource(parseSourceKey(key)))
  }, [confirmDiscard, source])

  const importProjectOptions = React.useMemo(() => overview?.projects ?? [], [overview])

  const currentImportDestination = React.useMemo<MemoryImportDestination>(() => (
    source.kind === 'workspace'
      ? { kind: 'workspace', workspaceSlug: source.slug }
      : { kind: 'global' }
  ), [source])

  const currentExportScope = React.useMemo<MemoryExportScope>(() => (
    source.kind === 'workspace'
      ? { kind: 'workspace', workspaceSlug: source.slug }
      : { kind: 'global' }
  ), [source])

  const deleteDescription = document?.kind === 'project-theme'
    ? `将从项目索引移除 ${document.target} 的入口，并把主题文件归档到 memory/.archive/；不会直接抹掉正文。`
    : document?.kind === 'project-index'
      ? '将清空项目记忆索引正文，主题文件不会被删除；历史版本仍可恢复。'
      : '将清空全局画像正文；历史版本仍可恢复。'

  const searchingFor = query.trim()
  const sourceDescription = source.kind === 'global'
    ? '全局画像跨项目共享，常驻每轮上下文；建议保持在 5000 字符以内。'
    : `记忆目录：${activeProject?.memoryPath ?? ''}`

  return (
    <div className="space-y-8">
      <SettingsSection
        title="记忆管理"
        description="Proma 记住的全局画像与项目记忆。可以查看每条记忆来自哪个项目，编辑正文、删除或恢复历史，并按全局或单个项目导入导出。"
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


        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={sourceKey(source)}
            onValueChange={handleSourceChange}
            disabled={!overview}
          >
            <SelectTrigger className="w-[260px]" aria-label="记忆来源">
              <SelectValue placeholder="选择记忆来源" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="global">
                {overview
                  ? `全局画像 · ${formatChars(overview.globalProfile.chars)}`
                  : '全局画像'}
              </SelectItem>
              {overview?.projects.map((project) => (
                <SelectItem key={project.slug} value={`${WORKSPACE_SOURCE_PREFIX}${project.slug}`}>
                  {project.totalChars > 0
                    ? `${project.name} · ${formatChars(project.totalChars)}`
                    : `${project.name} · 暂无记忆`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                size="sm"
                variant="outline"
                className="px-2"
                aria-label="来源操作"
                title="来源操作"
                disabled={transferBusy || !overview}
              >
                <MoreHorizontal />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-44">
              <DropdownMenuItem onSelect={() => void handleExport(currentExportScope)}>
                <Download />
                导出此来源
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void handlePickImport(currentImportDestination)}>
                <Upload />
                导入到此来源
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <div className="ml-auto flex min-w-0 flex-1 items-center justify-end gap-2">
            <div className="relative min-w-[160px] max-w-xs flex-1">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" size={14} />
              <Input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="检索记忆事实、路径或版本号…"
                className="pl-8"
                aria-label="检索记忆"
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
        </div>

        <div className="grid gap-4 md:h-[calc(100vh-300px)] md:max-h-[720px] md:min-h-[480px] md:grid-cols-[220px_minmax(0,1fr)] md:items-stretch">
          <SettingsCard divided={false} className="overflow-hidden p-0 md:h-full">
            <div className="flex h-full max-h-[420px] flex-col md:max-h-none">
              <div className="flex-shrink-0 px-3 pb-1 pt-2.5 text-[11px] font-medium text-muted-foreground">
                {searchingFor ? '检索结果' : (source.kind === 'global' ? '全局画像' : `${activeProject?.name ?? '项目'} · 文件`)}
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5">
                {searchingFor ? (
                  <div className="space-y-1.5 px-1 py-1">
                    {searching && (
                      <p className="flex items-center gap-2 px-1 py-2 text-xs text-muted-foreground">
                        <Loader2 className="animate-spin" size={12} />
                        检索中…
                      </p>
                    )}
                    {!searching && hits.length === 0 && (
                      <p className="px-1 py-2 text-xs text-muted-foreground">没有命中；检索按 2-gram 与完整 token 匹配，不做同义词联想。</p>
                    )}
                    {hits.map((hit) => (
                      <button
                        key={`${hit.workspaceSlug ?? 'global'}:${hit.target}:${hit.line}:${hit.matchRole ?? 'primary'}`}
                        type="button"
                        onClick={() => openHit(hit)}
                        className="w-full rounded-md border border-border/50 px-2 py-1.5 text-left transition-colors hover:bg-muted/50"
                      >
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                          <Badge variant="outline" className="font-normal">
                            {hit.projectName ?? (hit.workspaceSlug ? (activeProject?.name ?? hit.workspaceSlug) : '全局画像')}
                          </Badge>
                          {hit.matchRole === 'bridge' && (
                            <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-normal">
                              二跳桥接
                            </Badge>
                          )}
                          <span className="min-w-0 truncate font-mono">{hit.target}</span>
                          <span className="flex-shrink-0">第 {hit.line} 行</span>
                        </div>
                        {hit.matchRole === 'bridge' && hit.bridgedTargets && hit.bridgedTargets.length >= 2 && (
                          <div className="mt-0.5 truncate text-[10px] text-muted-foreground">
                            桥接：{hit.bridgedTargets.join(' ↔ ')}
                          </div>
                        )}
                        <div className="mt-1 line-clamp-2 text-xs">{hit.text}</div>
                      </button>
                    ))}
                  </div>
                ) : targets.length === 0 ? (
                  <p className="px-2 py-3 text-xs text-muted-foreground">该来源还没有记忆文件。</p>
                ) : (
                  <ul className="space-y-0.5">
                    {targets.map((item) => (
                      <li key={item.target}>
                        <button
                          type="button"
                          aria-pressed={effectiveTarget === item.target}
                          onClick={() => confirmDiscard(() => setSelectedTarget(item.target))}
                          className={cn(
                            'w-full rounded-md px-2 py-1.5 text-left transition-colors',
                            effectiveTarget === item.target
                              ? 'bg-primary/5 text-foreground'
                              : 'text-muted-foreground hover:bg-muted/40 hover:text-foreground',
                          )}
                        >
                          <span className="flex items-center gap-1.5">
                            <span className={cn('min-w-0 flex-1 truncate text-sm', effectiveTarget === item.target && 'font-medium')}>
                              {targetLabel(item)}
                            </span>
                            {item.kind === 'project-index' && (
                              <Badge variant="secondary" className="shrink-0 px-1 py-0 text-[10px] font-normal">索引</Badge>
                            )}
                          </span>
                          <span className="mt-0.5 block text-[11px] text-muted-foreground">
                            {formatChars(item.chars)}
                            {targetOverBudget(item) && <span className="text-destructive"> · 超预算</span>}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </SettingsCard>

          <div className="flex min-h-0 min-w-0 flex-col gap-2 md:h-full">
            <p className="text-xs text-muted-foreground">{sourceDescription}</p>
            {documentReady && document ? (
              <SettingsCard divided={false} className="flex min-h-0 flex-1 flex-col gap-3 p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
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
                  <div className="flex shrink-0 items-center gap-1.5">
                    <div className="inline-flex rounded-md bg-muted p-0.5" role="tablist" aria-label="编辑模式">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={editorMode === 'entries'}
                        onClick={() => setEditorMode('entries')}
                        className={cn(
                          'inline-flex items-center gap-1 rounded px-2 py-1 text-xs font-medium transition-colors',
                          editorMode === 'entries'
                            ? 'bg-background text-foreground shadow-sm'
                            : 'text-muted-foreground hover:text-foreground',
                        )}
                      >
                        <List className="size-3.5" />
                        按条目
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={editorMode === 'raw'}
                        onClick={() => setEditorMode('raw')}
                        className={cn(
                          'inline-flex items-center gap-1 rounded px-2 py-1 text-xs font-medium transition-colors',
                          editorMode === 'raw'
                            ? 'bg-background text-foreground shadow-sm'
                            : 'text-muted-foreground hover:text-foreground',
                        )}
                      >
                        <Code2 className="size-3.5" />
                        Markdown
                      </button>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 gap-1 px-2 text-xs"
                      onClick={() => setHistoryOpen(true)}
                    >
                      <History className="size-3.5" />
                      历史版本{history.length > 0 ? ` (${history.length})` : ''}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs text-destructive hover:text-destructive"
                      onClick={() => setDeleteOpen(true)}
                    >
                      <Trash2 className="size-3.5" />
                      删除
                    </Button>
                  </div>
                </div>

                {editorMode === 'entries' ? (
                  <MemoryEntryEditor
                    value={draft}
                    disabled={saving}
                    onChange={setDraft}
                  />
                ) : (
                  <Textarea
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                    placeholder="这个记忆文件还没有内容。可以直接写入 Markdown 正文。"
                    className="min-h-[260px] flex-1 resize-none font-mono text-[13px] leading-relaxed"
                  />
                )}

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
            ) : (
              <SettingsCard divided={false} className="flex min-h-[260px] items-center justify-center p-6 text-sm text-muted-foreground">
                {targets.length === 0 ? '该来源还没有记忆文件。' : '正在读取记忆正文…'}
              </SettingsCard>
            )}
          </div>
        </div>
      </SettingsSection>

      {/* 检索增强与工作区整理（位于记忆编辑器下方） */}
      <SettingsSection
        title="检索与记忆整理"
        description="配置全局语义检索、当前工作区的历史会话检索授权、后台整理（Dreaming）、图谱健康度与 FTS5 缓存。"
      >
        <GlobalMemoryEmbeddingCard />
        {workspaceSlug ? (
          <MemoryDreamPanel workspaceSlug={workspaceSlug} onApplied={refresh} hideGlobalEmbedding />
        ) : (
          <SettingsCard divided={false} className="px-4 py-3 text-xs text-muted-foreground">
            当前查看「全局画像」；在上方切换到具体项目工作区后，可配置该项目的历史会话检索授权、后台整理（Dreaming）、图谱健康度与 FTS5 缓存。
          </SettingsCard>
        )}
      </SettingsSection>

      {/* 跨工具共享（默认折叠，按需展开） */}
      <MemoryMcpSetupCard defaultCollapsed />

      {/* 历史版本弹窗 */}
      <Dialog open={historyOpen} onOpenChange={setHistoryOpen}>
        <DialogContent className="sm:max-w-[580px]">
          <DialogHeader>
            <DialogTitle>历史版本</DialogTitle>
            <DialogDescription>
              每次保存或 Agent 写入前都会生成快照；恢复同样会先为当前正文留一份快照。历史版本可手动删除，不影响当前正文。
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-[60vh] overflow-y-auto pr-1 scrollbar-thin">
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
                      <div className="flex flex-shrink-0 items-center gap-1.5">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={restoringId !== null || deletingRevisionId !== null || dirty}
                          title={dirty ? '先保存或放弃正文修改，再恢复历史版本' : undefined}
                          onClick={() => handleRestore(revision)}
                        >
                          {restoringId === revision.id ? <Loader2 className="animate-spin" /> : <RotateCcw />}
                          恢复
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="text-muted-foreground hover:text-destructive"
                          disabled={restoringId !== null || deletingRevisionId !== null}
                          title="删除这条历史版本（不影响当前正文）"
                          aria-label={`删除历史版本 ${revision.summary || formatTimestamp(revision.createdAt)}`}
                          onClick={() => setPendingDeleteRevision({
                            revision,
                            ...(workspaceSlug ? { workspaceSlug } : {}),
                          })}
                        >
                          {deletingRevisionId === revision.id ? <Loader2 className="animate-spin" /> : <Trash2 />}
                          删除
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </SettingsCard>
          </div>
        </DialogContent>
      </Dialog>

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

      <AlertDialog
        open={pendingDeleteRevision !== null}
        onOpenChange={(open) => {
          if (!open && deletingRevisionId === null) setPendingDeleteRevision(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除这条历史版本？</AlertDialogTitle>
            <AlertDialogDescription>
              仅删除这份历史快照，不会改动当前记忆正文或其他历史版本；删除后无法恢复。
              {pendingDeleteRevision && (
                <span className="mt-2 block truncate text-foreground/80">
                  {pendingDeleteRevision.revision.summary || '未命名快照'} · {formatTimestamp(pendingDeleteRevision.revision.createdAt)}
                </span>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deletingRevisionId !== null}>取消</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/92"
              disabled={deletingRevisionId !== null}
              onClick={(event) => {
                event.preventDefault()
                void handleDeleteRevision()
              }}
            >
              {deletingRevisionId !== null && <Loader2 className="animate-spin" />}
              确认删除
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
