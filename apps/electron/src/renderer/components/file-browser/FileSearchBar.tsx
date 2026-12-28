/**
 * FileSearchBar — 文件搜索栏
 *
 * 在一个连续列表中搜索当前会话可见的项目文件和会话文件。
 * 支持两种模式：
 * - 文件名模式：按路径模糊评分搜索结果，高亮命中字符；
 * - 内容模式（点击右侧切换或在输入框输入 `grep:` 前缀）：搜索文件内容，返回 file:line:snippet，
 *   点击结果打开文件预览并定位到对应行号。
 */

import * as React from 'react'
import { useSetAtom } from 'jotai'
import { Search, Loader2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import { FileTypeIcon } from './FileTypeIcon'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { fileBrowserAutoRevealAtom } from '@/atoms/agent-atoms'
import type { FileContentSearchHit, FileIndexEntry } from '@proma/shared'
import { hasMixedFileSources } from './file-search-sources'
import {
  buildHighlightSegments,
  CONTENT_QUERY_PREFIX,
  formatContentHitLabel,
  parseQuery,
  type FileSearchMode,
} from './file-search-content'

interface FileSearchBarProps {
  workspaceFilesPath: string | null
  sessionPath: string | null
  sessionAttachedDirs: string[]
  workspaceAttachedDirs: string[]
  /** 限定搜索范围；默认同时搜索项目和会话文件。 */
  sourceFilter?: 'all' | 'session' | 'project'
  /** 混合来源时用 badge 标记会话文件。 */
  showSessionBadge?: boolean
  /** 显示在搜索框下方的控制区；搜索结果将自动避开该区域。 */
  children?: React.ReactNode
  placeholder?: string
  /** 当前 session ID，用于文件自动定位 */
  sessionId?: string
  /** 打开文件预览；内容模式命中时通过 options.line 传递目标行号（1 起始） */
  onFilePreview?: (filePath: string, options?: { line?: number }) => void
}

/** 合并多个根目录的结果：优先按服务端评分排序，缺失评分时回退到旧排序规则 */
function sortSearchResults(entries: FileIndexEntry[], query: string): FileIndexEntry[] {
  const normalizedQuery = query.toLowerCase()
  return [...entries].sort((a, b) => {
    const byScore = (b.score ?? 0) - (a.score ?? 0)
    if (byScore !== 0) return byScore
    const aStartsWith = a.name.toLowerCase().startsWith(normalizedQuery) ? 0 : 1
    const bStartsWith = b.name.toLowerCase().startsWith(normalizedQuery) ? 0 : 1
    if (aStartsWith !== bStartsWith) return aStartsWith - bStartsWith
    if (a.type === 'dir' && b.type !== 'dir') return -1
    if (a.type !== 'dir' && b.type === 'dir') return 1
    const byPathLength = a.path.length - b.path.length
    if (byPathLength !== 0) return byPathLength
    const byName = a.name.localeCompare(b.name)
    if (byName !== 0) return byName
    return a.path.localeCompare(b.path)
  })
}

/** 将搜索结果的相对路径转为绝对路径，供 FileBrowser 自动定位与预览打开使用 */
function resolveAbsolutePathFor(
  entry: { path: string; source: 'session' | 'workspace' },
  workspaceFilesPath: string | null,
  sessionPath: string | null,
): string {
  if (entry.path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(entry.path)) return entry.path
  const base = entry.source === 'workspace' ? workspaceFilesPath : sessionPath
  if (!base) return entry.path
  const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/'
  return `${base.replace(/[\\/]+$/, '')}${sep}${entry.path}`
}

/** 高亮命中字符的文本片段 */
function HighlightedText({
  text,
  indices,
  className,
}: {
  text: string
  indices?: number[]
  className?: string
}): React.ReactElement {
  const segments = buildHighlightSegments(text, indices)
  if (segments.every((segment) => !segment.highlighted)) {
    return <span className={className}>{text}</span>
  }
  return (
    <span className={className}>
      {segments.map((segment, index) => (
        segment.highlighted
          ? <mark key={index} className="bg-primary/25 text-foreground rounded-[2px]">{segment.text}</mark>
          : <React.Fragment key={index}>{segment.text}</React.Fragment>
      ))}
    </span>
  )
}

export function FileSearchBar({
  workspaceFilesPath,
  sessionPath,
  sessionAttachedDirs,
  workspaceAttachedDirs,
  sourceFilter = 'all',
  showSessionBadge = true,
  children,
  placeholder = '搜索文件...',
  sessionId,
  onFilePreview,
}: FileSearchBarProps): React.ReactElement | null {
  const [query, setQuery] = React.useState('')
  const [mode, setMode] = React.useState<FileSearchMode>('filename')
  const [results, setResults] = React.useState<FileIndexEntry[]>([])
  const [contentHits, setContentHits] = React.useState<FileContentSearchHit[]>([])
  const [isOpen, setIsOpen] = React.useState(false)
  const [selectedIndex, setSelectedIndex] = React.useState(0)
  const [searching, setSearching] = React.useState(false)
  const inputRef = React.useRef<HTMLInputElement>(null)
  const containerRef = React.useRef<HTMLDivElement>(null)
  const debounceRef = React.useRef<ReturnType<typeof setTimeout>>()
  const abortRef = React.useRef<AbortController>()
  /** 用户手动关闭下拉后置为 true，阻止 focus/渲染等副作用重新弹出 */
  const dismissedRef = React.useRef(false)
  /** 上次的 query，用来区分 effect rerun 是"用户输入"还是"父组件 prop 引用变化" */
  const prevQueryRef = React.useRef('')
  /** 用户输入了新 query 但下拉还没打开过 — 跨 rerun 持久化"待显示"意图 */
  const pendingShowRef = React.useRef(false)

  const setAutoReveal = useSetAtom(fileBrowserAutoRevealAtom)

  const hasAnyRoot = (sourceFilter !== 'session' && !!workspaceFilesPath)
    || (sourceFilter !== 'project' && !!sessionPath)

  const { effectiveMode } = parseQuery(query, mode)
  /** 输入框当前有效显示的占位符 */
  const effectivePlaceholder = effectiveMode === 'content'
    ? '搜索文件内容（grep）...'
    : placeholder
  const resultCount = effectiveMode === 'content' ? contentHits.length : results.length

  /** 将搜索结果的相对路径转为绝对路径，供 FileBrowser 自动定位使用 */
  const resolveAbsolutePath = React.useCallback((entry: FileIndexEntry): string => {
    return resolveAbsolutePathFor(entry, workspaceFilesPath, sessionPath)
  }, [workspaceFilesPath, sessionPath])

  // 防抖搜索 — 根据当前实例传入的根目录搜索对应文件区
  React.useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current)
    abortRef.current?.abort()

    const parsed = parseQuery(query, mode)
    // 判断这次 effect 是不是"用户输入"导致的（query/mode 变了）
    // 否则是父组件 re-render 让 attachedDirs/wsAttachedDirs 等 prop 引用变化引发的 rerun，
    // 这种情况下不应该改变下拉的开/关状态。
    const queryChanged = prevQueryRef.current !== `${mode}\u0000${query}`
    prevQueryRef.current = `${mode}\u0000${query}`

    if (!parsed.effectiveQuery || !hasAnyRoot) {
      setResults([])
      setContentHits([])
      setIsOpen(false)
      pendingShowRef.current = false
      return
    }

    // 只有用户输入新内容时才清掉"已关闭"守卫并标记"待显示"
    if (queryChanged) {
      dismissedRef.current = false
      pendingShowRef.current = true
    }

    const ac = new AbortController()
    abortRef.current = ac

    debounceRef.current = setTimeout(async () => {
      setSearching(true)
      try {
        if (parsed.effectiveMode === 'content') {
          const searches: Promise<FileContentSearchHit[]>[] = []
          if (workspaceFilesPath && sourceFilter !== 'session') {
            searches.push(
              window.electronAPI.searchWorkspaceFileContent(
                workspaceFilesPath,
                parsed.effectiveQuery,
                30,
                workspaceAttachedDirs.length > 0 ? workspaceAttachedDirs : undefined,
              ).then((r) => r.hits.map((hit) => ({ ...hit, source: 'workspace' as const })))
              .catch(() => [] as FileContentSearchHit[]),
            )
          }
          if (sessionPath && sourceFilter !== 'project') {
            searches.push(
              window.electronAPI.searchWorkspaceFileContent(
                sessionPath,
                parsed.effectiveQuery,
                30,
                sessionAttachedDirs.length > 0 ? sessionAttachedDirs : undefined,
              ).then((r) => r.hits.map((hit) => ({ ...hit, source: 'session' as const })))
              .catch(() => [] as FileContentSearchHit[]),
            )
          }
          const groups = await Promise.all(searches)
          if (ac.signal.aborted) return
          const combinedHits = groups.flat().slice(0, 60)
          setResults([])
          setContentHits(combinedHits)
          setSelectedIndex(0)
          if (pendingShowRef.current && !dismissedRef.current) {
            setIsOpen(combinedHits.length > 0)
            pendingShowRef.current = false
          } else if (combinedHits.length === 0) {
            setIsOpen(false)
          }
          return
        }

        const allResults: FileIndexEntry[] = []

        // 分别搜索项目文件和会话文件，确保两边都用相对路径
        const searches: Promise<FileIndexEntry[]>[] = []

        if (workspaceFilesPath && sourceFilter !== 'session') {
          searches.push(
            window.electronAPI.searchWorkspaceFiles(
              workspaceFilesPath,
              parsed.effectiveQuery,
              30,
              workspaceAttachedDirs.length > 0 ? workspaceAttachedDirs : undefined,
            ).then((r) => r.entries.map((e) => ({ ...e, source: 'workspace' as const })))
            .catch(() => [] as FileIndexEntry[]),
          )
        }

        if (sessionPath && sourceFilter !== 'project') {
          searches.push(
            window.electronAPI.searchWorkspaceFiles(
              sessionPath,
              parsed.effectiveQuery,
              30,
              sessionAttachedDirs.length > 0 ? sessionAttachedDirs : undefined,
            ).then((r) => r.entries.map((e) => ({ ...e, source: 'session' as const })))
            .catch(() => [] as FileIndexEntry[]),
          )
        }

        const results_ = await Promise.all(searches)
        for (const r of results_) allResults.push(...r)

        if (ac.signal.aborted) return

        setContentHits([])
        setResults(sortSearchResults(allResults, parsed.effectiveQuery))
        setSelectedIndex(0)
        // 只在"用户输入触发的待显示"且未被主动关闭时才打开下拉；
        // 父组件重渲染引发的 rerun 只静默更新 results，不动 isOpen。
        if (pendingShowRef.current && !dismissedRef.current) {
          setIsOpen(allResults.length > 0)
          pendingShowRef.current = false
        } else if (allResults.length === 0) {
          setIsOpen(false)
        }
      } catch (err) {
        console.error('[FileSearchBar] 搜索失败:', err)
        if (!ac.signal.aborted) {
          setResults([])
          setContentHits([])
          setIsOpen(false)
        }
      } finally {
        if (!ac.signal.aborted) setSearching(false)
      }
    }, 300)

    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current)
      abortRef.current?.abort()
    }
  }, [query, mode, workspaceFilesPath, sessionPath, sessionAttachedDirs, workspaceAttachedDirs, sourceFilter, hasAnyRoot])

  // 点击外部关闭
  React.useEffect(() => {
    if (!isOpen) return
    function handleClickOutside(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [isOpen])

  /** 打开文件名结果：定位文件树并预览文件 */
  const openEntry = React.useCallback((entry: FileIndexEntry) => {
    const absPath = resolveAbsolutePath(entry)
    if (sessionId) setAutoReveal({ sessionId, path: absPath, ts: Date.now(), select: true })
    // 文件才打开预览；文件夹仅在文件树中定位+选中
    if (entry.type === 'file') onFilePreview?.(absPath)
    setIsOpen(false)
    dismissedRef.current = true
    inputRef.current?.blur()
  }, [onFilePreview, sessionId, setAutoReveal, resolveAbsolutePath])

  /** 打开内容命中：定位文件树，打开预览并跳到命中行号 */
  const openContentHit = React.useCallback((hit: FileContentSearchHit) => {
    const absPath = resolveAbsolutePathFor(hit, workspaceFilesPath, sessionPath)
    if (sessionId) setAutoReveal({ sessionId, path: absPath, ts: Date.now(), select: true })
    onFilePreview?.(absPath, { line: hit.line })
    setIsOpen(false)
    dismissedRef.current = true
    inputRef.current?.blur()
  }, [onFilePreview, sessionId, setAutoReveal, workspaceFilesPath, sessionPath])

  const handleKeyDown = React.useCallback((e: React.KeyboardEvent) => {
    // 忽略 IME 组合输入期间的按键（如中文输入法敲回车确认候选词）
    if (e.nativeEvent.isComposing) return

    if (e.key === 'Escape') {
      e.preventDefault()
      setIsOpen(false)
      dismissedRef.current = true
      inputRef.current?.blur()
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setSelectedIndex((prev) => (resultCount > 0 ? (prev + 1) % resultCount : 0))
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      setSelectedIndex((prev) => (resultCount > 0 ? (prev - 1 + resultCount) % resultCount : 0))
      return
    }
    if (e.key === 'Enter' && isOpen && resultCount > 0) {
      e.preventDefault()
      if (effectiveMode === 'content') {
        const hit = contentHits[selectedIndex]
        if (hit) openContentHit(hit)
        return
      }
      const entry = results[selectedIndex]
      if (entry) openEntry(entry)
    }
  }, [results, contentHits, selectedIndex, isOpen, resultCount, effectiveMode, openEntry, openContentHit])

  const handleClick = React.useCallback((entry: FileIndexEntry) => {
    openEntry(entry)
  }, [openEntry])

  /** 切换搜索模式：若输入框带 grep: 前缀则同步去掉 */
  const toggleMode = React.useCallback(() => {
    const parsed = parseQuery(query, mode)
    const nextMode: FileSearchMode = parsed.effectiveMode === 'content' ? 'filename' : 'content'
    setMode(nextMode)
    if (query.trim().toLowerCase().startsWith(CONTENT_QUERY_PREFIX)) {
      setQuery(parseQuery(query, 'filename').effectiveQuery)
    }
  }, [mode, query])

  if (!hasAnyRoot) {
    return children ? <div className="mx-2 flex-shrink-0">{children}</div> : null
  }

  const shouldShowSessionBadge = showSessionBadge && (
    effectiveMode === 'content' ? hasMixedFileSources(contentHits) : hasMixedFileSources(results)
  )

  return (
    <div ref={containerRef} className="relative mx-2 flex-shrink-0">
      {/* 搜索输入框 */}
      <div className="flex items-center gap-1.5 px-2 h-7 rounded-md bg-muted/40 border border-transparent focus-within:border-primary/40 focus-within:bg-muted/70 transition-colors">
        {searching ? (
          <Loader2 className="size-3 text-muted-foreground flex-shrink-0 animate-spin" />
        ) : (
          <Search className="size-3 text-muted-foreground flex-shrink-0" />
        )}
        <input
          ref={inputRef}
          type="text"
          className="flex-1 bg-transparent text-[11px] outline-none placeholder:text-muted-foreground/40"
          placeholder={effectivePlaceholder}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onClick={() => {
            dismissedRef.current = false
            if (resultCount > 0 && !isOpen) setIsOpen(true)
          }}
          onKeyDown={handleKeyDown}
        />
        <Tooltip delayDuration={400}>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label={effectiveMode === 'content' ? '切换到文件名搜索' : '切换到内容搜索'}
              className={cn(
                'flex-shrink-0 rounded px-1.5 py-0.5 text-[10px] leading-none transition-colors',
                effectiveMode === 'content'
                  ? 'bg-primary/15 text-primary'
                  : 'text-muted-foreground/70 hover:text-foreground hover:bg-muted',
              )}
              // 防止点击按钮时输入框失焦导致下拉被点击外部监听关闭
              onMouseDown={(e) => e.preventDefault()}
              onClick={toggleMode}
            >
              {effectiveMode === 'content' ? '内容' : '文件名'}
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom" className="max-w-[200px]">
            <p>{effectiveMode === 'content' ? '当前为内容搜索模式，点击切回文件名搜索' : '当前为文件名搜索，点击切换到内容搜索（也可输入 grep: 前缀）'}</p>
          </TooltipContent>
        </Tooltip>
      </div>
      {children}

      {/* 结果浮层（绝对定位，不影响布局） */}
      {isOpen && resultCount > 0 && (
        <div className="absolute left-0 right-0 top-full mt-1 z-50 rounded-lg border bg-popover shadow-lg overflow-hidden">
          <div className="max-h-[200px] overflow-y-auto scrollbar-thin">
            {effectiveMode === 'content'
              ? contentHits.map((hit, index) => (
                <ContentResultItem
                  key={`${hit.source}:${hit.path}:${hit.line}:${index}`}
                  hit={hit}
                  isSelected={index === selectedIndex}
                  showSessionBadge={shouldShowSessionBadge}
                  onClick={openContentHit}
                  onHover={() => setSelectedIndex(index)}
                />
              ))
              : results.map((entry, index) => (
                <ResultItem
                  key={`${entry.source}:${entry.path}`}
                  entry={entry}
                  isSelected={index === selectedIndex}
                  showSessionBadge={shouldShowSessionBadge}
                  onClick={handleClick}
                  onHover={() => setSelectedIndex(index)}
                />
              ))}
          </div>
        </div>
      )}
    </div>
  )
}

/** 单条文件名搜索结果 */
function ResultItem({
  entry,
  isSelected,
  showSessionBadge,
  onClick,
  onHover,
}: {
  entry: FileIndexEntry
  isSelected: boolean
  showSessionBadge: boolean
  onClick: (entry: FileIndexEntry) => void
  onHover: () => void
}): React.ReactElement {
  // 从完整路径中提取父目录（去掉文件名），避免路径里重复显示文件名。
  // 兼容 POSIX (`/`) 与 Windows (`\`) 分隔符。
  const dirPath = React.useMemo(() => {
    if (entry.path === entry.name) return ''
    const sepLen = entry.name.length + 1
    const tail = entry.path.slice(-sepLen)
    if (tail === `/${entry.name}` || tail === `\\${entry.name}`) {
      return entry.path.slice(0, -sepLen)
    }
    return entry.path
  }, [entry.path, entry.name])
  // pathMatchIndices 相对完整路径；目录前缀从下标 0 开始，直接截取落在目录段内的命中坐标
  const dirMatchIndices = React.useMemo(() => {
    if (!entry.pathMatchIndices || entry.pathMatchIndices.length === 0 || !dirPath) return undefined
    return entry.pathMatchIndices.filter((index) => index < dirPath.length)
  }, [entry.pathMatchIndices, dirPath])

  return (
    <Tooltip delayDuration={500}>
      <TooltipTrigger asChild>
        <button
          type="button"
          className={cn(
            'w-full flex items-center gap-2 px-3 py-1.5 text-left transition-colors',
            isSelected ? 'bg-accent' : 'hover:bg-accent/40',
          )}
          onClick={() => onClick(entry)}
          onMouseEnter={onHover}
        >
          <FileTypeIcon name={entry.name} isDirectory={entry.type === 'dir'} size={12} />
          <span className="text-[11px] font-medium truncate max-w-[90px]">
            <HighlightedText text={entry.name} indices={entry.matchIndices} />
          </span>
          {showSessionBadge && entry.source === 'session' && (
            <span className="flex-shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground">会话文件</span>
          )}
          {dirPath && (
            <span
              className="text-[10px] text-muted-foreground/55 truncate flex-1 min-w-0"
            >
              <HighlightedText text={dirPath} indices={dirMatchIndices} />
            </span>
          )}
        </button>
      </TooltipTrigger>
      <TooltipContent side="left" className="z-[10000] max-w-xs break-all">
        <p>{entry.path}</p>
      </TooltipContent>
    </Tooltip>
  )
}

/** 单条内容搜索结果（file:line:snippet） */
function ContentResultItem({
  hit,
  isSelected,
  showSessionBadge,
  onClick,
  onHover,
}: {
  hit: FileContentSearchHit
  isSelected: boolean
  showSessionBadge: boolean
  onClick: (hit: FileContentSearchHit) => void
  onHover: () => void
}): React.ReactElement {
  return (
    <Tooltip delayDuration={500}>
      <TooltipTrigger asChild>
        <button
          type="button"
          className={cn(
            'w-full flex items-center gap-2 px-3 py-1.5 text-left transition-colors',
            isSelected ? 'bg-accent' : 'hover:bg-accent/40',
          )}
          onClick={() => onClick(hit)}
          onMouseEnter={onHover}
        >
          <FileTypeIcon name={hit.name} isDirectory={false} size={12} />
          <span className="flex-shrink-0 text-[11px] font-medium truncate max-w-[140px]">
            {formatContentHitLabel(hit)}
          </span>
          {showSessionBadge && hit.source === 'session' && (
            <span className="flex-shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground">会话文件</span>
          )}
          <span className="text-[10px] text-muted-foreground/70 truncate flex-1 min-w-0 font-mono">
            {hit.snippet}
          </span>
        </button>
      </TooltipTrigger>
      <TooltipContent side="left" className="z-[10000] max-w-xs break-all">
        <p>{hit.path}:{hit.line}</p>
      </TooltipContent>
    </Tooltip>
  )
}
