/**
 * 环境类模块 mock 单点注册（electron / node:os / qrcode）
 *
 * ## 为什么需要这个模块
 *
 * Bun 的 `mock.module` 是**进程级全局注册表**，实测语义（bun 1.4.x）：
 *
 * 1. 同一模块名可以重复注册，后注册的覆盖先注册的；
 * 2. 覆盖只对**之后**加载的模块生效，已加载的模块保持当时的绑定（模块缓存不会失效）；
 * 3. 注册跨测试文件永久存在。`mock.restore()` 实测也不会撤销已注册的模块 mock（实测于
 *    bun 1.4.5：restore 之后新加载的模块拿到的仍是注册的 mock）。
 *
 * 于是各测试文件各自 `mock.module('electron', ...)` 时，谁先跑谁决定后续文件拿到的形状：
 * 先跑的文件注册一份缺 `BrowserWindow` 的 electron，后面加载的主进程模块就会整文件
 * `ExportNotFound`。这就是「单跑绿、全量跑失败」的顺序依赖，清单见
 * `scripts/mock-module-conflicts-baseline.json`。
 *
 * ## 本模块的做法
 *
 * - `electron` 与 `node:os` 只在这里注册，形状取仓内最完整的一份（app / BrowserWindow /
 *   dialog / ipcMain / clipboard / screen / shell / Menu / safeStorage / webContents /
 *   nativeImage / nativeTheme / powerMonitor / powerSaveBlocker / session / net 等），
 *   避免「某个文件少导出、把后加载的文件打挂」。
 * - 注册出去的是**稳定对象**，行为由可变的 `electronMockState` 驱动：测试在 `beforeEach`
 *   改状态、`afterEach` 调 `resetEnvMocks()` 复位。不要在测试文件里再 `mock.module`
 *   这两个模块，也不要断言注册时的默认值，而是自己显式设置。
 * - `node:os` 的 `homedir()` 跟随 `process.env.HOME` / `process.env.USERPROFILE`，
 *   与 `agent-workspace-memory-guidance.test.ts` 的做法一致：测试只要改 env 就能把
 *   `config-paths` 指向临时目录，不用每个文件把 `homedir` 钉死到某个 `tempHome`。
 * - `qrcode` 也收口在这里：它此前被两个微信 Bridge 测试文件各自注册同样的假形状，
 *   属跨文件重复 mock（冲突清单里的 qrcode 类）。两处用法完全一致，合并成一份带行为
 *   句柄 `qrcodeMockState` 的 mock，扫码登录相关测试都从这里取假二维码。
 * - 注册在模块被 `import` 时自动完成（模块级标志防重复），因此两种入口都成立：
 *   `scripts/test-preload.ts` 在进程启动时 import 本模块（仓库根 `bun test` 走这条），
 *   包目录/单文件直跑不继承 preload（bun 只读**当前工作目录**的 bunfig.toml），
 *   模块自身在首次 import 时补注册一片，两种入口拿到的形状一致。
 *
 * ## preload 接入（2026-12-10 已接入，阶段1 的回退已解除）
 *
 * `scripts/test-preload.ts` 现在 import 本模块，全量跑从进程启动就有统一形状，不再由
 * 「哪条测试文件先跑」决定。阶段1 曾接入后回退，当时的两条怀疑都有了下游修复：
 *
 * 1. **形状缺陷**：mock 曾把 `app.isPackaged` 写成取值函数 `() => state`，于是
 *    `app.isPackaged` 恒为真值、`typeof` 是 function，与真实 Electron 的布尔属性不一致；
 *    所有 `if (!app.isPackaged)`（开发模式分支：`.proma-dev`、源码资源目录）在 mock 下
 *    永远进不去，`electronMockState.app.isPackaged = false` 也驱动不了。已改成读取
 *    `electronMockState.app.isPackaged` 的布尔取值器；默认值仍是 true，与迁移前「恒真值」
 *    的既有断言语义等价，因此没有现存用例需要改期望值。
 * 2. **config-paths 的进程级缓存**：`getConfigDirName()` 只派生一次就会被冻结，preload
 *    注册的打包状态会决定首次派生的 `.proma` / `.proma-dev`。现在有
 *    `setConfigPackagedForTests()` 与一次清掉「目录名 + 打包覆盖 + 数据根解析」两层缓存的
 *    `resetConfigDirCacheForTests()`，`config-paths-dir-name.test.ts` 覆盖了缓存与打包状态
 *    语义（含「mock 状态切到未打包 → 派生 .proma-dev」的整链路）；迁移文件普遍在
 *    `beforeEach` 设置 env 并复位缓存，漂移不再跨文件传播。
 *
 * 实测（bun 1.4.5，307 文件 / 3469 用例，本文件已接入 preload）：
 *
 * | 顺序 | 全量次数 | 结果 |
 * | --- | --- | --- |
 * | 正常序 `bun test` | 3 | 每次 3465 pass / 4 skip / 0 fail |
 * | 完整反序（`find` 全量 `sort -r`） | 2 | 每次 3465 pass / 4 skip / 0 fail |
 * | 对抗序（见下） | 5 | 每次 3465 pass / 4 skip / 0 fail |
 *
 * 对抗序＝把历史高风险文件排最前，其余按 `find` 正序：
 * `bridge-switch-binding` / `agent-session-manager` / `bridge-manager-base` /
 * `platform-bot-config`。阶段1 报的「3 次全量中 2 次 bridge-switch-binding 顺序失败」
 * 在本次前置下 10 次全量均未复现，判断是形状缺陷叠加缓存未复位的结果。
 *
 * preload 与文件内 `reclaimEnvMocks()` 的关系：注册表语义仍是「后注册覆盖先注册」，
 * preload 只是把第一次注册提前；文件起始处抢槽照旧有效（等价覆盖成同一份形状），
 * `installEnvMocks()` 的幂等标志保证 preload 之后文件再 import 不会重复注册。
 *
 * 接入后多出的边界：preload 让**所有**测试文件都能拿到 electron mock，于是 bun 里
 * `process.resourcesPath` 为 undefined 时，直接读打包资源路径的调用
 * （`config-paths` 的 `getBundledCliPath` / `getBundledDefaultSkillsDir`、
 * `officecli-manager` 的 `getBundledOfficeCliPath`）会抛 TypeError——与「无 mock 时
 * `require('electron')` 抛错」等价，不改变可观测行为；
 * `getFlashShBinaryCandidatePaths()` 的 try/catch 会吞掉并回退空数组。需要这些路径的
 * 测试请显式注入（现有 `flash-sh-detector` / `agent-runtime-env` 用例都走注入）。
 *
 * ## 三种调用方式
 *
 * ```ts
 * import { electronMockState, reclaimEnvMocks, resetEnvMocks } from '../test-support/env-mocks'
 *
 * // ① 文件起始处抢占注册槽：更早的文件可能注册过自己的 electron/os mock，
 * //    下一次 import 会拿到那份形状。这里显式把注册换回统一形状，保证本文件看到的
 * //    electron 是完整形状。必须写在 import 业务模块之前（静态 import 会被提升，
 * //    业务模块一律用 await import 动态加载）。
 * reclaimEnvMocks()
 *
 * // ② 业务模块一律动态加载：静态 import 会先于上方语句执行，拿到的可能是旧 mock。
 * const { createPersona } = await import('./persona-manager')
 *
 * // ③ 每例设行为、结束后复位：
 * beforeEach(() => {
 *   electronMockState.dialog.open = { canceled: false, filePaths: ['/tmp/persona.md'] }
 * })
 * afterEach(() => {
 *   resetEnvMocks()
 * })
 * ```
 *
 * ## 与外部贡献 / 回滚代码共存
 *
 * 阶段2 完成后，仓库内已没有测试文件自行注册 `electron` / `node:os` / `qrcode` 的 mock
 * （`bun scripts/check-mock-module-conflicts.ts` 已无这三类冲突）。外部贡献或回滚进来的旧
 * 风格测试文件仍可能自己注册，两种顺序都不会破坏 **已迁移**文件：
 *
 * - 旧文件先跑：它注册的形状覆盖本模块，但已迁移文件在文件起始处 `reclaimEnvMocks()`
 *   把注册换回来，再动态加载业务模块，拿到的仍是统一形状。
 * - 已迁移文件先跑：旧文件随后覆盖注册，只影响它自己之后加载的模块；已迁移文件此刻
 *   已经完成加载，且每例都在 `beforeEach` 重新设置自己需要的行为，不依赖注册时默认值。
 *
 * 遗留风险写在文件末尾「已知边界」里。
 */

