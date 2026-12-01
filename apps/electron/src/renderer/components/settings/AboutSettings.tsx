/**
 * AboutSettings - 关于页面
 *
 * 显示应用版本号等基本信息，以及版本检测状态。
 * 检测到新版本后引导用户去 GitHub Releases 手动下载。
 */

import * as React from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import { RefreshCw, Loader2, CheckCircle2, AlertCircle, Info, Terminal, ChevronDown, ChevronUp, ExternalLink, RotateCw } from 'lucide-react'
import type {
  EnvironmentCheckResult,
  RuntimeStatus,
  ShellEnvironmentStatus,
  WindowsShellKind,
  WindowsShellPreference,
} from '@proma/shared'
import {
  SettingsSection,
  SettingsCard,
  SettingsRow,
  SettingsSelect,
} from './primitives'
import { updateStatusAtom, updaterAvailableAtom, checkForUpdates } from '@/atoms/updater'
import { environmentCheckResultAtom } from '@/atoms/environment'
import { EnvironmentCheckCard } from '@/components/environment/EnvironmentCheckCard'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { ReleaseNotesViewer } from './ReleaseNotesViewer'
import { VersionHistory } from './VersionHistory'

/** 从 package.json 构建时由 Vite define 注入 */
declare const __APP_VERSION__: string
const APP_VERSION = __APP_VERSION__

const GITHUB_RELEASES_URL = 'https://github.com/wdhash119/Proma/releases'

