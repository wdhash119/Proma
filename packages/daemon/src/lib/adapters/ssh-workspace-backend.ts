/**
 * SshWorkspaceBackend：把 @proma/agent-kernel 的 WorkspaceBackend 直接接到 SshSessionManager。
 *
 * 直接以 target.remotePath 为 POSIX 根路径解析相对/绝对/`~` 路径，不再先在本地
 * path.resolve 再剥盘符反解；所有文件/搜索/命令操作都通过统一的会话池执行。
 */
import { posix } from 'node:path'
import type {
  BackendDirEntry,
  BackendFindRequest,
  BackendFindResult,
  BackendGrepMatch,
  BackendGrepRequest,
  BackendGrepResult,
  BackendMkdirOptions,
  BackendReaddirOptions,
  BackendReadOptions,
  BackendStat,
  BackendWriteOptions,
  ShellExecRequest,
  ShellExecResult,
  WorkspaceBackend,
} from '@proma/agent-kernel'
import type { SshProjectTarget } from '@proma/shared'
import type { SshSessionManager } from '../ssh-session-manager'
import { sshSessionManager } from '../ssh-session-manager'

export type SshBackendManager = Pick<
  SshSessionManager,
  'stat' | 'readFileBuffer' | 'writeFileText' | 'mkdir' | 'listDirectory' | 'grep' | 'find' | 'execStream'
>

export interface SshWorkspaceBackendOptions {
  target: SshProjectTarget
  /** 测试注入；默认使用进程内 sshSessionManager 单例。 */
  manager?: SshBackendManager
  /** 默认 shell 超时（与本地后端一致 300s）。 */
  defaultTimeoutMs?: number
}

export const DEFAULT_SSH_SHELL_TIMEOUT_MS = 300_000

function throwIfAborted(signal?: AbortSignal): void {
  signal?.throwIfAborted()
}

function createNotFoundError(remotePath: string): Error {
  const error = new Error(`远端路径不存在：${remotePath}`) as Error & { code?: string }
  error.code = 'ENOENT'
  return error
}

/** 以 POSIX 语义规范化远端路径（保留 `~` 前缀，支持 `.`/`..`）。 */
export function resolveRemotePosixPath(root: string, inputPath: string, cwd?: string): string {
  const rootNormalized = root.trim() || '~'
  if (!inputPath || inputPath === '.') {
    if (!cwd) return posix.normalize(rootNormalized)
    return resolveRemotePosixPath(rootNormalized, cwd)
  }
  if (inputPath === '~' || inputPath.startsWith('~/')) {
    return posix.normalize(inputPath)
  }
  if (inputPath.startsWith('/')) {
    return posix.normalize(inputPath)
  }
  let base: string
  if (cwd) {
    base = resolveRemotePosixPath(rootNormalized, cwd)
  } else {
    base = rootNormalized
  }
  return posix.normalize(posix.join(base, inputPath))
}

export class SshWorkspaceBackend implements WorkspaceBackend {
  readonly kind = 'ssh'
  readonly cwd: string
  private readonly target: SshProjectTarget
  private readonly manager: SshBackendManager
  private readonly defaultTimeoutMs: number

  constructor(options: SshWorkspaceBackendOptions) {
    this.target = options.target
    this.cwd = posix.normalize(options.target.remotePath.trim() || '~')
    this.manager = options.manager ?? sshSessionManager
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_SSH_SHELL_TIMEOUT_MS
  }

  resolvePath(inputPath: string, cwd?: string): string {
    return resolveRemotePosixPath(this.cwd, inputPath, cwd)
  }

  async readFile(filePath: string, options?: BackendReadOptions): Promise<Buffer> {
    throwIfAborted(options?.signal)
    const resolved = this.resolvePath(filePath)
    const stat = await this.stat(resolved, options)
    if (!stat.isFile) {
      throw new Error(`远端路径不是普通文件：${resolved}`)
    }
    const buffer = await this.manager.readFileBuffer(this.target, resolved)
    throwIfAborted(options?.signal)
    return buffer
  }

  async writeFile(
    filePath: string,
    data: string | Uint8Array,
    options?: BackendWriteOptions,
  ): Promise<void> {
    throwIfAborted(options?.signal)
    const resolved = this.resolvePath(filePath)
    const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf-8')
    await this.manager.writeFileText(this.target, resolved, text)
    throwIfAborted(options?.signal)
  }

  async stat(targetPath: string, options?: BackendReadOptions): Promise<BackendStat> {
    throwIfAborted(options?.signal)
    const resolved = this.resolvePath(targetPath)
    const result = await this.manager.stat(this.target, resolved)
    throwIfAborted(options?.signal)
    if (!result.exists) {
      throw createNotFoundError(resolved)
    }
    return {
      isFile: result.is_file,
      isDirectory: result.is_dir,
      size: result.size,
      ...(typeof result.mtime_ms === 'number' ? { mtimeMs: result.mtime_ms } : {}),
    }
  }

  async mkdir(dirPath: string, options?: BackendMkdirOptions): Promise<void> {
    throwIfAborted(options?.signal)
    const resolved = this.resolvePath(dirPath)
    await this.manager.mkdir(this.target, resolved)
    throwIfAborted(options?.signal)
  }

