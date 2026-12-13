/**
 * SSH 远端传输服务（基于系统 OpenSSH CLI）
 *
 * 复用系统安装的 `ssh` 客户端，天然兼容：
 * - `~/.ssh/config`（Host 别名、ProxyJump、IdentityFile、Include）
 * - `ssh-agent` 与系统密钥链（无需在 Proma 内保存明文密码）
 * - POSIX ControlMaster 连接复用，降低多次目录/文件操作延迟
 */

import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type {
  LocalProjectRootStatus,
  SshConfigHostEntry,
  SshExecResult,
  SshListDirResult,
  SshProjectTarget,
  SshRemoteEntry,
  SshTestConnectionInput,
  SshTestConnectionResult,
} from '@proma/shared'
import {
  buildSshBaseArgs,
  normalizeRemotePath,
  parseSshConfigContent,
  quotePosixShellArg,
  quoteRemotePathForShell,
  type SshConnectionTarget,
} from './ssh-config-parser'

const DEFAULT_EXEC_TIMEOUT_MS = 30_000
const DEFAULT_MAX_READ_BYTES = 2 * 1024 * 1024

interface RunSshOptions {
  timeoutMs?: number
  stdin?: string
  connectTimeoutSec?: number
}

/** 读取并解析当前用户的 ~/.ssh/config 主机列表。 */
export function listSshConfigHosts(configPath = join(homedir(), '.ssh', 'config')): SshConfigHostEntry[] {
  if (!existsSync(configPath)) return []
  try {
    const content = readFileSync(configPath, 'utf-8')
    return parseSshConfigContent(content)
  } catch (error) {
    console.warn('[SSH 服务] 读取 ~/.ssh/config 失败:', error)
    return []
  }
}

/** 底层执行单条远端命令并返回退出码与标准输出/错误。 */
export function runSshCommand(
  target: SshConnectionTarget,
  remoteCommand: string,
  options: RunSshOptions = {},
): Promise<SshExecResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS
  const args = [
    ...buildSshBaseArgs(target, {
      connectTimeoutSec: options.connectTimeoutSec ?? 10,
      batchMode: true,
    }),
    remoteCommand,
  ]

  return new Promise<SshExecResult>((resolve, reject) => {
    const child = spawn('ssh', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    let stdout = ''
    let stderr = ''
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGTERM')
      reject(new Error(`SSH 命令执行超时（${Math.round(timeoutMs / 1000)} 秒）`))
    }, timeoutMs)

    child.stdout.setEncoding('utf-8')
    child.stderr.setEncoding('utf-8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })

    child.on('error', (error: NodeJS.ErrnoException) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error.code === 'ENOENT') {
        reject(new Error('未找到系统 ssh 命令，请确认已安装 OpenSSH 客户端'))
        return
      }
      reject(error)
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        exitCode: code ?? -1,
        stdout,
        stderr,
      })
    })

    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin, 'utf-8')
    }
    child.stdin.end()
  })
}

/** 测试 SSH 连通性、解析远端 $HOME 与平台信息，并在传入 remotePath 时验证该目录。 */
export async function testSshConnection(input: SshTestConnectionInput): Promise<SshTestConnectionResult> {
  const start = Date.now()
  const target: SshConnectionTarget = {
    hostAlias: input.hostAlias,
    host: input.host,
    port: input.port,
    username: input.username,
    identityFile: input.identityFile,
    proxyJump: input.proxyJump,
    remotePath: input.remotePath,
  }

  const probeScript = input.remotePath?.trim()
    ? `printf '__PROMA_HOME__=%s\\n__PROMA_OS__=%s\\n' "$HOME" "$(uname -s 2>/dev/null || echo unknown)"; if [ -d ${quoteRemotePathForShell(input.remotePath)} ]; then echo '__PROMA_DIR__=1'; else echo '__PROMA_DIR__=0'; fi`
    : `printf '__PROMA_HOME__=%s\\n__PROMA_OS__=%s\\n' "$HOME" "$(uname -s 2>/dev/null || echo unknown)"`

  try {
    const result = await runSshCommand(target, probeScript, { timeoutMs: 15_000, connectTimeoutSec: 10 })
    const latencyMs = Date.now() - start

    if (result.exitCode !== 0) {
      const reason = result.stderr.trim() || `SSH 退出码 ${result.exitCode}`
      return {
        ok: false,
        message: `连接失败: ${reason}`,
        latencyMs,
      }
    }

    let resolvedHomeDir: string | undefined
    let remotePlatform: string | undefined
    let remotePathExists: boolean | undefined

    for (const line of result.stdout.split(/\r?\n/)) {
      if (line.startsWith('__PROMA_HOME__=')) {
        resolvedHomeDir = line.slice('__PROMA_HOME__='.length).trim()
      } else if (line.startsWith('__PROMA_OS__=')) {
        remotePlatform = line.slice('__PROMA_OS__='.length).trim()
      } else if (line.startsWith('__PROMA_DIR__=')) {
        remotePathExists = line.slice('__PROMA_DIR__='.length).trim() === '1'
      }
    }

    return {
      ok: true,
      message: remotePathExists === false
        ? `连接成功（${latencyMs}ms），但远端目录不存在`
        : `连接成功（${latencyMs}ms）`,
      resolvedHomeDir,
      remotePlatform,
      remotePathExists,
      latencyMs,
    }
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : 'SSH 连接测试失败',
      latencyMs: Date.now() - start,
    }
  }
}

