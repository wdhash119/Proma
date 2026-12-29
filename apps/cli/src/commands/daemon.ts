/**
 * `proma daemon <start|stop|status>` — 管理本机 Proma 后台控制面 / Headless Daemon。
 *
 * 通过 `@proma/daemon-client` 自动发现 `<configDir>/daemon-control.json`，
 * 无论后台运行的是 Electron 桌面端还是独立 Headless Daemon，走同一套控制面协议。
 */

import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DaemonControlClient, discoverDaemonControl } from '@proma/daemon-client'
import type { DaemonHealthResult, DaemonInfoResult } from '@proma/shared'
import { EXIT_ERROR, EXIT_OK, UsageError, errorLine, info } from '../output'
import { resolveConfigDir } from '../paths'
import { register } from '../registry'

export type DaemonEntryFormat = 'typescript' | 'bundled-cjs'

export interface DaemonEntry {
  /** 入口文件绝对路径 */
  path: string
  format: DaemonEntryFormat
}

export interface ResolveDaemonEntryOptions {
  /** 当前模块所在目录；默认由 import.meta.url 推导（Bun 与 Node ESM 通用） */
  moduleDir?: string
  cwd?: string
  /** Electron resources 目录；显式传空字符串可禁用安装包候选（测试用） */
  resourcesPath?: string
  /** 环境变量覆盖（默认 process.env，支持 PROMA_DAEMON_ENTRY） */
  env?: Record<string, string | undefined>
  exists?: (candidate: string) => boolean
}

function currentModuleDir(): string {
  // 打包后的 ESM 中 import.meta.dir 为 undefined，统一用 import.meta.url 推导目录。
  return dirname(fileURLToPath(import.meta.url))
}