import { mock } from 'bun:test'
import * as actualOs from 'node:os'
import { join } from 'node:path'
import { configureHostPlatform, createInMemoryEventSink, createNodeHostPlatform } from '@proma/host-platform'

// ===== 密文工具：让「密文可解密回原文」可以被绝对断言 =====

/** 默认密文前缀：`decryptString` 只接受带该前缀的缓冲区，模拟真实 safeStorage 解不开未知密文。 */
const DEFAULT_CIPHER_PREFIX = 'enc:'

/** 按 mock safeStorage 的约定把明文编码成密文（base64(`enc:` + 明文)）。 */
export function encodeMockCipherText(plain: string, prefix: string = DEFAULT_CIPHER_PREFIX): string {
  return Buffer.from(`${prefix}${plain}`, 'utf-8').toString('base64')
}

/** 按 mock safeStorage 的约定把密文还原成明文；缺前缀时抛错，与真实 safeStorage 一致。 */
export function decodeMockCipherText(cipherText: string, prefix: string = DEFAULT_CIPHER_PREFIX): string {
  const text = Buffer.from(cipherText, 'base64').toString('utf-8')
  if (!text.startsWith(prefix)) {
    throw new Error(`mock safeStorage 解密失败：密文缺少 ${prefix} 前缀`)
  }
  return text.slice(prefix.length)
}

