/**
 * SearchDialog - 全局搜索 Dialog（P2 重构）
 *
 * 浮动搜索面板，支持：
 * - 150ms 防抖实时搜索；Enter 立即触发 / 打开选中项，IME composition 期间不触发
 * - CJK 单字可搜（ASCII 仍至少 2 个字符）
 * - 多域轻量 Tab：全部 / 会话 / 记忆 / 文件；筛选条：当前工作区 / 包含归档 / 角色 / 时间范围
 * - 会话结果合并标题命中与正文命中（标题高亮 + 摘要行 + 命中条数角标）
 * - 点击正文命中打开会话并跳转高亮对应 messageId
 * - Agent 搜索兜底路径使用当前 Agent 渠道，并引导 Agent 使用受控检索工具
 */

import * as React from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import { Search, X, Bot, Archive, Loader2, Brain, FileText } from 'lucide-react'
import { Dialog, DialogContent, DialogPortal, DialogTitle } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import { searchDialogOpenAtom } from '@/atoms/search-atoms'
import { channelsAtom } from '@/atoms/channel-atoms'
import {
  agentSessionsAtom,
  agentWorkspacesAtom,
  agentChannelIdAtom,
  agentPendingPromptAtom,
  currentAgentWorkspaceIdAtom,
} from '@/atoms/agent-atoms'
import { activeViewAtom } from '@/atoms/active-view'
import { settingsOpenAtom, settingsTabAtom } from '@/atoms/settings-tab'
import { useOpenSession } from '@/hooks/useOpenSession'
import { useCreateSession } from '@/hooks/useCreateSession'
import { sessionHoverPreviewEnabledAtom } from '@/atoms/ui-preferences'
import { useSessionMiniMapHover } from '@/components/session-preview/SessionMiniMapHover'
import { lazyNamed, SilentLoadBoundary } from '@/components/lazy/LazyPanel'
import type {
  AgentMessageSearchResult,
  FileIndexEntry,
  MemorySearchResultItem,
} from '@proma/shared'
import { findBestSearchMatch, isSearchQueryLongEnough } from '@proma/shared'
import {
  SEARCH_DIALOG_DEBOUNCE_MS,
  buildTitleCandidates,
  createDebouncedSearchTrigger,
  filterMemoryHitsForWorkspace,
  mergeSessionSearchResults,
  resolveSearchSinceMs,
  type DebouncedSearchTrigger,
  type MergedSessionSearchResult,
  type SearchDomainTab,
  type SearchRoleFilter,
  type SearchTimeRange,
} from '@/lib/search-dialog-logic'

// 悬浮迷你地图依赖 react-markdown，只在对应结果项悬浮时加载。
const SessionMiniMapPopover = lazyNamed(() => import('@/components/session-preview/SessionMiniMapPopover'), 'SessionMiniMapPopover')

const DOMAIN_TABS: Array<{ value: SearchDomainTab; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'sessions', label: '会话' },
  { value: 'memory', label: '记忆' },
  { value: 'files', label: '文件' },
]

const ROLE_OPTIONS: Array<{ value: SearchRoleFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'user', label: '用户' },
  { value: 'assistant', label: '助手' },
]

const TIME_RANGE_OPTIONS: Array<{ value: SearchTimeRange; label: string }> = [
  { value: '7d', label: '7 天' },
  { value: '30d', label: '30 天' },
  { value: 'all', label: '全部' },
]

type FlatSearchItem =
  | { kind: 'session'; key: string; result: MergedSessionSearchResult }
  | { kind: 'memory'; key: string; item: MemorySearchResultItem }
  | { kind: 'file'; key: string; entry: FileIndexEntry }

/** 高亮文本中的匹配部分 */
function HighlightText({ text, query }: { text: string; query: string }): React.ReactElement {
  const match = findBestSearchMatch(text, query)
  if (!match) return <>{text}</>

  const before = text.slice(0, match.matchStart)
  const matchedText = text.slice(match.matchStart, match.matchStart + match.matchLength)
  const after = text.slice(match.matchStart + match.matchLength)

  return (
    <>
      {before}
      <mark className="bg-primary/20 text-foreground rounded-sm px-0.5">{matchedText}</mark>
      {after}
    </>
  )
}

