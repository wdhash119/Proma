/**
 * SshRemoteFileBrowser — SSH 远端项目文件树与内联文本预览/编辑器
 *
 * 用于右侧 SidePanel 的“项目文件”区域：当当前工作区绑定了 `sshTarget` 时，
 * 通过主进程 SSH IPC 按需列出远端目录、创建远端文件夹、预览/编辑远端文本文件，
 * 并支持在根目录或任意子目录一键打开内嵌 SSH 终端。
 */

import * as React from 'react'
import {
  AlertCircle,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  FileCode2,
  Folder,
  FolderOpen,
  FolderPlus,
  Loader2,
  RefreshCw,
  Save,
  Server,
  Terminal,
  X,
} from 'lucide-react'
import type { SshProjectTarget, SshRemoteEntry } from '@proma/shared'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

interface SshRemoteFileBrowserProps {
  sshTarget: SshProjectTarget
  onOpenSshTerminal: (target: SshProjectTarget, remoteCwd?: string, title?: string) => void
  className?: string
}

interface RemoteFileEditorState {
  path: string
  name: string
  content: string
  originalContent: string
  loading: boolean
  saving: boolean
  error: string | null
}

function getSshTargetKey(target: SshProjectTarget): string {
  return [
    target.hostAlias ?? '',
    target.username ?? '',
    target.host,
    String(target.port ?? 22),
    target.remotePath,
  ].join('|')
}

function formatSshHeaderHost(target: SshProjectTarget): string {
  if (target.hostAlias?.trim()) return target.hostAlias.trim()
  const userPrefix = target.username?.trim() ? `${target.username.trim()}@` : ''
  const portSuffix = target.port && target.port !== 22 ? `:${target.port}` : ''
  return `${userPrefix}${target.host}${portSuffix}`
}

function joinRemotePath(baseDir: string, childName: string): string {
  const cleanChild = childName.replace(/^\/+/, '').replace(/\/+$/, '')
  if (!cleanChild) return baseDir
  if (baseDir === '/') return `/${cleanChild}`
  return `${baseDir.replace(/\/+$/, '')}/${cleanChild}`
}