// ===== 可切换的 electron 行为 =====

export interface MockDisplay {
  id: number
  bounds: { x: number; y: number; width: number; height: number }
  workArea: { x: number; y: number; width: number; height: number }
  workAreaSize: { width: number; height: number }
  scaleFactor: number
}

export interface ElectronMockState {
  app: {
    isPackaged: boolean
    name: string
    version: string
    /** `getPath('userData' | 'appData')` 的返回值；null 表示回落到系统临时目录。 */
    appDataDir: string | null
  }
  safeStorage: {
    /** `isEncryptionAvailable()` 的返回值。默认 true（可用且加密可逆）。 */
    available: boolean
    /** 密文前缀，与 `encodeMockCipherText` / `decodeMockCipherText` 保持一致。 */
    prefix: string
    /** true 时三个 API 都抛错，用于覆盖「系统钥匙串损坏」这类分支。 */
    throws: boolean
  }
  dialog: {
    open: { canceled: boolean; filePaths: string[] }
    save: { canceled: boolean; filePath?: string }
    messageBox: { response: number; checkboxChecked: boolean }
  }
  clipboard: { text: string }
  screen: { primary: MockDisplay }
  shell: { openedExternal: string[]; openedPath: string[] }
  /** `BrowserWindow.getAllWindows()` 返回值，需要窗口语义的用例往里塞假窗口。 */
  windows: unknown[]
  /**
   * BrowserWindow 工厂钩子：设置后 `new BrowserWindow(options)` 直接返回该函数的结果。
   *
   * 用于必须断言构造参数（如 `webPreferences.partition`）、自行派发窗口事件
   * （`did-finish-load` / `closed`）或替换 `webContents` 的测试。返回的对象会整体替代
   * 默认 MockBrowserWindow 实例（包括本模块给的 webContents stub）。
   * `resetEnvMocks()` 会把它复位成 undefined，每例需要自己重新设置。
   */
  createBrowserWindow?: (options: unknown) => unknown
}

