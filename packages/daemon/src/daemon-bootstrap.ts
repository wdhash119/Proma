/**
 * Headless Daemon 引导器（M6）。
 *
 * 提炼自 `apps/electron/src/main/index.ts` 的无头启动序列（去除窗口/托盘/菜单/快捷键）：
 * 1. 初始化 `NodeHostPlatform`（挂载 proma-enc:v2 主密钥提供者）；
 * 2. 获取 `<configDir>/daemon.lock` 单实例互斥锁；
 * 3. 依次执行可注入的后台服务启动钩子；此阶段仅在内存中维护 discovery 草稿，不落盘；
 * 4. `onStart` 成功后原子写入 `0600` 权限发现文件 `<configDir>/daemon-control.json`（随机 256-bit Token）；
 *    启动钩子可通过 `ctx.updateDiscovery(partial)` 修正 transport/endpoint（如 Named Pipe 回退 tcp-loopback）；
 * 5. 注册 `SIGINT` / `SIGTERM` 优雅停机（按最终 discovery 清理控制面发现文件与锁）。
 */

import { createHash, randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  configureHostPlatform,
  createNodeHostPlatform,
  createPlatformMasterKeyProvider,
  createSecretCodec,
  createUnavailableSecretStore,
  type HostPlatform,
} from '@proma/host-platform'
import { acquireDaemonLock, type DaemonLockHandle, type DaemonRunMode } from './daemon-lock'
import { renameFileWithRetry } from './lib/safe-file'

export type ControlTransport = 'uds' | 'named-pipe' | 'tcp-loopback'

export interface DaemonControlDiscovery {
  readonly version: 1
  readonly pid: number
  readonly transport: ControlTransport
  readonly endpoint: string
  readonly token: string
  readonly startedAt: number
  readonly mode: DaemonRunMode
}

/** `ctx.updateDiscovery` 允许修正的字段：仅传输与端点，PID / Token / 启动时间不可变 */
export type DaemonDiscoveryUpdate = Partial<
  Pick<DaemonControlDiscovery, 'transport' | 'endpoint'>
>

export interface DaemonBootstrapOptions {
  /** 配置根目录（默认 `PROMA_CONFIG_DIR` 或 `~/.proma`） */
  configDir?: string
  /** 运行模式（默认 `headless`） */
  mode?: DaemonRunMode
  /** 应用版本号 */
  appVersion?: string
  /** 显式指定控制面 endpoint（可选，缺省按平台生成 UDS / Named Pipe） */
  controlEndpoint?: string
  /** 显式指定传输类型 */
  controlTransport?: ControlTransport
  /** 是否注册进程信号（SIGINT/SIGTERM）监听（默认 true；测试可传 false） */
  registerSignals?: boolean
  /**
   * 优雅停机完成后的强退兜底超时（ms）。
   * 防止残留的 Bridge WebSocket / timer 阻止事件循环自然退出导致无锁僵尸进程。
   * 默认：当 `registerSignals !== false` 时为 5000ms，测试模式（`registerSignals: false`）下为 0（禁用）。
   */
  forceExitTimeoutMs?: number
  /** 后台服务启动钩子（供运行时/Bridge/调度器/LocalControlServer 挂载） */
  onStart?: (ctx: DaemonContext) => Promise<void> | void
  /** 后台服务停机钩子（按注册逆序清理资源） */
  onStop?: (ctx: DaemonContext) => Promise<void> | void
}

export interface DaemonContext {
  readonly configDir: string
  readonly mode: DaemonRunMode
  readonly platform: HostPlatform
  readonly lock: DaemonLockHandle
  /** 当前生效的 discovery（含 `updateDiscovery` 修正后的 transport/endpoint） */
  readonly discovery: DaemonControlDiscovery
  readonly discoveryPath: string
  /**
   * 更新最终 discovery 中的传输与端点（PID / Token 保持不变）。
   * 启动钩子阶段只改内存，由 bootstrap 在 `onStart` 成功后统一落盘；
   * 发现文件已写入后调用则立即原子重写。
   */
  updateDiscovery(update: DaemonDiscoveryUpdate): DaemonControlDiscovery
  shutdown(reason?: string): Promise<void>
}