function processResourcesPath(): string | undefined {
  const value = (process as unknown as { resourcesPath?: unknown }).resourcesPath
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * 解析 Headless Daemon 入口，优先级：
 * 1. `PROMA_DAEMON_ENTRY` 显式环境变量覆盖；
 * 2. 当前 CLI 所属布局自身的入口：
 *    - 若 CLI 位于 monorepo 源码树，选同仓库源码入口（完整业务入口优先于最小入口）；
 *    - 若 CLI 位于安装包（`resources/bin/proma-cli.mjs`），优先选同安装包 `app.asar/dist/proma-daemon.cjs`，
 *      防止安装版 CLI 在源码仓库目录下运行时被 `cwd` 劫持到 `.ts` 源码；
 * 3. 当前工作目录下的源码路径（纯开发回退）。
 */
export function resolveDaemonEntry(options: ResolveDaemonEntryOptions = {}): DaemonEntry {
  const moduleDir = options.moduleDir ?? currentModuleDir()
  const cwd = options.cwd ?? process.cwd()
  const resourcesPath = options.resourcesPath === undefined ? processResourcesPath() : options.resourcesPath
  const env = options.env ?? process.env
  const exists = options.exists ?? existsSync

  const candidates: DaemonEntry[] = []
  const seen = new Set<string>()
  const pushCandidate = (candidatePath: string, format: DaemonEntryFormat): void => {
    const normalized = resolve(candidatePath)
    if (seen.has(normalized)) return
    seen.add(normalized)
    candidates.push({ path: normalized, format })
  }

  // 1. 显式环境变量覆盖
  const explicitOverride = env.PROMA_DAEMON_ENTRY?.trim()
  if (explicitOverride) {
    const lower = explicitOverride.toLowerCase()
    if (lower.endsWith('.ts') || lower.endsWith('.cjs')) {
      pushCandidate(explicitOverride, lower.endsWith('.cjs') ? 'bundled-cjs' : 'typescript')
    }
  }

  // 2a. 当前模块处于源码树时的相对路径（安装版不会命中）
  pushCandidate(resolve(moduleDir, '../../../../apps/electron/src/headless/proma-daemon.ts'), 'typescript')
  pushCandidate(resolve(moduleDir, '../../../../packages/daemon/src/bin/proma-daemon.ts'), 'typescript')

  // 2b. 安装包布局：<install>/resources/bin/proma-cli.mjs 随 resources 一起分发，
  // Headless 入口在 <install>/resources/app.asar/dist/proma-daemon.cjs。
  // 必须排在 cwd 之前，否则用户在源码仓库目录执行安装版 `proma daemon start` 会误选 .ts 源码。
  if (resourcesPath) {
    pushCandidate(resolve(resourcesPath, 'app.asar', 'dist', 'proma-daemon.cjs'), 'bundled-cjs')
  }
  pushCandidate(resolve(moduleDir, '..', 'app.asar', 'dist', 'proma-daemon.cjs'), 'bundled-cjs')
  pushCandidate(resolve(moduleDir, 'resources', 'app.asar', 'dist', 'proma-daemon.cjs'), 'bundled-cjs')
  pushCandidate(resolve(moduleDir, '..', '..', 'resources', 'app.asar', 'dist', 'proma-daemon.cjs'), 'bundled-cjs')

  // 3. cwd 下的开发态源码回退
  pushCandidate(resolve(cwd, 'apps/electron/src/headless/proma-daemon.ts'), 'typescript')
  pushCandidate(resolve(cwd, 'packages/daemon/src/bin/proma-daemon.ts'), 'typescript')

  for (const candidate of candidates) {
    if (exists(candidate.path)) return candidate
  }
  throw new Error(
    `未找到 proma-daemon 入口文件（已检查: ${candidates.map((candidate) => candidate.path).join(', ')}）`,
  )
}

/** 启动后等待发现文件就绪的最长时间与轮询间隔（完整 Headless 入口需加载业务模块，留足余量） */
const DAEMON_START_TIMEOUT_MS = 10000
const DAEMON_START_POLL_MS = 100
/** 停机后等待进程退出与锁释放的最长时间与轮询间隔 */
const DAEMON_STOP_TIMEOUT_MS = 10000
const DAEMON_STOP_POLL_MS = 100

export interface DaemonSpawnSpec {
  command: string
  args: string[]
  env: Record<string, string | undefined>
  runtimeLabel: string
  /**
   * 是否为 Windows 包装启动模式（PowerShell `Start-Process`）：command/args 是
   * powershell.exe 包装器，包装进程通常在 daemon 写入发现文件前就已退出，
   * 真正的 daemon 由 `Start-Process` 经 ShellExecuteEx 创建的独立进程运行。
   */
  windowsStartWrapper: boolean
}

export interface ResolveDaemonSpawnOptions {
  entryPath: string
  configDir: string
  execPath?: string
  env?: Record<string, string | undefined>
  /** 目标平台；默认 process.platform（测试可显式指定） */
  platform?: NodeJS.Platform
}

function isBunExecutable(execPath: string): boolean {
  const name = basename(execPath).toLowerCase()
  return name === 'bun' || name === 'bun.exe'
}

/**
 * 解析启动 `.ts` 源码入口所需的 Bun 运行时：
 * - `PROMA_BUN_PATH` 显式覆盖；
 * - 当前进程本身就是 bun（`bun apps/cli/src/index.ts`）时复用 `process.execPath`；
 * - 否则尝试 PATH 上的 `bun`（Electron-as-node 的 process.execPath 无法直接执行 `.ts` 入口）。
 */
export function resolveBunRuntime(
  options: { execPath?: string; env?: Record<string, string | undefined> } = {},
): string {
  const execPath = options.execPath ?? process.execPath
  const env = options.env ?? process.env
  const override = env.PROMA_BUN_PATH?.trim()
  if (override) return override
  if (isBunExecutable(execPath)) return execPath
  return 'bun'
}

/** Windows PowerShell 5.1 相对 %SystemRoot% 的安装路径（`Start-Process` 默认走 ShellExecuteEx） */
const WINDOWS_POWERSHELL_RELATIVE_PATH = ['System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'] as const

/** 按 Windows 语义读取环境变量（不区分大小写；spawn 的 env 可能是普通对象副本） */
function readWindowsEnvValue(
  env: Record<string, string | undefined>,
  name: string,
): string | undefined {
  const direct = env[name]
  if (typeof direct === 'string' && direct.trim().length > 0) return direct.trim()
  const target = name.toLowerCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === target && typeof value === 'string' && value.trim().length > 0) {
      return value.trim()
    }
  }
  return undefined
}

