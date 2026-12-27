/**
 * Kernel 系统提示词运行时能力说明（从旧 Pi adapter 抽离）。
 */
import type { AgentRuntimeEnv } from '../agent-runtime-env'

export function isKernelBashToolAvailable(platform: NodeJS.Platform, runtimeEnv: Pick<AgentRuntimeEnv, 'shellKind'> | undefined): boolean {
  return platform !== 'win32'
    || runtimeEnv?.shellKind === 'flash-sh'
    || runtimeEnv?.shellKind === 'git-bash'
    || runtimeEnv?.shellKind === 'wsl'
}

export function selectKernelBuiltinShellTool(platform: NodeJS.Platform, runtimeEnv: Pick<AgentRuntimeEnv, 'shellKind'> | undefined): 'bash' | 'powershell' | 'none' {
  return shellKindForPlatform(platform, runtimeEnv)
}

function shellKindForPlatform(platform: NodeJS.Platform, runtimeEnv: Pick<AgentRuntimeEnv, 'shellKind'> | undefined): 'bash' | 'powershell' | 'none' {
  const hasBash = platform !== 'win32'
    || runtimeEnv?.shellKind === 'flash-sh'
    || runtimeEnv?.shellKind === 'git-bash'
    || runtimeEnv?.shellKind === 'wsl'
  if (hasBash) return 'bash'
  if (platform === 'win32') return 'powershell'
  return 'none'
}

export function appendWindowsBaseModeInstruction(systemPrompt: string, runtimeEnv: AgentRuntimeEnv | undefined): string {
  const shellTool = shellKindForPlatform(process.platform, runtimeEnv)
  if (process.platform !== 'win32') return systemPrompt

  if (shellTool === 'bash') {
    if (runtimeEnv?.shellKind !== 'flash-sh') return systemPrompt
    // flash-sh 的兼容边界必须提前说明，否则模型会按完整 GNU Bash 习惯使用 TTY、coproc 或后台常驻进程。
    return `${systemPrompt}

<runtime_capabilities>
当前 Windows 设备的 Bash 工具由 flash-sh 提供（Bash 兼容子集）。
- 不要依赖交互式 TTY、coproc 或 mkfifo。
- 用 &、disown、Start-Process 等方式启动的后台进程会在命令结束时随进程树一起被结束；需要长驻服务时使用 Terminal 工具。
</runtime_capabilities>`
  }

  if (shellTool === 'powershell') {
    return `${systemPrompt}

<runtime_capabilities>
当前 Windows 设备没有可用的 Bash Shell（Git Bash、WSL、flash-sh 均不可用），因此 Bash 工具不可用；已启用原生 PowerShell 工具。需要运行命令、测试或 Git 操作时，请使用 PowerShell，并采用 PowerShell 语法；不要调用 InstallWindowsShell。
</runtime_capabilities>`
  }

  return `${systemPrompt}

<runtime_capabilities>
当前 Windows 设备没有可用的 Bash Shell（Git Bash、WSL、flash-sh 均不可用），因此 Bash 工具不可用。你仍可使用 Read、Write、Edit、Grep、Find、Ls 及 Proma 提供的其他工具完成任务；不要声称已运行命令、测试或 Git 操作。若任务确实需要命令行，请默认调用 InstallWindowsShell 帮助用户安装 Git Bash；该工具会要求用户确认下载并打开官方安装程序。
</runtime_capabilities>`
}