  async readdir(dirPath: string, options?: BackendReaddirOptions): Promise<BackendDirEntry[]> {
    throwIfAborted(options?.signal)
    const resolved = this.resolvePath(dirPath)
    const result = await this.manager.listDirectory(this.target, resolved)
    throwIfAborted(options?.signal)
    return result.entries
      .filter((entry) => entry.name !== '.' && entry.name !== '..')
      .map((entry): BackendDirEntry => ({
        name: entry.name,
        isDirectory: entry.isDirectory,
        isFile: !entry.isDirectory,
      }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  }

  async grep(request: BackendGrepRequest): Promise<BackendGrepResult> {
    throwIfAborted(request.signal)
    const root = this.resolvePath(request.path ?? '.')
    const limit = request.limit ?? 200
    const result = await this.manager.grep(
      this.target,
      {
        root,
        pattern: request.pattern,
        regex: request.literal !== true,
        ...(request.ignoreCase !== undefined ? { ignoreCase: request.ignoreCase } : {}),
        ...(request.glob !== undefined ? { glob: request.glob } : {}),
        maxMatches: limit,
      },
      request.signal,
    )
    throwIfAborted(request.signal)
    const matches: BackendGrepMatch[] = result.matches.map((match) => ({
      path: match.path,
      line: match.line,
      text: match.text,
    }))
    return {
      matches,
      truncated: result.truncated || matches.length >= limit,
      engine: 'fallback',
    }
  }

  async find(request: BackendFindRequest): Promise<BackendFindResult> {
    throwIfAborted(request.signal)
    const root = this.resolvePath(request.path ?? '.')
    const limit = request.limit ?? 1000
    const result = await this.manager.find(
      this.target,
      {
        root,
        pattern: request.pattern,
        maxResults: limit,
      },
      request.signal,
    )
    throwIfAborted(request.signal)
    return {
      paths: result.entries.map((entry) => entry.path),
      truncated: result.truncated || result.entries.length >= limit,
    }
  }

  async execShell(request: ShellExecRequest): Promise<ShellExecResult> {
    const startedAt = Date.now()
    if (request.signal?.aborted) {
      return {
        exitCode: 130,
        stdout: '',
        stderr: '',
        timedOut: false,
        aborted: true,
        truncated: false,
        durationMs: 0,
      }
    }
    if (request.flavor === 'powershell') {
      throw new Error('SSH 远端 Shell 为 POSIX，不支持 PowerShell 命令执行')
    }
    const cwd = this.resolvePath(request.cwd ?? '.')
    const timeoutMs = request.timeoutMs ?? this.defaultTimeoutMs
    let streamed = ''
    const result = await this.manager.execStream(this.target, request.command, {
      cwd,
      timeoutMs,
      ...(request.signal ? { signal: request.signal } : {}),
      onData: (chunk: Buffer) => {
        const text = chunk.toString('utf-8')
        streamed += text
        try {
          request.onData?.(text)
        } catch {
          // 观测回调异常不影响远端执行
        }
      },
    })
    const stdout = result.stdout ?? streamed
    const stderr = result.stderr ?? ''
    const aborted = result.cancelled === true || request.signal?.aborted === true
    const exitCode = result.exitCode ?? (result.timedOut ? 124 : aborted ? 130 : 1)
    return {
      exitCode,
      stdout,
      stderr,
      timedOut: result.timedOut === true,
      aborted,
      truncated: false,
      durationMs: Date.now() - startedAt,
    }
  }
}

export function createSshWorkspaceBackend(options: SshWorkspaceBackendOptions): SshWorkspaceBackend {
  return new SshWorkspaceBackend(options)
}

export function appendSshWorkspaceInstruction(
  systemPrompt: string,
  target: SshProjectTarget | undefined,
): string {
  if (!target) return systemPrompt
  const hostLabel = target.hostAlias?.trim() || (target.username ? `${target.username}@${target.host}` : target.host)
  return `${systemPrompt}

<ssh_remote_workspace>
当前工作区已直接连接到 SSH 远端主机 \`${hostLabel}\`，项目根目录为 \`${target.remotePath}\`。
- 你的标准开发工具（\`read\`、\`write\`、\`edit\`、\`bash\`、\`grep\`、\`find\`、\`ls\`）均已透明路由到该远端主机并默认以 \`${target.remotePath}\` 为工作目录。
- 请直接使用相对路径或远端 POSIX 绝对路径（例如 \`src/main.ts\` 或 \`${target.remotePath}/...\`），无需在命令中手动嵌套 \`ssh\`。
- 需要启动长驻远端服务、训练或构建任务（需在断线后保持运行）时，请使用 \`RemoteBgStart\` / \`RemoteBgList\` / \`RemoteBgStatus\` / \`RemoteBgLogs\` / \`RemoteBgStop\`。
- 需要向用户展示交互式远端终端输出时，\`TerminalOpen\` / \`TerminalExecute\` 会直接打开连接到该 SSH 远端主机的可见终端。
</ssh_remote_workspace>`
}
