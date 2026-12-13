/**
 * SSH 配置解析与参数构造工具（纯函数模块，无 Electron 运行时依赖）
 *
 * 负责：
 * - 解析 ~/.ssh/config 中的具体 Host 条目（自动忽略通配符块）
 * - 校验并规范化 SshProjectTarget，拦截参数注入与非法端口/路径
 * - 构造安全的 OpenSSH CLI 参数、ControlMaster 复用参数与 POSIX Shell 转义
 */

import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SshConfigHostEntry, SshProjectTarget } from '@proma/shared'

export type SshConnectionTarget = Omit<SshProjectTarget, 'remotePath'> & {
  remotePath?: string
}

export interface BuildSshArgsOptions {
  /** 连接超时时间（秒），默认 10 */
  connectTimeoutSec?: number
  /** 是否强制非交互 BatchMode，默认 true（交互式终端设为 false） */
  batchMode?: boolean
  /** 是否启用 POSIX ControlMaster 连接复用，默认 true */
  useControlMaster?: boolean
  /** 是否强制分配伪终端（-t），用于内嵌 SSH 终端 */
  allocateTty?: boolean
}

/** 校验单项 SSH 标识符，防止以 '-' 开头被 OpenSSH 误解析为命令行选项。 */
function assertSafeSshToken(value: string, label: string): string {
  const trimmed = value.trim()
  if (!trimmed) {
    throw new Error(`${label}不能为空`)
  }
  if (trimmed.startsWith('-')) {
    throw new Error(`${label}不能以 "-" 开头`)
  }
  if (/[\r\n\0\s]/.test(trimmed)) {
    throw new Error(`${label}不能包含空白或控制字符`)
  }
  return trimmed
}

/** 校验并规范化远端项目路径（支持绝对路径 /... 或家目录相对路径 ~ / ~/...）。 */
export function normalizeRemotePath(remotePath: string): string {
  const trimmed = remotePath.trim()
  if (!trimmed) {
    throw new Error('远端项目路径不能为空')
  }
  if (/[\r\n\0]/.test(trimmed)) {
    throw new Error('远端项目路径不能包含换行或空字符')
  }
  if (!trimmed.startsWith('/') && trimmed !== '~' && !trimmed.startsWith('~/')) {
    throw new Error('远端项目路径必须以 "/" 或 "~/" 开头')
  }
  if (trimmed.length > 1 && trimmed.endsWith('/')) {
    return trimmed.replace(/\/+$/, '') || '/'
  }
  return trimmed
}

/** 校验并规范化完整的 SshProjectTarget。 */
export function normalizeSshProjectTarget(input: SshProjectTarget): SshProjectTarget {
  const hostAlias = input.hostAlias?.trim()
    ? assertSafeSshToken(input.hostAlias, 'SSH Host 别名')
    : undefined
  const rawHost = input.host?.trim() || hostAlias || ''
  const host = assertSafeSshToken(rawHost, 'SSH 主机地址')

  let port: number | undefined
  if (input.port !== undefined) {
    if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
      throw new Error('SSH 端口必须为 1 到 65535 之间的整数')
    }
    port = input.port
  }

  const username = input.username?.trim()
    ? assertSafeSshToken(input.username, 'SSH 用户名')
    : undefined

  const identityFile = input.identityFile?.trim()
    ? input.identityFile.trim()
    : undefined
  if (identityFile && /[\r\n\0]/.test(identityFile)) {
    throw new Error('SSH 私钥路径包含非法字符')
  }

  const proxyJump = input.proxyJump?.trim()
    ? assertSafeSshToken(input.proxyJump, 'SSH ProxyJump')
    : undefined

  const remotePath = normalizeRemotePath(input.remotePath)

  return {
    ...(hostAlias ? { hostAlias } : {}),
    host,
    ...(port !== undefined ? { port } : {}),
    ...(username ? { username } : {}),
    ...(identityFile ? { identityFile } : {}),
    ...(proxyJump ? { proxyJump } : {}),
    remotePath,
  }
}