/** 高亮 snippet 中的匹配部分（使用预计算位置） */
function HighlightSnippet({ snippet, matchStart, matchLength }: {
  snippet: string
  matchStart: number
  matchLength: number
}): React.ReactElement {
  if (matchStart < 0 || matchStart >= snippet.length) return <>{snippet}</>

  const before = snippet.slice(0, matchStart)
  const match = snippet.slice(matchStart, matchStart + matchLength)
  const after = snippet.slice(matchStart + matchLength)

  return (
    <>
      {before}
      <mark className="bg-primary/20 text-foreground rounded-sm px-0.5">{match}</mark>
      {after}
    </>
  )
}

interface SessionResultRowProps {
  result: MergedSessionSearchResult
  index: number
  isSelected: boolean
  committedQuery: string
  miniMapDisabled?: boolean
  workspaceName?: string
  onSelect: (result: MergedSessionSearchResult) => void
  onHover: (index: number) => void
}

function SessionResultRow({
  result,
  index,
  isSelected,
  committedQuery,
  miniMapDisabled,
  workspaceName,
  onSelect,
  onHover,
}: SessionResultRowProps): React.ReactElement {
  const preview = useSessionMiniMapHover(400, miniMapDisabled)
  const hasHits = result.hits.length > 0

  return (
    <>
      <button
        ref={preview.setAnchorRef}
        data-index={index}
        onClick={() => onSelect(result)}
        onMouseEnter={() => {
          onHover(index)
          preview.handleMouseEnter()
        }}
        onMouseLeave={preview.handleMouseLeave}
        className={cn(
          'w-full px-4 py-2 text-left transition-colors',
          hasHits ? 'flex flex-col gap-0.5' : 'flex items-center gap-2.5',
          isSelected ? 'bg-primary/10' : 'hover:bg-foreground/[0.04]',
          result.archived && 'opacity-60',
        )}
      >
        <div className="flex items-center gap-2.5">
          <Bot size={14} className="flex-shrink-0 text-blue-500/70" />
          <span className="flex-1 min-w-0 truncate text-[13px] text-foreground/80">
            {result.titleMatched
              ? <HighlightText text={result.title} query={committedQuery} />
              : result.title}
          </span>
          {result.hitCount > 0 && (
            <span className="flex-shrink-0 px-1.5 py-0 rounded-full bg-primary/10 text-[10px] leading-4 text-primary/80 font-medium">
              {result.hitCount} 条命中
            </span>
          )}
          {workspaceName && (
            <span className="flex-shrink-0 px-1.5 py-0 rounded-full bg-foreground/[0.06] text-[10px] leading-4 text-foreground/40 font-medium truncate max-w-[80px]">
              {workspaceName}
            </span>
          )}
          {result.archived && (
            <Archive size={12} className="flex-shrink-0 text-foreground/30" />
          )}
        </div>
        {result.hits.map((hit) => (
          <div
            key={`${result.sessionId}-${hit.messageId}`}
            className="pl-[22px] text-[12px] text-foreground/55 truncate"
          >
            <span className="mr-1 text-foreground/35">{hit.role === 'user' ? '用户' : '助手'}</span>
            <HighlightSnippet snippet={hit.snippet} matchStart={hit.matchStart} matchLength={hit.matchLength} />
          </div>
        ))}
      </button>
      {preview.isOpen && (
        <SilentLoadBoundary name="SessionMiniMapPopover">
          <React.Suspense fallback={null}>
            <SessionMiniMapPopover
              target={{
                type: 'agent',
                sessionId: result.sessionId,
                title: result.title,
                workspaceName,
              }}
              anchorRef={preview.anchorRef}
              open={preview.isOpen}
              isLeaving={preview.isLeaving}
              onMouseEnter={preview.handlePanelMouseEnter}
              onMouseLeave={preview.handlePanelMouseLeave}
            />
          </React.Suspense>
        </SilentLoadBoundary>
      )}
    </>
  )
}

interface MemoryResultRowProps {
  item: MemorySearchResultItem
  index: number
  isSelected: boolean
  committedQuery: string
  onSelect: () => void
  onHover: (index: number) => void
}

function MemoryResultRow({
  item,
  index,
  isSelected,
  committedQuery,
  onSelect,
  onHover,
}: MemoryResultRowProps): React.ReactElement {
  return (
    <button
      data-index={index}
      onClick={onSelect}
      onMouseEnter={() => onHover(index)}
      className={cn(
        'w-full px-4 py-2 text-left flex flex-col gap-0.5 transition-colors',
        isSelected ? 'bg-primary/10' : 'hover:bg-foreground/[0.04]',
      )}
    >
      <div className="flex items-center gap-2.5">
        <Brain size={14} className="flex-shrink-0 text-purple-500/70" />
        <span className="flex-1 min-w-0 truncate text-[13px] text-foreground/80">
          {item.heading ?? item.source}
        </span>
        <span className="flex-shrink-0 px-1.5 py-0 rounded-full bg-foreground/[0.06] text-[10px] leading-4 text-foreground/40 font-medium truncate max-w-[160px]">
          {item.source}
        </span>
      </div>
      <div className="pl-[22px] text-[12px] text-foreground/55 truncate">
        <HighlightText text={item.text} query={committedQuery} />
      </div>
    </button>
  )
}