/**
 * 解析系统自带的 Windows PowerShell 5.1 可执行文件绝对路径。
 * 使用绝对路径而不是 PATH 搜索，避免 PATH 缺失或被同目录的恶意 powershell.exe 劫持。
 */
export function resolveWindowsPowerShellPath(
  env: Record<string, string | undefined> = {},
): string {
  const systemRoot = readWindowsEnvValue(env, 'SystemRoot')
    ?? readWindowsEnvValue(env, 'windir')
    ?? 'C:\\Windows'
  return win32.join(systemRoot, ...WINDOWS_POWERSHELL_RELATIVE_PATH)
}

/**
 * 按 Windows 命令行解析规则（CommandLineToArgvW / Chromium 的参数解析）引用单个参数。
 *
 * 双引号包裹整个 token；token 内的 `"` 以前置 (2n+1) 个反斜杠转义，末尾反斜杠按 2n 个
 * 放大，避免闭合引号被当作转义引号。该字符串只交给 `Start-Process` 的 `lpParameters`，
 * 不再经过 cmd.exe，因此 `%`、`&`、`^`、`'`、`$` 等字符无需转义（`%VAR%` 不会被展开）。
 * NUL 与 CR/LF 会截断命令行或破坏 PowerShell 字面量，直接拒绝。
 */
export function quoteWindowsCommandLineArgument(value: string, label = 'argument'): string {
  if (/[\0\r\n]/.test(value)) {
    throw new Error(
      `Windows 启动参数（${label}）包含不支持的字符（NUL 或换行）: ${JSON.stringify(value)}`,
    )
  }
  let quoted = '"'
  let backslashes = 0
  for (const ch of value) {
    if (ch === '\\') {
      backslashes += 1
      quoted += ch
      continue
    }
    if (ch === '"') {
      quoted += '\\'.repeat(backslashes + 1) + '"'
      backslashes = 0
      continue
    }
    backslashes = 0
    quoted += ch
  }
  quoted += '\\'.repeat(backslashes) + '"'
  return quoted
}

/**
 * 编码为 PowerShell 单引号字面量：内部只有 `'` 需要双写，`$`、反引号、`%`、`&` 等均按
 * 字面量处理，不会被展开或执行。NUL 与 CR/LF 直接拒绝，避免多行字面量或异常路径。
 */
export function quotePowerShellSingleQuoted(value: string, label = 'argument'): string {
  if (/[\0\r\n]/.test(value)) {
    throw new Error(
      `Windows PowerShell 启动参数（${label}）包含不支持的字符（NUL 或换行）: ${JSON.stringify(value)}`,
    )
  }
  return `'${value.replace(/'/g, "''")}'`
}

export interface WindowsPowerShellStartCommand {
  command: string
  args: string[]
  /** 交给 `powershell.exe -EncodedCommand` 之前的脚本源码 */
  script: string
  /** 传给 `Start-Process -ArgumentList` 的 Windows 命令行参数字符串 */
  argumentLine: string
}