/** POSIX 单引号安全转义，用于拼接远端 sh 命令参数。 */
export function quotePosixShellArg(value: string): string {
  if (value === '') return "''"
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * 将远端路径转换为可在 POSIX sh 中安全展开的表达式：
 * - `~` → `$HOME`
 * - `~/foo/bar` → `$HOME/'foo/bar'`
 * - `/abs/path` → `'/abs/path'`
 */
export function quoteRemotePathForShell(remotePath: string): string {
  const normalized = normalizeRemotePath(remotePath)
  if (normalized === '~') return '"$HOME"'
  if (normalized.startsWith('~/')) {
    return `"$HOME"/${quotePosixShellArg(normalized.slice(2))}`
  }
  return quotePosixShellArg(normalized)
}

/** 计算 OpenSSH 目标地址（优先使用 hostAlias，否则使用 [user@]host）。 */
export function buildSshDestination(target: SshConnectionTarget): string {
  const alias = target.hostAlias?.trim()
  if (alias) {
    const safeAlias = assertSafeSshToken(alias, 'SSH Host 别名')
    if (target.username?.trim()) {
      return `${assertSafeSshToken(target.username, 'SSH 用户名')}@${safeAlias}`
    }
    return safeAlias
  }
  const safeHost = assertSafeSshToken(target.host, 'SSH 主机地址')
  if (target.username?.trim()) {
    return `${assertSafeSshToken(target.username, 'SSH 用户名')}@${safeHost}`
  }
  return safeHost
}

/** 为 UI 徽标和提示词生成简洁的展示标签，如 dev@10.0.0.1:/srv/app。 */
export function formatSshDisplayLabel(target: SshProjectTarget): string {
  const hostPart = target.hostAlias?.trim() || target.host
  const userPrefix = target.username?.trim() ? `${target.username.trim()}@` : ''
  const portSuffix = target.port && target.port !== 22 ? `:${target.port}` : ''
  return `${userPrefix}${hostPart}${portSuffix}:${target.remotePath}`
}

/** 从远端路径推断默认项目名称（例如 /home/dev/my-app → my-app）。 */
export function inferProjectNameFromRemotePath(remotePath: string, fallbackHost: string): string {
  const trimmed = remotePath.trim().replace(/\/+$/, '')
  if (!trimmed || trimmed === '/' || trimmed === '~') {
    return fallbackHost.trim() || 'ssh-project'
  }
  const parts = trimmed.split('/')
  const last = parts[parts.length - 1]?.trim()
  return last || fallbackHost.trim() || 'ssh-project'
}

/** 生成用于 ControlMaster 复用的短路径（避免超出 Unix domain socket 104 字节上限）。 */
export function buildSshControlPath(target: SshConnectionTarget): string {
  const key = [
    target.hostAlias ?? '',
    target.username ?? '',
    target.host,
    String(target.port ?? 22),
    target.proxyJump ?? '',
  ].join('|')
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 16)
  return join(tmpdir(), `proma-ssh-${hash}.sock`)
}

/** 构造 OpenSSH CLI 基础参数（不含远端命令）。 */
export function buildSshBaseArgs(
  target: SshConnectionTarget,
  options: BuildSshArgsOptions = {},
): string[] {
  const {
    connectTimeoutSec = 10,
    batchMode = true,
    useControlMaster = process.platform !== 'win32',
    allocateTty = false,
  } = options

  const args: string[] = []
  if (allocateTty) {
    args.push('-t')
  }
  if (batchMode) {
    args.push('-o', 'BatchMode=yes')
  }
  args.push(
    '-o', `ConnectTimeout=${Math.max(1, Math.floor(connectTimeoutSec))}`,
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
  )

  if (useControlMaster && process.platform !== 'win32') {
    args.push(
      '-o', 'ControlMaster=auto',
      '-o', 'ControlPersist=120s',
      '-o', `ControlPath=${buildSshControlPath(target)}`,
    )
  }

  if (target.port !== undefined) {
    if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535) {
      throw new Error('SSH 端口必须为 1 到 65535 之间的整数')
    }
    args.push('-p', String(target.port))
  }

  if (target.identityFile?.trim()) {
    args.push('-i', target.identityFile.trim())
  }

  if (target.proxyJump?.trim()) {
    args.push('-J', assertSafeSshToken(target.proxyJump, 'SSH ProxyJump'))
  }

  args.push('--', buildSshDestination(target))
  return args
}

/**
 * 解析 OpenSSH 配置文件内容，提取所有具体的 Host 别名配置。
 * 自动跳过通配符块（如 `Host *`、`Host *.example.com`）与否定模式（`!foo`）。
 */
export function parseSshConfigContent(content: string): SshConfigHostEntry[] {
  const entries = new Map<string, SshConfigHostEntry>()
  let activeAliases: string[] = []

  for (const rawLine of content.split(/\r?\n/)) {
    // 去掉注释与首尾空白
    const stripped = rawLine.replace(/#.*$/, '').trim()
    if (!stripped) continue

    // 支持 `Key Value` 与 `Key=Value` 两种写法
    const match = stripped.match(/^([A-Za-z0-9]+)(?:\s*=\s*|\s+)(.+)$/)
    if (!match) continue

    const keyword = match[1]!.toLowerCase()
    const rawValue = match[2]!.trim().replace(/^"(.*)"$/, '$1')

    if (keyword === 'host') {
      const patterns = rawValue.split(/\s+/).filter(Boolean)
      activeAliases = patterns.filter(
        (pattern) => !pattern.includes('*') && !pattern.includes('?') && !pattern.startsWith('!'),
      )
      for (const alias of activeAliases) {
        if (!entries.has(alias)) {
          entries.set(alias, { alias })
        }
      }
      continue
    }

    if (keyword === 'match') {
      // Match 块不映射到单一静态 Host 别名
      activeAliases = []
      continue
    }

    if (activeAliases.length === 0) continue

    for (const alias of activeAliases) {
      const entry = entries.get(alias)
      if (!entry) continue

      switch (keyword) {
        case 'hostname':
          if (!entry.hostName) entry.hostName = rawValue
          break
        case 'user':
          if (!entry.user) entry.user = rawValue
          break
        case 'port': {
          const parsedPort = Number.parseInt(rawValue, 10)
          if (entry.port === undefined && Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) {
            entry.port = parsedPort
          }
          break
        }
        case 'identityfile':
          if (!entry.identityFile) entry.identityFile = rawValue
          break
        case 'proxyjump':
          if (!entry.proxyJump) entry.proxyJump = rawValue
          break
      }
    }
  }

  return Array.from(entries.values())
}
