/**
 * CreateSshProjectDialog — 通过 SSH 创建远端项目的向导对话框
 *
 * 支持：
 * - 自动读取 ~/.ssh/config 中的 Host 快捷项一键填充
 * - 手动填写主机、端口、用户名、私钥与 ProxyJump 跳板机
 * - 实时测试 SSH 连通性并探测远端家目录与操作系统
 * - 轻量远端目录浏览器（进入子目录、返回上级、直接新建远端文件夹）
 */

import * as React from 'react'
import {
  CheckCircle2,
  Folder,
  FolderPlus,
  Loader2,
  RefreshCw,
  Server,
  Undo2,
  XCircle,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import type {
  SshConfigHostEntry,
  SshListDirResult,
  SshProjectTarget,
  SshTestConnectionResult,
} from '@proma/shared'

interface CreateSshProjectDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onSubmit: (name: string, sshTarget: SshProjectTarget) => Promise<boolean>
}

function inferNameFromPath(remotePath: string, host: string): string {
  const cleaned = remotePath.trim().replace(/\/+$/, '')
  if (!cleaned || cleaned === '/' || cleaned === '~') {
    return host.trim() || 'ssh-project'
  }
  const parts = cleaned.split('/')
  return parts[parts.length - 1]?.trim() || host.trim() || 'ssh-project'
}

