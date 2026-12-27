/**
 * bash / powershell 内置工具：共享 WorkspaceBackend.execShell 实现。
 */
import { Type } from 'typebox'
import type { KernelToolDefinition, KernelToolResult } from '../../types/tool.ts'
import { defineKernelTool } from '../../types/tool.ts'
import type { ShellFlavor, WorkspaceBackend } from '../backend.ts'

const shellSchema = Type.Object({
  command: Type.String({ description: '要执行的 shell 命令' }),
  timeout: Type.Optional(
    Type.Number({ description: '超时秒数（可选，默认 300 秒）' }),
  ),
})

function createShellTool(
  backend: WorkspaceBackend,
  options: { name: 'bash' | 'powershell'; flavor: ShellFlavor; label: string; description: string; promptSnippet: string },
): KernelToolDefinition {
  return defineKernelTool({
    name: options.name,
    label: options.label,
    description: options.description,
    promptSnippet: options.promptSnippet,
    parameters: shellSchema,
    execute: async (input, context): Promise<KernelToolResult> => {
      const timeoutMs = input.timeout !== undefined && input.timeout > 0
        ? Math.round(input.timeout * 1000)
        : undefined
      let partial = ''
      const result = await backend.execShell({
        command: input.command,
        timeoutMs,
        signal: context.signal,
        flavor: options.flavor,
        onData: (chunk) => {
          partial += chunk
          if (partial.length > 8000) {
            partial = partial.slice(-8000)
          }
          context.onUpdate?.({
            content: [{ type: 'text', text: partial }],
            isError: false,
          })
        },
      })

      const sections: string[] = []
      if (result.stdout.length > 0) {
        sections.push(result.stdout)
      }
      if (result.stderr.length > 0) {
        sections.push(result.stderr)
      }
      let text = sections.join('\n').trimEnd()
      if (text.length === 0) {
        text = '(无输出)'
      }
      const notes: string[] = []
      if (result.timedOut) {
        notes.push(`命令超时${timeoutMs !== undefined ? `（${timeoutMs}ms）` : ''}`)
      }
      if (result.aborted) {
        notes.push('命令已取消')
      }
      if (result.exitCode !== 0) {
        notes.push(`退出码：${result.exitCode}`)
      }
      if (result.truncated) {
        notes.push(
          result.fullOutputPath
            ? `输出已截断，完整输出保存在：${result.fullOutputPath}`
            : '输出已截断',
        )
      }
      if (notes.length > 0) {
        text += `\n\n[${notes.join('；')}]`
      }
      const isError = result.timedOut || result.aborted || result.exitCode !== 0
      return {
        content: [{ type: 'text', text }],
        isError,
        details: {
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          aborted: result.aborted,
          truncated: result.truncated,
          ...(result.fullOutputPath ? { fullOutputPath: result.fullOutputPath } : {}),
          durationMs: result.durationMs,
        },
      }
    },
  })
}

export function createBashTool(backend: WorkspaceBackend): KernelToolDefinition {
  return createShellTool(backend, {
    name: 'bash',
    flavor: 'bash',
    label: 'Bash 命令',
    description:
      '在当前工作目录执行 bash 命令（按 LocalWorkspaceBackend 配置使用 POSIX shell / Git Bash / WSL / flash-sh），返回 stdout/stderr、退出码与超时/截断信息。默认超时 300 秒，大输出仅保留尾部并落盘完整输出。',
    promptSnippet: 'bash: 执行 shell 命令（流式输出、300s 默认超时、超长输出落盘）',
  })
}

export function createPowershellTool(backend: WorkspaceBackend): KernelToolDefinition {
  return createShellTool(backend, {
    name: 'powershell',
    flavor: 'powershell',
    label: 'PowerShell 命令',
    description:
      '在当前工作目录执行 PowerShell 命令，返回 stdout/stderr、退出码与超时/截断信息。默认超时 300 秒，大输出仅保留尾部并落盘完整输出。',
    promptSnippet: 'powershell: 执行 PowerShell 命令（流式输出、300s 默认超时、超长输出落盘）',
  })
}