function createDefaultState(): ElectronMockState {
  return {
    app: { isPackaged: true, name: 'Proma', version: '0.0.0-test', appDataDir: null },
    safeStorage: { available: true, prefix: DEFAULT_CIPHER_PREFIX, throws: false },
    dialog: {
      open: { canceled: true, filePaths: [] },
      save: { canceled: true },
      messageBox: { response: 0, checkboxChecked: false },
    },
    clipboard: { text: '' },
    screen: {
      primary: {
        id: 1,
        bounds: { x: 0, y: 0, width: 1440, height: 900 },
        workArea: { x: 0, y: 0, width: 1440, height: 860 },
        workAreaSize: { width: 1440, height: 860 },
        scaleFactor: 2,
      },
    },
    shell: { openedExternal: [], openedPath: [] },
    windows: [],
    createBrowserWindow: undefined,
  }
}

/**
 * electron mock 的当前行为。
 *
 * 形态故意保持「一层可变字段」：`resetEnvMocks()` 会用一整套默认值整体替换各字段，
 * 因此不要在测试里长期持有 `electronMockState.dialog` 这类子对象引用，每次现取最稳妥。
 */
export const electronMockState: ElectronMockState = createDefaultState()

function appDataDir(): string {
  return electronMockState.app.appDataDir ?? join(actualOs.tmpdir(), 'proma-electron-mock')
}

function assertSafeStorageUsable(): void {
  if (electronMockState.safeStorage.throws) {
    throw new Error('mock safeStorage 调用失败（模拟系统钥匙串不可用）')
  }
}

/**
 * 极简 BrowserWindow 假实现：静态工厂覆盖仓内 common 用法，实例方法一律无副作用。
 *
 * 需要断言构造参数或真实窗口事件时，用 `electronMockState.createBrowserWindow` 提供
 * 自己的假窗口（见该字段注释），不要再去 `mock.module('electron')`。
 */
class MockBrowserWindow {
  static getAllWindows(): unknown[] {
    return electronMockState.windows
  }

  static getFocusedWindow(): unknown {
    return null
  }

  static fromWebContents(): unknown {
    return null
  }

  static fromId(): unknown {
    return null
  }

  webContents: Record<string, unknown>

  constructor(options?: unknown) {
    // 先把默认 webContents 装上，再交给工厂钩子：构造函数中途 return 对象合法，
    // 但 TS 要求属性在每条路径上都有赋值，顺序不能反。
    this.webContents = {
      id: 0,
      isDestroyed: () => true,
      isCrashed: () => false,
      send: () => undefined,
      sendInputEvent: () => undefined,
      getURL: () => '',
      getTitle: () => '',
      // 默认不可执行（返回 false），避免脚本注入类代码静默拿到 true；需要成功语义请用
      // electronMockState.createBrowserWindow 提供自己的 webContents。
      executeJavaScript: async () => false,
      openDevTools: () => undefined,
      closeDevTools: () => undefined,
      setWindowOpenHandler: () => undefined,
      on: () => undefined,
      once: () => undefined,
      removeListener: () => undefined,
      session: { setPermissionRequestHandler: () => undefined },
    }

    const factory = electronMockState.createBrowserWindow
    if (factory) {
      // 工厂钩子：构造器返回对象会整体替代 this，调用方拿到的就是假窗口。
      return factory(options) as MockBrowserWindow
    }
  }

  isDestroyed(): boolean {
    return true
  }

  isVisible(): boolean {
    return false
  }

  isMinimized(): boolean {
    return false
  }

  show(): void {}
  hide(): void {}
  focus(): void {}
  restore(): void {}
  minimize(): void {}
  maximize(): void {}
  close(): void {}
  destroy(): void {}
  loadURL(): Promise<void> {
    return Promise.resolve()
  }
  loadFile(): Promise<void> {
    return Promise.resolve()
  }
  on(): this {
    return this
  }
  once(): this {
    return this
  }
  removeListener(): this {
    return this
  }
  setMenu(): void {}
  getBounds(): ElectronMockState['screen']['primary']['bounds'] {
    return electronMockState.screen.primary.bounds
  }
}

class MockNotification {
  static isSupported(): boolean {
    return true
  }

  constructor(_options?: unknown) {}

  show(): void {}
  close(): void {}
  on(): this {
    return this
  }
}

class MockTray {
  constructor(_image?: unknown) {}

