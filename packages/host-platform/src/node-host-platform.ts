/**
 * 纯 Node / Bun 默认 HostPlatform 实现（零 Electron 依赖）。
 *
 * 供独立 Headless Daemon 与纯 Bun 单元测试使用：
 * - 事件总线：仅内存订阅分发（可挂载 LocalControlServer WS 转发）；
 * - 密钥存储：默认提供 `proma-enc:v2` 编解码与可用性声明；无头模式下遇到旧 Electron 密文会明确报错；
 * - 外部链接：macOS `open` / Windows `cmd /c start` / Linux `xdg-open`；
 * - 隔离进程：基于 `node:child_process.fork` + IPC 通道实现 `RuntimeProcessLauncher`。
 */

import { fork, spawn } from 'node:child_process'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import type {
  ExternalOpener,
  HostEventListener,
  HostEventSink,
  HostKind,
  HostPlatform,
  HostRuntimeInfo,
  NotificationService,
  PowerService,
  RuntimeLaunchOptions,
  RuntimeMessageEndpoint,
  RuntimeProcessLauncher,
  SecretStore,
  SleepBlockerType,
  SpawnedRuntimeProcess,
} from './types'

export function createInMemoryEventSink(): HostEventSink {
  const listeners = new Set<HostEventListener>()
  return {
    broadcast(channel: string, payload?: unknown): void {
      for (const listener of Array.from(listeners)) {
        try {
          listener(channel, payload)
        } catch {
          // 单个订阅者异常不应影响其他订阅者接收广播
        }
      }
    },
    subscribe(listener: HostEventListener): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export function createUnavailableSecretStore(): SecretStore {
  return {
    scheme: 'plaintext-fallback',
    isAvailable(): boolean {
      return false
    },
    encryptString(_plain: string): Buffer {
      throw new Error('当前无头宿主未配置可用 SecretStore，请配置 proma-enc:v2 主密钥。')
    },
    decryptString(_cipher: Buffer): string {
      throw new Error('当前无头宿主未配置可用 SecretStore，无法解密旧版密文。')
    },
  }
}

export function createNodeExternalOpener(): ExternalOpener {
  async function execDetached(cmd: string, args: string[]): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      try {
        const child = spawn(cmd, args, {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        })
        child.once('error', reject)
        child.unref()
        resolve()
      } catch (err) {
        reject(err)
      }
    })
  }

  return {
    async openUrl(url: string): Promise<void> {
      if (process.platform === 'darwin') {
        await execDetached('open', [url])
      } else if (process.platform === 'win32') {
        await execDetached('cmd', ['/c', 'start', '', url])
      } else {
        await execDetached('xdg-open', [url])
      }
    },
    async openPath(absPath: string): Promise<string> {
      try {
        if (process.platform === 'darwin') {
          await execDetached('open', [absPath])
        } else if (process.platform === 'win32') {
          await execDetached('cmd', ['/c', 'start', '', absPath])
        } else {
          await execDetached('xdg-open', [absPath])
        }
        return ''
      } catch (err) {
        return err instanceof Error ? err.message : String(err)
      }
    },
  }
}

export function createNoopNotificationService(): NotificationService {
  return {
    isSupported(): boolean {
      return false
    },
    show(): void {
      // 无头环境默认静默忽略系统弹窗通知
    },
  }
}

export function createNoopPowerService(): PowerService {
  let nextBlockerId = 1
  const activeBlockers = new Map<number, SleepBlockerType>()
  return {
    onResume(): () => void {
      return () => {}
    },
    onUnlockScreen(): () => void {
      return () => {}
    },
    getSystemIdleTimeSeconds(): number {
      return 0
    },
    startSleepBlocker(type: SleepBlockerType): number {
      const id = nextBlockerId++
      activeBlockers.set(id, type)
      return id
    },
    stopSleepBlocker(id: number): void {
      activeBlockers.delete(id)
    },
    isSleepBlockerStarted(id: number): boolean {
      return activeBlockers.has(id)
    },
  }
}

/**
 * 基于 `child_process.fork` + IPC 通道的隔离运行时进程启动器。
 * 供 Headless Daemon 与纯 Bun 集成测试拉起 `agent-runtime` / `terminal-runtime`。
 */
