/**
 * SSH 持久化会话池与自动引导器（SshSessionManager）
 *
 * 为每个 SSH 连接目标维护一条常驻 `flash-sh --serve`（FSH2 多路复用通道）：
 * - 首次连接尝试直接启动远端 `~/.proma/bin/flash-sh --serve` 或 PATH 中的 `flash-sh --serve`；
 * - 若远端尚未安装且本地 resources 内有对应架构的 Linux musl 静态二进制，自动免密上传并启动；
 * - 若远端不可用（如非 Linux 主机、无本地静态包、权限受限），静默降级到传统 OpenSSH CLI（ssh-service.ts），
 *   并在短 TTL 后自动重新探测，保证上层统一工具始终可用。
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { createReadStream, existsSync } from 'node:fs'
import { join } from 'node:path'
import type { SshExecResult, SshListDirResult, SshRemoteEntry } from '@proma/shared'
import {
  buildSshBaseArgs,
  quotePosixShellArg,
  quoteRemotePathForShell,
  type SshConnectionTarget,
} from './ssh-config-parser'
import {
  Fsh2Client,
  type Fsh2FsStatResult,
  type Fsh2SearchFindResult,
  type Fsh2SearchGrepResult,
} from './ssh-fsh2-client'
import {
  createRemoteDirectory,
  execRemoteCommand,
  listRemoteDirectory,
  readRemoteFile,
  runSshCommand,
  writeRemoteFile,
} from './ssh-service'

const KEEPALIVE_INTERVAL_MS = 25_000
const IDLE_EVICT_MS = 10 * 60 * 1000
const FALLBACK_RETRY_TTL_MS = 60_000
const REMOTE_BIN_PATH = '$HOME/.proma/bin/flash-sh'

interface SessionEntry {
  key: string
  child: ChildProcess
  client: Fsh2Client
  lastUsedAt: number
  keepaliveTimer: ReturnType<typeof setInterval>
}

export function buildSshSessionKey(target: SshConnectionTarget): string {
  const host = target.hostAlias?.trim() || target.host.trim()
  return [
    host,
    target.port ?? '',
    target.username ?? '',
    target.identityFile ?? '',
    target.proxyJump ?? '',
  ].join('|')
}

/** 查找本地随包分发的 Linux musl 静态 flash-sh 二进制路径（若存在）。 */
function resolveBundledLinuxFlashSh(arch: 'x64' | 'arm64'): string | null {
  const filename = arch === 'arm64' ? 'flash-sh-linux-arm64' : 'flash-sh-linux-x64'
  const candidates = [
    process.resourcesPath ? join(process.resourcesPath, 'flash-sh', filename) : null,
    join(process.cwd(), 'resources', 'flash-sh', filename),
    join(process.cwd(), 'apps', 'electron', 'resources', 'flash-sh', filename),
    join(process.cwd(), '..', 'components', 'fl-bash', 'dist', filename),
  ].filter((p): p is string => Boolean(p))

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

function mapUnameToLinuxArch(unameOutput: string): 'x64' | 'arm64' | null {
  const lower = unameOutput.trim().toLowerCase()
  if (!lower.startsWith('linux')) return null
  if (lower.includes('x86_64') || lower.includes('amd64')) return 'x64'
  if (lower.includes('aarch64') || lower.includes('arm64')) return 'arm64'
  return null
}

/** 通过 stdin 管道将本地静态二进制原子上传到远端 ~/.proma/bin/flash-sh。 */
async function uploadFlashShBinary(
  target: SshConnectionTarget,
  localBinaryPath: string,
): Promise<boolean> {
  const args = [
    ...buildSshBaseArgs(target, { connectTimeoutSec: 10, batchMode: true }),
    '-T',
    `mkdir -p "$HOME/.proma/bin" && cat > "${REMOTE_BIN_PATH}.tmp" && chmod +x "${REMOTE_BIN_PATH}.tmp" && mv "${REMOTE_BIN_PATH}.tmp" "${REMOTE_BIN_PATH}"`,
  ]
  return new Promise<boolean>((resolve) => {
    const child = spawn('ssh', args, {
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
    })
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      resolve(false)
    }, 30_000)

    child.on('error', () => {
      clearTimeout(timer)
      resolve(false)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve(code === 0)
    })

    const rs = createReadStream(localBinaryPath)
    rs.on('error', () => {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      clearTimeout(timer)
      resolve(false)
    })
    rs.pipe(child.stdin)
  })
}