export function SshRemoteFileBrowser({
  sshTarget,
  onOpenSshTerminal,
  className,
}: SshRemoteFileBrowserProps): React.ReactElement {
  const targetKey = getSshTargetKey(sshTarget)
  const rootPath = sshTarget.remotePath.trim() || '~'

  const [resolvedRootPath, setResolvedRootPath] = React.useState<string>(rootPath)
  const [entriesByDir, setEntriesByDir] = React.useState<Record<string, SshRemoteEntry[]>>({})
  const [expandedDirs, setExpandedDirs] = React.useState<Record<string, boolean>>({})
  const [loadingDirs, setLoadingDirs] = React.useState<Record<string, boolean>>({})
  const [rootError, setRootError] = React.useState<string | null>(null)

  const [creatingInDir, setCreatingInDir] = React.useState<string | null>(null)
  const [newFolderName, setNewFolderName] = React.useState('')
  const [creatingSubmitting, setCreatingSubmitting] = React.useState(false)

  const [editor, setEditor] = React.useState<RemoteFileEditorState | null>(null)

  const loadDirectory = React.useCallback(async (dirPath: string, isRoot = false) => {
    setLoadingDirs((prev) => ({ ...prev, [dirPath]: true }))
    if (isRoot) setRootError(null)
    try {
      const result = await window.electronAPI.listSshRemoteDir({ target: sshTarget, dirPath })
      const effectivePath = result.currentPath || dirPath
      if (isRoot) {
        setResolvedRootPath(effectivePath)
      }
      setEntriesByDir((prev) => ({
        ...prev,
        [effectivePath]: result.entries,
        ...(effectivePath !== dirPath ? { [dirPath]: result.entries } : {}),
      }))
      setExpandedDirs((prev) => ({ ...prev, [effectivePath]: true }))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (isRoot) {
        setRootError(message)
      } else {
        toast.error('读取远端目录失败', { description: message })
      }
    } finally {
      setLoadingDirs((prev) => {
        const next = { ...prev }
        delete next[dirPath]
        return next
      })
    }
  }, [sshTarget])

  // 切换 SSH 项目时重置目录树与编辑器状态并重新加载根目录
  React.useEffect(() => {
    setResolvedRootPath(rootPath)
    setEntriesByDir({})
    setExpandedDirs({})
    setLoadingDirs({})
    setRootError(null)
    setCreatingInDir(null)
    setNewFolderName('')
    setEditor(null)
    void loadDirectory(rootPath, true)
  }, [targetKey, rootPath, loadDirectory])

  const handleToggleDirectory = React.useCallback((dirPath: string) => {
    setExpandedDirs((prev) => {
      const nextExpanded = !prev[dirPath]
      if (nextExpanded && !entriesByDir[dirPath] && !loadingDirs[dirPath]) {
        void loadDirectory(dirPath, false)
      }
      return { ...prev, [dirPath]: nextExpanded }
    })
  }, [entriesByDir, loadingDirs, loadDirectory])

  const handleRefreshRoot = React.useCallback(() => {
    setEntriesByDir({})
    setExpandedDirs({})
    void loadDirectory(rootPath, true)
  }, [loadDirectory, rootPath])

  const handleStartCreateFolder = React.useCallback((parentDir: string) => {
    setCreatingInDir(parentDir)
    setNewFolderName('')
  }, [])

  const handleConfirmCreateFolder = React.useCallback(async () => {
    if (!creatingInDir) return
    const trimmed = newFolderName.trim()
    if (!trimmed || trimmed.includes('..')) {
      toast.error('请输入有效的文件夹名称')
      return
    }
    setCreatingSubmitting(true)
    try {
      const targetDirPath = joinRemotePath(creatingInDir, trimmed)
      await window.electronAPI.createSshRemoteDir({ target: sshTarget, dirPath: targetDirPath })
      toast.success('已创建远端目录', { description: targetDirPath })
      setCreatingInDir(null)
      setNewFolderName('')
      await loadDirectory(creatingInDir, creatingInDir === resolvedRootPath || creatingInDir === rootPath)
    } catch (error) {
      toast.error('创建远端目录失败', {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setCreatingSubmitting(false)
    }
  }, [creatingInDir, loadDirectory, newFolderName, resolvedRootPath, rootPath, sshTarget])

  const handleOpenFile = React.useCallback(async (entry: SshRemoteEntry) => {
    setEditor({
      path: entry.path,
      name: entry.name,
      content: '',
      originalContent: '',
      loading: true,
      saving: false,
      error: null,
    })
    try {
      const content = await window.electronAPI.readSshRemoteFile({ target: sshTarget, filePath: entry.path })
      setEditor({
        path: entry.path,
        name: entry.name,
        content,
        originalContent: content,
        loading: false,
        saving: false,
        error: null,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setEditor({
        path: entry.path,
        name: entry.name,
        content: '',
        originalContent: '',
        loading: false,
        saving: false,
        error: message,
      })
    }
  }, [sshTarget])

  const handleSaveFile = React.useCallback(async () => {
    if (!editor || editor.loading || editor.saving) return
    setEditor((prev) => (prev ? { ...prev, saving: true, error: null } : null))
    try {
      await window.electronAPI.writeSshRemoteFile({ target: sshTarget, filePath: editor.path, content: editor.content })
      setEditor((prev) => (
        prev
          ? { ...prev, saving: false, originalContent: prev.content, error: null }
          : null
      ))
      toast.success('已保存到远端文件', { description: editor.path })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setEditor((prev) => (prev ? { ...prev, saving: false, error: message } : null))
      toast.error('保存远端文件失败', { description: message })
    }
  }, [editor, sshTarget])

  const isEditorDirty = Boolean(editor && !editor.loading && editor.content !== editor.originalContent)
  const rootEntries = entriesByDir[resolvedRootPath] ?? entriesByDir[rootPath] ?? []
  const isRootLoading = Boolean(loadingDirs[resolvedRootPath] || loadingDirs[rootPath])

  const renderTreeNodes = (entries: SshRemoteEntry[], depth: number): React.ReactNode => {
    return entries.map((entry) => {
      const isExpanded = Boolean(expandedDirs[entry.path])
      const isLoading = Boolean(loadingDirs[entry.path])
      const children = entriesByDir[entry.path] ?? []
      const paddingLeft = 10 + depth * 14

      if (entry.isDirectory) {
        return (
          <div key={entry.path}>
            <div
              className="group flex items-center gap-1 pr-2 py-1 text-xs hover:bg-muted/60 rounded-sm cursor-pointer select-none"
              style={{ paddingLeft }}
              onClick={() => handleToggleDirectory(entry.path)}
              title={entry.path}
            >
              <span className="flex h-4 w-4 shrink-0 items-center justify-center text-muted-foreground">
                {isLoading ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : isExpanded ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
              </span>
              {isExpanded ? (
                <FolderOpen className="h-3.5 w-3.5 shrink-0 text-sky-500/85" />
              ) : (
                <Folder className="h-3.5 w-3.5 shrink-0 text-sky-500/85" />
              )}
              <span className="min-w-0 flex-1 truncate text-foreground/90">{entry.name}</span>
              <div
                className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity"
                onClick={(event) => event.stopPropagation()}
              >
                <button
                  type="button"
                  className="p-0.5 rounded hover:bg-background/80 text-muted-foreground hover:text-foreground"
                  title="在此目录新建远端文件夹"
                  onClick={() => handleStartCreateFolder(entry.path)}
                >
                  <FolderPlus className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  className="p-0.5 rounded hover:bg-background/80 text-muted-foreground hover:text-foreground"
                  title={`在此目录打开 SSH 终端 (${entry.path})`}
                  onClick={() => onOpenSshTerminal(sshTarget, entry.path, `SSH · ${entry.name}`)}
                >
                  <Terminal className="h-3 w-3" />
                </button>
              </div>
            </div>
            {isExpanded && !isLoading && (
              children.length > 0 ? (
                renderTreeNodes(children, depth + 1)
              ) : (
                <div
                  className="py-1 text-[11px] text-muted-foreground/70 select-none"
                  style={{ paddingLeft: paddingLeft + 22 }}
                >
                  空目录
                </div>
              )
            )}
          </div>
        )
      }

      return (
        <div
          key={entry.path}
          className={cn(
            'group flex items-center gap-1.5 pr-2 py-1 text-xs hover:bg-muted/60 rounded-sm cursor-pointer select-none',
            editor?.path === entry.path && 'bg-muted/80 text-foreground',
          )}
          style={{ paddingLeft: paddingLeft + 18 }}
          onClick={() => void handleOpenFile(entry)}
          title={entry.path}
        >
          <FileCode2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate text-foreground/85">{entry.name}</span>
        </div>
      )
    })
  }

  return (
    <div className={cn('flex min-h-0 flex-1 flex-col overflow-hidden', className)}>
      {/* SSH 远端项目工具栏 */}
      <div className="mx-2 mb-1.5 flex items-center gap-1.5 rounded-md border border-sky-500/20 bg-sky-500/5 px-2 py-1.5">
        <Server className="h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-400" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[11px] font-medium text-foreground">
            {formatSshHeaderHost(sshTarget)}
          </div>
          <div className="truncate font-mono text-[10px] text-muted-foreground" title={resolvedRootPath}>
            {resolvedRootPath}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-6 w-6"
            title="新建远端文件夹"
            onClick={() => handleStartCreateFolder(resolvedRootPath)}
          >
            <FolderPlus className="h-3.5 w-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-6 w-6"
            title="刷新远端文件列表"
            onClick={handleRefreshRoot}
            disabled={isRootLoading}
          >
            <RefreshCw className={cn('h-3.5 w-3.5', isRootLoading && 'animate-spin')} />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-6 w-6"
            title="打开 SSH 终端"
            onClick={() => onOpenSshTerminal(sshTarget, resolvedRootPath)}
          >
            <Terminal className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      {/* 新建远端文件夹内联输入栏 */}
      {creatingInDir && (
        <div className="mx-2 mb-2 rounded-md border border-border bg-muted/30 p-2 space-y-1.5">
          <div className="truncate text-[11px] text-muted-foreground" title={creatingInDir}>
            在 <span className="font-mono text-foreground">{creatingInDir}</span> 下新建文件夹：
          </div>
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={newFolderName}
              onChange={(event) => setNewFolderName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  void handleConfirmCreateFolder()
                } else if (event.key === 'Escape') {
                  setCreatingInDir(null)
                }
              }}
              placeholder="例如 src 或 scripts/deploy"
              autoFocus
              disabled={creatingSubmitting}
              className="h-7 min-w-0 flex-1 rounded border border-input bg-background px-2 text-xs focus:outline-none focus:ring-1 focus:ring-ring"
            />
            <Button
              type="button"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={() => void handleConfirmCreateFolder()}
              disabled={creatingSubmitting || !newFolderName.trim()}
            >
              {creatingSubmitting ? <Loader2 className="h-3 w-3 animate-spin" /> : '创建'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-7 w-7"
              onClick={() => setCreatingInDir(null)}
              disabled={creatingSubmitting}
              title="取消"
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      )}

      {/* 内联远端文本文件预览/编辑器 */}
      {editor ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-2 pb-2">
          <div className="mb-1.5 flex items-center gap-1.5 border-b border-border/60 pb-1.5">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-6 w-6 shrink-0"
              title="返回远端文件树"
              onClick={() => setEditor(null)}
            >
              <ArrowLeft className="h-3.5 w-3.5" />
            </Button>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1 truncate text-xs font-medium text-foreground">
                <span className="truncate">{editor.name}</span>
                {isEditorDirty && (
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" title="有未保存更改" />
                )}
              </div>
              <div className="truncate font-mono text-[10px] text-muted-foreground" title={editor.path}>
                {editor.path}
              </div>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-6 w-6 shrink-0"
              title="重新从远端加载"
              disabled={editor.loading || editor.saving}
              onClick={() => void handleOpenFile({ name: editor.name, path: editor.path, isDirectory: false })}
            >
              <RefreshCw className={cn('h-3.5 w-3.5', editor.loading && 'animate-spin')} />
            </Button>
            <Button
              type="button"
              size="sm"
              className="h-6 gap-1 px-2 text-[11px] shrink-0"
              disabled={editor.loading || editor.saving || !isEditorDirty || Boolean(editor.error)}
              onClick={() => void handleSaveFile()}
            >
              {editor.saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
              保存
            </Button>
          </div>

          {editor.loading ? (
            <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              正在读取远端文件...
            </div>
          ) : editor.error ? (
            <div className="rounded-md bg-destructive/10 p-3 text-xs text-destructive space-y-2">
              <div className="flex items-center gap-1.5 font-medium">
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                无法打开远端文件
              </div>
              <div className="break-all text-[11px] opacity-90">{editor.error}</div>
            </div>
          ) : (
            <textarea
              value={editor.content}
              onChange={(event) => {
                const value = event.target.value
                setEditor((prev) => (prev ? { ...prev, content: value } : null))
              }}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
                  event.preventDefault()
                  if (isEditorDirty) void handleSaveFile()
                }
              }}
              spellCheck={false}
              className="min-h-[240px] flex-1 w-full resize-none rounded-md border border-border/70 bg-muted/20 p-2 font-mono text-xs leading-5 text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
            />
          )}
        </div>
      ) : (
        /* 远端目录树列表 */
        <div className="min-h-0 flex-1 overflow-y-auto px-1 pb-2 scrollbar-thin">
          {rootError ? (
            <div className="mx-1.5 my-2 rounded-md bg-destructive/10 p-3 text-xs text-destructive space-y-2">
              <div className="flex items-center gap-1.5 font-medium">
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                连接远端目录失败
              </div>
              <div className="break-all text-[11px] opacity-90">{rootError}</div>
              <div className="flex items-center gap-2 pt-1">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 text-xs"
                  onClick={handleRefreshRoot}
                >
                  重试
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 text-xs"
                  onClick={() => onOpenSshTerminal(sshTarget, rootPath)}
                >
                  打开 SSH 终端排查
                </Button>
              </div>
            </div>
          ) : isRootLoading && rootEntries.length === 0 ? (
            <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              正在加载远端文件...
            </div>
          ) : rootEntries.length === 0 ? (
            <div className="py-8 text-center text-xs text-muted-foreground">
              远端目录为空
            </div>
          ) : (
            renderTreeNodes(rootEntries, 0)
          )}
        </div>
      )}
    </div>
  )
}