/** 检查 SSH 远端项目根目录可用状态（对齐本地 LocalProjectRootStatus 语义）。 */
export async function checkSshProjectRootStatus(target: SshProjectTarget): Promise<LocalProjectRootStatus> {
  const pathExpr = quoteRemotePathForShell(target.remotePath)
  const script = [
    `if [ -d ${pathExpr} ]; then`,
    `  if [ -r ${pathExpr} ] && [ -x ${pathExpr} ]; then echo available; else echo unavailable; fi`,
    `elif [ -e ${pathExpr} ]; then echo not_directory`,
    `else echo missing; fi`,
  ].join(' ')

  try {
    const result = await runSshCommand(target, script, { timeoutMs: 10_000, connectTimeoutSec: 8 })
    if (result.exitCode !== 0) return 'unavailable'
    const status = result.stdout.trim()
    if (status === 'available' || status === 'missing' || status === 'not_directory') {
      return status
    }
    return 'unavailable'
  } catch {
    return 'unavailable'
  }
}

/** 列举远端目录内容（文件夹优先，忽略 . 和 ..）。 */
export async function listRemoteDirectory(
  target: SshConnectionTarget,
  dirPath = '~',
): Promise<SshListDirResult> {
  const targetExpr = quoteRemotePathForShell(dirPath || '~')
  // 使用标准 POSIX sh，避免依赖远端安装 python3 或 GNU stat
  const script = [
    `target=${targetExpr}`,
    `if [ ! -d "$target" ]; then echo "__PROMA_ERR__=目录不存在或无权限访问"; exit 2; fi`,
    `cd "$target" || exit 2`,
    `abs=$(pwd -P)`,
    `printf '__PROMA_CWD__=%s\\n' "$abs"`,
    `for item in .* *; do`,
    `  [ "$item" = "." ] || [ "$item" = ".." ] && continue`,
    `  [ -e "$item" ] || [ -L "$item" ] || continue`,
    `  if [ -d "$item" ]; then`,
    `    printf 'D\\t%s\\n' "$item"`,
    `  else`,
    `    printf 'F\\t%s\\n' "$item"`,
    `  fi`,
    `done`,
  ].join('\n')

  const result = await runSshCommand(target, script, { timeoutMs: 15_000, connectTimeoutSec: 10 })
  if (result.exitCode !== 0) {
    const errLine = result.stdout
      .split(/\r?\n/)
      .find((line) => line.startsWith('__PROMA_ERR__='))
    const detail = errLine
      ? errLine.slice('__PROMA_ERR__='.length)
      : result.stderr.trim() || `退出码 ${result.exitCode}`
    throw new Error(`读取远端目录失败: ${detail}`)
  }

  let currentPath = dirPath
  const entries: SshRemoteEntry[] = []

  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line) continue
    if (line.startsWith('__PROMA_CWD__=')) {
      currentPath = line.slice('__PROMA_CWD__='.length).trim() || currentPath
      continue
    }
    const tabIdx = line.indexOf('\t')
    if (tabIdx <= 0) continue
    const kind = line.slice(0, tabIdx)
    const name = line.slice(tabIdx + 1)
    if (!name || name === '.' || name === '..') continue

    const entryPath = currentPath === '/' ? `/${name}` : `${currentPath.replace(/\/+$/, '')}/${name}`
    entries.push({
      name,
      path: entryPath,
      isDirectory: kind === 'D',
    })
  }

  // 文件夹优先，同类按名称排序（隐藏目录排后）
  entries.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
    const aHidden = a.name.startsWith('.')
    const bHidden = b.name.startsWith('.')
    if (aHidden !== bHidden) return aHidden ? 1 : -1
    return a.name.localeCompare(b.name)
  })

  const normalizedCurrent = currentPath === '/' ? '/' : currentPath.replace(/\/+$/, '')
  const lastSlash = normalizedCurrent.lastIndexOf('/')
  const parentPath = normalizedCurrent === '/'
    ? null
    : lastSlash <= 0
      ? '/'
      : normalizedCurrent.slice(0, lastSlash)

  return {
    currentPath: normalizedCurrent,
    parentPath,
    entries,
  }
}

