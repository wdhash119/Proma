/**
 * Electron 内嵌本地控制面（M6 / M8 策略 1）。
 *
 * 在 Electron 桌面端启动时：
 * 1. 获取 `<configDir>/daemon.lock`（mode: 'electron'），防止与独立 Headless Daemon 并发双写 JSONL 与 IM 长连接；
 * 2. 在平台默认端点（macOS/Linux UDS、Windows Named Pipe）启动 `LocalControlServer` 并绑定 `HostEventSink`；
 * 3. 原子写入 `0600` 权限发现文件 `<configDir>/daemon-control.json`，使 `apps/cli` 或未来 UI 客户端可实时连接运行中的桌面端。
 */

import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  DaemonLockConflictError,
  LocalControlServer,
  acquireDaemonLock,
  getDaemonDiscoveryPath,
  resolveDefaultControlEndpoint,
  type DaemonControlDiscovery,
  type DaemonLockHandle,
} from '@proma/daemon'
import { tryGetHostPlatform } from '@proma/host-platform'
import { app, dialog } from 'electron'
import { getConfigDir } from '@proma/daemon/lib/config-paths'
import { registerCoreControlRpcHandlers } from './control-rpc-handlers'

let activeLock: DaemonLockHandle | null = null
let activeServer: LocalControlServer | null = null
let activeDiscovery: DaemonControlDiscovery | null = null
let activeDiscoveryPath: string | null = null

function writeDiscoveryAtomic(path: string, discovery: DaemonControlDiscovery): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmpPath = `${path}.${process.pid}.tmp`
  writeFileSync(tmpPath, JSON.stringify(discovery, null, 2), { encoding: 'utf8', mode: 0o600 })
  renameSync(tmpPath, path)
}

function cleanupDiscoveryIfOwned(): void {
  if (!activeDiscoveryPath || !activeDiscovery) return
  try {
    const parsed = JSON.parse(readFileSync(activeDiscoveryPath, 'utf8')) as Partial<DaemonControlDiscovery>
    if (parsed.pid === activeDiscovery.pid && parsed.token === activeDiscovery.token) {
      unlinkSync(activeDiscoveryPath)
    }
  } catch {
    // 忽略不存在或已清理
  }
  activeDiscoveryPath = null
  activeDiscovery = null
}

function showLockConflictDialog(error: DaemonLockConflictError): void {
  try {
    dialog.showErrorBox(
      '检测到运行中的 Proma 后台服务',
      `${error.message}\n\n为避免会话索引损坏和 IM 长连接互踢，桌面端未接管后台锁。`,
    )
  } catch {
    /* 忽略弹窗失败 */
  }
}

/**
 * 同步获取 Electron 侧单实例锁（`<configDir>/daemon.lock`）。
 *
 * 必须在任何后台服务启动之前调用（入口 bootstrap 最开始）。
 * 冲突时弹出明确提示并返回 false；不强杀对方进程。重复调用幂等。
 */
export function acquireElectronControlLock(): boolean {
  if (activeLock) return true

  const configDir = getConfigDir()
  try {
    activeLock = acquireDaemonLock({ configDir, mode: 'electron' })
    return true
  } catch (error) {
    if (error instanceof DaemonLockConflictError) {
      console.error(`[控制面] ${error.message}`)
      showLockConflictDialog(error)
      return false
    }
    console.error('[控制面] 获取 daemon.lock 失败:', error)
    try {
      dialog.showErrorBox(
        'Proma 无法获取后台服务锁',
        `${error instanceof Error ? error.message : String(error)}\n\n为避免会话索引损坏，桌面端未启动后台服务。`,
      )
    } catch {
      /* 忽略弹窗失败 */
    }
    return false
  }
}

/**
 * 启动内嵌 LocalControlServer。
 * 锁通常已由 `acquireElectronControlLock()` 在 bootstrap 最开始同步获取；
 * 此处复用该锁（若尚未获取则补取，冲突时提示并返回）。
 */
export async function startElectronControlPlane(): Promise<void> {
  if (activeServer) return
  if (!activeLock && !acquireElectronControlLock()) return
  const lock = activeLock
  if (!lock) return

  const configDir = getConfigDir()
  const { transport, endpoint } = resolveDefaultControlEndpoint(configDir)
  const token = randomBytes(32).toString('hex')
  const platform = tryGetHostPlatform()

  const server = new LocalControlServer({
    transport,
    endpoint,
    token,
    mode: 'electron',
    appVersion: typeof app?.getVersion === 'function' ? app.getVersion() : '0.0.0',
    startedAt: lock.record.startedAt,
    eventSink: platform?.events,
    onShutdownRequest: () => {
      app.quit()
    },
  })
  const registeredMethods = registerCoreControlRpcHandlers(server)

  try {
    const boundEndpoint = await server.start()
    const discovery: DaemonControlDiscovery = {
      version: 1,
      pid: lock.record.pid,
      transport: server.currentTransport,
      endpoint: boundEndpoint,
      token,
      startedAt: lock.record.startedAt,
      mode: 'electron',
    }
    const discoveryPath = getDaemonDiscoveryPath(configDir)
    writeDiscoveryAtomic(discoveryPath, discovery)

    activeServer = server
    activeDiscovery = discovery
    activeDiscoveryPath = discoveryPath
    console.log(
      `[控制面] Electron 内嵌 LocalControlServer 已启动（${server.currentTransport}: ${boundEndpoint}，已注册 ${registeredMethods.length} 个核心 RPC）`,
    )
  } catch (error) {
    await server.stop().catch(() => {})
    cleanupElectronControlPlaneSync()
    throw error
  }
}

/**
 * 同步清理发现文件与 daemon.lock（退出路径必须同步完成，重复调用幂等）。
 * 只负责磁盘侧清理，不触碰异步的 LocalControlServer。
 */
export function cleanupElectronControlPlaneSync(): void {
  cleanupDiscoveryIfOwned()
  const lock = activeLock
  activeLock = null
  if (lock) {
    try {
      lock.release()
    } catch (error) {
      console.error('[控制面] 释放 daemon.lock 失败:', error)
    }
  }
}

/** 退出前关闭内嵌控制面：先同步释放锁与发现文件，再异步停 server（幂等） */
export async function stopElectronControlPlane(): Promise<void> {
  const server = activeServer
  activeServer = null
  cleanupElectronControlPlaneSync()
  if (server) {
    try {
      await server.stop()
    } catch (error) {
      console.error('[控制面] 关闭内嵌 LocalControlServer 失败:', error)
    }
  }
}