  setToolTip(): void {}
  setContextMenu(): void {}
  popUpContextMenu(): void {}
  on(): this {
    return this
  }
  destroy(): void {}
}

class MockWebContentsView {
  webContents: Record<string, unknown> = { on: () => undefined, send: () => undefined }
  constructor(_options?: unknown) {}
}

function buildElectronModuleMock(): Record<string, unknown> {
  return {
    app: {
      // 真实 Electron 的 app.isPackaged 是布尔只读属性，不是方法。这里用取值器保持同一形状：
      // 写成 `() => ...` 会让 `app.isPackaged` 恒为真值，`if (!app.isPackaged)` 类分支永远进不去，
      // 测试就无法用 `electronMockState.app.isPackaged = false` 驱动开发模式（.proma-dev、源码资源目录）。
      get isPackaged(): boolean {
        return electronMockState.app.isPackaged
      },
      getName: () => electronMockState.app.name,
      setName: () => undefined,
      getVersion: () => electronMockState.app.version,
      getAppPath: () => process.cwd(),
      getLocale: () => 'zh-CN',
      getPath: (name: string) => {
        if (name === 'temp') return actualOs.tmpdir()
        if (name === 'home') return actualOs.homedir()
        if (name === 'exe') return process.execPath
        return appDataDir()
      },
      getAppMetrics: () => [],
      isReady: () => true,
      whenReady: () => Promise.resolve(),
      quit: () => undefined,
      exit: () => undefined,
      relaunch: () => undefined,
      setAppUserModelId: () => undefined,
      requestSingleInstanceLock: () => true,
      releaseSingleInstanceLock: () => undefined,
      commandLine: { appendSwitch: () => undefined, hasSwitch: () => false, getSwitchValue: () => '' },
      on: () => undefined,
      once: () => undefined,
      off: () => undefined,
      removeListener: () => undefined,
      removeAllListeners: () => undefined,
    },
    BrowserWindow: MockBrowserWindow,
    WebContentsView: MockWebContentsView,
    webContents: {
      getAllWebContents: () => [],
      fromId: () => null,
      fromDevToolsTargetId: () => null,
    },
    ipcMain: {
      handle: () => undefined,
      handleOnce: () => undefined,
      removeHandler: () => undefined,
      on: () => undefined,
      once: () => undefined,
      off: () => undefined,
      removeListener: () => undefined,
      removeAllListeners: () => undefined,
      emit: () => false,
    },
    dialog: {
      showOpenDialog: async () => electronMockState.dialog.open,
      showOpenDialogSync: () =>
        electronMockState.dialog.open.canceled ? undefined : electronMockState.dialog.open.filePaths,
      showSaveDialog: async () => electronMockState.dialog.save,
      showSaveDialogSync: () =>
        electronMockState.dialog.save.canceled ? undefined : electronMockState.dialog.save.filePath,
      showMessageBox: async () => electronMockState.dialog.messageBox,
      showMessageBoxSync: () => electronMockState.dialog.messageBox.response,
      showErrorBox: () => undefined,
    },
    clipboard: {
      readText: () => electronMockState.clipboard.text,
      writeText: (text: string) => {
        electronMockState.clipboard.text = text
      },
      clear: () => {
        electronMockState.clipboard.text = ''
      },
      readHTML: () => '',
      writeHTML: () => undefined,
      readImage: () => ({ isEmpty: () => true }),
      writeImage: () => undefined,
    },
    screen: {
      getPrimaryDisplay: () => electronMockState.screen.primary,
      getAllDisplays: () => [electronMockState.screen.primary],
      getDisplayNearestPoint: () => electronMockState.screen.primary,
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
      on: () => undefined,
      removeListener: () => undefined,
    },
    shell: {
      openExternal: async (url: string) => {
        electronMockState.shell.openedExternal.push(url)
      },
      openPath: async (path: string) => {
        electronMockState.shell.openedPath.push(path)
        return ''
      },
      showItemInFolder: () => undefined,
      trashItem: async () => undefined,
      beep: () => undefined,
    },
    Menu: {
      buildFromTemplate: () => ({}),
      setApplicationMenu: () => undefined,
      getApplicationMenu: () => null,
      popup: () => undefined,
    },
    safeStorage: {
      isEncryptionAvailable: () => {
        assertSafeStorageUsable()
        return electronMockState.safeStorage.available
      },
      encryptString: (plain: string) => {
        assertSafeStorageUsable()
        return Buffer.from(`${electronMockState.safeStorage.prefix}${plain}`, 'utf-8')
      },
      decryptString: (buffer: Buffer) => {
        assertSafeStorageUsable()
        const text = buffer.toString('utf-8')
        const prefix = electronMockState.safeStorage.prefix
        if (!text.startsWith(prefix)) {
          throw new Error(`mock safeStorage 解密失败：密文缺少 ${prefix} 前缀`)
        }
        return text.slice(prefix.length)
      },
      getSelectedStorageBackend: () => 'mock',
    },
    nativeImage: {
      createFromPath: () => ({ isEmpty: () => true }),
      createFromBuffer: () => ({ isEmpty: () => true }),
      createEmpty: () => ({ isEmpty: () => true }),
    },
    nativeTheme: {
      themeSource: 'system',
      shouldUseDarkColors: false,
      shouldUseHighContrastColors: false,
      on: () => undefined,
      removeListener: () => undefined,
    },
    powerMonitor: {
      getSystemIdleTime: () => 0,
      getSystemIdleState: () => 'active',
      isOnBatteryPower: () => false,
      on: () => undefined,
      removeListener: () => undefined,
    },
    powerSaveBlocker: {
      start: () => 1,
      stop: () => true,
      isStarted: () => false,
    },
    globalShortcut: {
      register: () => true,
      unregister: () => undefined,
      unregisterAll: () => undefined,
      isRegistered: () => false,
    },
    Notification: MockNotification,
    Tray: MockTray,
    session: {
      defaultSession: {
        setPermissionRequestHandler: () => undefined,
        setPermissionCheckHandler: () => undefined,
        clearCache: () => Promise.resolve(),
        clearStorageData: () => Promise.resolve(),
        webRequest: { onBeforeSendHeaders: () => undefined, onHeadersReceived: () => undefined },
      },
      fromPartition: () => ({
        setPermissionRequestHandler: () => undefined,
        clearCache: () => Promise.resolve(),
        webRequest: { onBeforeSendHeaders: () => undefined, onHeadersReceived: () => undefined },
      }),
    },
    systemPreferences: {
      getMediaAccessStatus: () => 'granted',
      isTrustedAccessibilityClient: () => true,
      askForMediaAccess: () => Promise.resolve(true),
      getEffectiveAppearance: () => 'light',
    },
    // net 只在真实 App 里可用；测试需要网络语义时请自行 mock.module('electron') 覆盖，
    // 这里的 stub 只保证「模块能加载」，调用即报错以免悄悄返回假数据。
    net: {
      fetch: () => Promise.reject(new Error('mock net.fetch 未实现：请在测试里显式覆盖 electron.net')),
      request: () => {
        throw new Error('mock net.request 未实现：请在测试里显式覆盖 electron.net')
      },
    },
    protocol: {
      handle: () => undefined,
      unhandle: () => undefined,
      registerSchemesAsPrivileged: () => undefined,
    },
    utilityProcess: {
      fork: () => {
        throw new Error('mock utilityProcess.fork 未实现：请在测试里显式覆盖')
      },
    },
  }
}