/** 更新状态卡片 */
function UpdateCard(): React.ReactElement | null {
  const available = useAtomValue(updaterAvailableAtom)
  const status = useAtomValue(updateStatusAtom)
  const [checking, setChecking] = React.useState(false)
  const [showReleaseNotes, setShowReleaseNotes] = React.useState(false)
  const [release, setRelease] = React.useState<import('@proma/shared').GitHubRelease | null>(null)

  // updater 不可用时不渲染
  if (!available) return null

  const handleCheck = async (): Promise<void> => {
    setChecking(true)
    try {
      await checkForUpdates()
    } finally {
      // 状态由 atom 订阅自动更新，延迟重置 checking 避免按钮闪烁
      setTimeout(() => setChecking(false), 1000)
    }
  }

  const handleGoToDownload = (): void => {
    const url = release?.html_url || GITHUB_RELEASES_URL
    window.electronAPI.openExternal(url)
  }

  const handleInstallWhenIdle = (): void => {
    void window.electronAPI.updater?.installWhenIdle()
      .catch((error) => console.error('[更新] 安排空闲更新失败:', error))
  }

  const handleCancelIdleInstall = (): void => {
    void window.electronAPI.updater?.cancelIdleInstall()
      .catch((error) => console.error('[更新] 取消空闲更新失败:', error))
  }

  // 当检测到新版本时，获取完整的 release 信息

  React.useEffect(() => {
    if (status.status === 'available' && status.version && !release) {
      window.electronAPI
        .getReleaseByTag(`v${status.version}`)
        .then((r) => {
          if (r) {
            setRelease(r)
            setShowReleaseNotes(true)
          }
        })
        .catch((err) => {
          console.error('[更新] 获取 Release 信息失败:', err)
        })
    }
  }, [status.status, status.version, release])

  const isChecking = checking || status.status === 'checking' || status.status === 'downloading'
  const hasReleaseNotes = status.releaseNotes || release?.body

  return (
    <SettingsCard>
      <SettingsRow label="软件更新">
        <div className="flex items-center gap-3">
          {/* 状态文字 */}
          <StatusText status={status.status} version={status.version} error={status.error} />

          {/* 操作按钮 */}
          {status.status === 'downloaded' ? (
            status.installScheduled ? (
              <button
                onClick={handleCancelIdleInstall}
                className="inline-flex items-center gap-1.5 rounded-md bg-secondary px-3 py-1.5 text-xs font-medium text-secondary-foreground hover:bg-secondary/80 transition-colors"
              >
                取消安排
              </button>
            ) : (
              <button
                onClick={handleInstallWhenIdle}
                className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 transition-colors"
              >
                <RotateCw className="h-3.5 w-3.5" />
                空闲时更新
              </button>
            )
          ) : status.status === 'available' ? (
            <button
              onClick={handleGoToDownload}
              className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 transition-colors"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              前往下载
            </button>
          ) : (
            <button
              onClick={handleCheck}
              disabled={isChecking}
              className="inline-flex items-center gap-1.5 rounded-md bg-secondary px-3 py-1.5 text-xs font-medium text-secondary-foreground hover:bg-secondary/80 transition-colors disabled:opacity-50"
            >
              {isChecking ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              检查更新
            </button>
          )}
        </div>
      </SettingsRow>

      {/* Release Notes（新版本可用时显示） */}
      {status.status === 'available' && hasReleaseNotes && (
        <div className="px-4 pb-4 border-t">
          <button
            onClick={() => setShowReleaseNotes(!showReleaseNotes)}
            className="w-full flex items-center justify-between py-3 text-left hover:opacity-80 transition-opacity"
          >
            <span className="text-sm font-medium">更新日志</span>
            {showReleaseNotes ? (
              <ChevronUp className="h-4 w-4 text-muted-foreground" />
            ) : (
              <ChevronDown className="h-4 w-4 text-muted-foreground" />
            )}
          </button>

          {showReleaseNotes && release && (
            <div className="mt-2">
              <ReleaseNotesViewer
                release={release}
                showHeader={false}
                compact
              />
            </div>
          )}
        </div>
      )}
    </SettingsCard>
  )
}

/** 状态文字组件 */
function StatusText({ status, version, error }: {
  status: string
  version?: string
  error?: string
}): React.ReactElement {
  switch (status) {
    case 'checking':
      return <span className="text-xs text-muted-foreground">正在检查...</span>
    case 'available':
      return (
        <span className="text-xs text-primary flex items-center gap-1">
          <ExternalLink className="h-3 w-3" />
          新版本 v{version} 可用
        </span>
      )
    case 'downloading':
      return (
        <span className="text-xs text-muted-foreground flex items-center gap-1">
          <Loader2 className="h-3 w-3 animate-spin" />
          正在下载 v{version}
        </span>
      )
    case 'downloaded':
      return (
        <span className="text-xs text-primary flex items-center gap-1">
          <CheckCircle2 className="h-3 w-3" />
          更新 v{version} 已就绪
        </span>
      )
    case 'not-available':
      return (
        <span className="text-xs text-muted-foreground flex items-center gap-1">
          <CheckCircle2 className="h-3 w-3" />
          已是最新版本
        </span>
      )
    case 'error':
      return (
        <span className="text-xs text-destructive flex items-center gap-1" title={error}>
          <AlertCircle className="h-3 w-3" />
          检查失败
        </span>
      )
    default:
      return <span className="text-xs text-muted-foreground">未检查</span>
  }
}

/** 环境检测卡片 */
function EnvironmentCard(): React.ReactElement {
  const setEnvironmentResult = useSetAtom(environmentCheckResultAtom)
  const [result, setResult] = React.useState<EnvironmentCheckResult | null>(null)
  const [isChecking, setIsChecking] = React.useState(false)

  // 初始化时加载缓存的检测结果
  React.useEffect(() => {
    window.electronAPI.getSettings().then((settings) => {
      if (settings.lastEnvironmentCheck) {
        setResult(settings.lastEnvironmentCheck)
        setEnvironmentResult(settings.lastEnvironmentCheck)
      }
    })
  }, [])

  // 执行环境检测
  const handleCheck = async () => {
    setIsChecking(true)
    try {
      const checkResult = await window.electronAPI.checkEnvironment()
      setResult(checkResult)
      setEnvironmentResult(checkResult)
    } catch (error) {
      console.error('[环境检测] 检测失败:', error)
    } finally {
      setIsChecking(false)
    }
  }

  // Node.js 检测状态
  const nodejsStatus = !result
    ? 'checking'
    : result.nodejs.installed && result.nodejs.meetsMinimum && result.nodejs.meetsRecommended
      ? 'success'
      : 'warning'

  // Git 仅影响仓库状态、Changes 与 Diff，不阻塞基础 Agent。
  const gitStatus = !result
    ? 'checking'
    : result.git.installed && result.git.meetsRequirement
      ? 'success'
      : 'warning'

  return (
    <SettingsCard>
      <div className="p-4 border-b">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-medium">可选环境能力</h3>
          </div>
          <button
            onClick={handleCheck}
            disabled={isChecking}
            className="inline-flex items-center gap-1.5 rounded-md bg-secondary px-3 py-1.5 text-xs font-medium text-secondary-foreground hover:bg-secondary/80 transition-colors disabled:opacity-50"
          >
            {isChecking ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            {isChecking ? '检测中...' : '重新检查'}
          </button>
        </div>
        <p className="text-xs text-muted-foreground mt-1">
          基础 Agent 无需 Node.js 或 Git；按需安装以启用 MCP、Git 变更视图等能力
        </p>
      </div>

      <div className="p-4 space-y-3">
        {/* Node.js 检测卡片 */}
        <EnvironmentCheckCard
          name="Node.js"
          status={nodejsStatus}
          version={result?.nodejs.version}
          requirement="可选 · 仅 npx / npm 型 MCP 服务器需要（推荐 22 LTS）"
          action={{
            type: 'openExternal',
            url: result?.nodejs.downloadUrl || 'https://nodejs.org/',
          }}
          statusText={
            result && nodejsStatus === 'warning'
              ? `v${result.nodejs.version} (建议升级到 22 LTS 以获得最佳体验)`
              : undefined
          }
        />

        {/* Git 检测卡片 */}
        <EnvironmentCheckCard
          name="Git"
          status={gitStatus}
          version={result?.git.version}
          requirement="可选 · Git 仓库状态、Changes 与 Diff 功能需要"
          action={{
            type: 'openExternal',
            url: result?.git.downloadUrl || 'https://git-scm.com/',
          }}
        />

        {/* Windows 提示 */}
        {result?.platform === 'win32' && (
          <Alert>
            <Info className="h-4 w-4" />
            <AlertDescription className="text-xs">
              <strong>Windows 用户建议：</strong>
              安装时请选择默认路径（C:\Program Files\...），并确保勾选"添加到 PATH"选项
            </AlertDescription>
          </Alert>
        )}
      </div>
    </SettingsCard>
  )
}

/** Shell 解析顺序必须与主进程 windows-shell-selection.ts 保持一致。 */
const WINDOWS_SHELL_FALLBACK_ORDER: Record<WindowsShellPreference, readonly WindowsShellKind[]> = {
  auto: ['flash-sh', 'git-bash', 'wsl'],
  'flash-sh': ['flash-sh', 'git-bash', 'wsl'],
  'git-bash': ['git-bash', 'wsl', 'flash-sh'],
  wsl: ['wsl', 'git-bash', 'flash-sh'],
}

const WINDOWS_SHELL_LABELS: Record<WindowsShellKind, string> = {
  'flash-sh': 'flash-sh（内置）',
  'git-bash': 'Git Bash',
  wsl: 'WSL',
}

/** 判断某个 Shell 在当前检测结果里是否可用。 */
function isShellKindAvailable(shell: ShellEnvironmentStatus, kind: WindowsShellKind): boolean {
  if (kind === 'flash-sh') return Boolean(shell.flashSh?.available && shell.flashSh.path)
  if (kind === 'git-bash') return Boolean(shell.gitBash?.available && shell.gitBash.path)
  return Boolean(shell.wsl?.available)
}

/** 按偏好解析实际会使用的 Shell。 */
function resolveWindowsShellKind(
  shell: ShellEnvironmentStatus,
  preference: WindowsShellPreference,
): WindowsShellKind | null {
  const order = WINDOWS_SHELL_FALLBACK_ORDER[preference] ?? WINDOWS_SHELL_FALLBACK_ORDER.auto
  return order.find((kind) => isShellKindAvailable(shell, kind)) ?? null
}

/** Shell 环境卡片（Windows 平台）*/
function ShellEnvironmentCard(): React.ReactElement | null {
  const [runtimeStatus, setRuntimeStatus] = React.useState<RuntimeStatus | null>(null)
  const [shellPreference, setShellPreference] = React.useState<WindowsShellPreference>('auto')
  const [isChecking, setIsChecking] = React.useState(false)

  // 初始化时加载运行时状态与用户偏好
  React.useEffect(() => {
    Promise.all([window.electronAPI.getRuntimeStatus(), window.electronAPI.getSettings()])
      .then(([status, settings]) => {
        setRuntimeStatus(status)
        setShellPreference(settings.windowsShellPreference ?? 'auto')
      })
      .catch((error) => console.error('[Shell 环境检测] 读取设置失败:', error))
  }, [])

  // 重新检测：reinitRuntime 会重新探测 flash-sh / Git Bash / WSL，而不只是读缓存
  const handleCheck = async () => {
    setIsChecking(true)
    try {
      const status = await window.electronAPI.reinitRuntime()
      setRuntimeStatus(status)
    } catch (error) {
      console.error('[Shell 环境检测] 检测失败:', error)
    } finally {
      setIsChecking(false)
    }
  }

  const handlePreferenceChange = async (value: string): Promise<void> => {
    if (value !== 'auto' && value !== 'flash-sh' && value !== 'git-bash' && value !== 'wsl') return
    const preference = value as WindowsShellPreference
    await window.electronAPI.updateSettings({ windowsShellPreference: preference })
    setShellPreference(preference)
  }

  // 非 Windows 平台不显示
  if (!runtimeStatus || !runtimeStatus.shell) {
    return null
  }

  const { shell } = runtimeStatus
  const flashShAvailable = isShellKindAvailable(shell, 'flash-sh')
  const hasShell = flashShAvailable || isShellKindAvailable(shell, 'git-bash') || isShellKindAvailable(shell, 'wsl')
  const resolvedShell = resolveWindowsShellKind(shell, shellPreference)
  const resolvedShellLabel = resolvedShell ? WINDOWS_SHELL_LABELS[resolvedShell] : '无可用 Shell'

  return (
    <SettingsCard>
      <div className="p-4 border-b">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Terminal className="h-4 w-4 text-muted-foreground" />
            <h3 className="text-sm font-medium">Shell 环境（Windows）</h3>
            {!hasShell && <Badge variant="secondary">可选</Badge>}
          </div>
          <button
            onClick={handleCheck}
            disabled={isChecking}
            className="inline-flex items-center gap-1.5 rounded-md bg-secondary px-3 py-1.5 text-xs font-medium text-secondary-foreground hover:bg-secondary/80 transition-colors disabled:opacity-50"
          >
            {isChecking ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            {isChecking ? '检测中...' : '重新检查'}
          </button>
        </div>
        <p className="text-xs text-muted-foreground mt-1">
          默认使用内置 flash-sh 运行 Bash；Git Bash 与 WSL 作为可选替代环境
        </p>
      </div>

      <div className="p-4 space-y-3">
        <SettingsSelect
          label="Agent Shell"
          description="默认自动使用内置 flash-sh，确保 Windows 项目与 Agent 工具使用同一套路径；flash-sh 不可用时依次回退到 Git Bash、WSL。显式选择 Git Bash 或 WSL 时保留原有回退顺序。"
          value={shellPreference}
          onValueChange={(value) => {
            void handlePreferenceChange(value).catch((error) => console.error('[Shell 环境检测] 保存偏好失败:', error))
          }}
          options={[
            { value: 'auto', label: '自动（推荐：内置 flash-sh 优先）' },
            { value: 'flash-sh', label: 'flash-sh（内置）' },
            { value: 'git-bash', label: 'Git Bash' },
            { value: 'wsl', label: 'WSL（实验性）' },
          ]}
        />
        <p className="text-xs text-muted-foreground">
          注意：flash-sh 会在命令结束时清理后台进程；需要长驻的服务请使用 Terminal。
        </p>

        {/* 内置 flash-sh 检测卡片：不提供安装引导，缺失时提示重装 Proma */}
        <EnvironmentCheckCard
          name="flash-sh（内置）"
          status={flashShAvailable ? 'success' : hasShell ? 'warning' : 'error'}
          version={shell.flashSh?.version ?? undefined}
          requirement="Proma 内置 Bash 运行时，无需额外安装"
          action={{ type: 'none' }}
          statusText={
            flashShAvailable
              ? `${shell.flashSh?.path}`
              : shell.flashSh?.error || '内置运行时缺失，请重新安装 Proma'
          }
        />

        {/* Git Bash 检测卡片：任一 Shell 可用时都不引导安装 */}
        <EnvironmentCheckCard
          name="Git Bash"
          status={shell.gitBash?.available ? 'success' : 'warning'}
          version={shell.gitBash?.version ?? undefined}
          requirement="可选 · Git for Windows 自带"
          action={
            hasShell
              ? { type: 'none' }
              : { type: 'download', installerId: 'git-for-windows' }
          }
          statusText={
            shell.gitBash?.available
              ? `${shell.gitBash.path}`
              : shell.gitBash?.error || '未安装（可选）'
          }
        />

        {/* WSL 检测卡片：同样在任一 Shell 可用时不提供安装链接 */}
        <EnvironmentCheckCard
          name="WSL"
          status={shell.wsl?.available ? 'success' : 'warning'}
          version={shell.wsl?.version ? `WSL ${shell.wsl.version}` : undefined}
          requirement="可选 · WSL 1 或 WSL 2"
          action={
            hasShell
              ? { type: 'none' }
              : {
                  type: 'openExternal',
                  url: 'https://learn.microsoft.com/zh-cn/windows/wsl/install',
                }
          }
          statusText={
            shell.wsl?.available
              ? `默认发行版: ${shell.wsl.defaultDistro || '未设置'} (${shell.wsl.distros.join(', ')})`
              : shell.wsl?.error || '未安装（可选）'
          }
        />

        <Alert>
          <Info className="h-4 w-4" />
          <AlertDescription className="text-xs">
            <strong>Agent 将使用：</strong>{resolvedShellLabel}
            {shellPreference === 'wsl' && resolvedShell !== 'wsl' && '（WSL 不可用，已回退）'}
            {shellPreference === 'git-bash' && resolvedShell !== 'git-bash' && '（Git Bash 不可用，已回退）'}
            {shellPreference === 'flash-sh' && resolvedShell !== null && resolvedShell !== 'flash-sh' && '（内置 flash-sh 不可用，已回退）'}
            {shellPreference === 'auto' && resolvedShell !== null && resolvedShell !== 'flash-sh' && '（内置 flash-sh 不可用，已回退）'}
          </AlertDescription>
        </Alert>

        {/* 无可用环境警告 */}
        {!hasShell && (
          <Alert>
            <AlertCircle className="h-4 w-4" />
            <AlertDescription className="text-xs">
              <strong>未检测到可用的 Shell 环境。</strong>
              <br />
              内置 flash-sh 与 Git Bash、WSL 均不可用；请重新安装 Proma，或安装 Git Bash / WSL 作为替代。
            </AlertDescription>
          </Alert>
        )}
      </div>
    </SettingsCard>
  )
}

export function AboutSettings(): React.ReactElement {
  return (
    <SettingsSection
      title="关于 Proma"
      description="基于 proma-ai/Proma 开源版的改造分支"
    >
      <SettingsCard>
        <SettingsRow label="版本">
          <span className="text-sm text-muted-foreground font-mono">{APP_VERSION}</span>
        </SettingsRow>
        <SettingsRow label="运行时">
          <span className="text-sm text-muted-foreground">Electron + React</span>
        </SettingsRow>
        <SettingsRow
          label="开源协议"
          description="社区版基于 AGPL-3.0 开源，商业授权请联系 erlichliu@gmail.com"
        >
          <a
            href="https://www.gnu.org/licenses/agpl-3.0.html"
            target="_blank"
            rel="noopener noreferrer"
            className="text-sm text-primary hover:underline"
          >
            AGPL-3.0
          </a>
        </SettingsRow>
        <SettingsRow label="项目地址">
          <a
            href="https://github.com/wdhash119/Proma"
            target="_blank"
            rel="noopener noreferrer"
            className="text-sm text-primary hover:underline"
          >
            github.com/wdhash119/Proma
          </a>
        </SettingsRow>
      </SettingsCard>

      {/* 自动更新卡片（updater 不可用时不渲染） */}
      <UpdateCard />

      {/* 版本历史 */}
      <VersionHistory />

      {/* 环境检测卡片 */}
      <EnvironmentCard />

      {/* Shell 环境卡片（仅 Windows） */}
      <ShellEnvironmentCard />
    </SettingsSection>
  )
}