export function createNodeRuntimeProcessLauncher(): RuntimeProcessLauncher {
  return {
    async launch(options: RuntimeLaunchOptions): Promise<SpawnedRuntimeProcess> {
      const child = fork(options.entryPath, [], {
        env: {
          ...process.env,
          ...options.env,
          PROMA_RUNTIME_SERVICE_NAME: options.serviceName,
          PROMA_RUNTIME_BOOTSTRAP_TYPE: options.bootstrapType,
          PROMA_RUNTIME_PROTOCOL_VERSION: String(options.protocolVersion ?? 1),
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      })

      const messageListeners = new Set<(data: unknown) => void>()
      const exitListeners = new Set<(code: number | null) => void>()
      let hasExited = false
      let exitCode: number | null = null

      const emitExit = (code: number | null): void => {
        if (hasExited) return
        hasExited = true
        exitCode = code
        for (const listener of Array.from(exitListeners)) {
          try {
            listener(code)
          } catch {
            // 单个退出监听器异常不应影响其他监听器
          }
        }
      }

      child.on('message', (data) => {
        for (const listener of Array.from(messageListeners)) {
          try {
            listener(data)
          } catch {
            // 单个消息监听器异常不应中断 IPC 分发
          }
        }
      })

      child.once('exit', (code) => emitExit(code))
      child.on('error', () => {
        // fork 失败（如入口不存在或运行时不可用）不会总是触发 exit，需要主动收束
        emitExit(-1)
      })

      const postToChild = (message: unknown): void => {
        if (!child.connected) return
        try {
          child.send(message as Parameters<typeof child.send>[0])
        } catch {
          // 通道刚好关闭时忽略；调用方通过 exit 事件感知进程终止
        }
      }

      const endpoint: RuntimeMessageEndpoint = {
        postMessage(message: unknown): void {
          postToChild(message)
        },
        onMessage(listener: (data: unknown) => void): () => void {
          messageListeners.add(listener)
          return () => {
            messageListeners.delete(listener)
          }
        },
        close(): void {
          messageListeners.clear()
          if (child.connected) {
            try {
              child.disconnect()
            } catch {
              // 通道已关闭
            }
          }
        },
      }

      // 立即发送 bootstrap 握手，与 Electron utilityProcess 协议保持对称
      postToChild({
        type: options.bootstrapType,
        protocolVersion: options.protocolVersion ?? 1,
      })

      return {
        pid: child.pid ?? null,
        endpoint,
        onExit(listener: (code: number | null) => void): () => void {
          if (hasExited) {
            listener(exitCode)
            return () => {}
          }
          exitListeners.add(listener)
          return () => {
            exitListeners.delete(listener)
          }
        },
        kill(): void {
          if (!child.killed) {
            try {
              child.kill()
            } catch {
              // 进程可能已经退出
            }
          }
        },
      }
    },
  }
}

export interface CreateNodeHostPlatformOptions {
  kind?: HostKind
  appVersion?: string
  resourcesDir?: string
  tempDir?: string
  userDataDir?: string
  appPath?: string
  isPackaged?: boolean
  secrets?: SecretStore
  events?: HostEventSink
  external?: ExternalOpener
  notifications?: NotificationService
  power?: PowerService
  launcher?: RuntimeProcessLauncher
}

export function createNodeHostPlatform(
  options: CreateNodeHostPlatformOptions = {},
): HostPlatform {
  const runtime: HostRuntimeInfo = {
    kind: options.kind ?? 'headless',
    isPackaged: options.isPackaged ?? false,
    appVersion: options.appVersion ?? '0.0.0',
    resourcesDir: options.resourcesDir ?? process.cwd(),
    tempDir: options.tempDir ?? tmpdir(),
    userDataDir: options.userDataDir ?? join(homedir(), '.proma'),
    appPath: options.appPath ?? process.cwd(),
  }

  return {
    runtime,
    secrets: options.secrets ?? createUnavailableSecretStore(),
    events: options.events ?? createInMemoryEventSink(),
    external: options.external ?? createNodeExternalOpener(),
    notifications: options.notifications ?? createNoopNotificationService(),
    power: options.power ?? createNoopPowerService(),
    launcher: options.launcher ?? createNodeRuntimeProcessLauncher(),
  }
}