export function resolveDefaultConfigDir(): string {
  return process.env.PROMA_CONFIG_DIR || join(homedir(), '.proma')
}

export function getDaemonDiscoveryPath(configDir: string): string {
  return join(configDir, 'daemon-control.json')
}

export function resolveDefaultControlEndpoint(configDir: string): {
  transport: ControlTransport
  endpoint: string
} {
  if (process.platform === 'win32') {
    const hash = createHash('sha256').update(configDir).digest('hex').slice(0, 12)
    return {
      transport: 'named-pipe',
      endpoint: `\\\\.\\pipe\\proma-daemon-${hash}`,
    }
  }
  return {
    transport: 'uds',
    endpoint: join(configDir, 'daemon.sock'),
  }
}

/**
 * 原子写入 `daemon-control.json`（0600 权限）。
 *
 * 使用 `wx` 独占创建不可预测临时文件并通过 `renameFileWithRetry` 覆盖目标，
 * 避免 Windows 上与 CLI 每 100ms 轮询 `readFileSync` 争用抛 EPERM/EACCES，
 * 同时防止同目录 symlink 劫持。
 */
export function writeDiscoveryFileAtomic(discoveryPath: string, discovery: DaemonControlDiscovery): void {
  const dir = dirname(discoveryPath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stem = basename(discoveryPath)
  let tmpPath = ''
  let fd = -1
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const candidate = join(dir, `.${stem}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`)
    try {
      fd = openSync(candidate, 'wx', 0o600)
      tmpPath = candidate
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'EEXIST') continue
      throw error
    }
  }
  if (fd === -1 || !tmpPath) {
    throw new Error(`无法为发现文件创建临时文件: ${discoveryPath}`)
  }

  let fdOpen = true
  try {
    writeFileSync(fd, JSON.stringify(discovery, null, 2), 'utf8')
    closeSync(fd)
    fdOpen = false
    renameFileWithRetry(tmpPath, discoveryPath)
  } catch (error) {
    if (fdOpen) {
      try {
        closeSync(fd)
      } catch {
        // 忽略
      }
    }
    try {
      unlinkSync(tmpPath)
    } catch {
      // 忽略
    }
    throw error
  }
}

export function readDaemonDiscovery(configDir: string): DaemonControlDiscovery | null {
  const discoveryPath = getDaemonDiscoveryPath(configDir)
  if (!existsSync(discoveryPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(discoveryPath, 'utf8')) as Partial<DaemonControlDiscovery>
    if (
      parsed.version !== 1
      || typeof parsed.pid !== 'number'
      || typeof parsed.endpoint !== 'string'
      || typeof parsed.token !== 'string'
      || typeof parsed.startedAt !== 'number'
      || (parsed.mode !== 'headless' && parsed.mode !== 'electron')
      || (parsed.transport !== 'uds' && parsed.transport !== 'named-pipe' && parsed.transport !== 'tcp-loopback')
    ) {
      return null
    }
    return parsed as DaemonControlDiscovery
  } catch {
    return null
  }
}

function cleanupDiscoveryIfOwned(discoveryPath: string, own: DaemonControlDiscovery): void {
  try {
    const content = readFileSync(discoveryPath, 'utf8')
    const parsed = JSON.parse(content) as Partial<DaemonControlDiscovery>
    if (parsed.pid === own.pid && parsed.token === own.token) {
      unlinkSync(discoveryPath)
    }
  } catch {
    // 忽略不存在或已清理
  }
}

/**
 * 启动 Proma Headless Daemon 生命周期骨架。
 */