export class SshSessionManager {
  private readonly sessions = new Map<string, SessionEntry>()
  private readonly inflight = new Map<string, Promise<Fsh2Client | null>>()
  private readonly unavailableUntil = new Map<string, number>()

  /** 获取或建立到目标主机的 FSH2 常驻会话；若远端不支持 --serve 返回 null（上层降级）。 */
  async getFsh2Client(target: SshConnectionTarget): Promise<Fsh2Client | null> {
    const key = buildSshSessionKey(target)
    const existing = this.sessions.get(key)
    if (existing && existing.client.isAlive) {
      existing.lastUsedAt = Date.now()
      return existing.client
    }

    const blockedUntil = this.unavailableUntil.get(key)
    if (blockedUntil && Date.now() < blockedUntil) {
      return null
    }

    const pending = this.inflight.get(key)
    if (pending) return pending

    const promise = this.bootstrapFsh2(key, target).finally(() => {
      this.inflight.delete(key)
    })
    this.inflight.set(key, promise)
    return promise
  }

  private async spawnServeSession(
    key: string,
    target: SshConnectionTarget,
  ): Promise<Fsh2Client | null> {
    const remoteCmd = `if [ -x "${REMOTE_BIN_PATH}" ]; then exec "${REMOTE_BIN_PATH}" --serve; elif command -v flash-sh >/dev/null 2>&1; then exec flash-sh --serve; else exit 127; fi`
    const args = [
      ...buildSshBaseArgs(target, { connectTimeoutSec: 10, batchMode: true }),
      '-T',
      remoteCmd,
    ]

    const child = spawn('ssh', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    if (!child.stdin || !child.stdout) {
      try {
        child.kill()
      } catch {
        // ignore
      }
      return null
    }

    const client = new Fsh2Client(child.stdin, child.stdout, {
      helloTimeoutMs: 8_000,
      onClose: () => {
        this.evict(key, client)
      },
    })

    child.on('error', () => {
      client.close()
    })
    child.on('close', () => {
      client.close()
    })

    try {
      await client.ready()
    } catch {
      client.close()
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      return null
    }

    const keepaliveTimer = setInterval(() => {
      const entry = this.sessions.get(key)
      if (!entry || entry.client !== client) {
        clearInterval(keepaliveTimer)
        return
      }
      if (Date.now() - entry.lastUsedAt > IDLE_EVICT_MS) {
        this.evict(key, client)
        return
      }
      client.ping().catch(() => {
        this.evict(key, client)
      })
    }, KEEPALIVE_INTERVAL_MS)
    keepaliveTimer.unref?.()

    this.sessions.set(key, {
      key,
      child,
      client,
      lastUsedAt: Date.now(),
      keepaliveTimer,
    })
    return client
  }

  private async bootstrapFsh2(
    key: string,
    target: SshConnectionTarget,
  ): Promise<Fsh2Client | null> {
    // 1. 直接尝试启动远端已存在的 flash-sh --serve
    const direct = await this.spawnServeSession(key, target)
    if (direct) return direct

    // 2. 探测远端 OS/Arch，若本地有对应静态 musl 包则自动部署
    try {
      const probe = await runSshCommand(target, 'uname -s -m', { timeoutMs: 8_000 })
      const arch = probe.exitCode === 0 ? mapUnameToLinuxArch(probe.stdout) : null
      const localBin = arch ? resolveBundledLinuxFlashSh(arch) : null
      if (localBin) {
        const uploaded = await uploadFlashShBinary(target, localBin)
        if (uploaded) {
          const booted = await this.spawnServeSession(key, target)
          if (booted) return booted
        }
      }
    } catch {
      // 自动部署失败不阻断，走下方降级逻辑
    }

    this.unavailableUntil.set(key, Date.now() + FALLBACK_RETRY_TTL_MS)
    return null
  }

  private evict(key: string, client?: Fsh2Client): void {
    const entry = this.sessions.get(key)
    if (!entry) return
    if (client && entry.client !== client) return
    clearInterval(entry.keepaliveTimer)
    this.sessions.delete(key)
    entry.client.close()
    try {
      entry.child.kill('SIGTERM')
    } catch {
      // ignore
    }
  }

  /** 主动关闭指定目标或全部常驻 SSH 会话。 */
  closeSession(target: SshConnectionTarget): void {
    const key = buildSshSessionKey(target)
    this.unavailableUntil.delete(key)
    this.evict(key)
  }

  closeAll(): void {
    for (const key of Array.from(this.sessions.keys())) {
      this.evict(key)
    }
    this.unavailableUntil.clear()
  }

  // =========================================================================
  // 统一高阶操作：优先走 FSH2 常驻通道，不可用时无缝降级到 OpenSSH CLI
  // =========================================================================

  async execStream(
    target: SshConnectionTarget,
    command: string,
    options?: {
      cwd?: string
      timeoutMs?: number
      env?: Record<string, string>
      signal?: AbortSignal
      onData?: (chunk: Buffer) => void
    },
  ): Promise<{ exitCode: number | null; timedOut: boolean; cancelled: boolean; stdout?: string; stderr?: string }> {
    const client = await this.getFsh2Client(target)
    if (client) {
      const res = await client.exec(
        {
          cmd: command,
          ...(options?.cwd ? { cwd: options.cwd } : {}),
          ...(options?.timeoutMs ? { timeout_ms: options.timeoutMs } : {}),
          ...(options?.env ? { env: options.env } : {}),
        },
        {
          onStdout: options?.onData,
          onStderr: options?.onData,
          signal: options?.signal,
        },
      )
      return {
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        cancelled: res.cancelled,
        ...(options?.onData
          ? {}
          : {
              stdout: res.stdout.toString('utf-8'),
              stderr: res.stderr.toString('utf-8'),
            }),
      }
    }

    // 降级：走传统 OpenSSH CLI（支持流式输出与 AbortSignal）
    return this.execFallbackStream(target, command, options)
  }

  private execFallbackStream(
    target: SshConnectionTarget,
    command: string,
    options?: {
      cwd?: string
      timeoutMs?: number
      signal?: AbortSignal
      onData?: (chunk: Buffer) => void
    },
  ): Promise<{ exitCode: number | null; timedOut: boolean; cancelled: boolean; stdout?: string; stderr?: string }> {
    const timeoutMs = options?.timeoutMs ?? 60_000
    const remoteScript = options?.cwd
      ? `cd ${quoteRemotePathForShell(options.cwd)} && ${command}`
      : command
    const args = [
      ...buildSshBaseArgs(target, { connectTimeoutSec: 10, batchMode: true }),
      remoteScript,
    ]

    return new Promise((resolve, reject) => {
      const child = spawn('ssh', args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })

      const outChunks: Buffer[] = []
      const errChunks: Buffer[] = []
      let settled = false
      let timedOut = false
      let cancelled = false

      const cleanup = () => {
        if (timer) clearTimeout(timer)
        if (options?.signal) {
          options.signal.removeEventListener('abort', onAbort)
        }
      }

      const onAbort = () => {
        cancelled = true
        try {
          child.kill('SIGTERM')
        } catch {
          // ignore
        }
      }

      const timer = timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true
            try {
              child.kill('SIGTERM')
            } catch {
              // ignore
            }
          }, timeoutMs)
        : null

      if (options?.signal) {
        if (options.signal.aborted) {
          onAbort()
        } else {
          options.signal.addEventListener('abort', onAbort, { once: true })
        }
      }

      child.stdout?.on('data', (chunk: Buffer) => {
        if (options?.onData) options.onData(chunk)
        else outChunks.push(chunk)
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        if (options?.onData) options.onData(chunk)
        else errChunks.push(chunk)
      })

      child.on('error', (err) => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      })