/**
 * 生成 Windows 上分离启动 daemon 的 PowerShell 包装命令：
 * `powershell.exe -NoProfile -NonInteractive -EncodedCommand <base64(UTF-16LE)>`。
 *
 * 脚本内容为 `$startArguments = <argLine>; Start-Process -FilePath <exe> -ArgumentList
 * $startArguments -WindowStyle Hidden`。Windows PowerShell 5.1 的 `Start-Process` 默认通过
 * ShellExecuteEx 创建进程，不向子进程继承调用方的可继承句柄，因此 daemon 不会持有 CLI
 * 从原生 launcher 继承来的 stdout 管道（cmd `start /b` 会继承该句柄，导致
 * `proma daemon start --json | cat` 在 daemon 存活期间等待 EOF 挂起）；同时 ShellExecuteEx
 * 创建的进程不依赖包装 PowerShell 的生命周期，CLI 退出后 daemon 仍存活。
 *
 * 子进程继承 PowerShell 的环境块，CLI 注入的 `ELECTRON_RUN_AS_NODE=1` 随之传递。脚本经
 * UTF-16LE + Base64 编码，完全绕开 cmd/PowerShell 命令行的引号与元字符解析；脚本内部
 * 对路径使用 PowerShell 单引号字面量，对 daemon 参数使用 Windows 命令行引用规则。
 */
