/**
 * LocalWorkspaceBackend：本地文件系统与 Shell 的 WorkspaceBackend 实现。
 *
 * - 文件操作走 node:fs/promises；
 * - grep 优先调用 ripgrep（不可用时自动回退到纯 JS 安全扫描）；
 * - shell 支持 POSIX shell / Git Bash / WSL / flash-sh / PowerShell 注入，
 *   默认 300s 超时、流式 onData、AbortSignal 取消、大输出尾部安全截断并落盘。
 */
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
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
} from './backend.ts'

export type LocalShellKind = 'posix' | 'git-bash' | 'wsl' | 'flash-sh' | 'powershell'

export interface LocalShellConfig {
  kind: LocalShellKind
  executable?: string
  /** 追加到 executable 后的固定参数（不含 command 本身）。 */
  args?: string[]
}

/** 最小子进程接口，供真实 spawn 与测试注入共用。 */
export interface LocalChildProcessLike {
  stdout: { on(event: 'data', listener: (chunk: Buffer | string) => void): unknown } | null
  stderr: { on(event: 'data', listener: (chunk: Buffer | string) => void): unknown } | null
  on(event: 'error', listener: (error: Error) => void): unknown
  once(event: 'close', listener: (code: number | null) => void): unknown
  kill(signal?: NodeJS.Signals | number): boolean
}

export interface LocalSpawnOptions {
  cwd: string
  env: NodeJS.ProcessEnv
  stdio: ['ignore', 'pipe', 'pipe']
  windowsHide: boolean
}

export type LocalSpawn = (
  command: string,
  args: readonly string[],
  options: LocalSpawnOptions,
) => LocalChildProcessLike

export interface LocalSpawnSyncResult {
  status: number | null
  error?: Error
}

export type LocalSpawnSync = (
  command: string,
  args: readonly string[],
) => LocalSpawnSyncResult

export interface LocalWorkspaceBackendOptions {
  cwd?: string
  /** 配置 bash 类工具使用的 shell；默认 POSIX / Git Bash。 */
  shell?: LocalShellKind | LocalShellConfig
  /** 与 Proma AgentRuntimeEnv 对齐的 shell 种类快捷配置（shell 未提供时生效）。 */
  shellKind?: LocalShellKind
  /** 与 Proma AgentRuntimeEnv 对齐的 shell 可执行文件快捷配置。 */
  shellPath?: string
  /** powershell 工具使用的可执行文件；默认 win32 powershell.exe / 其它平台 pwsh。 */
  powershellPath?: string
  env?: Record<string, string | undefined>
  defaultTimeoutMs?: number
  maxOutputBytes?: number
  fullOutputDir?: string
  preferRipgrep?: boolean
  ripgrepPath?: string | null | false
  /** 测试注入用 spawn 实现。 */
  spawn?: LocalSpawn
  /** 测试注入用 spawnSync 实现（仅用于 rg 探测）。 */
  spawnSync?: LocalSpawnSync
}

export const DEFAULT_SHELL_TIMEOUT_MS = 300_000
export const DEFAULT_MAX_SHELL_OUTPUT_BYTES = 200_000

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 把 glob 模式转成匹配 POSIX 风格相对路径的正则；无 '/' 时按文件名匹配。 */
export function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, '/')
  const matchBasename = !normalized.includes('/')
  let regex = ''
  for (let i = 0; i < normalized.length; i++) {
    const char = normalized[i] ?? ''
    if (char === '*') {
      if (normalized[i + 1] === '*') {
        i += 1
        if (normalized[i + 1] === '/') {
          i += 1
          regex += '(?:.*/)?'
        } else {
          regex += '.*'
        }
      } else {
        regex += '[^/]*'
      }
    } else if (char === '?') {
      regex += '[^/]'
    } else {
      regex += escapeRegExp(char)
    }
  }
  if (matchBasename) {
    return new RegExp(`(?:^|/)${regex}$`)
  }
  return new RegExp(`^${regex}$`)
}

/** 尾部安全截断：保留末尾 maxBytes 字节并避免从 UTF-8 续字节中间切开。 */
export function truncateTailBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return ''
  }
  const buffer = Buffer.from(text, 'utf-8')
  if (buffer.length <= maxBytes) {
    return text
  }
  let start = buffer.length - maxBytes
  // 跳过 UTF-8 续字节（10xxxxxx），保证不会产生孤立替换字符
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) {
    start += 1
  }
  return buffer.subarray(start).toString('utf-8')
}