interface FileResultRowProps {
  entry: FileIndexEntry
  index: number
  isSelected: boolean
  committedQuery: string
  onSelect: () => void
  onHover: (index: number) => void
}

function FileResultRow({
  entry,
  index,
  isSelected,
  committedQuery,
  onSelect,
  onHover,
}: FileResultRowProps): React.ReactElement {
  return (
    <button
      data-index={index}
      onClick={onSelect}
      onMouseEnter={() => onHover(index)}
      className={cn(
        'w-full px-4 py-2 text-left flex flex-col gap-0.5 transition-colors',
        isSelected ? 'bg-primary/10' : 'hover:bg-foreground/[0.04]',
      )}
    >
      <div className="flex items-center gap-2.5">
        <FileText size={14} className="flex-shrink-0 text-foreground/45" />
        <span className="flex-1 min-w-0 truncate text-[13px] text-foreground/80">
          <HighlightText text={entry.name} query={committedQuery} />
        </span>
        {entry.type === 'dir' && (
          <span className="flex-shrink-0 px-1.5 py-0 rounded-full bg-foreground/[0.06] text-[10px] leading-4 text-foreground/40 font-medium">
            目录
          </span>
        )}
      </div>
      <div className="pl-[22px] text-[12px] text-foreground/50 truncate">
        {entry.path}
      </div>
    </button>
  )
}

interface FilterOptionProps {
  active: boolean
  onClick: () => void
  children: React.ReactNode
}

function FilterOption({ active, onClick, children }: FilterOptionProps): React.ReactElement {
  return (
    <button
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        'px-1.5 py-0.5 rounded text-[11px] font-medium transition-colors',
        active
          ? 'bg-primary/15 text-primary'
          : 'text-foreground/45 hover:text-foreground/70 hover:bg-foreground/[0.05]',
      )}
    >
      {children}
    </button>
  )
}

