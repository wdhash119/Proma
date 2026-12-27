/**
 * Electron 宿主平台实现（仅驻留在 apps/electron 壳层）。
 *
 * 将 Electron 的 app / BrowserWindow / Notification / powerMonitor /
 * powerSaveBlocker / safeStorage / shell / utilityProcess 适配为
 * @proma/host-platform 的标准接口。
 */

import {
  app,
  BrowserWindow,
  clipboard,
  Notification,
  powerMonitor,
  powerSaveBlocker,
  safeStorage,
  shell,
  utilityProcess,
  type WebContents,
} from 'electron'
import {
  configureHostPlatform,
  createInMemoryEventSink,
  registerHostPlatformFallback,
  tryGetHostPlatform,
  type ExternalOpener,
  type HostEventSink,
  type HostPlatform,
  type HostRuntimeInfo,
  type NotificationPayload,
  type NotificationService,
  type PowerService,
  type RuntimeLaunchOptions,
  type RuntimeMessageEndpoint,
  type RuntimeProcessLauncher,
  type SecretStore,
  type SleepBlockerType,
  type SpawnedRuntimeProcess,
  type StreamClientHandle,
} from '@proma/host-platform'
import {
  setMainRendererProvider,
  type MainRendererProvider,
} from '@proma/daemon/lib/main-renderer-provider'
import { getMainWindow as getStoredMainWindow } from '@proma/daemon/lib/main-window-store'
import { setTextOutputHost, type TextOutputHost } from '../lib/text-output-host'

const webContentsHandleCache = new WeakMap<WebContents, StreamClientHandle>()

/**
 * 将 Electron `WebContents` 包装为稳定的 `StreamClientHandle` 实例。
 * 通过 WeakMap 保证同一 `WebContents` 始终返回同一对象引用，兼容可见会话追踪逻辑。
 */
export function wrapWebContentsAsStreamClient(wc: WebContents): StreamClientHandle {
  const cached = webContentsHandleCache.get(wc)
  if (cached) return cached

  const handle: StreamClientHandle = {
    id: `wc:${wc.id}`,
    isAlive(): boolean {
      return !wc.isDestroyed()
    },
    send(channel: string, payload: unknown): void {
      if (!wc.isDestroyed()) {
        wc.send(channel, payload)
      }
    },
    onClosed(listener: () => void): () => void {
      if (wc.isDestroyed()) {
        return () => {}
      }
      wc.once('destroyed', listener)
      return () => {
        if (!wc.isDestroyed()) {
          wc.removeListener('destroyed', listener)
        }
      }
    },
  }

  webContentsHandleCache.set(wc, handle)
  return handle
}

function createElectronEventSink(): HostEventSink {
  const memorySink = createInMemoryEventSink()
  return {
    broadcast(channel: string, payload?: unknown): void {
      // 1. 广播给所有存活的 Electron 窗口
      if (typeof BrowserWindow?.getAllWindows === 'function') {
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
            if (payload === undefined) {
              win.webContents.send(channel)
            } else {
              win.webContents.send(channel, payload)
            }
          }
        }
      }
      // 2. 同时通知非 Electron 订阅者（供 LocalControlServer WS 实时同步）
      memorySink.broadcast(channel, payload)
    },
    subscribe(listener: (channel: string, payload: unknown) => void): () => void {
      return memorySink.subscribe(listener)
    },
  }
}

function createElectronSecretStore(): SecretStore {
  return {
    scheme: 'electron-safe-storage',
    isAvailable(): boolean {
      return typeof safeStorage?.isEncryptionAvailable === 'function'
        ? safeStorage.isEncryptionAvailable()
        : false
    },
    encryptString(plain: string): Buffer {
      return safeStorage.encryptString(plain)
    },
    decryptString(cipher: Buffer): string {
      return safeStorage.decryptString(cipher)
    },
  }
}

function createElectronExternalOpener(): ExternalOpener {
  return {
    async openUrl(url: string): Promise<void> {
      await shell.openExternal(url)
    },
    async openPath(absPath: string): Promise<string> {
      return await shell.openPath(absPath)
    },
  }
}

function createElectronNotificationService(): NotificationService {
  return {
    isSupported(): boolean {
      return typeof Notification?.isSupported === 'function' ? Notification.isSupported() : false
    },
    show(payload: NotificationPayload): void {
      const notification = new Notification({
        title: payload.title,
        body: payload.body,
        silent: payload.silent,
      })
      if (payload.onClick) {
        notification.on('click', payload.onClick)
      }
      notification.show()
    },
  }
}

function createElectronPowerService(): PowerService {
  return {
    onResume(listener: () => void): () => void {
      powerMonitor.on('resume', listener)
      return () => {
        powerMonitor.removeListener('resume', listener)
      }
    },
    onUnlockScreen(listener: () => void): () => void {
      powerMonitor.on('unlock-screen', listener)
      return () => {
        powerMonitor.removeListener('unlock-screen', listener)
      }
    },
    getSystemIdleTimeSeconds(): number {
      return powerMonitor.getSystemIdleTime()
    },
    startSleepBlocker(type: SleepBlockerType): number {
      return powerSaveBlocker.start(type)
    },
    stopSleepBlocker(id: number): void {
      powerSaveBlocker.stop(id)
    },
    isSleepBlockerStarted(id: number): boolean {
      return powerSaveBlocker.isStarted(id)
    },
  }
}