function throwIfAborted(signal?: AbortSignal): void {
  signal?.throwIfAborted()
}

function isExistingFile(candidate: string): boolean {
  try {
    return existsSync(candidate) && statSync(candidate).isFile()
  } catch {
    return false
  }
}

/** 判断可执行文件是否落在 Windows System32 下的 WSL bash 存根路径。 */
export function isWindowsSystem32Bash(executable: string): boolean {
  if (process.platform !== 'win32') {
    return false
  }
  const cleaned = executable.replace(/^["']|["']$/g, '').replace(/\//g, '\\')
  const lower = path.win32.normalize(cleaned).toLowerCase()
  return lower.endsWith('\\windows\\system32\\bash.exe')
    || lower.endsWith('\\windows\\system32\\bash')
    || /^(?:[a-z]:)?\\windows\\system32\\bash(?:\.exe)?$/i.test(cleaned)
}

/**
 * 探测可用的 bash 类 shell 可执行文件。
 *
 * Windows 上会有意跳过 `C:\Windows\System32\bash.exe`（WSL 存根，未安装发行版时直接失败或挂起）、
 * WindowsApps 别名，以及优先检查 Git Bash / flash-sh 等显式路径。
 */
export function findUsableBashExecutable(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const pathValue = env.PATH ?? env.Path ?? ''
  const pathDirs = pathValue.split(path.delimiter).filter((dir) => dir.length > 0)
  if (process.platform === 'win32') {
    const preferred: string[] = []
    for (const value of [env.GIT_BASH_PATH, env.FLASH_SH_PATH]) {
      if (typeof value === 'string' && value.length > 0) {
        preferred.push(value)
      }
    }
    const programFiles = env.ProgramFiles ?? env.PROGRAMFILES ?? 'C:\\Program Files'
    const programFilesX86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
    preferred.push(
      path.join(programFiles, 'Git', 'bin', 'bash.exe'),
      path.join(programFiles, 'Git', 'usr', 'bin', 'bash.exe'),
      path.join(programFilesX86, 'Git', 'bin', 'bash.exe'),
      ...(env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe')] : []),
    )
    for (const candidate of preferred) {
      if (isExistingFile(candidate) && !isWindowsSystem32Bash(candidate)) {
        return candidate
      }
    }
    for (const dir of pathDirs) {
      for (const name of ['bash.exe', 'bash', 'sh.exe']) {
        const candidate = path.join(dir, name)
        if (!isExistingFile(candidate)) {
          continue
        }
        const lower = candidate.toLowerCase()
        if (isWindowsSystem32Bash(candidate) || lower.includes('\\windowsapps\\')) {
          continue
        }
        return candidate
      }
    }
    return undefined
  }
  const pref = env.GIT_BASH_PATH
  if (pref && isExistingFile(pref)) {
    return pref
  }
  for (const candidate of ['/bin/bash', '/usr/bin/bash']) {
    if (isExistingFile(candidate)) {
      return candidate
    }
  }
  for (const dir of pathDirs) {
    const candidate = path.join(dir, 'bash')
    if (isExistingFile(candidate)) {
      return candidate
    }
  }
  return undefined
}

/** 解析 bash 类 shell 的显式可执行文件；Windows 上避免裸 bash 落到 System32 存根。 */
function resolveBashExecutable(kind: LocalShellKind, configured?: string): string {
  if (kind === 'flash-sh') {
    const candidate = configured ?? process.env.FLASH_SH_PATH ?? findUsableBashExecutable()
    if (candidate) {
      return candidate
    }
    return 'flash-sh'
  }
  if (kind === 'wsl') {
    return configured ?? 'wsl.exe'
  }
  if (process.platform !== 'win32') {
    if (configured) {
      return configured
    }
    if (kind === 'git-bash') {
      return 'bash'
    }
    return process.env.SHELL ?? '/bin/sh'
  }
  if (configured) {
    const lowerBase = path.win32.basename(configured.replace(/\//g, '\\')).toLowerCase()
    const hasSeparator = /[\\/]/.test(configured)
    if (!hasSeparator && (lowerBase === 'bash' || lowerBase === 'bash.exe')) {
      const resolved = findUsableBashExecutable()
      if (resolved) {
        return resolved
      }
      throw new Error('找不到可用的 bash 可执行文件（已忽略 Windows System32 下的 WSL 存根）')
    }
    if (isWindowsSystem32Bash(configured)) {
      throw new Error(`拒绝使用 Windows System32 下的 WSL bash 存根：${configured}`)
    }
    return configured
  }
  const auto = findUsableBashExecutable()
  if (auto) {
    return auto
  }
  throw new Error('未找到可用的 bash/Git Bash/flash-sh；请显式注入 shellPath 或配置 PowerShell')
}

export class LocalWorkspaceBackend implements WorkspaceBackend {
  readonly kind = 'local'
  readonly cwd: string
  private readonly shell: LocalShellConfig
  private readonly powershellPath: string
  private readonly env: Record<string, string | undefined>
  private readonly defaultTimeoutMs: number
  private readonly maxOutputBytes: number
  private readonly fullOutputDir: string
  private readonly spawnFn: LocalSpawn
  private readonly spawnSyncFn: LocalSpawnSync
  private ripgrepAvailable: boolean | undefined
  private readonly preferRipgrep: boolean
  private readonly ripgrepPathOption: string | null | undefined

  constructor(options: LocalWorkspaceBackendOptions = {}) {
    this.cwd = path.resolve(options.cwd ?? process.cwd())
    const shellOption = options.shell
      ?? (options.shellKind
        ? {
            kind: options.shellKind,
            ...(options.shellPath ? { executable: options.shellPath } : {}),
          }
        : undefined)
    this.shell = normalizeShellConfig(shellOption)
    this.powershellPath = options.powershellPath
      ?? (process.platform === 'win32' ? 'powershell.exe' : 'pwsh')
    this.env = options.env ?? {}
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_SHELL_OUTPUT_BYTES
    this.fullOutputDir = options.fullOutputDir ?? path.join(tmpdir(), 'proma-agent-kernel-output')
    this.spawnFn = options.spawn ?? ((command, args, options) =>
      spawn(command, [...args], options) as unknown as LocalChildProcessLike)
    this.spawnSyncFn = options.spawnSync ?? ((command, args) => {
      const result = spawnSync(command, [...args], { stdio: 'ignore', windowsHide: true })
      return { status: result.status, ...(result.error ? { error: result.error } : {}) }
    })
    this.preferRipgrep = options.preferRipgrep ?? true
    this.ripgrepPathOption = options.ripgrepPath === false ? null : options.ripgrepPath
  }

  resolvePath(inputPath: string, cwd?: string): string {
    const base = cwd ? path.resolve(this.cwd, cwd) : this.cwd
    return path.normalize(path.resolve(base, inputPath))
  }

  async readFile(filePath: string, options?: BackendReadOptions): Promise<Buffer> {
    throwIfAborted(options?.signal)
    const buffer = await fs.readFile(this.resolvePath(filePath))
    throwIfAborted(options?.signal)
    return buffer
  }

  async writeFile(
    filePath: string,
    data: string | Uint8Array,
    options?: BackendWriteOptions,
  ): Promise<void> {
    throwIfAborted(options?.signal)
    await fs.writeFile(this.resolvePath(filePath), data)
    throwIfAborted(options?.signal)
  }

  async stat(targetPath: string, options?: BackendReadOptions): Promise<BackendStat> {
    throwIfAborted(options?.signal)
    const stats = await fs.stat(this.resolvePath(targetPath))
    throwIfAborted(options?.signal)
    return {
      isFile: stats.isFile(),
      isDirectory: stats.isDirectory(),
      size: stats.size,
      mtimeMs: stats.mtimeMs,
    }
  }

  async mkdir(dirPath: string, options?: BackendMkdirOptions): Promise<void> {
    throwIfAborted(options?.signal)
    await fs.mkdir(this.resolvePath(dirPath), { recursive: options?.recursive ?? true })
    throwIfAborted(options?.signal)
  }

  async readdir(dirPath: string, options?: BackendReaddirOptions): Promise<BackendDirEntry[]> {
    throwIfAborted(options?.signal)
    const resolved = this.resolvePath(dirPath)
    const entries = await fs.readdir(resolved, { withFileTypes: true })
    const result: BackendDirEntry[] = []
    for (const entry of entries) {
      throwIfAborted(options?.signal)
      const full = path.join(resolved, entry.name)
      let isFile = entry.isFile()
      let isDirectory = entry.isDirectory()
      let size: number | undefined
      if (!isFile && !isDirectory) {
        try {
          const stats = await fs.stat(full)
          isFile = stats.isFile()
          isDirectory = stats.isDirectory()
          size = stats.size
        } catch {
          // 悬空符号链接等无法 stat 的条目按非文件展示
        }
      } else if (isFile) {
        try {
          size = (await fs.stat(full)).size
        } catch {
          size = undefined
        }
      }
      result.push({ name: entry.name, isFile, isDirectory, ...(size !== undefined ? { size } : {}) })
    }
    result.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    return result
  }

  async grep(request: BackendGrepRequest): Promise<BackendGrepResult> {
    throwIfAborted(request.signal)
    if (this.canUseRipgrep()) {
      try {
        return await this.grepWithRipgrep(request)
      } catch {
        // rg 启动/执行异常时安全回退到 JS 扫描
        throwIfAborted(request.signal)
      }
    }
    return await this.grepFallback(request)
  }

  async find(request: BackendFindRequest): Promise<BackendFindResult> {
    throwIfAborted(request.signal)
    const root = this.resolvePath(request.path ?? '.')
    const limit = request.limit ?? 1000
    const requireDir = await this.stat(root, { signal: request.signal }).catch(() => undefined)
    const files: string[] = []
    const matcher = globToRegExp(request.pattern)
    const walk = async (dir: string): Promise<boolean> => {
      throwIfAborted(request.signal)
      const entries = await this.readdir(dir, { signal: request.signal })
      for (const entry of entries) {
        if (files.length > limit) {
          return false
        }
        const full = path.join(dir, entry.name)
        if (entry.isDirectory) {
          if (entry.name === '.git' || entry.name === 'node_modules') {
            continue
          }
          const keepGoing = await walk(full)
          if (!keepGoing) {
            return false
          }
        } else if (entry.isFile) {
          const rel = path.relative(root, full).split(path.sep).join('/')
          if (matcher.test(rel)) {
            files.push(full)
          }
        }
      }
      return true
    }
    if (requireDir?.isFile) {
      const base = path.basename(root)
      if (matcher.test(base)) {
        files.push(root)
      }
    } else if (requireDir) {
      await walk(root)
    }
    const truncated = files.length > limit
    const paths = files.slice(0, limit).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    return { paths, truncated }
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

    const { executable, args } = this.resolveShellInvocation(request.flavor, request.command)
    const cwd = request.cwd ? this.resolvePath(request.cwd) : this.cwd
    const timeoutMs = request.timeoutMs ?? this.defaultTimeoutMs
    const env: NodeJS.ProcessEnv = { ...process.env, ...this.env }
    const spawnOptions: LocalSpawnOptions = {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }
    const child = this.spawnFn(executable, args, spawnOptions)

    let stdout = ''
    let stderr = ''
    let combined = ''
    let timedOut = false
    let aborted = false
    let settled = false
    let exitCode: number | null = null
    let timeoutTimer: NodeJS.Timeout | undefined
    let forceSettleTimer: NodeJS.Timeout | undefined
    let killTimer: NodeJS.Timeout | undefined

    const append = (chunk: Buffer | string, target: 'stdout' | 'stderr'): void => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf-8')
      combined += text
      if (target === 'stdout') {
        stdout += text
      } else {
        stderr += text
      }
      try {
        request.onData?.(text)
      } catch {
        // onData 属于观测回调，失败不影响 shell 主流程
      }
    }

    child.stdout?.on('data', (chunk: Buffer | string) => append(chunk, 'stdout'))
    child.stderr?.on('data', (chunk: Buffer | string) => append(chunk, 'stderr'))

    const killChild = (): void => {
      try {
        child.kill('SIGTERM')
      } catch {
        // 忽略已退出进程的 kill 异常
      }
      killTimer ??= setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // 忽略
        }
      }, 300)
    }

    return await new Promise<ShellExecResult>((resolve) => {
      const cleanup = (): void => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer)
        }
        if (forceSettleTimer) {
          clearTimeout(forceSettleTimer)
        }
        if (killTimer) {
          clearTimeout(killTimer)
        }
        request.signal?.removeEventListener('abort', onAbort)
      }

      const settle = async (): Promise<void> => {
        if (settled) {
          return
        }
        settled = true
        cleanup()
        const rawExitCode = exitCode ?? (timedOut ? 124 : aborted ? 130 : 1)
        let out = stdout
        let err = stderr
        let truncated = false
        let fullOutputPath: string | undefined
        const totalBytes = Buffer.byteLength(stdout, 'utf-8') + Buffer.byteLength(stderr, 'utf-8')
        if (totalBytes > this.maxOutputBytes) {
          truncated = true
          try {
            await fs.mkdir(this.fullOutputDir, { recursive: true })
            const dumpPath = path.join(
              this.fullOutputDir,
              `shell-output-${Date.now()}-${randomUUID().slice(0, 8)}.log`,
            )
            await fs.writeFile(dumpPath, combined, 'utf-8')
            fullOutputPath = dumpPath
          } catch {
            fullOutputPath = undefined
          }
          out = truncateTailBytes(stdout, this.maxOutputBytes)
          err = truncateTailBytes(stderr, this.maxOutputBytes)
        }
        resolve({
          exitCode: timedOut && rawExitCode === 0 ? 124 : rawExitCode,
          stdout: out,
          stderr: err,
          timedOut,
          aborted,
          truncated,
          ...(fullOutputPath ? { fullOutputPath } : {}),
          durationMs: Date.now() - startedAt,
        })
      }

      const onAbort = (): void => {
        aborted = true
        killChild()
        forceSettleTimer ??= setTimeout(() => {
          void settle()
        }, 600)
      }

      request.signal?.addEventListener('abort', onAbort, { once: true })
      if (request.signal?.aborted) {
        onAbort()
      }

      if (timeoutMs > 0) {
        timeoutTimer = setTimeout(() => {
          timedOut = true
          killChild()
          forceSettleTimer ??= setTimeout(() => {
            void settle()
          }, 600)
        }, timeoutMs)
      }

      child.on('error', (error: Error) => {
        if (!stderr) {
          stderr = `无法执行 shell（${executable}）：${error.message}`
          combined += stderr
        }
        if (exitCode === null) {
          exitCode = 127
        }
        void settle()
      })

      child.once('close', (code: number | null) => {
        exitCode = code
        void settle()
      })
    })
  }

  private resolveShellInvocation(
    flavor: ShellExecRequest['flavor'],
    command: string,
  ): { executable: string; args: string[] } {
    if (flavor === 'powershell') {
      return {
        executable: this.powershellPath,
        args: ['-NoProfile', '-Command', command],
      }
    }
    const shell = this.shell.kind === 'powershell'
      ? normalizeShellConfig(process.platform === 'win32' ? 'git-bash' : 'posix')
      : this.shell
    const baseArgs = shell.args ?? (shell.kind === 'wsl'
      ? ['-e', 'bash', '-lc']
      : shell.kind === 'powershell'
        ? ['-NoProfile', '-Command']
        : ['-c'])
    const executable = shell.kind === 'powershell'
      ? (shell.executable ?? (process.platform === 'win32' ? 'powershell.exe' : 'pwsh'))
      : resolveBashExecutable(shell.kind, shell.executable)
    return { executable, args: [...baseArgs, command] }
  }

  private canUseRipgrep(): boolean {
    if (!this.preferRipgrep) {
      return false
    }
    if (this.ripgrepPathOption === null) {
      return false
    }
    if (this.ripgrepAvailable !== undefined) {
      return this.ripgrepAvailable
    }
    const executable = typeof this.ripgrepPathOption === 'string' ? this.ripgrepPathOption : 'rg'
    try {
      const result = this.spawnSyncFn(executable, ['--version'])
      this.ripgrepAvailable = !result.error && result.status === 0
    } catch {
      this.ripgrepAvailable = false
    }
    return this.ripgrepAvailable
  }

  private async grepWithRipgrep(request: BackendGrepRequest): Promise<BackendGrepResult> {
    const rgPath = typeof this.ripgrepPathOption === 'string' ? this.ripgrepPathOption : 'rg'
    const target = this.resolvePath(request.path ?? '.')
    const args = ['--json', '--color', 'never']
    if (request.ignoreCase) {
      args.push('--ignore-case')
    }
    if (request.literal) {
      args.push('--fixed-strings')
    }
    if (request.glob) {
      args.push('--glob', request.glob)
    }
    args.push('--', request.pattern, target)

    const limit = request.limit ?? 200
    const matches: BackendGrepMatch[] = []
    let truncated = false
    const stdout = await new Promise<string>((resolve, reject) => {
      if (request.signal?.aborted) {
        reject(new Error('已中止'))
        return
      }
      const spawnOptions: LocalSpawnOptions = {
        cwd: this.cwd,
        env: { ...process.env, ...this.env },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      }
      const child = this.spawnFn(rgPath, args, spawnOptions)
      let out = ''
      let err = ''
      const onAbort = (): void => {
        try {
          child.kill('SIGTERM')
        } catch {
          // 忽略
        }
        reject(new Error('已中止'))
      }
      request.signal?.addEventListener('abort', onAbort, { once: true })
      child.stdout?.on('data', (chunk: Buffer | string) => {
        out += typeof chunk === 'string' ? chunk : chunk.toString('utf-8')
      })
      child.stderr?.on('data', (chunk: Buffer | string) => {
        err += typeof chunk === 'string' ? chunk : chunk.toString('utf-8')
      })
      child.on('error', (error: Error) => {
        request.signal?.removeEventListener('abort', onAbort)
        reject(error)
      })
      child.once('close', (code: number | null) => {
        request.signal?.removeEventListener('abort', onAbort)
        if (code === 0 || code === 1) {
          resolve(out)
        } else {
          reject(new Error(err || `rg 退出码 ${String(code)}`))
        }
      })
    })

    for (const line of stdout.split(/\r?\n/)) {
      if (!line.trim()) {
        continue
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        continue
      }
      if (!isRgMatchEvent(parsed)) {
        continue
      }
      if (matches.length >= limit) {
        truncated = true
        break
      }
      matches.push({
        path: parsed.data.path.text,
        line: parsed.data.line_number,
        text: parsed.data.lines.text.replace(/\r?\n$/, ''),
      })
    }
    return { matches, truncated, engine: 'rg' }
  }

  private async grepFallback(request: BackendGrepRequest): Promise<BackendGrepResult> {
    const target = this.resolvePath(request.path ?? '.')
    const stat = await this.stat(target, { signal: request.signal })
    const regex = new RegExp(
      request.literal ? escapeRegExp(request.pattern) : request.pattern,
      request.ignoreCase ? 'i' : '',
    )
    const globMatcher = request.glob ? globToRegExp(request.glob) : undefined
    const limit = request.limit ?? 200
    const matches: BackendGrepMatch[] = []
    let truncated = false

    const scanFile = async (filePath: string): Promise<boolean> => {
      throwIfAborted(request.signal)
      const buffer = await this.readFile(filePath, { signal: request.signal }).catch(() => undefined)
      if (!buffer || buffer.includes(0)) {
        return true
      }
      const lines = buffer.toString('utf-8').split(/\r?\n/)
      for (let index = 0; index < lines.length; index++) {
        const line = lines[index] ?? ''
        if (regex.test(line)) {
          if (matches.length >= limit) {
            truncated = true
            return false
          }
          matches.push({ path: filePath, line: index + 1, text: line })
        }
      }
      return true
    }

    if (stat.isFile) {
      const rel = path.basename(target)
      if (!globMatcher || globMatcher.test(rel)) {
        await scanFile(target)
      }
    } else {
      const walk = async (dir: string): Promise<boolean> => {
        throwIfAborted(request.signal)
        const entries = await this.readdir(dir, { signal: request.signal })
        for (const entry of entries) {
          if (entry.isDirectory) {
            if (entry.name === '.git' || entry.name === 'node_modules') {
              continue
            }
            const keepGoing = await walk(path.join(dir, entry.name))
            if (!keepGoing) {
              return false
            }
          } else if (entry.isFile) {
            const full = path.join(dir, entry.name)
            const rel = path.relative(target, full).split(path.sep).join('/')
            if (globMatcher && !globMatcher.test(rel)) {
              continue
            }
            const keepGoing = await scanFile(full)
            if (!keepGoing) {
              return false
            }
          }
        }
        return true
      }
      await walk(target)
    }

    matches.sort((a, b) => (a.path === b.path ? a.line - b.line : a.path < b.path ? -1 : 1))
    return { matches, truncated, engine: 'fallback' }
  }
}

function normalizeShellConfig(shell?: LocalShellKind | LocalShellConfig): LocalShellConfig {
  if (!shell) {
    return { kind: process.platform === 'win32' ? 'git-bash' : 'posix' }
  }
  return typeof shell === 'string' ? { kind: shell } : { ...shell }
}

interface RgMatchEvent {
  type: 'match'
  data: {
    path: { text: string }
    lines: { text: string }
    line_number: number
  }
}

function isRgMatchEvent(value: unknown): value is RgMatchEvent {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const record = value as Record<string, unknown>
  if (record.type !== 'match') {
    return false
  }
  const data = record.data
  if (typeof data !== 'object' || data === null) {
    return false
  }
  const dataRecord = data as Record<string, unknown>
  const pathValue = dataRecord.path as Record<string, unknown> | undefined
  const linesValue = dataRecord.lines as Record<string, unknown> | undefined
  return (
    typeof pathValue?.text === 'string'
    && typeof linesValue?.text === 'string'
    && typeof dataRecord.line_number === 'number'
  )
}
