/**
 * Pi Runtime SSH 远端项目工具桥接层
 *
 * 当当前工作区绑定了 `sshTarget` 时，向 Agent 自动注入远端命令执行与远端文件读写工具，
 * 让 Agent 可以直接操作远端项目目录，同时保留本地 Proma 工作区目录用于托管记忆、Skills 与会话产物。
 */

import { Type } from 'typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { AgentToolResult } from '@earendil-works/pi-agent-core'
import type { SshProjectTarget } from '@proma/shared'
import { getAgentWorkspace } from '../agent-workspace-manager'
import {
  execRemoteCommand,
  listRemoteDirectory,
  readRemoteFile,
  writeRemoteFile,
} from '../ssh-service'

type PiSdk = typeof import('@earendil-works/pi-coding-agent')

export interface SshWorkspaceToolsContext {
  workspaceId?: string
  /** 仅用于单元测试或显式覆盖目标 */
  targetOverride?: SshProjectTarget
}

/**
 * 将工具入参路径解析为远端路径：
 * - 省略或空白：回退到远端项目根目录
 * - 绝对路径（`/` 开头）或家目录路径（`~` 开头）：保留原样并清理多余尾部斜杠
 * - 相对路径：拼接到远端项目根目录下
 */
export function resolveRemoteToolPath(remoteRoot: string, inputPath?: string): string {
  const normalizedRoot = remoteRoot.trim().replace(/\/+$/, '') || '~'
  const trimmed = inputPath?.trim() ?? ''
  if (!trimmed || trimmed === '.') return normalizedRoot
  if (trimmed.includes('\0') || trimmed.includes('\r') || trimmed.includes('\n')) {
    throw new Error('远端路径包含非法控制字符')
  }
  if (trimmed === '/' || trimmed === '~') return trimmed
  if (trimmed.startsWith('/') || trimmed.startsWith('~/')) {
    return trimmed.replace(/\/+$/, '')
  }
  const cleanRel = trimmed.replace(/^\.\//, '').replace(/\/+$/, '')
  if (!cleanRel) return normalizedRoot
  if (normalizedRoot === '/') return `/${cleanRel}`
  return `${normalizedRoot}/${cleanRel}`
}

function buildTextResult(text: string, details: unknown): AgentToolResult<unknown> {
  return {
    content: [{ type: 'text', text }],
    details,
  } as AgentToolResult<unknown>
}

/**
 * 为绑定了 SSH 远端目标的工作区构建 Pi 原生远端工具集；本地项目返回空数组。
 */
export function buildSshWorkspaceTools(
  sdk: PiSdk,
  ctx: SshWorkspaceToolsContext,
): ToolDefinition[] {
  const sshTarget = ctx.targetOverride
    ?? (ctx.workspaceId ? getAgentWorkspace(ctx.workspaceId)?.sshTarget : undefined)
  if (!sshTarget) return []

  const hostLabel = sshTarget.hostAlias?.trim() || sshTarget.host
  const remoteRoot = sshTarget.remotePath

  return [
    sdk.defineTool({
      name: 'ssh_exec',
      label: `SSH 远端执行 (${hostLabel})`,
      description: `在 SSH 远端项目主机 ${hostLabel} 上执行 Shell 命令（默认工作目录：${remoteRoot}）。用于运行远端构建、测试、git 命令、搜索或环境检查。`,
      parameters: Type.Object({
        command: Type.String({ description: '要在远端执行的 Shell 命令' }),
        cwd: Type.Optional(Type.String({ description: `可选的远端工作目录（相对 ${remoteRoot} 或绝对路径）` })),
        timeoutMs: Type.Optional(Type.Number({ description: '可选超时时间（毫秒，默认 30000，上限 180000）' })),
      }),
      async execute(_toolCallId, params) {
        const input = params as { command?: string; cwd?: string; timeoutMs?: number }
        const command = typeof input.command === 'string' ? input.command.trim() : ''
        if (!command) throw new Error('command 不能为空')
        const effectiveCwd = resolveRemoteToolPath(remoteRoot, input.cwd)
        const timeoutMs = typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs)
          ? Math.min(Math.max(Math.floor(input.timeoutMs), 1_000), 180_000)
          : 30_000
        const result = await execRemoteCommand(sshTarget, command, {
          cwd: effectiveCwd,
          timeoutMs,
        })
        const parts = [
          `[SSH ${hostLabel}] cwd=${effectiveCwd} exitCode=${result.exitCode}`,
          result.stdout ? `--- stdout ---\n${result.stdout}` : '',
          result.stderr ? `--- stderr ---\n${result.stderr}` : '',
        ].filter(Boolean)
        return buildTextResult(parts.join('\n'), {
          host: hostLabel,
          cwd: effectiveCwd,
          ...result,
        })
      },
    }),

    sdk.defineTool({
      name: 'ssh_list_dir',
      label: `SSH 远端列目录 (${hostLabel})`,
      description: `列出 SSH 远端主机 ${hostLabel} 上指定目录的文件与子文件夹（默认列出项目根目录 ${remoteRoot}）。`,
      parameters: Type.Object({
        dirPath: Type.Optional(Type.String({ description: `远端目录路径（相对 ${remoteRoot} 或绝对路径，省略则列出项目根）` })),
      }),
      async execute(_toolCallId, params) {
        const input = params as { dirPath?: string }
        const targetDir = resolveRemoteToolPath(remoteRoot, input.dirPath)
        const result = await listRemoteDirectory(sshTarget, targetDir)
        const lines = result.entries.map((entry) => `${entry.isDirectory ? '[DIR] ' : '[FILE]'} ${entry.name}`)
        const text = [
          `[SSH ${hostLabel}] 目录：${result.currentPath}（共 ${result.entries.length} 项）`,
          ...(lines.length > 0 ? lines : ['(空目录)']),
        ].join('\n')
        return buildTextResult(text, result)
      },
    }),

    sdk.defineTool({
      name: 'ssh_read_file',
      label: `SSH 远端读文件 (${hostLabel})`,
      description: `读取 SSH 远端主机 ${hostLabel} 上的文本文件内容（支持相对 ${remoteRoot} 的路径或绝对路径）。`,
      parameters: Type.Object({
        filePath: Type.String({ description: `远端文件路径（相对 ${remoteRoot} 或绝对路径）` }),
        maxBytes: Type.Optional(Type.Number({ description: '可选最大读取字节数（默认 2MB）' })),
      }),
      async execute(_toolCallId, params) {
        const input = params as { filePath?: string; maxBytes?: number }
        if (typeof input.filePath !== 'string' || !input.filePath.trim()) {
          throw new Error('filePath 不能为空')
        }
        const targetPath = resolveRemoteToolPath(remoteRoot, input.filePath)
        const content = await readRemoteFile(sshTarget, targetPath, input.maxBytes)
        return buildTextResult(content, { host: hostLabel, filePath: targetPath, length: content.length })
      },
    }),

    sdk.defineTool({
      name: 'ssh_write_file',
      label: `SSH 远端写文件 (${hostLabel})`,
      description: `在 SSH 远端主机 ${hostLabel} 上创建或覆写文本文件（自动创建父目录，支持相对 ${remoteRoot} 的路径或绝对路径）。`,
      parameters: Type.Object({
        filePath: Type.String({ description: `远端文件路径（相对 ${remoteRoot} 或绝对路径）` }),
        content: Type.String({ description: '要写入的完整 UTF-8 文本内容' }),
      }),
      async execute(_toolCallId, params) {
        const input = params as { filePath?: string; content?: string }
        if (typeof input.filePath !== 'string' || !input.filePath.trim()) {
          throw new Error('filePath 不能为空')
        }
        if (typeof input.content !== 'string') {
          throw new Error('content 必须为字符串')
        }
        const targetPath = resolveRemoteToolPath(remoteRoot, input.filePath)
        await writeRemoteFile(sshTarget, targetPath, input.content)
        return buildTextResult(`已写入远端文件：${targetPath}（${input.content.length} 字符）`, {
          host: hostLabel,
          filePath: targetPath,
          length: input.content.length,
        })
      },
    }),
  ]
}
