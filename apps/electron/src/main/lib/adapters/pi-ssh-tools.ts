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
import { sshPortForwardManager } from '../ssh-port-forward-manager'
import { sshSessionManager } from '../ssh-session-manager'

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
        const result = await sshSessionManager.exec(sshTarget, command, {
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
        const result = await sshSessionManager.listDirectory(sshTarget, targetDir)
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
        const content = await sshSessionManager.readFileText(sshTarget, targetPath, input.maxBytes)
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
        await sshSessionManager.writeFileText(sshTarget, targetPath, input.content)
        return buildTextResult(`已写入远端文件：${targetPath}（${input.content.length} 字符）`, {
          host: hostLabel,
          filePath: targetPath,
          length: input.content.length,
        })
      },
    }),

    // ---- 远端托管后台任务工具（脱离 SSH 会话持久化运行，断线重连后可继续查日志与停止） ----
    sdk.defineTool({
      name: 'RemoteBgStart',
      label: `启动远端后台任务 (${hostLabel})`,
      description: `在 SSH 远端主机 ${hostLabel} 上启动脱离会话的持久化后台任务（如开发服务器、模型训练、长构建）。任务在 SSH 断线后继续运行，日志自动持久化到 ~/.proma/logs/<jobId>.log。`,
      parameters: Type.Object({
        cmd: Type.String({ description: '要在远端后台运行的 Shell 命令' }),
        cwd: Type.Optional(Type.String({ description: `可选远端工作目录（相对 ${remoteRoot} 或绝对路径）` })),
        jobId: Type.Optional(Type.String({ description: '可选自定义任务 ID（仅允许字母/数字/短横线/下划线）' })),
        env: Type.Optional(Type.Record(Type.String(), Type.String(), { description: '可选注入到该后台任务的环境变量' })),
      }),
      async execute(_toolCallId, params) {
        const input = params as { cmd?: string; cwd?: string; jobId?: string; env?: Record<string, string> }
        const cmd = typeof input.cmd === 'string' ? input.cmd.trim() : ''
        if (!cmd) throw new Error('cmd 不能为空')
        const effectiveCwd = resolveRemoteToolPath(remoteRoot, input.cwd)
        const job = await sshSessionManager.bgStart(sshTarget, {
          cmd,
          cwd: effectiveCwd,
          jobId: input.jobId,
          env: input.env,
        })
        return buildTextResult(
          `已启动远端后台任务 ${job.job_id}（pid=${job.pid}, cwd=${job.cwd}, log=${job.log_path}）`,
          job,
        )
      },
    }),

    sdk.defineTool({
      name: 'RemoteBgList',
      label: `列出远端后台任务 (${hostLabel})`,
      description: `列出 SSH 远端主机 ${hostLabel} 上所有托管后台任务及其存活状态、PID 与日志大小。`,
      parameters: Type.Object({}),
      async execute() {
        const jobs = await sshSessionManager.bgList(sshTarget)
        if (jobs.length === 0) {
          return buildTextResult(`[SSH ${hostLabel}] 当前没有托管后台任务`, { host: hostLabel, jobs: [] })
        }
        const lines = jobs.map(
          (j) => `- ${j.job_id} [${j.running ? 'RUNNING' : 'EXITED'}] pid=${j.pid} log=${j.log_size}B cmd=${j.cmd}`,
        )
        return buildTextResult(`[SSH ${hostLabel}] 托管后台任务（${jobs.length}）：\n${lines.join('\n')}`, {
          host: hostLabel,
          jobs,
        })
      },
    }),

    sdk.defineTool({
      name: 'RemoteBgStatus',
      label: `查看远端后台任务状态 (${hostLabel})`,
      description: `查询 SSH 远端主机 ${hostLabel} 上指定后台任务 ID 的实时存活状态与日志大小。`,
      parameters: Type.Object({
        jobId: Type.String({ description: '后台任务 ID' }),
      }),
      async execute(_toolCallId, params) {
        const input = params as { jobId?: string }
        const jobId = typeof input.jobId === 'string' ? input.jobId.trim() : ''
        if (!jobId) throw new Error('jobId 不能为空')
        const job = await sshSessionManager.bgStatus(sshTarget, jobId)
        return buildTextResult(
          `[${job.job_id}] status=${job.running ? 'RUNNING' : 'EXITED'} pid=${job.pid} logSize=${job.log_size}B cwd=${job.cwd}`,
          job,
        )
      },
    }),

    sdk.defineTool({
      name: 'RemoteBgLogs',
      label: `读取远端后台任务日志 (${hostLabel})`,
      description: `增量或按尾部行数读取 SSH 远端主机 ${hostLabel} 上指定后台任务的日志输出。`,
      parameters: Type.Object({
        jobId: Type.String({ description: '后台任务 ID' }),
        offset: Type.Optional(Type.Number({ description: '可选字节偏移量（用于增量追日志）' })),
        tailLines: Type.Optional(Type.Number({ description: '可选读取最后 N 行（默认 100）' })),
        maxBytes: Type.Optional(Type.Number({ description: '可选单次最大读取字节数（默认 65536）' })),
      }),
      async execute(_toolCallId, params) {
        const input = params as { jobId?: string; offset?: number; tailLines?: number; maxBytes?: number }
        const jobId = typeof input.jobId === 'string' ? input.jobId.trim() : ''
        if (!jobId) throw new Error('jobId 不能为空')
        const res = await sshSessionManager.bgLogs(sshTarget, jobId, {
          offset: input.offset,
          tailLines: input.offset === undefined ? (input.tailLines ?? 100) : input.tailLines,
          maxBytes: input.maxBytes,
        })
        const header = `[${res.job_id}] status=${res.running ? 'RUNNING' : 'EXITED'} offset=${res.offset}..${res.next_offset}/${res.total_size}B${res.truncated ? ' (truncated)' : ''}`
        return buildTextResult(`${header}\n${res.content || '(暂无日志输出)'}`, res)
      },
    }),

    sdk.defineTool({
      name: 'RemoteBgStop',
      label: `停止远端后台任务 (${hostLabel})`,
      description: `向 SSH 远端主机 ${hostLabel} 上指定后台任务的整个进程组发送终止信号（默认 SIGTERM，force=true 发送 SIGKILL）。`,
      parameters: Type.Object({
        jobId: Type.String({ description: '后台任务 ID' }),
        force: Type.Optional(Type.Boolean({ description: '是否强制 SIGKILL（默认 false）' })),
      }),
      async execute(_toolCallId, params) {
        const input = params as { jobId?: string; force?: boolean }
        const jobId = typeof input.jobId === 'string' ? input.jobId.trim() : ''
        if (!jobId) throw new Error('jobId 不能为空')
        const job = await sshSessionManager.bgStop(sshTarget, jobId, Boolean(input.force))
        return buildTextResult(
          `已向远端任务 ${job.job_id} 发送${input.force ? ' SIGKILL' : ' SIGTERM'}，当前状态：${job.running ? 'RUNNING' : 'STOPPED'}`,
          job,
        )
      },
    }),

    sdk.defineTool({
      name: 'RemotePortForwardStart',
      label: `启动 SSH 端口转发 (${hostLabel})`,
      description: `将 SSH 远端主机 ${hostLabel} 上的服务端口转发到本机端口（等价于 ssh -N -L），便于在本地浏览器或客户端访问远端开发服务（如 Vite、FastAPI、vLLM、TensorBoard）。`,
      parameters: Type.Object({
        localPort: Type.Number({ description: '本机监听端口（1–65535）' }),
        remotePort: Type.Number({ description: '远端服务端口（1–65535）' }),
        remoteHost: Type.Optional(Type.String({ description: '远端目标地址（默认 127.0.0.1）' })),
        localHost: Type.Optional(Type.String({ description: '本机监听地址（默认 127.0.0.1）' })),
        label: Type.Optional(Type.String({ description: '可选备注名称（如 Vite / TensorBoard）' })),
      }),
      async execute(_toolCallId, params) {
        const input = params as {
          localPort?: number
          remotePort?: number
          remoteHost?: string
          localHost?: string
          label?: string
        }
        if (typeof input.localPort !== 'number' || typeof input.remotePort !== 'number') {
          throw new Error('localPort 与 remotePort 必须为整数')
        }
        const record = await sshPortForwardManager.startForward({
          target: sshTarget,
          localPort: input.localPort,
          remotePort: input.remotePort,
          remoteHost: input.remoteHost,
          localHost: input.localHost,
          label: input.label,
        })
        return buildTextResult(
          `[SSH ${hostLabel}] 端口转发已启动：http://${record.localHost}:${record.localPort} -> ${record.remoteHost}:${record.remotePort} (id=${record.id})`,
          record,
        )
      },
    }),

    sdk.defineTool({
      name: 'RemotePortForwardList',
      label: `列出 SSH 端口转发 (${hostLabel})`,
      description: `列出当前针对 SSH 远端主机 ${hostLabel} 处于托管状态的本地端口转发列表。`,
      parameters: Type.Object({}),
      async execute() {
        const list = sshPortForwardManager.listForwards(sshTarget)
        if (list.length === 0) {
          return buildTextResult(`[SSH ${hostLabel}] 当前没有活动的端口转发`, { host: hostLabel, forwards: [] })
        }
        const lines = list.map(
          (f) => `- ${f.id} [${f.status}] ${f.localHost}:${f.localPort} -> ${f.remoteHost}:${f.remotePort}${f.label ? ` (${f.label})` : ''}`,
        )
        return buildTextResult(`[SSH ${hostLabel}] 端口转发列表（${list.length}）：\n${lines.join('\n')}`, {
          host: hostLabel,
          forwards: list,
        })
      },
    }),

    sdk.defineTool({
      name: 'RemotePortForwardStop',
      label: `停止 SSH 端口转发 (${hostLabel})`,
      description: `按转发 ID 停止一条由 Proma 托管的 SSH 本地端口转发隧道。`,
      parameters: Type.Object({
        id: Type.String({ description: '端口转发 ID（可通过 RemotePortForwardList 获取）' }),
      }),
      async execute(_toolCallId, params) {
        const input = params as { id?: string }
        const id = typeof input.id === 'string' ? input.id.trim() : ''
        if (!id) throw new Error('id 不能为空')
        const stopped = sshPortForwardManager.stopForward(id)
        return buildTextResult(
          stopped ? `已停止端口转发 ${id}` : `未找到端口转发 ${id}`,
          { id, stopped },
        )
      },
    }),
  ]
}