/** 在远端创建目录（mkdir -p）。 */
export async function createRemoteDirectory(
  target: SshConnectionTarget,
  dirPath: string,
): Promise<string> {
  const normalized = normalizeRemotePath(dirPath)
  const expr = quoteRemotePathForShell(normalized)
  const script = `mkdir -p ${expr} && cd ${expr} && pwd -P`
  const result = await runSshCommand(target, script, { timeoutMs: 15_000 })
  if (result.exitCode !== 0) {
    throw new Error(`创建远端目录失败: ${result.stderr.trim() || `退出码 ${result.exitCode}`}`)
  }
  return result.stdout.trim() || normalized
}

/** 读取远端文本文件（带大小保护，避免大二进制文件阻塞主进程）。 */
export async function readRemoteFile(
  target: SshProjectTarget,
  filePath: string,
  maxBytes = DEFAULT_MAX_READ_BYTES,
): Promise<string> {
  const expr = quoteRemotePathForShell(filePath)
  const safeMaxBytes = Math.max(1024, Math.floor(maxBytes))
  const script = [
    `if [ ! -f ${expr} ]; then echo "__PROMA_ERR__=文件不存在"; exit 2; fi`,
    `size=$(wc -c < ${expr} | tr -d ' ')`,
    `if [ "$size" -gt ${safeMaxBytes} ]; then echo "__PROMA_ERR__=文件超过大小限制(${safeMaxBytes} bytes)"; exit 3; fi`,
    `cat ${expr}`,
  ].join('\n')

  const result = await runSshCommand(target, script, { timeoutMs: 20_000 })
  if (result.exitCode !== 0) {
    const errLine = result.stdout
      .split(/\r?\n/)
      .find((line) => line.startsWith('__PROMA_ERR__='))
    const detail = errLine
      ? errLine.slice('__PROMA_ERR__='.length)
      : result.stderr.trim() || `退出码 ${result.exitCode}`
    throw new Error(`读取远端文件失败: ${detail}`)
  }
  return result.stdout
}

/** 通过 stdin 管道安全写入远端文本文件（规避命令行长度限制与特殊字符转义问题）。 */
export async function writeRemoteFile(
  target: SshProjectTarget,
  filePath: string,
  content: string,
): Promise<void> {
  const expr = quoteRemotePathForShell(filePath)
  const script = `parent=$(dirname ${expr}); mkdir -p "$parent" && cat > ${expr}`
  const result = await runSshCommand(target, script, {
    stdin: content,
    timeoutMs: 20_000,
  })
  if (result.exitCode !== 0) {
    throw new Error(`写入远端文件失败: ${result.stderr.trim() || `退出码 ${result.exitCode}`}`)
  }
}

/** 在远端项目目录（或指定 cwd）中执行命令。 */
export async function execRemoteCommand(
  target: SshProjectTarget,
  command: string,
  options: { cwd?: string; timeoutMs?: number } = {},
): Promise<SshExecResult> {
  const cwdExpr = quoteRemotePathForShell(options.cwd ?? target.remotePath)
  const wrapped = `cd ${cwdExpr} && sh -lc ${quotePosixShellArg(command)}`
  return runSshCommand(target, wrapped, { timeoutMs: options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS })
}

/** 构造用于 Proma 内嵌可见终端的交互式 SSH 启动命令与参数。 */
export function buildSshInteractiveCommand(
  target: SshProjectTarget,
  remoteCwd?: string,
): { command: string; args: string[] } {
  const cwdExpr = quoteRemotePathForShell(remoteCwd ?? target.remotePath)
  const remoteInit = `cd ${cwdExpr} 2>/dev/null; exec "\${SHELL:-/bin/sh}" -l`
  const args = [
    ...buildSshBaseArgs(target, {
      batchMode: false,
      allocateTty: true,
      useControlMaster: false,
    }),
    remoteInit,
  ]
  return { command: 'ssh', args }
}