export function buildWindowsPowerShellStartCommand(
  spec: Pick<DaemonSpawnSpec, 'command' | 'args'>,
  env: Record<string, string | undefined> = {},
): WindowsPowerShellStartCommand {
  const argumentLine = spec.args
    .map((arg, index) => quoteWindowsCommandLineArgument(arg, `args[${index}]`))
    .join(' ')
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$startArguments = ${quotePowerShellSingleQuoted(argumentLine, 'argument line')}`,
    `Start-Process -FilePath ${quotePowerShellSingleQuoted(spec.command, 'executable')} -ArgumentList $startArguments -WindowStyle Hidden`,
  ].join('\n')
  const encodedCommand = Buffer.from(script, 'utf16le').toString('base64')
  return {
    command: resolveWindowsPowerShellPath(env),
    args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedCommand],
    script,
    argumentLine,
  }
}

function createWindowsPowerShellStartSpawn(spec: DaemonSpawnSpec): DaemonSpawnSpec {
  const wrapper = buildWindowsPowerShellStartCommand(
    { command: spec.command, args: spec.args },
    spec.env,
  )
  return {
    command: wrapper.command,
    args: wrapper.args,
    env: spec.env,
    runtimeLabel: `${spec.runtimeLabel}（Windows PowerShell Start-Process 包装）`,
    windowsStartWrapper: true,
  }
}

/**
 * 按入口类型解析 daemon 子进程启动参数：
 * - `.ts`：用 Bun 运行时执行源码入口；
 * - `.cjs`：安装包内 Electron-as-node 入口，复用 process.execPath（安装内 Electron 主程序）
 *   并注入 `ELECTRON_RUN_AS_NODE=1`；Windows 上再包一层 PowerShell `Start-Process`
 *   （见 buildWindowsPowerShellStartCommand），以不继承父句柄的方式分离 daemon。
 */
export function resolveDaemonSpawn(options: ResolveDaemonSpawnOptions): DaemonSpawnSpec {
  const { entryPath, configDir } = options
  const execPath = options.execPath ?? process.execPath
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const args = [entryPath, '--config-dir', configDir]
  const lowerEntry = entryPath.toLowerCase()

  if (lowerEntry.endsWith('.ts')) {
    const runtime = resolveBunRuntime({ execPath, env })
    return {
      command: runtime,
      args,
      env: { ...env },
      runtimeLabel: `Bun 运行时（${runtime}）`,
      windowsStartWrapper: false,
    }
  }
  if (lowerEntry.endsWith('.cjs')) {
    const directSpec: DaemonSpawnSpec = {
      command: execPath,
      args,
      env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
      runtimeLabel: `Electron-as-node 运行时（${execPath}）`,
      windowsStartWrapper: false,
    }
    return platform === 'win32' ? createWindowsPowerShellStartSpawn(directSpec) : directSpec
  }
  throw new Error(`不支持的 proma-daemon 入口类型: ${entryPath}（仅支持 .ts 源码入口与 .cjs 打包入口）`)
}

export interface DaemonSpawnProcessOptions {
  /** 是否让子进程脱离父进程会话组 */
  detached: boolean
  stdio: 'ignore'
  windowsHide: boolean
  env: Record<string, string | undefined>
}

/**
 * 解析 daemon 子进程的 spawn 选项。
 *
 * Windows 上 `detached: true` 会让子进程额外继承父进程的 stdout 管道：daemon 常驻期间，
 * `proma daemon start --json | cat` 或命令替换 `$(proma daemon start --json)` 会等待管道 EOF 而挂起。
 * Windows 本身不需要 POSIX setsid，改用 `detached: false` + `child.unref()`；打包版（Electron-as-node）
 * 由 PowerShell `Start-Process` 包装命令（ShellExecuteEx，不继承可继承句柄）负责分离 daemon，
 * 包装器参数（`-NoProfile`、`-NonInteractive`、`-EncodedCommand` 与 Base64）无需原样传参。
 * 非 Windows 保持 `detached: true`（setsid）。
 */
export function resolveDaemonSpawnOptions(
  platform: NodeJS.Platform,
  env: Record<string, string | undefined>,
): DaemonSpawnProcessOptions {
  return {
    detached: platform !== 'win32',
    stdio: 'ignore',
    windowsHide: true,
    env,
  }
}

interface DaemonChildExit {
  code: number | null
  signal: string | null
}

interface DaemonChildState {
  spawnError: Error | null
  exit: DaemonChildExit | null
}

/**
 * 等待 daemon-control.json 期间是否应提前结束轮询。
 *
 * Windows PowerShell `Start-Process` 包装进程会在 daemon 就绪前退出，其退出（包括退出码）
 * 不代表 daemon 启动失败，必须继续等待发现文件直到超时；spawn 本身失败（如 powershell.exe
 * 无法启动）仍立即终止。非包装模式保持原有逻辑：daemon 子进程提前退出即判定失败。
 */
export function shouldAbortDaemonStartWait(
  childState: DaemonChildState,
  windowsStartWrapper: boolean,
): boolean {
  if (childState.spawnError) return true
  if (windowsStartWrapper) return false
  return childState.exit !== null
}

async function queryRunningDaemon(configDir: string): Promise<{
  discovery: NonNullable<ReturnType<typeof discoverDaemonControl>>
  health: DaemonHealthResult
  detail: DaemonInfoResult
} | null> {
  const discovery = discoverDaemonControl(configDir)
  if (!discovery) return null
  const client = DaemonControlClient.fromDiscoveryRecord(discovery)
  try {
    const [health, detail] = await Promise.all([
      client.rpc<DaemonHealthResult>('daemon.health'),
      client.rpc<DaemonInfoResult>('daemon.info'),
    ])
    return { discovery, health, detail }
  } catch {
    return null
  } finally {
    client.close()
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolveTimer) => setTimeout(resolveTimer, ms))
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function readDaemonLockPid(configDir: string): number | null {
  const lockPath = join(configDir, 'daemon.lock')
  if (!existsSync(lockPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: unknown }
    return typeof parsed.pid === 'number' ? parsed.pid : null
  } catch {
    return null
  }
}

export interface WaitForDaemonStopOptions {
  configDir: string
  pid: number
  token?: string
  timeoutMs?: number
  pollIntervalMs?: number
  isAlive?: (pid: number) => boolean
  readDiscovery?: (configDir: string) => ReturnType<typeof discoverDaemonControl>
  readLockPid?: (configDir: string) => number | null
}

/**
 * 轮询等待目标 Daemon 进程真正退出且不再持有 `daemon.lock` / `daemon-control.json`，
 * 避免 `proma daemon stop && proma daemon start` 串行执行时触发锁冲突。
 */
export async function waitForDaemonStop(
  options: WaitForDaemonStopOptions,
): Promise<{ stopped: boolean; timedOut: boolean }> {
  const {
    configDir,
    pid,
    token,
    timeoutMs = DAEMON_STOP_TIMEOUT_MS,
    pollIntervalMs = DAEMON_STOP_POLL_MS,
    isAlive = isProcessAlive,
    readDiscovery = discoverDaemonControl,
    readLockPid = readDaemonLockPid,
  } = options

  const deadline = Date.now() + timeoutMs
  while (true) {
    const alive = isAlive(pid)
    const lockPid = readLockPid(configDir)
    const discovery = readDiscovery(configDir)
    const lockReleased = lockPid !== pid
    const discoveryCleared =
      discovery === null || discovery.pid !== pid || (token !== undefined && discovery.token !== token)

    if (!alive && lockReleased && discoveryCleared) {
      return { stopped: true, timedOut: false }
    }
    if (Date.now() >= deadline) {
      return { stopped: false, timedOut: true }
    }
    await sleep(pollIntervalMs)
  }
}

register({
  name: 'daemon',
  summary: '管理本机 Proma 后台控制面 / Headless Daemon（start | stop | status）',
  usage: 'daemon <start|stop|status> [--json] [--config-dir DIR] [--dev]',
  async run({ args, pathOpts, json }) {
    const action = args.positionals[0] ?? 'status'
    const configDir = resolveConfigDir(pathOpts)

    if (action === 'status') {
      const running = await queryRunningDaemon(configDir)
      if (!running) {
        if (json) {
          console.log(JSON.stringify({ running: false, configDir }, null, 2))
        } else {
          info(`Proma 后台服务未运行（配置目录: ${configDir}）`)
        }
        return EXIT_OK
      }
      const payload = {
        running: true,
        configDir,
        mode: running.discovery.mode,
        pid: running.health.pid,
        transport: running.discovery.transport,
        endpoint: running.discovery.endpoint,
        uptimeMs: running.health.uptimeMs,
        protocolVersion: running.health.protocolVersion,
        activeWsClients: running.detail.activeWsClients,
        currentSeq: running.health.currentSeq,
      }
      if (json) {
        console.log(JSON.stringify(payload, null, 2))
      } else {
        const modeLabel = payload.mode === 'electron' ? 'Electron 桌面端（内嵌控制面）' : 'Headless Daemon'
        info(`Proma 后台服务运行中：${modeLabel}`)
        info(`  PID:        ${payload.pid}`)
        info(`  端点:       ${payload.transport} (${payload.endpoint})`)
        info(`  运行时长:   ${Math.round(payload.uptimeMs / 1000)}s`)
        info(`  协议版本:   v${payload.protocolVersion}`)
        info(`  WS 客户端:  ${payload.activeWsClients}`)
      }
      return EXIT_OK
    }

    if (action === 'stop') {
      const discovery = discoverDaemonControl(configDir)
      if (!discovery) {
        if (json) {
          console.log(JSON.stringify({ stopped: false, reason: 'not_running', configDir }, null, 2))
        } else {
          info(`未检测到运行中的 Proma 后台服务（配置目录: ${configDir}）`)
        }
        return EXIT_OK
      }

      const client = DaemonControlClient.fromDiscoveryRecord(discovery)
      try {
        await client.rpc('daemon.shutdown')
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        if (json) {
          console.log(JSON.stringify({ stopped: false, error: message }, null, 2))
        } else {
          info(`发送停机请求失败: ${message}`)
        }
        return EXIT_ERROR
      } finally {
        client.close()
      }

      const waitResult = await waitForDaemonStop({
        configDir,
        pid: discovery.pid,
        token: discovery.token,
      })
      if (!waitResult.stopped) {
        const message = `已发送停机请求，但进程（PID: ${discovery.pid}）在 ${DAEMON_STOP_TIMEOUT_MS}ms 内未完全退出`
        if (json) {
          console.log(
            JSON.stringify(
              { stopped: false, timedOut: true, pid: discovery.pid, mode: discovery.mode, error: message },
              null,
              2,
            ),
          )
        } else {
          errorLine(message)
        }
        return EXIT_ERROR
      }

      if (json) {
        console.log(JSON.stringify({ stopped: true, pid: discovery.pid, mode: discovery.mode }, null, 2))
      } else {
        info(`Proma ${discovery.mode === 'electron' ? '桌面端' : 'Headless Daemon'}（PID: ${discovery.pid}）已停止`)
      }
      return EXIT_OK
    }

    if (action === 'start') {
      const existing = await queryRunningDaemon(configDir)
      if (existing) {
        if (json) {
          console.log(
            JSON.stringify(
              {
                started: false,
                alreadyRunning: true,
                pid: existing.health.pid,
                mode: existing.discovery.mode,
                endpoint: existing.discovery.endpoint,
              },
              null,
              2,
            ),
          )
        } else {
          info(
            `Proma 后台服务已在运行（模式: ${existing.discovery.mode}，PID: ${existing.health.pid}，端点: ${existing.discovery.endpoint}）`,
          )
        }
        return EXIT_OK
      }

      const entry = resolveDaemonEntry()

      // 上一次异常退出可能遗留失效的发现文件，用作「本次启动是否已写入新发现」的基准
      const staleDiscovery = discoverDaemonControl(configDir)
      const isFreshDiscovery = (
        candidate: NonNullable<ReturnType<typeof discoverDaemonControl>> | null,
      ): candidate is NonNullable<ReturnType<typeof discoverDaemonControl>> =>
        candidate !== null
        && (staleDiscovery === null
          || candidate.token !== staleDiscovery.token
          || candidate.pid !== staleDiscovery.pid)

      const spawnSpec = resolveDaemonSpawn({ entryPath: entry.path, configDir })
      const runtime = spawnSpec.command
      const child = spawn(
        spawnSpec.command,
        spawnSpec.args,
        resolveDaemonSpawnOptions(process.platform, spawnSpec.env),
      )

      // 启动阶段保持对子进程的引用，以便可靠接收 error / exit 事件；
      // 发现文件就绪后再 unref 让 daemon 脱离当前 CLI 进程生命周期。
      const childState: DaemonChildState = {
        spawnError: null,
        exit: null,
      }
      child.once('error', (err) => {
        childState.spawnError = err
      })
      child.once('exit', (code, signal) => {
        childState.exit = { code, signal }
      })

      let discovered = discoverDaemonControl(configDir)
      for (
        let i = 0;
        i < Math.ceil(DAEMON_START_TIMEOUT_MS / DAEMON_START_POLL_MS) && !isFreshDiscovery(discovered);
        i += 1
      ) {
        if (shouldAbortDaemonStartWait(childState, spawnSpec.windowsStartWrapper)) break
        await sleep(DAEMON_START_POLL_MS)
        discovered = discoverDaemonControl(configDir)
      }

      if (!isFreshDiscovery(discovered)) {
        let reason: string
        if (childState.spawnError) {
          reason = `无法启动 ${spawnSpec.runtimeLabel}: ${childState.spawnError.message}`
        } else if (!spawnSpec.windowsStartWrapper && childState.exit) {
          reason = `daemon 子进程在写入发现文件前退出（exitCode=${String(childState.exit.code)}）`
        } else {
          reason = `等待 daemon-control.json 超时（${DAEMON_START_TIMEOUT_MS}ms）`
          if (!childState.exit) {
            try {
              child.kill()
            } catch {
              // 子进程可能已自行退出
            }
          }
        }
        if (json) {
          console.log(JSON.stringify({ started: false, reason, runtime, configDir }, null, 2))
        } else {
          errorLine(`Proma Headless Daemon 启动失败: ${reason}`)
        }
        return EXIT_ERROR
      }

      child.unref()

      if (json) {
        console.log(
          JSON.stringify(
            {
              started: true,
              pid: discovered.pid,
              transport: discovered.transport,
              endpoint: discovered.endpoint,
              configDir,
            },
            null,
            2,
          ),
        )
      } else {
        info(`Proma Headless Daemon 已启动（PID: ${discovered.pid}，端点: ${discovered.endpoint}）`)
      }
      return EXIT_OK
    }

    throw new UsageError(`未知子命令: ${action}（支持: start | stop | status）`)
  },
})