function createElectronRuntimeProcessLauncher(): RuntimeProcessLauncher {
  return {
    async launch(options: RuntimeLaunchOptions): Promise<SpawnedRuntimeProcess> {
      const child = utilityProcess.fork(options.entryPath, [], {
        serviceName: options.serviceName,
        env: options.env,
        stdio: 'pipe',
      })

      const messageListeners = new Set<(data: unknown) => void>()
      const exitListeners = new Set<(code: number | null) => void>()

      child.on('message', (data) => {
        for (const listener of Array.from(messageListeners)) {
          listener(data)
        }
      })

      child.once('exit', (code) => {
        for (const listener of Array.from(exitListeners)) {
          listener(code)
        }
      })

      const endpoint: RuntimeMessageEndpoint = {
        postMessage(message: unknown): void {
          child.postMessage(message)
        },
        onMessage(listener: (data: unknown) => void): () => void {
          messageListeners.add(listener)
          return () => {
            messageListeners.delete(listener)
          }
        },
        close(): void {
          messageListeners.clear()
        },
      }

      endpoint.postMessage({
        type: options.bootstrapType,
        protocolVersion: options.protocolVersion ?? 1,
      })

      return {
        pid: child.pid ?? null,
        endpoint,
        onExit(listener: (code: number | null) => void): () => void {
          exitListeners.add(listener)
          return () => {
            exitListeners.delete(listener)
          }
        },
        kill(): void {
          child.kill()
        },
      }
    },
  }
}

function createElectronRuntimeInfo(): HostRuntimeInfo {
  // 字段全部使用动态 getter：平台对象在 app ready / app.setPath('userData') 之前初始化，
  // 若在创建时求值会固化旧路径（尤其 dev 模式的 userData 隔离目录）。
  return {
    kind: 'electron',
    get isPackaged(): boolean {
      return Boolean(app?.isPackaged)
    },
    get appVersion(): string {
      return typeof app?.getVersion === 'function' ? app.getVersion() : '0.0.0'
    },
    get resourcesDir(): string {
      return typeof process.resourcesPath === 'string' && process.resourcesPath
        ? process.resourcesPath
        : process.cwd()
    },
    get tempDir(): string {
      return typeof app?.getPath === 'function' ? app.getPath('temp') : '/tmp'
    },
    get userDataDir(): string {
      return typeof app?.getPath === 'function' ? app.getPath('userData') : process.cwd()
    },
    get appPath(): string {
      return typeof app?.getAppPath === 'function' ? app.getAppPath() : process.cwd()
    },
  }
}

export function createElectronHostPlatform(): HostPlatform {
  return {
    runtime: createElectronRuntimeInfo(),
    secrets: createElectronSecretStore(),
    events: createElectronEventSink(),
    external: createElectronExternalOpener(),
    notifications: createElectronNotificationService(),
    power: createElectronPowerService(),
    launcher: createElectronRuntimeProcessLauncher(),
  }
}

/** 主渲染器窗口判定：排除数据页与独立工具窗口（快捷任务 / 语音听写）。 */
function isMainRendererWindow(win: BrowserWindow): boolean {
  if (win.isDestroyed()) return false
  const url = win.webContents.getURL()
  if (!url) return false
  if (url.startsWith('data:')) return false
  return !url.includes('window=quick-task')
    && !url.includes('window=voice-dictation')
}

/** 基于 BrowserWindow 的主渲染器 WebContents 提供者（仅 Electron 宿主使用）。 */
export function createElectronMainRendererProvider(): MainRendererProvider {
  return {
    getMainRendererWebContents(): WebContents | null {
      const win = BrowserWindow.getAllWindows().find(isMainRendererWindow)
      return win && !win.webContents.isDestroyed() ? win.webContents : null
    },
  }
}

/**
 * 文本输出宿主（仅 Electron 宿主使用）。
 * 聚焦判定与原 text-output-service 内的 `BrowserWindow.getFocusedWindow() === getMainWindow()` 等价
 * （getMainWindow 即 main-window-store 的同一个读取器），剪贴板直接用 Electron clipboard。
 */
export function createElectronTextOutputHost(): TextOutputHost {
  return {
    isMainWindowFocused(): boolean {
      return BrowserWindow.getFocusedWindow() === getStoredMainWindow()
    },
    writeClipboardText(text: string): boolean {
      clipboard.writeText(text)
      return true
    },
  }
}

/**
 * 在 Electron 主进程入口最早期调用：显式安装 ElectronHostPlatform。
 */
export function initElectronHostPlatform(): HostPlatform {
  const platform = createElectronHostPlatform()
  configureHostPlatform(platform)
  setMainRendererProvider(createElectronMainRendererProvider())
  setTextOutputHost(createElectronTextOutputHost())
  return platform
}

/**
 * 注册懒回退（仅当旧单测直接导入业务模块、未走 main/index.ts 启动时触发）。
 */
export function ensureElectronHostPlatformFallback(): void {
  if (!tryGetHostPlatform()) {
    registerHostPlatformFallback(() => createElectronHostPlatform())
    setMainRendererProvider(createElectronMainRendererProvider())
    setTextOutputHost(createElectronTextOutputHost())
  }
}