export function SearchDialog(): React.ReactElement {
  const [open, setOpen] = useAtom(searchDialogOpenAtom)
  const agentSessions = useAtomValue(agentSessionsAtom)
  const sessionHoverPreviewEnabled = useAtomValue(sessionHoverPreviewEnabledAtom)
  const agentWorkspaces = useAtomValue(agentWorkspacesAtom)
  const currentWorkspaceId = useAtomValue(currentAgentWorkspaceIdAtom)
  const channels = useAtomValue(channelsAtom)
  const currentAgentChannelId = useAtomValue(agentChannelIdAtom)
  const setAgentPendingPrompt = useSetAtom(agentPendingPromptAtom)
  const setActiveView = useSetAtom(activeViewAtom)
  const setSettingsOpen = useSetAtom(settingsOpenAtom)
  const setSettingsTab = useSetAtom(settingsTabAtom)
  const openSession = useOpenSession()
  const { createAgent } = useCreateSession()

  const currentWorkspace = React.useMemo(
    () => agentWorkspaces.find((workspace) => workspace.id === currentWorkspaceId),
    [agentWorkspaces, currentWorkspaceId],
  )

  const workspaceNameMap = React.useMemo(() => {
    const map = new Map<string, string>()
    for (const w of agentWorkspaces) map.set(w.id, w.name)
    return map
  }, [agentWorkspaces])

  const getAgentWorkspaceName = React.useCallback((sessionId: string): string | undefined => {
    const session = agentSessions.find((s) => s.id === sessionId)
    if (!session?.workspaceId) return undefined
    return workspaceNameMap.get(session.workspaceId)
  }, [agentSessions, workspaceNameMap])

  // 查询与筛选状态
  const [query, setQuery] = React.useState('')
  const [committedQuery, setCommittedQuery] = React.useState('')
  const [domain, setDomain] = React.useState<SearchDomainTab>('all')
  const [onlyCurrentWorkspace, setOnlyCurrentWorkspace] = React.useState(false)
  const [includeArchived, setIncludeArchived] = React.useState(false)
  const [roleFilter, setRoleFilter] = React.useState<SearchRoleFilter>('all')
  const [timeRange, setTimeRange] = React.useState<SearchTimeRange>('all')

  const [sessionResults, setSessionResults] = React.useState<MergedSessionSearchResult[]>([])
  const [memoryResults, setMemoryResults] = React.useState<MemorySearchResultItem[]>([])
  const [fileEntries, setFileEntries] = React.useState<FileIndexEntry[]>([])
  const [selectedIndex, setSelectedIndex] = React.useState(0)
  const [loading, setLoading] = React.useState(false)
  const [hasSearched, setHasSearched] = React.useState(false)
  const [workspaceFilesPath, setWorkspaceFilesPath] = React.useState<string | null>(null)

  const inputRef = React.useRef<HTMLInputElement>(null)
  const listRef = React.useRef<HTMLDivElement>(null)
  const isComposingRef = React.useRef(false)
  // 用 ref 持有当前请求的 token，发起新请求时使旧请求结果作废
  const searchTokenRef = React.useRef(0)

  const workspaceSlug = currentWorkspace?.slug ?? null
  const projectRootPath = currentWorkspace?.projectRootPath ?? null

  // 文件域仅复用现有 searchWorkspaceFiles 签名，根路径按当前工作区解析
  React.useEffect(() => {
    let cancelled = false
    setWorkspaceFilesPath(null)
    if (!workspaceSlug) return
    window.electronAPI
      .getWorkspaceFilesPath(workspaceSlug)
      .then((path) => {
        if (!cancelled) setWorkspaceFilesPath(path)
      })
      .catch(() => {
        if (!cancelled) setWorkspaceFilesPath(null)
      })
    return () => { cancelled = true }
  }, [workspaceSlug, projectRootPath])

  const runSearch = React.useCallback(async (rawQuery?: string) => {
    const q = (rawQuery ?? query).trim()
    if (!isSearchQueryLongEnough(q)) {
      searchTokenRef.current += 1
      setCommittedQuery('')
      setHasSearched(false)
      setSessionResults([])
      setMemoryResults([])
      setFileEntries([])
      setLoading(false)
      setSelectedIndex(0)
      return
    }

    const token = ++searchTokenRef.current
    setCommittedQuery(q)
    setHasSearched(true)
    setLoading(true)
    setSelectedIndex(0)

    const sinceMs = resolveSearchSinceMs(timeRange)
    const scopedWorkspaceId = onlyCurrentWorkspace ? currentWorkspaceId ?? undefined : undefined
    const includeSessions = domain === 'all' || domain === 'sessions'
    const includeMemory = domain === 'all' || domain === 'memory'
    const includeFiles = domain === 'all' || domain === 'files'

    const titleCandidates = includeSessions
      ? buildTitleCandidates({
          sessions: agentSessions,
          matchesTitle: (title, term) => findBestSearchMatch(title, term) !== null,
          query: q,
          workspaceId: currentWorkspaceId,
          onlyCurrentWorkspace,
          includeArchived,
          ...(sinceMs !== undefined ? { sinceMs } : {}),
        })
      : []

    // 多域按需并行请求，单个域失败不影响其他域展示
    const contentPromise: Promise<AgentMessageSearchResult[]> = includeSessions
      ? window.electronAPI.searchAgentSessionMessages({
          query: q,
          ...(scopedWorkspaceId ? { workspaceId: scopedWorkspaceId } : {}),
          includeArchived,
          ...(roleFilter !== 'all' ? { role: roleFilter } : {}),
          ...(sinceMs !== undefined ? { since: sinceMs } : {}),
        }).catch((error) => {
          console.error('[搜索] 会话内容搜索失败:', error)
          return []
        })
      : Promise.resolve([])

    const memoryPromise: Promise<MemorySearchResultItem[]> = includeMemory
      ? window.electronAPI.searchAllMemory(q, 20).catch((error) => {
          console.error('[搜索] 记忆搜索失败:', error)
          return []
        })
      : Promise.resolve([])

    const filePromise: Promise<FileIndexEntry[]> = includeFiles && workspaceFilesPath
      ? window.electronAPI.searchWorkspaceFiles(workspaceFilesPath, q, 20)
          .then((result) => result.entries)
          .catch((error) => {
            console.error('[搜索] 文件搜索失败:', error)
            return []
          })
      : Promise.resolve([])

    try {
      const [contentHits, memoryItems, files] = await Promise.all([contentPromise, memoryPromise, filePromise])
      if (token !== searchTokenRef.current) return
      const merged = mergeSessionSearchResults(
        titleCandidates,
        contentHits.map((hit) => ({
          sessionId: hit.sessionId,
          sessionTitle: hit.sessionTitle,
          messageId: hit.messageId,
          role: hit.role,
          snippet: hit.snippet,
          matchStart: hit.matchStart,
          matchLength: hit.matchLength,
          ...(hit.archived !== undefined ? { archived: hit.archived } : {}),
        })),
      )
      setSessionResults(merged)
      setMemoryResults(filterMemoryHitsForWorkspace(memoryItems, workspaceSlug, onlyCurrentWorkspace))
      setFileEntries(files)
    } finally {
      if (token === searchTokenRef.current) setLoading(false)
    }
  }, [
    query,
    agentSessions,
    currentWorkspaceId,
    onlyCurrentWorkspace,
    includeArchived,
    roleFilter,
    timeRange,
    domain,
    workspaceSlug,
    workspaceFilesPath,
  ])

  const runSearchRef = React.useRef<(rawQuery?: string) => Promise<void>>(async () => {})
  runSearchRef.current = runSearch

  const debounceRef = React.useRef<DebouncedSearchTrigger | null>(null)
  if (!debounceRef.current) {
    debounceRef.current = createDebouncedSearchTrigger(() => {
      void runSearchRef.current()
    }, SEARCH_DIALOG_DEBOUNCE_MS)
  }

  const handleInputChange = React.useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    setQuery(e.target.value)
  }, [])

  const handleCompositionStart = React.useCallback(() => {
    isComposingRef.current = true
    debounceRef.current?.cancel()
  }, [])

  const handleCompositionEnd = React.useCallback((e: React.CompositionEvent<HTMLInputElement>) => {
    isComposingRef.current = false
    const nextValue = e.currentTarget.value
    if (isSearchQueryLongEnough(nextValue)) {
      debounceRef.current?.schedule()
    }
  }, [])

  const handleClearQuery = React.useCallback(() => {
    debounceRef.current?.cancel()
    setQuery('')
    setCommittedQuery('')
    setSessionResults([])
    setMemoryResults([])
    setFileEntries([])
    setHasSearched(false)
    setSelectedIndex(0)
    searchTokenRef.current += 1
    setLoading(false)
    inputRef.current?.focus()
  }, [])

  // 实时搜索：查询词或筛选条变化后 150ms 自动触发；IME composition 期间等待 compositionend
  React.useEffect(() => {
    if (!open) return
    if (isComposingRef.current) return
    const trimmed = query.trim()
    if (!isSearchQueryLongEnough(trimmed)) {
      debounceRef.current?.cancel()
      searchTokenRef.current += 1
      setCommittedQuery('')
      setHasSearched(false)
      setSessionResults([])
      setMemoryResults([])
      setFileEntries([])
      setLoading(false)
      setSelectedIndex(0)
      return
    }
    debounceRef.current?.schedule()
    return () => { debounceRef.current?.cancel() }
  }, [open, query, domain, onlyCurrentWorkspace, includeArchived, roleFilter, timeRange, workspaceFilesPath, currentWorkspaceId, agentSessions])

  const handleAgentSearch = React.useCallback(async () => {
    const q = query.trim()
    if (!isSearchQueryLongEnough(q)) return

    // 不再依赖硬编码模型：沿用用户当前 Agent 渠道，缺省回退到首个可用渠道
    const channelId = currentAgentChannelId ?? channels.find((c) => c.enabled)?.id

    const prompt = `请帮我在 Proma 的历史会话与记忆中查找与下面描述相关的内容：

"${q}"

请优先使用受控检索工具完成检索：
1. 先调用 TranscriptSearch 检索历史会话消息；可围绕描述做语义扩展，换 2-3 组关键词复查。
2. 需要用户偏好、项目背景或跨会话知识时调用 MemorySearch。
3. 不要直接扫描 ~/.proma/agent-sessions/ 目录下的原始 .jsonl 文件；受控工具无结果时再换关键词复查。

输出要求：
- 按相关性列出相关会话的标题、命中的消息摘要与 messageId（记忆命中给出主题文件/来源）；
- 明确标注来源是「会话」还是「记忆」；
- 保持简洁，方便用户回到原会话核对。`

    const sessionId = await createAgent(channelId ? { channelId } : undefined)
    if (!sessionId) return

    setAgentPendingPrompt({ sessionId, message: prompt })
    setOpen(false)
    setActiveView('conversations')
  }, [query, currentAgentChannelId, channels, createAgent, setAgentPendingPrompt, setOpen, setActiveView])

  const flatItems = React.useMemo<FlatSearchItem[]>(() => {
    const items: FlatSearchItem[] = []
    if (domain === 'all' || domain === 'sessions') {
      for (const result of sessionResults) {
        items.push({ kind: 'session', key: `session-${result.sessionId}`, result })
      }
    }
    if (domain === 'all' || domain === 'memory') {
      memoryResults.forEach((item, index) => {
        items.push({ kind: 'memory', key: `memory-${index}-${item.target}-${item.line}`, item })
      })
    }
    if (domain === 'all' || domain === 'files') {
      fileEntries.forEach((entry, index) => {
        items.push({ kind: 'file', key: `file-${index}-${entry.path}`, entry })
      })
    }
    return items
  }, [domain, sessionResults, memoryResults, fileEntries])

  React.useEffect(() => {
    setSelectedIndex((prev) => (prev < flatItems.length ? prev : 0))
  }, [flatItems.length])

  const navigateToSession = React.useCallback((result: MergedSessionSearchResult) => {
    setOpen(false)
    setActiveView('conversations')
    const session = agentSessions.find((s) => s.id === result.sessionId)
    const firstHit = result.hits[0]
    openSession(
      'agent',
      result.sessionId,
      session?.title ?? result.title,
      firstHit
        ? { targetMessageId: firstHit.messageId, targetQuery: committedQuery }
        : undefined,
    )
  }, [setOpen, setActiveView, openSession, agentSessions, committedQuery])

  const handleOpenItem = React.useCallback((item: FlatSearchItem) => {
    if (item.kind === 'session') {
      navigateToSession(item.result)
      return
    }
    if (item.kind === 'memory') {
      setOpen(false)
      setSettingsTab('memory')
      setSettingsOpen(true)
      return
    }
    setOpen(false)
    window.electronAPI
      .showItemInFolder(item.entry.path, workspaceFilesPath ? [workspaceFilesPath] : undefined)
      .catch(() => { /* 文件打开失败不影响搜索面板 */ })
  }, [navigateToSession, setOpen, setSettingsTab, setSettingsOpen, workspaceFilesPath])

  /**
   * Enter 键语义：
   * - 输入法 composition 中 → 让浏览器处理（确认候选词），不做任何事
   * - 用户改了搜索词、或还没搜过 → 立即触发搜索（跳过 150ms 防抖）
   * - 否则（搜索词未变且有结果）→ 打开当前选中项
   */
  const handleKeyDown = React.useCallback((e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      if (isComposingRef.current || e.nativeEvent.isComposing) return
      e.preventDefault()
      const trimmed = query.trim()
      if (!isSearchQueryLongEnough(trimmed)) return
      debounceRef.current?.cancel()
      const isQueryDirty = trimmed !== committedQuery
      if (isQueryDirty || !hasSearched) {
        void runSearch()
      } else if (flatItems[selectedIndex]) {
        handleOpenItem(flatItems[selectedIndex]!)
      }
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      setSelectedIndex((prev) => Math.min(prev + 1, Math.max(flatItems.length - 1, 0)))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setSelectedIndex((prev) => Math.max(prev - 1, 0))
    }
  }, [query, committedQuery, hasSearched, flatItems, selectedIndex, runSearch, handleOpenItem])

  // 自动滚动选中项到可视区域
  React.useEffect(() => {
    const list = listRef.current
    if (!list) return
    const selected = list.querySelector(`[data-index="${selectedIndex}"]`)
    if (selected) {
      selected.scrollIntoView({ block: 'nearest' })
    }
  }, [selectedIndex])

  // 打开时重置查询与结果并聚焦
  React.useEffect(() => {
    if (open) {
      debounceRef.current?.cancel()
      searchTokenRef.current += 1
      setQuery('')
      setCommittedQuery('')
      setSessionResults([])
      setMemoryResults([])
      setFileEntries([])
      setHasSearched(false)
      setSelectedIndex(0)
      setLoading(false)
      setTimeout(() => inputRef.current?.focus(), 50)
    }
  }, [open])

  const trimmedQuery = query.trim()
  const canSearch = isSearchQueryLongEnough(trimmedQuery)
  const isQueryDirty = trimmedQuery !== committedQuery

  const renderRows = (): React.ReactElement[] => {
    const rows: React.ReactElement[] = []
    let lastKind: FlatSearchItem['kind'] | null = null
    flatItems.forEach((item, index) => {
      if (item.kind !== lastKind) {
        lastKind = item.kind
        const label = item.kind === 'session'
          ? '会话'
          : item.kind === 'memory'
            ? '记忆'
            : '文件（当前工作区）'
        rows.push(
          <div
            key={`section-${item.kind}`}
            className="px-4 pt-2 pb-1 text-[11px] font-medium text-foreground/40 select-none"
          >
            {label}
          </div>,
        )
      }
      if (item.kind === 'session') {
        const result = item.result
        rows.push(
          <SessionResultRow
            key={item.key}
            result={result}
            index={index}
            isSelected={selectedIndex === index}
            committedQuery={committedQuery}
            miniMapDisabled={!sessionHoverPreviewEnabled}
            workspaceName={getAgentWorkspaceName(result.sessionId)}
            onSelect={navigateToSession}
            onHover={setSelectedIndex}
          />,
        )
        return
      }
      if (item.kind === 'memory') {
        rows.push(
          <MemoryResultRow
            key={item.key}
            item={item.item}
            index={index}
            isSelected={selectedIndex === index}
            committedQuery={committedQuery}
            onSelect={() => handleOpenItem(item)}
            onHover={setSelectedIndex}
          />,
        )
        return
      }
      rows.push(
        <FileResultRow
          key={item.key}
          entry={item.entry}
          index={index}
          isSelected={selectedIndex === index}
          committedQuery={committedQuery}
          onSelect={() => handleOpenItem(item)}
          onHover={setSelectedIndex}
        />,
      )
    })
    return rows
  }

  return (
    <Dialog open={open} onOpenChange={setOpen} modal={false}>
      {/* 非交互式背景遮罩：modal=false 时 Radix 不渲染原生 overlay（避免拦截 hover 预览的事件），
       * 这里手动通过 DialogPortal 在 document.body 渲染一个 pointer-events-none 的 blur 层——
       * Portal 是关键：直接渲染会被父级 stacking context（如 MainContentPanel）困住，导致只覆盖到
       * 左侧栏；用 Portal 后 fixed inset-0 真正覆盖整个视口。
       * z-[99] 在 DialogContent (z-[100]) 之下，在所有 app 内容之上。
       */}
      {open && (
        <DialogPortal>
          <div
            aria-hidden
            className="fixed inset-0 z-[99] bg-black/40 pointer-events-none animate-in fade-in-0 duration-150"
          />
        </DialogPortal>
      )}
      <DialogContent
        hideClose
        className="w-[min(56rem,calc(100vw_-_2rem))] max-w-[calc(100vw_-_2rem)] p-0 gap-0 overflow-hidden"
        aria-describedby={undefined}
      >
        <DialogTitle className="sr-only">搜索会话、记忆与文件</DialogTitle>
        {/* 搜索输入框 */}
        <div className="flex items-center gap-2 px-4 py-3 border-b border-border/50">
          <Search size={16} className="text-foreground/40 flex-shrink-0" />
          <input
            ref={inputRef}
            value={query}
            onChange={handleInputChange}
            onCompositionStart={handleCompositionStart}
            onCompositionEnd={handleCompositionEnd}
            onKeyDown={handleKeyDown}
            placeholder="搜索会话、记忆与文件（实时检索，中文可单字）"
            className="min-w-0 flex-1 bg-transparent text-[14px] text-foreground placeholder:text-foreground/40 outline-none"
          />
          {query && (
            <button
              onClick={handleClearQuery}
              title="清空"
              className="p-0.5 rounded text-foreground/30 hover:text-foreground/60 transition-colors"
            >
              <X size={14} />
            </button>
          )}
          <button
            onClick={() => {
              debounceRef.current?.cancel()
              void runSearch()
            }}
            disabled={!canSearch || loading}
            className={cn(
              'flex shrink-0 items-center gap-1 px-2 py-1 rounded text-[12px] font-medium transition-colors',
              canSearch && !loading
                ? 'bg-primary text-primary-foreground hover:bg-primary/90'
                : 'bg-foreground/[0.06] text-foreground/30 cursor-not-allowed',
            )}
          >
            {loading ? <Loader2 size={12} className="animate-spin" /> : <Search size={12} />}
            <span>搜索</span>
          </button>
          <button
            onClick={() => void handleAgentSearch()}
            disabled={!canSearch}
            title="适合在精准搜索找不到的情况下使用，Agent 会优先通过 TranscriptSearch / MemorySearch 做语义扩展检索"
            className={cn(
              'flex shrink-0 items-center gap-1 px-2 py-1 rounded text-[12px] font-medium transition-colors',
              canSearch
                ? 'bg-blue-500/10 text-blue-500 hover:bg-blue-500/20'
                : 'bg-foreground/[0.06] text-foreground/30 cursor-not-allowed',
            )}
          >
            <Bot size={12} />
            <span>Agent 搜索</span>
          </button>
        </div>

        {/* 多域 Tab 与筛选条 */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2 border-b border-border/40 text-[11px]">
          <div className="flex items-center gap-0.5 rounded-md bg-foreground/[0.04] p-0.5">
            {DOMAIN_TABS.map((tab) => (
              <FilterOption
                key={tab.value}
                active={domain === tab.value}
                onClick={() => setDomain(tab.value)}
              >
                {tab.label}
              </FilterOption>
            ))}
          </div>
          <span className="h-3 w-px bg-border/50" aria-hidden />
          <div className="flex items-center gap-1">
            <FilterOption active={onlyCurrentWorkspace} onClick={() => setOnlyCurrentWorkspace((prev) => !prev)}>
              当前工作区
            </FilterOption>
            <FilterOption active={includeArchived} onClick={() => setIncludeArchived((prev) => !prev)}>
              包含归档
            </FilterOption>
          </div>
          <span className="h-3 w-px bg-border/50" aria-hidden />
          <div className="flex items-center gap-1">
            <span className="text-foreground/35">角色</span>
            {ROLE_OPTIONS.map((option) => (
              <FilterOption
                key={option.value}
                active={roleFilter === option.value}
                onClick={() => setRoleFilter(option.value)}
              >
                {option.label}
              </FilterOption>
            ))}
          </div>
          <span className="h-3 w-px bg-border/50" aria-hidden />
          <div className="flex items-center gap-1">
            <span className="text-foreground/35">时间</span>
            {TIME_RANGE_OPTIONS.map((option) => (
              <FilterOption
                key={option.value}
                active={timeRange === option.value}
                onClick={() => setTimeRange(option.value)}
              >
                {option.label}
              </FilterOption>
            ))}
          </div>
        </div>

        {/* 搜索结果 */}
        <div className="relative">
          <div ref={listRef} className="max-h-[400px] overflow-y-auto scrollbar-thin">
            {!hasSearched && (
              <div className="py-12 text-center text-[13px] text-foreground/40">
                {trimmedQuery.length === 0
                  ? '输入关键词开始实时搜索（会话 / 记忆 / 文件）'
                  : !isSearchQueryLongEnough(trimmedQuery)
                    ? '关键词至少需要 2 个字符（中文可单字）'
                    : '正在准备搜索…'}
              </div>
            )}

            {hasSearched && loading && flatItems.length === 0 && (
              <div className="py-12 flex items-center justify-center gap-2 text-[13px] text-foreground/40">
                <Loader2 size={14} className="animate-spin" />
                <span>正在搜索...</span>
              </div>
            )}

            {hasSearched && !loading && flatItems.length === 0 && (
              <div className="py-8 flex flex-col items-center gap-3 text-[13px] text-foreground/40">
                <span>未找到匹配结果</span>
                <button
                  onClick={() => void handleAgentSearch()}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-[12px] font-medium bg-blue-500/10 text-blue-500 hover:bg-blue-500/20 transition-colors"
                >
                  <Bot size={12} />
                  <span>试试 Agent 搜索</span>
                </button>
              </div>
            )}

            {hasSearched && flatItems.length > 0 && (
              <div className="py-1 animate-in fade-in duration-150">
                {renderRows()}
              </div>
            )}
          </div>
        </div>

        {/* 底部快捷键提示 */}
        <div className="flex items-center gap-3 px-4 py-2 border-t border-border/30 text-[11px] text-foreground/30">
          <span className="flex items-center gap-1">
            <kbd className="px-1 py-0.5 rounded bg-foreground/[0.06] font-mono">↵</kbd>
            <span>{isQueryDirty || !hasSearched ? '立即搜索' : '打开'}</span>
          </span>
          {flatItems.length > 0 && (
            <span className="flex items-center gap-1">
              <kbd className="px-1 py-0.5 rounded bg-foreground/[0.06] font-mono">↑↓</kbd>
              <span>选择</span>
            </span>
          )}
          <span className="flex items-center gap-1">
            <kbd className="px-1 py-0.5 rounded bg-foreground/[0.06] font-mono">Esc</kbd>
            <span>关闭</span>
          </span>
        </div>
      </DialogContent>
    </Dialog>
  )
}