const electronModuleMock = buildElectronModuleMock()

/**
 * `node:os` 的 mock：`homedir()` 跟随 `process.env.HOME/USERPROFILE`。
 *
 * 这样各测试文件只要在 `beforeEach` 改写 env，`config-paths` 就会跟着换数据根，
 * 不必把 `homedir` 钉死到某个 `tempHome`（钉死会让后续文件的夹具互相污染）。
 *
 * 注意：`actualOs` 是本模块被 import 那一刻的 `node:os`。若此前已有文件注册过
 * `node:os` mock，它可能是那份 mock；仅在 `HOME` 与 `USERPROFILE` 都未设置时才会用到
 * 这层兜底，测试夹具请始终显式设置 env。
 */
const osModuleMock = {
  ...actualOs,
  homedir: (): string => process.env.HOME || process.env.USERPROFILE || actualOs.homedir(),
}

// ===== 可切换的 qrcode 行为 =====

/**
 * `qrcode` 的 mock 行为。
 *
 * 微信 Bridge 只在扫码登录时调用 `QRCode.toDataURL(scanUrl)` 生成二维码 data URL。
 * 迁移前 `bridge-wechat-outbound.test.ts` 与 `wechat-bridge-batch.test.ts` 各自注册了
 * 完全相同的 `{ default: { toDataURL } }`，既造成跨文件重复 mock，也让后跑的文件
 * 无法确定拿到哪一份。这里合并成一份带行为句柄的稳定形状。
 */