export function CreateSshProjectDialog({
  open,
  onOpenChange,
  onSubmit,
}: CreateSshProjectDialogProps): React.ReactElement {
  const [configHosts, setConfigHosts] = React.useState<SshConfigHostEntry[]>([])
  const [loadingHosts, setLoadingHosts] = React.useState(false)

  const [hostAlias, setHostAlias] = React.useState('')
  const [host, setHost] = React.useState('')
  const [port, setPort] = React.useState('22')
  const [username, setUsername] = React.useState('')
  const [identityFile, setIdentityFile] = React.useState('')
  const [proxyJump, setProxyJump] = React.useState('')
  const [remotePath, setRemotePath] = React.useState('~')
  const [projectName, setProjectName] = React.useState('')
  const [nameEditedManually, setNameEditedManually] = React.useState(false)
  const [showAdvanced, setShowAdvanced] = React.useState(false)

  const [testing, setTesting] = React.useState(false)
  const [testResult, setTestResult] = React.useState<SshTestConnectionResult | null>(null)

  const [browsing, setBrowsing] = React.useState(false)
  const [dirListing, setDirListing] = React.useState<SshListDirResult | null>(null)
  const [newDirName, setNewDirName] = React.useState('')
  const [creatingDir, setCreatingDir] = React.useState(false)
  const [submitting, setSubmitting] = React.useState(false)

  // 打开弹窗时重置状态并加载 ~/.ssh/config 主机列表
  React.useEffect(() => {
    if (!open) return
    setHostAlias('')
    setHost('')
    setPort('22')
    setUsername('')
    setIdentityFile('')
    setProxyJump('')
    setRemotePath('~')
    setProjectName('')
    setNameEditedManually(false)
    setShowAdvanced(false)
    setTestResult(null)
    setDirListing(null)
    setNewDirName('')
    setSubmitting(false)

    let cancelled = false
    setLoadingHosts(true)
    window.electronAPI
      .listSshConfigHosts()
      .then((hosts) => {
        if (!cancelled) setConfigHosts(hosts)
      })
      .catch((error) => {
        console.warn('[SSH 对话框] 加载 ~/.ssh/config 失败:', error)
        if (!cancelled) setConfigHosts([])
      })
      .finally(() => {
        if (!cancelled) setLoadingHosts(false)
      })

    return () => {
      cancelled = true
    }
  }, [open])

  // 当远端路径或主机变更且用户未手动改名时，自动推断项目名称
  React.useEffect(() => {
    if (nameEditedManually) return
    const effectiveHost = hostAlias.trim() || host.trim()
    if (!effectiveHost) return
    setProjectName(inferNameFromPath(remotePath, effectiveHost))
  }, [remotePath, host, hostAlias, nameEditedManually])

  const buildTargetBase = React.useCallback(() => {
    const trimmedPort = port.trim()
    const parsedPort = trimmedPort ? Number.parseInt(trimmedPort, 10) : undefined
    return {
      ...(hostAlias.trim() ? { hostAlias: hostAlias.trim() } : {}),
      host: host.trim() || hostAlias.trim(),
      ...(parsedPort && Number.isInteger(parsedPort) ? { port: parsedPort } : {}),
      ...(username.trim() ? { username: username.trim() } : {}),
      ...(identityFile.trim() ? { identityFile: identityFile.trim() } : {}),
      ...(proxyJump.trim() ? { proxyJump: proxyJump.trim() } : {}),
    }
  }, [hostAlias, host, port, username, identityFile, proxyJump])

  const handleSelectConfigHost = (entry: SshConfigHostEntry): void => {
    setHostAlias(entry.alias)
    setHost(entry.hostName ?? entry.alias)
    setUsername(entry.user ?? '')
    setPort(entry.port ? String(entry.port) : '22')
    setIdentityFile(entry.identityFile ?? '')
    setProxyJump(entry.proxyJump ?? '')
    setTestResult(null)
    setDirListing(null)
  }

  const handleTestConnection = async (): Promise<void> => {
    const target = buildTargetBase()
    if (!target.host) {
      toast.error('请先填写 SSH 主机地址或选择 ~/.ssh/config 主机')
      return
    }
    setTesting(true)
    setTestResult(null)
    try {
      const result = await window.electronAPI.testSshConnection({
        ...target,
        remotePath: remotePath.trim() || undefined,
      })
      setTestResult(result)
      if (result.ok && result.resolvedHomeDir && remotePath.trim() === '~') {
        setRemotePath(result.resolvedHomeDir)
      }
    } catch (error) {
      setTestResult({
        ok: false,
        message: error instanceof Error ? error.message : '连接测试失败',
      })
    } finally {
      setTesting(false)
    }
  }

  const handleBrowseRemoteDir = async (targetDir?: string): Promise<void> => {
    const target = buildTargetBase()
    if (!target.host) {
      toast.error('请先填写 SSH 主机地址')
      return
    }
    setBrowsing(true)
    try {
      const listing = await window.electronAPI.listSshRemoteDir({
        target,
        dirPath: targetDir ?? (remotePath.trim() || '~'),
      })
      setDirListing(listing)
      setRemotePath(listing.currentPath)
    } catch (error) {
      const message = error instanceof Error ? error.message : '浏览远端目录失败'
      toast.error(message)
    } finally {
      setBrowsing(false)
    }
  }

  const handleCreateRemoteSubDir = async (): Promise<void> => {
    const folderName = newDirName.trim()
    if (!folderName || !dirListing || creatingDir) return
    if (folderName.includes('/') || folderName === '.' || folderName === '..') {
      toast.error('文件夹名称不能包含 "/"')
      return
    }
    const target = buildTargetBase()
    const nextPath = dirListing.currentPath === '/'
      ? `/${folderName}`
      : `${dirListing.currentPath.replace(/\/+$/, '')}/${folderName}`
    setCreatingDir(true)
    try {
      const created = await window.electronAPI.createSshRemoteDir({
        target,
        dirPath: nextPath,
      })
      setNewDirName('')
      toast.success('已在远端创建文件夹', { description: created })
      await handleBrowseRemoteDir(created)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '创建远端文件夹失败')
    } finally {
      setCreatingDir(false)
    }
  }

  const handleConfirm = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (submitting) return

    const targetBase = buildTargetBase()
    if (!targetBase.host) {
      toast.error('请填写 SSH 主机地址')
      return
    }
    const trimmedRemotePath = remotePath.trim()
    if (!trimmedRemotePath) {
      toast.error('请填写远端项目路径')
      return
    }
    const finalName = projectName.trim() || inferNameFromPath(trimmedRemotePath, targetBase.host)

    setSubmitting(true)
    try {
      const created = await onSubmit(finalName, {
        ...targetBase,
        remotePath: trimmedRemotePath,
      })
      if (created) {
        onOpenChange(false)
      }
    } finally {
      setSubmitting(false)
    }
  }

  const canSubmit = Boolean((host.trim() || hostAlias.trim()) && remotePath.trim()) && !submitting

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[540px] max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Server size={16} className="text-primary" />
            <span>通过 SSH 创建项目</span>
          </DialogTitle>
          <DialogDescription>
            将远端服务器目录挂载为项目根目录；Skills、MCP、Memory 与会话仍保存在本地工作区。
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void handleConfirm(e)} className="space-y-3.5 text-sm">
          {/* ~/.ssh/config 快捷主机列表 */}
          {(loadingHosts || configHosts.length > 0) && (
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-muted-foreground">
                从 ~/.ssh/config 快速填充
              </div>
              {loadingHosts ? (
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Loader2 size={12} className="animate-spin" />
                  <span>正在读取本地 SSH 配置...</span>
                </div>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {configHosts.slice(0, 12).map((entry) => {
                    const active = hostAlias === entry.alias
                    return (
                      <button
                        key={entry.alias}
                        type="button"
                        onClick={() => handleSelectConfigHost(entry)}
                        className={cn(
                          'px-2 py-0.5 rounded-md border text-xs transition-colors',
                          active
                            ? 'border-primary bg-primary/10 text-primary'
                            : 'border-border bg-secondary/40 text-foreground/80 hover:bg-secondary',
                        )}
                        title={entry.hostName ? `${entry.user ? `${entry.user}@` : ''}${entry.hostName}` : entry.alias}
                      >
                        {entry.alias}
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          {/* 主机与端口 */}
          <div className="grid grid-cols-12 gap-2.5">
            <div className="col-span-8 space-y-1">
              <label className="text-xs font-medium text-muted-foreground">
                主机地址 / SSH Config 别名
              </label>
              <input
                type="text"
                value={host}
                onChange={(e) => {
                  setHost(e.target.value)
                  if (hostAlias && e.target.value !== hostAlias) {
                    setHostAlias('')
                  }
                  setTestResult(null)
                }}
                placeholder="例如 dev-server 或 10.0.0.12"
                className="w-full h-9 rounded-md border border-input bg-background px-2.5 text-sm outline-none focus:ring-1 focus:ring-ring"
                required
              />
            </div>
            <div className="col-span-4 space-y-1">
              <label className="text-xs font-medium text-muted-foreground">端口</label>
              <input
                type="number"
                min={1}
                max={65535}
                value={port}
                onChange={(e) => {
                  setPort(e.target.value)
                  setTestResult(null)
                }}
                placeholder="22"
                className="w-full h-9 rounded-md border border-input bg-background px-2.5 text-sm outline-none focus:ring-1 focus:ring-ring"
              />
            </div>
          </div>

          {/* 用户名与项目名称 */}
          <div className="grid grid-cols-12 gap-2.5">
            <div className="col-span-6 space-y-1">
              <label className="text-xs font-medium text-muted-foreground">
                用户名（可选）
              </label>
              <input
                type="text"
                value={username}
                onChange={(e) => {
                  setUsername(e.target.value)
                  setTestResult(null)
                }}
                placeholder="例如 ubuntu 或 root"
                className="w-full h-9 rounded-md border border-input bg-background px-2.5 text-sm outline-none focus:ring-1 focus:ring-ring"
              />
            </div>
            <div className="col-span-6 space-y-1">
              <label className="text-xs font-medium text-muted-foreground">
                项目名称
              </label>
              <input
                type="text"
                value={projectName}
                onChange={(e) => {
                  setProjectName(e.target.value)
                  setNameEditedManually(true)
                }}
                placeholder="自动根据远端目录名推断"
                maxLength={50}
                className="w-full h-9 rounded-md border border-input bg-background px-2.5 text-sm outline-none focus:ring-1 focus:ring-ring"
              />
            </div>
          </div>

          {/* 远端项目目录 + 浏览与测试按钮 */}
          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">
              远端项目根目录
            </label>
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={remotePath}
                onChange={(e) => {
                  setRemotePath(e.target.value)
                  setTestResult(null)
                }}
                placeholder="/home/ubuntu/projects/my-app"
                className="flex-1 h-9 rounded-md border border-input bg-background px-2.5 text-sm font-mono outline-none focus:ring-1 focus:ring-ring"
                required
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void handleBrowseRemoteDir()}
                disabled={browsing || !(host.trim() || hostAlias.trim())}
              >
                {browsing ? <Loader2 size={13} className="animate-spin mr-1" /> : <Folder size={13} className="mr-1" />}
                浏览
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void handleTestConnection()}
                disabled={testing || !(host.trim() || hostAlias.trim())}
              >
                {testing ? <Loader2 size={13} className="animate-spin mr-1" /> : <RefreshCw size={13} className="mr-1" />}
                测试
              </Button>
            </div>
          </div>

          {/* 连接测试反馈 */}
          {testResult && (
            <div
              className={cn(
                'flex items-start gap-2 rounded-md border px-2.5 py-2 text-xs',
                testResult.ok
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                  : 'border-destructive/30 bg-destructive/10 text-destructive',
              )}
            >
              {testResult.ok ? (
                <CheckCircle2 size={14} className="mt-0.5 shrink-0" />
              ) : (
                <XCircle size={14} className="mt-0.5 shrink-0" />
              )}
              <div className="space-y-0.5 min-w-0">
                <div className="font-medium break-words">{testResult.message}</div>
                {testResult.ok && (testResult.remotePlatform || testResult.resolvedHomeDir) && (
                  <div className="opacity-80">
                    {[
                      testResult.remotePlatform ? `系统: ${testResult.remotePlatform}` : null,
                      testResult.resolvedHomeDir ? `家目录: ${testResult.resolvedHomeDir}` : null,
                    ].filter(Boolean).join(' · ')}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* 轻量远端目录浏览器 */}
          {dirListing && (
            <div className="rounded-md border border-border bg-muted/20 overflow-hidden">
              <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 border-b border-border/60 bg-muted/40 text-xs">
                <span className="font-mono truncate text-foreground/80" title={dirListing.currentPath}>
                  {dirListing.currentPath}
                </span>
                <div className="flex items-center gap-1 shrink-0">
                  {dirListing.parentPath && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-6 px-1.5 text-xs"
                      onClick={() => void handleBrowseRemoteDir(dirListing.parentPath!)}
                      disabled={browsing}
                    >
                      <Undo2 size={12} className="mr-1" />
                      上级
                    </Button>
                  )}
                </div>
              </div>
              <div className="max-h-40 overflow-y-auto divide-y divide-border/30">
                {dirListing.entries.filter((entry) => entry.isDirectory).length === 0 ? (
                  <div className="px-2.5 py-3 text-xs text-muted-foreground text-center">
                    当前目录下没有子文件夹，可直接使用此路径或在下方新建文件夹
                  </div>
                ) : (
                  dirListing.entries
                    .filter((entry) => entry.isDirectory)
                    .map((entry) => (
                      <button
                        key={entry.path}
                        type="button"
                        onClick={() => void handleBrowseRemoteDir(entry.path)}
                        className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-foreground/[0.05] transition-colors"
                      >
                        <Folder size={13} className="text-primary/70 shrink-0" />
                        <span className="truncate">{entry.name}</span>
                      </button>
                    ))
                )}
              </div>
              <div className="flex items-center gap-1.5 p-2 border-t border-border/60 bg-background/60">
                <input
                  type="text"
                  value={newDirName}
                  onChange={(e) => setNewDirName(e.target.value)}
                  placeholder="在此新建远端文件夹..."
                  className="flex-1 h-7 rounded border border-input bg-background px-2 text-xs outline-none focus:ring-1 focus:ring-ring"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  disabled={!newDirName.trim() || creatingDir}
                  onClick={() => void handleCreateRemoteSubDir()}
                >
                  {creatingDir ? <Loader2 size={12} className="animate-spin mr-1" /> : <FolderPlus size={12} className="mr-1" />}
                  新建
                </Button>
              </div>
            </div>
          )}

          {/* 高级连接选项（私钥、跳板机） */}
          <div className="space-y-2">
            <button
              type="button"
              onClick={() => setShowAdvanced((prev) => !prev)}
              className="text-xs text-muted-foreground hover:text-foreground transition-colors"
            >
              {showAdvanced ? '收起高级选项（私钥 / ProxyJump）' : '展开高级选项（私钥 / ProxyJump）'}
            </button>
            {showAdvanced && (
              <div className="grid grid-cols-12 gap-2.5 pt-1">
                <div className="col-span-6 space-y-1">
                  <label className="text-xs font-medium text-muted-foreground">
                    私钥路径（IdentityFile）
                  </label>
                  <input
                    type="text"
                    value={identityFile}
                    onChange={(e) => setIdentityFile(e.target.value)}
                    placeholder="~/.ssh/id_ed25519"
                    className="w-full h-8 rounded-md border border-input bg-background px-2.5 text-xs font-mono outline-none focus:ring-1 focus:ring-ring"
                  />
                </div>
                <div className="col-span-6 space-y-1">
                  <label className="text-xs font-medium text-muted-foreground">
                    跳板机（ProxyJump）
                  </label>
                  <input
                    type="text"
                    value={proxyJump}
                    onChange={(e) => setProxyJump(e.target.value)}
                    placeholder="bastion 或 user@jump:22"
                    className="w-full h-8 rounded-md border border-input bg-background px-2.5 text-xs font-mono outline-none focus:ring-1 focus:ring-ring"
                  />
                </div>
              </div>
            )}
          </div>

          <DialogFooter className="pt-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={submitting}
            >
              取消
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {submitting && <Loader2 size={14} className="animate-spin mr-1.5" />}
              创建 SSH 项目
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
