/**
 * Proma 宿主平台契约定义（零 Electron 依赖）。
 *
 * Step 1A 将原散落在 apps/electron/src/main/lib/ 中的 Electron API 调用
 * 收口至本包定义的稳定接口，使同一套后端服务可无缝运行于 Electron 桌面端、
 * 独立 Headless Daemon 或纯 Bun/Node 单元测试中。
 */

export type HostKind = 'electron' | 'headless' | 'test'

export interface HostRuntimeInfo {
  readonly kind: HostKind
  readonly isPackaged: boolean
  readonly appVersion: string
  readonly resourcesDir: string
  readonly tempDir: string
  readonly userDataDir: string
  readonly appPath: string
}

export type SecretScheme =
  | 'electron-safe-storage'
  | 'proma-v2-keychain'
  | 'plaintext-fallback'

export interface SecretStore {
  isAvailable(): boolean
  encryptString(plain: string): Buffer
  decryptString(cipher: Buffer): string
  /** 当前写入驱动格式，支持 safeStorage -> proma-enc:v2 渐进迁移 */
  readonly scheme: SecretScheme
}

export type HostEventListener = (channel: string, payload: unknown) => void

export interface HostEventSink {
  /** 向所有已连接的视图客户端广播事件（Electron 窗口 / WS 客户端） */
  broadcast(channel: string, payload?: unknown): void
  /** 注册非 Electron 订阅者（供 LocalControlServer / 测试使用），返回取消订阅函数 */
  subscribe(listener: HostEventListener): () => void
}

export interface StreamClientHandle {
  readonly id: string
  isAlive(): boolean
  send(channel: string, payload: unknown): void
  onClosed(listener: () => void): () => void
}

export interface ExternalOpener {
  openUrl(url: string): Promise<void>
  openPath(absPath: string): Promise<string>
}

export interface NotificationPayload {
  title: string
  body: string
  /** 静默通知：不播放提示音/不触发系统提醒动效 */
  silent?: boolean
  onClick?: () => void
}

export interface NotificationService {
  isSupported(): boolean
  show(payload: NotificationPayload): void
}

export type SleepBlockerType = 'prevent-app-suspension' | 'prevent-display-sleep'

export interface PowerService {
  onResume(listener: () => void): () => void
  onUnlockScreen(listener: () => void): () => void
  getSystemIdleTimeSeconds(): number
  startSleepBlocker(type: SleepBlockerType): number
  stopSleepBlocker(id: number): void
  isSleepBlockerStarted(id: number): boolean
}

export interface RuntimeMessageEndpoint {
  postMessage(message: unknown): void
  onMessage(listener: (data: unknown) => void): () => void
  close(): void
}

export interface SpawnedRuntimeProcess {
  readonly pid: number | null
  readonly endpoint: RuntimeMessageEndpoint
  onExit(listener: (code: number | null) => void): () => void
  kill(): void
}

export interface RuntimeLaunchOptions {
  entryPath: string
  serviceName: string
  bootstrapType: string
  protocolVersion?: number
  env?: NodeJS.ProcessEnv
}

export interface RuntimeProcessLauncher {
  launch(options: RuntimeLaunchOptions): Promise<SpawnedRuntimeProcess>
}

export interface HostPlatform {
  readonly runtime: HostRuntimeInfo
  readonly secrets: SecretStore
  readonly events: HostEventSink
  readonly external: ExternalOpener
  readonly notifications: NotificationService
  readonly power: PowerService
  readonly launcher: RuntimeProcessLauncher
}