export interface QrcodeMockState {
  /** `toDataURL` 返回的 data URL。默认值与迁移前两个测试文件的假二维码一致。 */
  dataUrl: string
  /** `toBuffer` 返回的 PNG 数据。 */
  buffer: Buffer
  /** `toString` 返回的文本二维码。 */
  text: string
}

function createDefaultQrcodeState(): QrcodeMockState {
  return {
    dataUrl: 'data:image/png;base64,fake-qr',
    buffer: Buffer.from('fake-qr', 'utf-8'),
    text: 'fake-qr',
  }
}

/**
 * qrcode mock 的当前行为。
 *
 * 与 `electronMockState` 一样是一层可变字段，`resetEnvMocks()` 会整体替换，
 * 不要在测试里长期持有引用。
 */
export const qrcodeMockState: QrcodeMockState = createDefaultQrcodeState()

/**
 * 真实 qrcode（1.5.x）同时以具名导出与 default 对象暴露同一组方法，
 * 两种 import 写法（`import QRCode from 'qrcode'` / `import { toDataURL } from 'qrcode'`）都要成立。
 */
function buildQrcodeModuleMock(): Record<string, unknown> {
  const api = {
    create: () => ({ modules: { size: 0, data: new Uint8Array() }, segments: [] }),
    toCanvas: async () => ({ toDataURL: () => qrcodeMockState.dataUrl }),
    toDataURL: async () => qrcodeMockState.dataUrl,
    toString: async () => qrcodeMockState.text,
    toFile: async () => undefined,
    toFileStream: () => undefined,
    toBuffer: async () => qrcodeMockState.buffer,
  }
  return { ...api, default: api }
}

const qrcodeModuleMock = buildQrcodeModuleMock()

// ===== 注册与复位 =====

let installed = false

function registerElectronMock(): void {
  mock.module('electron', () => electronModuleMock)
}

function registerOsMock(): void {
  mock.module('node:os', () => osModuleMock)
}

function registerQrcodeMock(): void {
  mock.module('qrcode', () => qrcodeModuleMock)
}

function registerHostPlatformMock(): void {
  const memorySink = createInMemoryEventSink()
  const basePlatform = createNodeHostPlatform({
    kind: 'test',
    secrets: {
      scheme: 'electron-safe-storage',
      isAvailable(): boolean {
        assertSafeStorageUsable()
        return electronMockState.safeStorage.available
      },
      encryptString(plain: string): Buffer {
        assertSafeStorageUsable()
        return Buffer.from(`${electronMockState.safeStorage.prefix}${plain}`, 'utf-8')
      },
      decryptString(buffer: Buffer): string {
        assertSafeStorageUsable()
        const text = buffer.toString('utf-8')
        const prefix = electronMockState.safeStorage.prefix
        if (!text.startsWith(prefix)) {
          throw new Error(`mock safeStorage 解密失败：密文缺少 ${prefix} 前缀`)
        }
        return text.slice(prefix.length)
      },
    },
    events: {
      broadcast(channel: string, payload?: unknown): void {
        for (const item of electronMockState.windows) {
          const win = item as { isDestroyed?: () => boolean; webContents?: { isDestroyed?: () => boolean; send?: (ch: string, data?: unknown) => void } }
          if (win?.isDestroyed?.()) continue
          if (win?.webContents?.isDestroyed?.()) continue
          if (payload === undefined) {
            win?.webContents?.send?.(channel)
          } else {
            win?.webContents?.send?.(channel, payload)
          }
        }
        memorySink.broadcast(channel, payload)
      },
      subscribe: memorySink.subscribe,
    },
    external: {
      async openUrl(url: string): Promise<void> {
        electronMockState.shell.openedExternal.push(url)
      },
      async openPath(absPath: string): Promise<string> {
        electronMockState.shell.openedPath.push(absPath)
        return ''
      },
    },
  })

  configureHostPlatform({
    ...basePlatform,
    runtime: {
      kind: 'test',
      get isPackaged(): boolean {
        return electronMockState.app.isPackaged
      },
      get appVersion(): string {
        return electronMockState.app.version
      },
      get resourcesDir(): string {
        return process.resourcesPath || process.cwd()
      },
      get tempDir(): string {
        return actualOs.tmpdir()
      },
      get userDataDir(): string {
        return appDataDir()
      },
      get appPath(): string {
        return process.cwd()
      },
    },
  })
}

