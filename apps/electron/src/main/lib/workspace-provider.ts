/**
 * 工作区提供层抽象（WorkspaceProvider）
 *
 * 将「本地文件夹 / Proma 托管项目」与「SSH 远端项目」收敛到统一接口，
 * 便于上层文件浏览、健康检查、命令执行与未来 V2 远端守护进程（proma-remote-agentd）平滑替换。
 */

import { exec } from 'node:child_process'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type {
  AgentWorkspace,
  LocalProjectRootStatus,
  SshExecResult,
  SshListDirResult,
  SshProjectTarget,
  SshRemoteEntry,
} from '@proma/shared'
import { getLocalProjectRootStatus } from './project-root-health'
import { formatSshDisplayLabel } from './ssh-config-parser'
import {
  checkSshProjectRootStatus,
} from './ssh-service'
import { sshSessionManager } from './ssh-session-manager'

const execAsync = promisify(exec)

/** 统一的工作区文件系统与命令执行提供层接口 */
export interface WorkspaceProvider {
  readonly kind: 'local' | 'ssh'
  /** 返回用于展示的项目根标识（本地绝对路径或 user@host:/path） */
  getRootDisplayPath(): string
  /** 检查项目根目录的实时可用性 */
  checkRootHealth(): Promise<LocalProjectRootStatus>
  /** 列举指定目录下的直接子项（文件夹优先） */
  listDirectory(dirPath?: string): Promise<SshListDirResult>
  /** 读取文本文件 */
  readFile(filePath: string, maxBytes?: number): Promise<string>
  /** 写入文本文件 */
  writeFile(filePath: string, content: string): Promise<void>
  /** 创建目录（递归） */
  createDirectory(dirPath: string): Promise<string>
  /** 在项目根目录或指定 cwd 中执行命令 */
  exec(command: string, options?: { cwd?: string; timeoutMs?: number }): Promise<SshExecResult>
}

/** 本地文件夹 / Proma 托管项目提供层 */
export class LocalWorkspaceProvider implements WorkspaceProvider {
  readonly kind = 'local' as const

  constructor(private readonly rootPath: string) {}

  getRootDisplayPath(): string {
    return this.rootPath
  }

  async checkRootHealth(): Promise<LocalProjectRootStatus> {
    return (await getLocalProjectRootStatus(this.rootPath)) ?? 'unavailable'
  }

  async listDirectory(dirPath?: string): Promise<SshListDirResult> {
    const targetDir = resolve(dirPath ?? this.rootPath)
    const dirents = await readdir(targetDir, { withFileTypes: true })
    const entries: SshRemoteEntry[] = dirents
      .map((dirent) => ({
        name: dirent.name,
        path: join(targetDir, dirent.name),
        isDirectory: dirent.isDirectory(),
      }))
      .sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
        return a.name.localeCompare(b.name)
      })

    const parent = dirname(targetDir)
    return {
      currentPath: targetDir,
      parentPath: parent === targetDir ? null : parent,
      entries,
    }
  }

  async readFile(filePath: string, maxBytes = 2 * 1024 * 1024): Promise<string> {
    const content = await readFile(filePath, 'utf-8')
    if (Buffer.byteLength(content, 'utf-8') > maxBytes) {
      throw new Error(`文件超过大小限制（${maxBytes} bytes）`)
    }
    return content
  }

  async writeFile(filePath: string, content: string): Promise<void> {
    await mkdir(dirname(filePath), { recursive: true })
    await writeFile(filePath, content, 'utf-8')
  }

  async createDirectory(dirPath: string): Promise<string> {
    const resolved = resolve(dirPath)
    await mkdir(resolved, { recursive: true })
    return resolved
  }

  async exec(command: string, options: { cwd?: string; timeoutMs?: number } = {}): Promise<SshExecResult> {
    try {
      const { stdout, stderr } = await execAsync(command, {
        cwd: options.cwd ?? this.rootPath,
        timeout: options.timeoutMs ?? 30_000,
      })
      return { exitCode: 0, stdout, stderr }
    } catch (error) {
      const err = error as { code?: number; stdout?: string; stderr?: string; message?: string }
      return {
        exitCode: typeof err.code === 'number' ? err.code : 1,
        stdout: err.stdout ?? '',
        stderr: err.stderr ?? err.message ?? '命令执行失败',
      }
    }
  }
}

/** SSH 远端项目提供层 */
export class SshWorkspaceProvider implements WorkspaceProvider {
  readonly kind = 'ssh' as const

  constructor(private readonly target: SshProjectTarget) {}

  getRootDisplayPath(): string {
    return formatSshDisplayLabel(this.target)
  }

  checkRootHealth(): Promise<LocalProjectRootStatus> {
    return checkSshProjectRootStatus(this.target)
  }

  listDirectory(dirPath?: string): Promise<SshListDirResult> {
    return sshSessionManager.listDirectory(this.target, dirPath ?? this.target.remotePath)
  }

  readFile(filePath: string, maxBytes?: number): Promise<string> {
    return sshSessionManager.readFileText(this.target, filePath, maxBytes)
  }

  writeFile(filePath: string, content: string): Promise<void> {
    return sshSessionManager.writeFileText(this.target, filePath, content)
  }

  createDirectory(dirPath: string): Promise<string> {
    return sshSessionManager.mkdir(this.target, dirPath)
  }

  exec(command: string, options?: { cwd?: string; timeoutMs?: number }): Promise<SshExecResult> {
    return sshSessionManager.exec(this.target, command, options)
  }
}

/** 根据工作区元数据创建对应的 WorkspaceProvider 实例。 */
export function createWorkspaceProvider(
  workspace: Pick<AgentWorkspace, 'projectRootPath' | 'sshTarget'>,
  managedFallbackRoot: string,
): WorkspaceProvider {
  if (workspace.sshTarget) {
    return new SshWorkspaceProvider(workspace.sshTarget)
  }
  return new LocalWorkspaceProvider(workspace.projectRootPath ?? managedFallbackRoot)
}
