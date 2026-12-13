/**
 * SSH 交互式终端启动参数解析器（供 Terminal Runtime 与单元测试共享）。
 *
 * Renderer 仅传递结构化 `SshProjectTarget` 与远端目录路径，
 * 始终由此处受控解析系统 `ssh` 可执行文件与安全转义后的启动参数。
 */

import type { SshProjectTarget } from '@proma/shared'
import { buildSshBaseArgs, quoteRemotePathForShell } from '../main/lib/ssh-config-parser'

export interface ResolvedSshTerminalLaunch {
  /** 受控的系统 ssh 可执行文件名（Windows 为 ssh.exe，POSIX 为 ssh）。 */
  file: string
  /** 传给 node-pty 的 ssh 参数列表（含 -tt 与远端初始化命令）。 */
  args: string[]
  /** 展示在终端 Tab 上的默认标题。 */
  title: string
  /** 规范化后的远端初始工作目录。 */
  remoteCwd: string
}

/**
 * 将结构化 SSH 项目目标解析为可直接交给 node-pty 的交互式 SSH 启动配置。
 */
export function resolveSshTerminalCommand(
  target: SshProjectTarget,
  remoteCwd?: string,
  platform: NodeJS.Platform = process.platform,
): ResolvedSshTerminalLaunch {
  const effectiveCwd = (remoteCwd ?? target.remotePath ?? '~').trim() || '~'
  const cwdExpr = quoteRemotePathForShell(effectiveCwd)
  const remoteInit = `cd ${cwdExpr} 2>/dev/null; exec "\${SHELL:-/bin/sh}" -l`

  const args = [
    ...buildSshBaseArgs(target, {
      batchMode: false,
      allocateTty: true,
      useControlMaster: false,
    }),
    remoteInit,
  ]

  const hostLabel = target.hostAlias?.trim() || target.host.trim() || 'Remote'
  return {
    file: platform === 'win32' ? 'ssh.exe' : 'ssh',
    args,
    title: `SSH · ${hostLabel}`,
    remoteCwd: effectiveCwd,
  }
}