/** 幂等注册：模块首次 import 时调用一次即可，重复调用不重复注册。 */
export function installEnvMocks(): void {
  if (installed) return
  installed = true
  registerElectronMock()
  registerOsMock()
  registerQrcodeMock()
  registerHostPlatformMock()
}

/**
 * 无条件重新注册，抢回注册槽。
 *
 * 用途：更早的测试文件注册过自己的 `electron` / `node:os` / `qrcode` mock 时，注册表里是
 * 那份形状；已迁移文件在文件起始处调用本函数，让接下来动态加载的业务模块拿到统一形状。
 */
export function reclaimEnvMocks(): void {
  installed = true
  registerElectronMock()
  registerOsMock()
  registerQrcodeMock()
  registerHostPlatformMock()
}

/** 恢复 `electron` / `qrcode` 的默认行为，并重新注册（防止同进程更早的 `mock.restore()` 留下空槽）。 */
export function resetEnvMocks(): void {
  Object.assign(electronMockState, createDefaultState())
  Object.assign(qrcodeMockState, createDefaultQrcodeState())
  reclaimEnvMocks()
}

/**
 * 已知边界（后续阶段再处理）：
 *
 * 1. 本模块只治理 `electron` / `node:os` / `qrcode`。业务模块（如 `./agent-service`，已收口到
 *    `test-support/agent-service-mocks.ts`）不走本模块，仍在各自的 helper / 测试文件里治理。
 * 2. 已迁移文件之间共享同一份 `electronMockState`，因此必须成对使用「beforeEach 设置 →
 *    afterEach `resetEnvMocks()`」；漏掉复位会让下一个用例看到上一个用例的 dialog /
 *    safeStorage 行为。
 * 3. 注册形状里的 `net` / `utilityProcess` 只是「能加载」的 stub，调用即抛错。需要真实
 *    网络或子进程语义的测试请显式覆盖。
 * 4. `node:os` mock 的兜底 `actualOs.homedir()` 可能是更早文件注册的 mock；夹具请显式
 *    设置 `process.env.HOME` / `USERPROFILE`。
 * 5. `qrcode` 的 mock 只保证「能生成一张假二维码」，不校验输入文本与渲染参数；需要断言
 *    传入的扫码 URL 或图片尺寸时，请自行在用例里覆盖 `qrcodeMockState` 或改写该 mock。
 * 6. `MockBrowserWindow` 只保证「能构造、方法能调」，不保存构造参数、不派发窗口事件。
 *    需要这些语义时用 `electronMockState.createBrowserWindow` 提供假窗口；`resetEnvMocks()`
 *    会把它复位，所以要在每例的 `beforeEach` 里重新设置。
 * 7. 本模块已接进 `scripts/test-preload.ts`，因此全量跑里没有「原生 electron」可用；
 *    需要真实 Electron 行为的验证请像 `proma-self-controller.electron.test.ts` 那样
 *    另起真实 Electron 进程，而不是在 bun 进程内期望真身。
 */

// 模块被 import 时立即注册：单文件直跑（不继承 preload）也能拿到完整形状。
installEnvMocks()