      child.on('close', (code) => {
        if (settled) return
        settled = true
        cleanup()
        resolve({
          exitCode: timedOut ? 124 : (code ?? (cancelled ? 130 : 1)),
          timedOut,
          cancelled,
          ...(options?.onData
            ? {}
            : {
                stdout: Buffer.concat(outChunks).toString('utf-8'),
                stderr: Buffer.concat(errChunks).toString('utf-8'),
              }),
        })
      })
    })
  }

  async exec(
    target: SshConnectionTarget,
    command: string,
    options?: { cwd?: string; timeoutMs?: number },
  ): Promise<SshExecResult> {
    const client = await this.getFsh2Client(target)
    if (client) {
      const res = await client.exec({
        cmd: command,
        ...(options?.cwd ? { cwd: options.cwd } : {}),
        ...(options?.timeoutMs ? { timeout_ms: options.timeoutMs } : {}),
      })
      return {
        exitCode: res.exitCode,
        stdout: res.stdout.toString('utf-8'),
        stderr: res.stderr.toString('utf-8'),
      }
    }
    return execRemoteCommand(
      { ...target, remotePath: target.remotePath ?? options?.cwd ?? '~' },
      command,
      options,
    )
  }

  async stat(target: SshConnectionTarget, remotePath: string): Promise<Fsh2FsStatResult> {
    const client = await this.getFsh2Client(target)
    if (client) {
      return client.fsStat(remotePath)
    }
    const quoted = quoteRemotePathForShell(remotePath)
    const res = await runSshCommand(
      target,
      `if [ -d ${quoted} ]; then printf 'D'; elif [ -f ${quoted} ]; then printf 'F'; elif [ -e ${quoted} ]; then printf 'O'; else printf 'N'; fi`,
      { timeoutMs: 10_000 },
    )
    const code = res.stdout.trim()
    return {
      exists: code === 'D' || code === 'F' || code === 'O',
      is_dir: code === 'D',
      is_file: code === 'F',
      is_symlink: false,
      size: 0,
      mtime_ms: null,
      mode: code === 'D' ? 0o755 : 0o644,
    }
  }

  async listDirectory(target: SshConnectionTarget, remotePath: string): Promise<SshListDirResult> {
    const client = await this.getFsh2Client(target)
    if (client) {
      const res = await client.fsList(remotePath, true)
      const entries: SshRemoteEntry[] = res.entries.map((e) => ({
        name: e.name,
        path: e.path,
        isDirectory: e.is_dir,
      }))
      return {
        currentPath: res.current_path,
        parentPath: res.parent_path,
        entries,
      }
    }
    return listRemoteDirectory(target, remotePath)
  }

  async readFileBuffer(
    target: SshConnectionTarget,
    remotePath: string,
    maxBytes = 2 * 1024 * 1024,
  ): Promise<Buffer> {
    const client = await this.getFsh2Client(target)
    if (client) {
      const res = await client.fsRead(remotePath, { maxBytes })
      return res.encoding === 'base64'
        ? Buffer.from(res.content, 'base64')
        : Buffer.from(res.content, 'utf-8')
    }
    const text = await readRemoteFile(
      { ...target, remotePath: target.remotePath ?? '~' },
      remotePath,
      maxBytes,
    )
    return Buffer.from(text, 'utf-8')
  }

  async readFileText(
    target: SshConnectionTarget,
    remotePath: string,
    maxBytes = 2 * 1024 * 1024,
  ): Promise<string> {
    const buf = await this.readFileBuffer(target, remotePath, maxBytes)
    return buf.toString('utf-8')
  }

  async writeFileText(
    target: SshConnectionTarget,
    remotePath: string,
    content: string,
  ): Promise<void> {
    const client = await this.getFsh2Client(target)
    if (client) {
      await client.fsWrite(remotePath, content, false)
      return
    }
    await writeRemoteFile(
      { ...target, remotePath: target.remotePath ?? '~' },
      remotePath,
      content,
    )
  }

  async mkdir(target: SshConnectionTarget, remotePath: string): Promise<string> {
    const client = await this.getFsh2Client(target)
    if (client) {
      const res = await client.fsMkdir(remotePath, true)
      return res.path
    }
    return createRemoteDirectory(target, remotePath)
  }

  async grep(
    target: SshConnectionTarget,
    options: {
      root: string
      pattern: string
      regex?: boolean
      ignoreCase?: boolean
      glob?: string
      maxMatches?: number
    },
    signal?: AbortSignal,
  ): Promise<Fsh2SearchGrepResult> {
    const client = await this.getFsh2Client(target)
    if (client) {
      return client.searchGrep(options, signal)
    }

    // 降级：优先使用远端 rg，其次 grep -rn
    const maxMatches = options.maxMatches ?? 100
    const flags = [
      options.ignoreCase ? '-i' : '',
      options.regex === false ? '-F' : '',
    ].filter(Boolean).join(' ')
    const globArg = options.glob ? `--glob ${quotePosixShellArg(options.glob)}` : ''
    const rootArg = quoteRemotePathForShell(options.root)
    const patArg = quotePosixShellArg(options.pattern)
    const script = [
      `if command -v rg >/dev/null 2>&1; then`,
      `  rg --no-heading --line-number --column --color=never ${flags} ${globArg} --max-count ${maxMatches} -- ${patArg} ${rootArg} | head -n ${maxMatches}`,
      `else`,
      `  grep -rn ${flags} --exclude-dir=.git --exclude-dir=node_modules -- ${patArg} ${rootArg} | head -n ${maxMatches}`,
      `fi`,
    ].join('\n')

    const res = await runSshCommand(target, script, { timeoutMs: 30_000 })
    const matches: Fsh2SearchGrepResult['matches'] = []
    for (const line of res.stdout.split('\n')) {
      if (!line.trim()) continue
      // rg: path:line:col:text ; grep: path:line:text
      const rgMatch = line.match(/^([^:]+):(\d+):(\d+):(.*)$/)
      if (rgMatch && rgMatch[1] !== undefined && rgMatch[2] !== undefined && rgMatch[3] !== undefined && rgMatch[4] !== undefined) {
        matches.push({
          path: rgMatch[1],
          line: Number(rgMatch[2]),
          column: Number(rgMatch[3]),
          text: rgMatch[4],
        })
        continue
      }
      const grepMatch = line.match(/^([^:]+):(\d+):(.*)$/)
      if (grepMatch && grepMatch[1] !== undefined && grepMatch[2] !== undefined && grepMatch[3] !== undefined) {
        matches.push({
          path: grepMatch[1],
          line: Number(grepMatch[2]),
          column: 1,
          text: grepMatch[3],
        })
      }
    }
    return {
      matches,
      files_searched: 0,
      truncated: matches.length >= maxMatches,
    }
  }

  async find(
    target: SshConnectionTarget,
    options: {
      root: string
      pattern?: string
      maxResults?: number
    },
    signal?: AbortSignal,
  ): Promise<Fsh2SearchFindResult> {
    const client = await this.getFsh2Client(target)
    if (client) {
      return client.searchFind(
        {
          root: options.root,
          pattern: options.pattern,
          maxResults: options.maxResults,
        },
        signal,
      )
    }

    const maxResults = options.maxResults ?? 1000
    const rootArg = quoteRemotePathForShell(options.root)
    const nameArg = options.pattern
      ? `-name ${quotePosixShellArg(options.pattern.replace(/^\*\*\//, ''))}`
      : ''
    const script = `find ${rootArg} \\( -name .git -o -name node_modules -o -name target \\) -prune -o ${nameArg} -print | head -n ${maxResults}`
    const res = await runSshCommand(target, script, { timeoutMs: 30_000 })
    const entries: Fsh2SearchFindResult['entries'] = []
    const rootClean = options.root.replace(/\/+$/, '')
    for (const line of res.stdout.split('\n')) {
      const p = line.trim()
      if (!p || p === rootClean) continue
      const rel = p.startsWith(`${rootClean}/`) ? p.slice(rootClean.length + 1) : p
      entries.push({
        path: p,
        rel_path: rel,
        is_dir: false,
        size: 0,
        mtime_ms: null,
      })
    }
    return {
      entries,
      truncated: entries.length >= maxResults,
    }
  }
}

export const sshSessionManager = new SshSessionManager()