export async function startDaemonBootstrap(options: DaemonBootstrapOptions = {}): Promise<DaemonContext> {
  const configDir = options.configDir ?? resolveDefaultConfigDir()
  const mode: DaemonRunMode = options.mode ?? 'headless'
  const registerSignals = options.registerSignals ?? true
  const forceExitTimeoutMs = options.forceExitTimeoutMs ?? (registerSignals ? 5_000 : 0)

  // 1. 获取单实例互斥锁（冲突直接抛出，避免污染全局 HostPlatform 或写坏发现文件）
  const lock = acquireDaemonLock({ configDir, mode })

  // 2. 初始化 NodeHostPlatform 与 proma-enc:v2 主密钥提供者（既有 0600 文件优先，其次 OS 原生存储）
  const masterKeyProvider = createPlatformMasterKeyProvider({ configDir })
  const fallbackStore = createUnavailableSecretStore()
  const codec = createSecretCodec({
    legacyStore: fallbackStore,
    masterKeyProvider,
    preferV2Write: true,
  })

  const platform = createNodeHostPlatform({
    kind: mode === 'electron' ? 'electron' : 'headless',
    appVersion: options.appVersion ?? '0.1.0',
    userDataDir: configDir,
    secrets: {
      scheme: 'proma-v2-keychain',
      isAvailable(): boolean {
        return masterKeyProvider.isAvailable
          ? masterKeyProvider.isAvailable()
          : masterKeyProvider.getKey() !== null
      },
      encryptString(plain: string): Buffer {
        return Buffer.from(codec.encode(plain), 'utf8')
      },
      decryptString(cipher: Buffer): string {
        return codec.decode(cipher.toString('utf8'))
      },
    },
  })
  configureHostPlatform(platform)

  // 3. 在内存中准备 discovery（`onStart` 成功后才会原子写入发现文件）
  const defaultEndpoint = resolveDefaultControlEndpoint(configDir)
  let currentDiscovery: DaemonControlDiscovery = {
    version: 1,
    pid: lock.record.pid,
    transport: options.controlTransport ?? defaultEndpoint.transport,
    endpoint: options.controlEndpoint ?? defaultEndpoint.endpoint,
    token: randomBytes(32).toString('hex'),
    startedAt: lock.record.startedAt,
    mode,
  }
  const discoveryPath = getDaemonDiscoveryPath(configDir)
  let discoveryWritten = false

  let stopping = false
  let stopPromise: Promise<void> | null = null

  const ctx: DaemonContext = {
    configDir,
    mode,
    platform,
    lock,
    get discovery(): DaemonControlDiscovery {
      return currentDiscovery
    },
    discoveryPath,
    updateDiscovery: (update: DaemonDiscoveryUpdate): DaemonControlDiscovery => {
      currentDiscovery = {
        ...currentDiscovery,
        transport: update.transport ?? currentDiscovery.transport,
        endpoint: update.endpoint ?? currentDiscovery.endpoint,
      }
      if (discoveryWritten) {
        writeDiscoveryFileAtomic(discoveryPath, currentDiscovery)
      }
      return currentDiscovery
    },
    shutdown: (reason = 'manual') => {
      if (stopPromise) return stopPromise
      stopping = true
      stopPromise = (async () => {
        console.log(`[proma-daemon] 正在优雅停机（原因：${reason}）...`)
        try {
          await options.onStop?.(ctx)
        } finally {
          if (discoveryWritten) {
            cleanupDiscoveryIfOwned(discoveryPath, currentDiscovery)
          }
          lock.release()
          detachSignals()
          if (forceExitTimeoutMs > 0 && reason !== 'startup_failed') {
            const exitTimer = setTimeout(() => {
              console.warn(`[proma-daemon] 停机后仍有残留句柄阻止退出（>${forceExitTimeoutMs}ms），强制结束进程`)
              process.exit(0)
            }, forceExitTimeoutMs)
            exitTimer.unref?.()
          }
        }
      })()
      return stopPromise
    },
  }

  const onSigInt = (): void => {
    if (!stopping) void ctx.shutdown('SIGINT')
  }
  const onSigTerm = (): void => {
    if (!stopping) void ctx.shutdown('SIGTERM')
  }

  function detachSignals(): void {
    if (!registerSignals) return
    process.off('SIGINT', onSigInt)
    process.off('SIGTERM', onSigTerm)
  }

  if (registerSignals) {
    process.on('SIGINT', onSigInt)
    process.on('SIGTERM', onSigTerm)
  }

  try {
    await options.onStart?.(ctx)
  } catch (error) {
    await ctx.shutdown('startup_failed')
    throw error
  }

  // 4. `onStart` 成功后才原子写入最终 discovery（0600 权限），避免启动失败留下虚假发现文件
  writeDiscoveryFileAtomic(discoveryPath, currentDiscovery)
  discoveryWritten = true

  return ctx
}
