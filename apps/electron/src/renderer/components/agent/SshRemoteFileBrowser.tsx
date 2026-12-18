/**
 * SshRemoteFileBrowser — SSH 远端项目文件树与内联文本预览/编辑器
 *
 * 用于右侧 SidePanel 的“项目文件”区域：当当前工作区绑定了 `sshTarget` 时，
 * 通过主进程 SSH IPC 按需列出远端目录、创建远端文件夹、预览/编辑远端文本文件，
 * 并支持在根目录或任意子目录一键打开内嵌 SSH 终端。
 */

import * as React from 'react'
import {
  Activity,
  AlertCircle,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Loader2,
  Network,
  Plus,
  RefreshCw,
  Save,
  Server,
  Square,
  Terminal,
  X,
  Zap,
} from 'lucide-react'
import type {
  SshBgJobSummary,
  SshBgLogsPayload,
  SshPortForwardRecord,
  SshProjectTarget,
  SshRemoteEntry,
  SshRuntimeStatus,
} from '@proma/shared'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

type SshPanelTab = 'files' | 'ports' | 'jobs'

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

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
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

  const [activeTab, setActiveTab] = React.useState<SshPanelTab>('files')
  const [runtimeStatus, setRuntimeStatus] = React.useState<SshRuntimeStatus | null>(null)

  // 端口转发状态
  const [forwards, setForwards] = React.useState<SshPortForwardRecord[]>([])
  const [forwardsLoading, setForwardsLoading] = React.useState(false)
  const [localPortInput, setLocalPortInput] = React.useState('')
  const [remotePortInput, setRemotePortInput] = React.useState('')
  const [forwardLabelInput, setForwardLabelInput] = React.useState('')
  const [forwardSubmitting, setForwardSubmitting] = React.useState(false)

  // 远端后台任务状态
  const [bgJobs, setBgJobs] = React.useState<SshBgJobSummary[]>([])
  const [bgJobsLoading, setBgJobsLoading] = React.useState(false)
  const [bgJobsError, setBgJobsError] = React.useState<string | null>(null)
  const [stoppingJobId, setStoppingJobId] = React.useState<string | null>(null)
  const [activeJobLogs, setActiveJobLogs] = React.useState<{
    job: SshBgJobSummary
    payload: SshBgLogsPayload | null
    loading: boolean
    error: string | null
  } | null>(null)

  const loadRuntimeStatus = React.useCallback(async () => {
    try {
      const status = await window.electronAPI.getSshRuntimeStatus(sshTarget)
      setRuntimeStatus(status)
    } catch {
      // 状态探测失败不阻断界面
    }
  }, [sshTarget])

  const loadForwards = React.useCallback(async () => {
    setForwardsLoading(true)
    try {
      const list = await window.electronAPI.listSshPortForwards(sshTarget)
      setForwards(list)
    } catch (error) {
      toast.error('获取端口转发列表失败', {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setForwardsLoading(false)
    }
  }, [sshTarget])

  const loadBgJobs = React.useCallback(async () => {
    setBgJobsLoading(true)
    setBgJobsError(null)
    try {
      const jobs = await window.electronAPI.listSshBgJobs(sshTarget)
      setBgJobs(jobs)
      void loadRuntimeStatus()
    } catch (error) {
      setBgJobsError(error instanceof Error ? error.message : String(error))
    } finally {
      setBgJobsLoading(false)
    }
  }, [loadRuntimeStatus, sshTarget])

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
      if (isRoot) {
        void loadRuntimeStatus()
      }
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
    setActiveTab('files')
    setRuntimeStatus(null)
    setForwards([])
    setBgJobs([])
    setBgJobsError(null)
    setActiveJobLogs(null)
    void loadDirectory(rootPath, true)
    void loadForwards()
  }, [targetKey, rootPath, loadDirectory, loadForwards])

  React.useEffect(() => {
    if (activeTab === 'ports') {
      void loadForwards()
    } else if (activeTab === 'jobs') {
      void loadBgJobs()
    }
  }, [activeTab, loadForwards, loadBgJobs])

  const handleStartForward = React.useCallback(async () => {
    const localPort = Number.parseInt(localPortInput.trim(), 10)
    const remotePort = Number.parseInt((remotePortInput.trim() || localPortInput.trim()), 10)
    if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
      toast.error('请输入有效的本地端口（1–65535）')
      return
    }
    if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
      toast.error('请输入有效的远端端口（1–65535）')
      return
    }
    setForwardSubmitting(true)
    try {
      const record = await window.electronAPI.startSshPortForward({
        target: sshTarget,
        localPort,
        remotePort,
        label: forwardLabelInput.trim() || undefined,
      })
      toast.success('端口转发已启动', {
        description: `127.0.0.1:${record.localPort} → ${record.remoteHost}:${record.remotePort}`,
      })
      setLocalPortInput('')
      setRemotePortInput('')
      setForwardLabelInput('')
      await loadForwards()
      void loadRuntimeStatus()
    } catch (error) {
      toast.error('启动端口转发失败', {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setForwardSubmitting(false)
    }
  }, [forwardLabelInput, loadForwards, loadRuntimeStatus, localPortInput, remotePortInput, sshTarget])

  const handleStopForward = React.useCallback(async (id: string) => {
    try {
      await window.electronAPI.stopSshPortForward(id)
      toast.success('已停止端口转发')
      await loadForwards()
      void loadRuntimeStatus()
    } catch (error) {
      toast.error('停止端口转发失败', {
        description: error instanceof Error ? error.message : String(error),
      })
    }
  }, [loadForwards, loadRuntimeStatus])

  const handleOpenJobLogs = React.useCallback(async (job: SshBgJobSummary) => {
    setActiveJobLogs({ job, payload: null, loading: true, error: null })
    try {
      const payload = await window.electronAPI.getSshBgLogs({
        target: sshTarget,
        jobId: job.jobId,
        tailLines: 150,
      })
      setActiveJobLogs({ job, payload, loading: false, error: null })
    } catch (error) {
      setActiveJobLogs({
        job,
        payload: null,
        loading: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }, [sshTarget])

  const handleStopBgJob = React.useCallback(async (jobId: string, force = false) => {
    setStoppingJobId(jobId)
    try {
      await window.electronAPI.stopSshBgJob({ target: sshTarget, jobId, force })
      toast.success(`已向后台任务 ${jobId} 发送停止信号`)
      await loadBgJobs()
      if (activeJobLogs?.job.jobId === jobId) {
        const refreshed = await window.electronAPI.getSshBgLogs({
          target: sshTarget,
          jobId,
          tailLines: 150,
        })
        setActiveJobLogs((prev) => (prev ? { ...prev, payload: refreshed, loading: false } : null))
      }
    } catch (error) {
      toast.error('停止后台任务失败', {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setStoppingJobId(null)
    }
  }, [activeJobLogs?.job.jobId, loadBgJobs, sshTarget])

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
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[11px] font-medium text-foreground">
              {formatSshHeaderHost(sshTarget)}
            </span>
            {runtimeStatus && (
              <span
                className={cn(
                  'inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0 text-[9px] font-mono leading-4',
                  runtimeStatus.mode === 'fsh2' && runtimeStatus.connected
                    ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                    : 'bg-muted text-muted-foreground',
                )}
                title={
                  runtimeStatus.mode === 'fsh2' && runtimeStatus.connected
                    ? `flash-sh FSH2 常驻多路复用通道${runtimeStatus.version ? ` v${runtimeStatus.version}` : ''}${runtimeStatus.os ? ` (${runtimeStatus.os}/${runtimeStatus.arch ?? ''})` : ''}`
                    : '标准 OpenSSH CLI 通道'
                }
              >
                {runtimeStatus.mode === 'fsh2' && runtimeStatus.connected && (
                  <Zap className="h-2.5 w-2.5" />
                )}
                {runtimeStatus.mode === 'fsh2' && runtimeStatus.connected ? 'FSH2' : 'SSH'}
              </span>
            )}
          </div>
          <div className="truncate font-mono text-[10px] text-muted-foreground" title={resolvedRootPath}>
            {resolvedRootPath}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {activeTab === 'files' && (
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
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-6 w-6"
            title={activeTab === 'files' ? '刷新远端文件列表' : activeTab === 'ports' ? '刷新端口转发' : '刷新后台任务'}
            onClick={() => {
              if (activeTab === 'files') handleRefreshRoot()
              else if (activeTab === 'ports') void loadForwards()
              else void loadBgJobs()
            }}
            disabled={activeTab === 'files' ? isRootLoading : activeTab === 'ports' ? forwardsLoading : bgJobsLoading}
          >
            <RefreshCw
              className={cn(
                'h-3.5 w-3.5',
                (activeTab === 'files' ? isRootLoading : activeTab === 'ports' ? forwardsLoading : bgJobsLoading) && 'animate-spin',
              )}
            />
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

      {/* 子面板切换（文件 / 端口转发 / 后台任务） */}
      <div className="mx-2 mb-1.5 grid grid-cols-3 gap-1 rounded-md bg-muted/40 p-0.5 text-[11px]">
        <button
          type="button"
          className={cn(
            'flex items-center justify-center gap-1 rounded py-1 transition-colors',
            activeTab === 'files'
              ? 'bg-background font-medium text-foreground shadow-xs'
              : 'text-muted-foreground hover:text-foreground',
          )}
          onClick={() => setActiveTab('files')}
        >
          <Folder className="h-3 w-3" />
          文件
        </button>
        <button
          type="button"
          className={cn(
            'flex items-center justify-center gap-1 rounded py-1 transition-colors',
            activeTab === 'ports'
              ? 'bg-background font-medium text-foreground shadow-xs'
              : 'text-muted-foreground hover:text-foreground',
          )}
          onClick={() => setActiveTab('ports')}
        >
          <Network className="h-3 w-3" />
          端口
          {forwards.filter((f) => f.status === 'active' || f.status === 'starting').length > 0 && (
            <span className="rounded-full bg-sky-500/15 px-1 text-[9px] font-mono text-sky-600 dark:text-sky-400">
              {forwards.filter((f) => f.status === 'active' || f.status === 'starting').length}
            </span>
          )}
        </button>
        <button
          type="button"
          className={cn(
            'flex items-center justify-center gap-1 rounded py-1 transition-colors',
            activeTab === 'jobs'
              ? 'bg-background font-medium text-foreground shadow-xs'
              : 'text-muted-foreground hover:text-foreground',
          )}
          onClick={() => setActiveTab('jobs')}
        >
          <Activity className="h-3 w-3" />
          后台
          {bgJobs.filter((j) => j.running).length > 0 && (
            <span className="rounded-full bg-emerald-500/15 px-1 text-[9px] font-mono text-emerald-600 dark:text-emerald-400">
              {bgJobs.filter((j) => j.running).length}
            </span>
          )}
        </button>
      </div>

      {activeTab === 'ports' ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-2 pb-2">
          <div className="mb-2 rounded-md border border-border/70 bg-muted/20 p-2 space-y-1.5">
            <div className="grid grid-cols-2 gap-1.5">
              <input
                type="number"
                min={1}
                max={65535}
                value={localPortInput}
                onChange={(e) => setLocalPortInput(e.target.value)}
                placeholder="本地端口 (如 5173)"
                disabled={forwardSubmitting}
                className="h-7 rounded border border-input bg-background px-2 text-xs focus:outline-none focus:ring-1 focus:ring-ring"
              />
              <input
                type="number"
                min={1}
                max={65535}
                value={remotePortInput}
                onChange={(e) => setRemotePortInput(e.target.value)}
                placeholder="远端端口 (默认同左)"
                disabled={forwardSubmitting}
                className="h-7 rounded border border-input bg-background px-2 text-xs focus:outline-none focus:ring-1 focus:ring-ring"
              />
            </div>
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                value={forwardLabelInput}
                onChange={(e) => setForwardLabelInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void handleStartForward()
                  }
                }}
                placeholder="备注（可选，如 Vite / TensorBoard）"
                disabled={forwardSubmitting}
                className="h-7 min-w-0 flex-1 rounded border border-input bg-background px-2 text-xs focus:outline-none focus:ring-1 focus:ring-ring"
              />
              <Button
                type="button"
                size="sm"
                className="h-7 gap-1 px-2 text-xs shrink-0"
                disabled={forwardSubmitting || !localPortInput.trim()}
                onClick={() => void handleStartForward()}
              >
                {forwardSubmitting ? <Loader2 className="h-3 w-3 animate-spin" /> : <Plus className="h-3 w-3" />}
                转发
              </Button>
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto space-y-1.5 scrollbar-thin">
            {forwards.length === 0 ? (
              <div className="py-8 text-center text-xs text-muted-foreground">
                暂无活动的本地端口转发
              </div>
            ) : (
              forwards.map((fwd) => (
                <div
                  key={fwd.id}
                  className="rounded-md border border-border/60 bg-background/60 px-2 py-1.5 text-xs space-y-1"
                >
                  <div className="flex items-center gap-1.5">
                    <span
                      className={cn(
                        'h-1.5 w-1.5 shrink-0 rounded-full',
                        fwd.status === 'active'
                          ? 'bg-emerald-500'
                          : fwd.status === 'starting'
                            ? 'bg-amber-500 animate-pulse'
                            : 'bg-destructive',
                      )}
                    />
                    <span className="font-mono text-[11px] font-medium text-foreground truncate flex-1">
                      :{fwd.localPort} → {fwd.remoteHost}:{fwd.remotePort}
                    </span>
                    <button
                      type="button"
                      className="p-0.5 rounded text-muted-foreground hover:text-foreground hover:bg-muted"
                      title={`在浏览器打开 http://${fwd.localHost}:${fwd.localPort}`}
                      onClick={() => void window.electronAPI.openExternal(`http://${fwd.localHost}:${fwd.localPort}`)}
                    >
                      <ExternalLink className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      className="p-0.5 rounded text-muted-foreground hover:text-destructive hover:bg-destructive/10"
                      title="停止端口转发"
                      onClick={() => void handleStopForward(fwd.id)}
                    >
                      <Square className="h-3 w-3" />
                    </button>
                  </div>
                  {(fwd.label || fwd.error) && (
                    <div className="truncate text-[10px] text-muted-foreground">
                      {fwd.error ? <span className="text-destructive">{fwd.error}</span> : fwd.label}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      ) : activeTab === 'jobs' ? (
        activeJobLogs ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-2 pb-2">
            <div className="mb-1.5 flex items-center gap-1.5 border-b border-border/60 pb-1.5">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-6 w-6 shrink-0"
                title="返回后台任务列表"
                onClick={() => setActiveJobLogs(null)}
              >
                <ArrowLeft className="h-3.5 w-3.5" />
              </Button>
              <div className="min-w-0 flex-1">
                <div className="truncate font-mono text-[11px] font-medium text-foreground">
                  {activeJobLogs.job.jobId}
                </div>
                <div className="truncate text-[10px] text-muted-foreground" title={activeJobLogs.job.cmd}>
                  {activeJobLogs.job.cmd}
                </div>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-6 w-6 shrink-0"
                title="刷新日志"
                disabled={activeJobLogs.loading}
                onClick={() => void handleOpenJobLogs(activeJobLogs.job)}
              >
                <RefreshCw className={cn('h-3.5 w-3.5', activeJobLogs.loading && 'animate-spin')} />
              </Button>
              {(activeJobLogs.payload?.running ?? activeJobLogs.job.running) && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-6 w-6 shrink-0 text-destructive hover:text-destructive"
                  title="停止此后台任务"
                  disabled={stoppingJobId === activeJobLogs.job.jobId}
                  onClick={() => void handleStopBgJob(activeJobLogs.job.jobId)}
                >
                  {stoppingJobId === activeJobLogs.job.jobId ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Square className="h-3.5 w-3.5" />
                  )}
                </Button>
              )}
            </div>
            {activeJobLogs.loading ? (
              <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                正在读取日志...
              </div>
            ) : activeJobLogs.error ? (
              <div className="rounded-md bg-destructive/10 p-2.5 text-xs text-destructive break-all">
                {activeJobLogs.error}
              </div>
            ) : (
              <pre className="min-h-0 flex-1 overflow-auto rounded-md border border-border/70 bg-muted/20 p-2 font-mono text-[11px] leading-4 text-foreground whitespace-pre-wrap break-all scrollbar-thin">
                {activeJobLogs.payload?.content || '(暂无日志输出)'}
              </pre>
            )}
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2 space-y-1.5 scrollbar-thin">
            {bgJobsError ? (
              <div className="rounded-md bg-destructive/10 p-2.5 text-xs text-destructive break-all">
                {bgJobsError}
              </div>
            ) : bgJobsLoading && bgJobs.length === 0 ? (
              <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                正在查询远端后台任务...
              </div>
            ) : bgJobs.length === 0 ? (
              <div className="py-8 text-center text-xs text-muted-foreground">
                远端暂无托管后台任务
              </div>
            ) : (
              bgJobs.map((job) => (
                <div
                  key={job.jobId}
                  className="rounded-md border border-border/60 bg-background/60 px-2 py-1.5 text-xs space-y-1"
                >
                  <div className="flex items-center gap-1.5">
                    <span
                      className={cn(
                        'shrink-0 rounded px-1 text-[9px] font-mono leading-4',
                        job.running
                          ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                          : 'bg-muted text-muted-foreground',
                      )}
                    >
                      {job.running ? 'RUN' : 'EXIT'}
                    </span>
                    <span className="truncate font-mono text-[11px] font-medium text-foreground flex-1" title={job.jobId}>
                      {job.jobId}
                    </span>
                    <button
                      type="button"
                      className="p-0.5 rounded text-muted-foreground hover:text-foreground hover:bg-muted"
                      title="查看任务日志"
                      onClick={() => void handleOpenJobLogs(job)}
                    >
                      <FileText className="h-3 w-3" />
                    </button>
                    {job.running && (
                      <button
                        type="button"
                        className="p-0.5 rounded text-muted-foreground hover:text-destructive hover:bg-destructive/10"
                        title="停止任务"
                        disabled={stoppingJobId === job.jobId}
                        onClick={() => void handleStopBgJob(job.jobId)}
                      >
                        {stoppingJobId === job.jobId ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Square className="h-3 w-3" />
                        )}
                      </button>
                    )}
                  </div>
                  <div className="truncate font-mono text-[10px] text-muted-foreground" title={job.cmd}>
                    {job.cmd}
                  </div>
                  <div className="flex items-center justify-between text-[10px] text-muted-foreground/80">
                    <span>PID {job.pid}</span>
                    <span>{formatByteSize(job.logSize)}</span>
                  </div>
                </div>
              ))
            )}
          </div>
        )
      ) : (
        <>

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
        </>
      )}
    </div>
  )
}
