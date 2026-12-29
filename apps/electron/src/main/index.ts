// 必须最先执行：自身 app.asar 之外的 .asar 路径一律走原生 fs，避免 Electron asar 层缓存文件句柄锁住构建目录
import '@proma/daemon/lib/install-asar-fs-guard'
import { app, BrowserWindow, dialog, Menu, protocol, screen, shell } from 'electron'
import { join } from 'path'
import { pathToFileURL } from 'url'
import { existsSync } from 'fs'
import { initElectronHostPlatform } from './platform/electron-host-platform'
import {
  acquireElectronControlLock,
  cleanupElectronControlPlaneSync,
  removeElectronDiscoverySync,
  startElectronControlPlane,
  stopElectronControlServerOnly,
} from './platform/electron-control-plane'

// Dev 与正式版使用独立的 userData 目录，避免共享 Chromium SingletonLock 导致 dev 启动被静默退出
// 必须在任何会读取 userData 路径的模块加载之前执行
if (!app.isPackaged) {
  // 多个 worktree 可显式隔离开发实例，避免其中一个分支抢走另一分支的 Chromium SingletonLock。
  const instance = process.env.PROMA_DEV_INSTANCE?.replace(/[^a-zA-Z0-9_-]/g, '')
  if (instance) app.setName(`Proma-${instance}`)
  app.setPath('userData', join(app.getPath('appData'), instance ? `@proma/electron-dev-${instance}` : '@proma/electron-dev'))
}

// 宿主平台抽象层在 userData 路径定案之后初始化（runtime 字段为动态 getter，但越早固定路径越安全）；
// 确保后续所有服务通过 HostPlatform 广播事件与访问系统能力
initElectronHostPlatform()

// 单实例锁：防止重复启动同一个版本（dev/prod 因 userData 已隔离，互不影响）
//
// 失败的常见原因：用户升级新版本时旧版进程仍在后台运行（macOS 关闭窗口 = hide
// 不退出）。原先此处直接 process.exit(0)，没有任何用户可见反馈——如果旧进程
// 卡在启动期，second-instance 也唤不起窗口，用户表现就是"双击应用没反应"。
// 改为：留下 stderr 排查线索后正常退出，让 Electron 触发已存在实例的
// second-instance 事件，由主实例负责显示窗口。
if (!app.requestSingleInstanceLock()) {
  console.warn(
    '[启动] 已有 Proma 进程持有单实例锁，本次启动将退出。\n' +
      '  如果窗口未出现，可能旧进程已卡死。请运行 `killall Proma` 后重试。',
  )
  app.quit()
} else {
  // 主流程：正常启动（单实例锁已获取）
  registerProtocolsAndHandlers()
}

function registerProtocolsAndHandlers(): void {
  // 注册自定义协议方案为"特权"（必须在 app ready 之前）
  // 用于内联预览本地文件（renderer 用 iframe 加载 proma-file:// 资源）
  protocol.registerSchemesAsPrivileged([
    { scheme: 'proma-file', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
  ])

  // Windows: 禁用 LCD 次像素抗锯齿（ClearType），改用灰度 AA。
  // ClearType 是为浅色背景+深色文字设计的，在深色代码块背景下会产生彩色边缘，导致文字模糊。
  if (process.platform === 'win32') {
    app.commandLine.appendSwitch('disable-lcd-text')
  }

  // Windows 等平台通过 second-instance 唤起已有主窗口。
  app.on('second-instance', () => {
    showAndFocusMainWindow()
  })
}



import { getSettings, updateSettings } from '@proma/daemon/lib/settings-service'
import { handlePromaFileRequest } from '@proma/daemon/lib/local-file-protocol'

// 处理 EPIPE 错误：当 stdout/stderr 管道被关闭时（如 electronmon 重启），忽略写入错误
// 这在开发环境热重载时经常发生，不影响应用功能
process.stdout?.on?.('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') return
  throw err
})
process.stderr?.on?.('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') return
  throw err
})

// 清理本地环境中的 ANTHROPIC_* 变量，防止干扰应用的认证流程
// Electron 桌面应用通过渠道系统管理 API Key，不应受终端环境变量影响
// 注意：此操作必须在运行时初始化（startRuntimeInitialization → loadShellEnv）之前执行
for (const key of Object.keys(process.env)) {
  if (key.startsWith('ANTHROPIC_')) {
    delete process.env[key]
  }
}

import { createApplicationMenu } from './menu'
import { registerIpcHandlers } from './ipc'
import { createTray, destroyTray, getTray } from './tray'
import { startRuntimeInitialization } from '@proma/daemon/lib/runtime-init'
import { startDefaultSkillsMigration } from '@proma/daemon/lib/default-skills-migration'
import { hasActiveAgentSessions, stopAllAgents } from '@proma/daemon/lib/agent-service'
import { flushCollaborationBoardPersistenceSync } from '@proma/daemon/lib/agent-collaboration-board'
import { startRetiredPiSessionArtifactSweep } from '@proma/daemon/lib/pi-artifact-retirement'
import { stopAllTerminals } from '@proma/daemon/lib/terminal-service'
import { sshSessionManager } from '@proma/daemon/lib/ssh-session-manager'
import { sshPortForwardManager } from '@proma/daemon/lib/ssh-port-forward-manager'
import { disposePiMcpConnections } from '@proma/daemon/lib/adapters/pi-mcp-tools'
import { browserController } from '@proma/daemon/lib/browser-controller'
import { flushAgentSessionIndexSync, markRunningDelegationsAsInterrupted } from '@proma/daemon/lib/agent-session-manager'
import { configureUpdater, initAutoUpdater, cleanupUpdater } from './lib/updater/auto-updater'
import { startWorkspaceWatcher, stopWorkspaceWatcher } from '@proma/daemon/lib/workspace-watcher'
import { getIsQuitting, setQuitting } from '@proma/daemon/lib/app-lifecycle'
import { getMainWindow as getStoredMainWindow, setMainWindow as setStoredMainWindow } from '@proma/daemon/lib/main-window-store'
import {
  registerBridge,
  startAllBridges,
  startBridgeSelfHealing,
  stopAllBridges,
  stopBridgeSelfHealing,
} from '@proma/daemon/lib/bridge-registry'
import { startScheduler, stopScheduler } from '@proma/daemon/lib/automation-scheduler'
import { startPlanningReminderScheduler, stopPlanningReminderScheduler } from '@proma/daemon/lib/planning-reminder-scheduler'
import { startCuaCdnChecks } from '@proma/daemon/lib/computer-use-cdn-runtime'
import { getConfigDir } from '@proma/daemon/lib/config-paths'
import { migrateLegacySecrets } from '@proma/daemon/lib/secret-migration'
import {
  initializeAppLogging,
  logMainDiagnostic,
  logRendererConsoleMessage,
} from '@proma/daemon/lib/app-diagnostics-logger'
import { startPlanningNativeSyncCoordinator, stopPlanningNativeSyncCoordinator } from '@proma/daemon/lib/planning-native-sync-coordinator'
import { recoverPendingMemoryArchives } from '@proma/daemon/lib/memory-service'
import { feishuBridgeManager } from '@proma/daemon/lib/feishu-bridge-manager'
import { getFeishuMultiBotConfig } from '@proma/daemon/lib/feishu-config'
import { stopFeishuSyncSleepBlocker, syncFeishuSyncSleepBlocker } from '@proma/daemon/lib/feishu-sleep-blocker'
import {
  ensureWindowBoundsVisible,
  getPersistableMainWindowState,
  hideMacMainWindowAfterClose,
  normalizeWindowBoundsToVisibleArea,
  type WindowBounds,
} from '@proma/daemon/lib/main-window-lifecycle'
import { dingtalkBridgeManager } from '@proma/daemon/lib/dingtalk-bridge-manager'
import { getDingTalkMultiBotConfig } from '@proma/daemon/lib/dingtalk-config'
import { redactSensitiveLogValue } from '@proma/daemon/lib/bridge-log-redaction'
import { slackBridgeManager } from '@proma/daemon/lib/slack-bridge-manager'
import { getSlackConfig } from '@proma/daemon/lib/slack-config'
import { wechatBridge } from '@proma/daemon/lib/wechat-bridge'
import { getWeChatConfig } from '@proma/daemon/lib/wechat-config'
import { toggleQuickTaskWindow, destroyQuickTaskWindow } from './lib/quick-task-window'
import {
  createVoiceDictationWindow,
  toggleVoiceDictationWindow,
  destroyVoiceDictationWindow,
  shouldSuppressVoiceDictationActivate,
} from './lib/voice-dictation-window'
import { registerGlobalShortcut, unregisterAllGlobalShortcuts } from './lib/global-shortcut-service'
import { disposeChangeRequestService, initChangeRequestService } from '@proma/daemon/lib/change-request-service'
import { initExternalApiServer, stopExternalApiServer } from '@proma/daemon/lib/external-api-server'
import { sweepOrphanSessionApiTokens } from '@proma/daemon/lib/external-api-token-store'
import { setPromaVersion } from '@proma/core'
import { canRecoverRenderer, RENDERER_RECOVERY_WINDOW_MS } from '@proma/daemon/lib/renderer-process-recovery'
import { TRAY_IPC_CHANNELS } from '../types'
import { COMPUTER_USE_IPC_CHANNELS, PLANNING_IPC_CHANNELS } from '@proma/shared'

// ===== Bridge 注册（新增 Bridge 只需在此添加一个 registerBridge 调用） =====

registerBridge({
  name: '飞书 BridgeManager',
  shouldAutoStart: () => {
    const config = getFeishuMultiBotConfig()
    return config.bots.some((b) => b.enabled && b.appId && b.appSecret)
  },
  needsRecovery: () => {
    const config = getFeishuMultiBotConfig()
    const states = feishuBridgeManager.getStates()
    return config.bots.some((bot) => (
      bot.enabled &&
      !!bot.appId &&
      !!bot.appSecret &&
      states.bots[bot.id]?.status === 'error'
    ))
  },
  start: () => feishuBridgeManager.startAll(),
  stop: () => feishuBridgeManager.stopAll(),
  recover: () => recoverEnabledFeishuBots(),
})

registerBridge({
  name: '钉钉 BridgeManager',
  shouldAutoStart: () => {
    const config = getDingTalkMultiBotConfig()
    return config.bots.some((b) => b.enabled && b.clientId && b.clientSecret)
  },
  needsRecovery: () => {
    const config = getDingTalkMultiBotConfig()
    const states = dingtalkBridgeManager.getStates()
    return config.bots.some((bot) => (
      bot.enabled &&
      !!bot.clientId &&
      !!bot.clientSecret &&
      states.bots[bot.id]?.status === 'error'
    ))
  },
  start: () => dingtalkBridgeManager.startAll(),
  stop: () => dingtalkBridgeManager.stopAll(),
  recover: () => recoverEnabledDingTalkBots(),
})

registerBridge({
  name: 'Slack BridgeManager',
  shouldAutoStart: () => {
    const config = getSlackConfig()
    return config.bots.some((bot) => bot.enabled && bot.botToken && bot.appToken)
  },
  needsRecovery: () => {
    const config = getSlackConfig()
    const states = slackBridgeManager.getStates()
    return config.bots.some((bot) => (
      bot.enabled && !!bot.botToken && !!bot.appToken && states.bots[bot.id]?.status === 'error'
    ))
  },
  start: () => slackBridgeManager.startAll(),
  stop: () => slackBridgeManager.stopAll(),
  recover: () => recoverEnabledSlackBots(),
})

registerBridge({
  name: '微信 Bridge',
  shouldAutoStart: () => {
    const config = getWeChatConfig()
    return !!(config.enabled && config.credentials)
  },
  needsRecovery: () => wechatBridge.getStatus().status === 'error',
  start: () => wechatBridge.start(),
  stop: () => wechatBridge.stop(),
})

async function recoverEnabledFeishuBots(): Promise<void> {
  const config = getFeishuMultiBotConfig()
  let failedCount = 0
  for (const bot of config.bots) {
    if (!bot.enabled || !bot.appId || !bot.appSecret) continue
    try {
      await feishuBridgeManager.restartBot(bot.id)
    } catch (error) {
      failedCount++
      console.error(`[飞书 BridgeManager] Bot "${bot.name}" 自愈恢复失败:`, error)
    }
  }
  if (failedCount > 0) {
    throw new Error(`${failedCount} 个飞书 Bot 自愈恢复失败`)
  }
}

async function recoverEnabledDingTalkBots(): Promise<void> {
  const config = getDingTalkMultiBotConfig()
  let failedCount = 0
  for (const bot of config.bots) {
    if (!bot.enabled || !bot.clientId || !bot.clientSecret) continue
    try {
      await dingtalkBridgeManager.restartBot(bot.id)
    } catch (error) {
      failedCount++
      console.error(`[钉钉 BridgeManager] Bot "${bot.name}" 自愈恢复失败:`, error)
    }
  }
  if (failedCount > 0) {
    throw new Error(`${failedCount} 个钉钉 Bot 自愈恢复失败`)
  }
}

async function recoverEnabledSlackBots(): Promise<void> {
  const config = getSlackConfig()
  let failedCount = 0
  for (const bot of config.bots) {
    if (!bot.enabled || !bot.botToken || !bot.appToken) continue
    try {
      await slackBridgeManager.restartBot(bot.id)
    } catch (error) {
      failedCount++
      console.error(`[Slack BridgeManager] Bot "${bot.name}" 自愈恢复失败:`, redactSensitiveLogValue(error))
    }
  }
  if (failedCount > 0) {
    throw new Error(`${failedCount} 个 Slack Bot 自愈恢复失败`)
  }
}

let mainWindow: BrowserWindow | null = null
/** Computer Use 更新检查调度器的停止函数。 */
let stopCuaCdnUpdateChecks: (() => void) | undefined
let stopRetiredPiSessionArtifactSweep: (() => void) | undefined
let startupSplashWindow: BrowserWindow | null = null

const DEFAULT_MAIN_WINDOW_WIDTH = 1400
const DEFAULT_MAIN_WINDOW_HEIGHT = 900
const MIN_MAIN_WINDOW_WIDTH = 800
const MIN_MAIN_WINDOW_HEIGHT = 600

function getVisibleMainWindowBounds(bounds: WindowBounds): WindowBounds {
  return normalizeWindowBoundsToVisibleArea(
    bounds,
    screen.getAllDisplays(),
    screen.getPrimaryDisplay(),
    {
      minWidth: MIN_MAIN_WINDOW_WIDTH,
      minHeight: MIN_MAIN_WINDOW_HEIGHT,
      fallbackWidth: DEFAULT_MAIN_WINDOW_WIDTH,
      fallbackHeight: DEFAULT_MAIN_WINDOW_HEIGHT,
    },
  )
}

function getInitialMainWindowBounds(
  savedState: ReturnType<typeof getSettings>['mainWindowState'],
): Partial<WindowBounds> {
  if (!savedState) {
    return { width: DEFAULT_MAIN_WINDOW_WIDTH, height: DEFAULT_MAIN_WINDOW_HEIGHT }
  }

  return getVisibleMainWindowBounds(savedState)
}

/**
 * 原生启动页不依赖 Renderer bundle 或运行时检测，避免冷启动期间出现空白窗口。
 * dev 由 build:resources 复制到 dist/resources；打包版由 electron-builder extraResources 提供。
 */
function getStartupSplashPath(): string {
  const resourcesDir = app.isPackaged ? process.resourcesPath : join(__dirname, 'resources')
  return join(resourcesDir, 'startup-splash', 'index.html')
}

function dismissStartupSplash(): void {
  if (startupSplashWindow && !startupSplashWindow.isDestroyed()) {
    startupSplashWindow.destroy()
  }
  startupSplashWindow = null
}

function createStartupSplashWindow(): void {
  if (startupSplashWindow && !startupSplashWindow.isDestroyed()) return

  const savedState = getSettings().mainWindowState
  const initialBounds = getInitialMainWindowBounds(savedState)

  startupSplashWindow = new BrowserWindow({
    ...initialBounds,
    show: false,
    frame: false,
    resizable: false,
    skipTaskbar: true,
    backgroundColor: '#1b3f2d',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  const splash = startupSplashWindow
  splash.setMenuBarVisibility(false)
  splash.once('ready-to-show', () => {
    if (splash.isDestroyed()) return
    // 与主窗口使用相同的默认策略，首次启动时也不会出现窗口尺寸跳变。
    if (savedState?.isMaximized ?? true) splash.maximize()
    splash.show()
  })
  splash.once('closed', () => {
    if (startupSplashWindow === splash) startupSplashWindow = null
  })
  splash.loadFile(getStartupSplashPath()).catch((error) => {
    // 这里不能销毁唯一窗口：非 macOS 下销毁最后一个窗口会立即触发 window-all-closed
    // → app.quit()，而此刻主窗口还没创建，electronmon 会误判为主进程退出并陷入重启循环。
    // 因此只隐藏启动页并保留实例，交由主窗口/降级窗口就绪路径统一清理。
    console.warn('[启动] 原生启动页加载失败，隐藏启动页并继续启动主窗口:', error)
    if (!splash.isDestroyed()) splash.hide()
  })
}

/** 获取主窗口实例（供其他模块使用） */
export function getMainWindow(): BrowserWindow | null {
  // Electron 宿主以 BrowserWindow 实例 set，这里还原为桌面侧类型。
  return getStoredMainWindow() as BrowserWindow | null
}

function installWindowsZoomInFallback(win: BrowserWindow): void {
  if (process.platform !== 'win32') return

  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !input.control || input.alt || input.meta) return

    // Windows 下主键盘的 Ctrl++ 常会以 Ctrl+= 上报；小键盘加号也需要兜底。
    const key = input.key.toLowerCase()
    if (!['=', '+', 'numadd', 'add'].includes(key)) return

    event.preventDefault()
    const currentZoomLevel = win.webContents.getZoomLevel()
    win.webContents.setZoomLevel(Math.min(currentZoomLevel + 0.5, 9))
  })
}

/**
 * 检查窗口是否在可用显示器范围内
 * 处理外接显示器断开后窗口位于不可见区域的情况
 */
function ensureWindowOnScreen(win: BrowserWindow): void {
  const repositioned = ensureWindowBoundsVisible(
    win,
    screen.getAllDisplays(),
    screen.getPrimaryDisplay(),
    {
      minWidth: MIN_MAIN_WINDOW_WIDTH,
      minHeight: MIN_MAIN_WINDOW_HEIGHT,
      fallbackWidth: DEFAULT_MAIN_WINDOW_WIDTH,
      fallbackHeight: DEFAULT_MAIN_WINDOW_HEIGHT,
    },
  )
  if (repositioned) console.log('[窗口] 窗口已重新定位到主显示器可见区域')
}

/** 显示并聚焦主窗口，确保窗口在可见区域；若窗口已销毁则重新创建 */
function showAndFocusMainWindow(): void {
  if (process.platform === 'darwin') {
    if (app.dock) app.dock.show()
    app.show()
  }

  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow()
    return
  }
  ensureWindowOnScreen(mainWindow)
  if (mainWindow.isMinimized()) {
    mainWindow.restore()
  }
  mainWindow.show()
  mainWindow.focus()
}

/**
 * Get the appropriate app icon path for the current platform
 */
function getIconPath(): string {
  // resources 在 build:resources 阶段被复制到 dist/ 下，与 main.cjs 同级
  const resourcesDir = join(__dirname, 'resources')

  if (process.platform === 'darwin') {
    return join(resourcesDir, 'icon.icns')
  } else if (process.platform === 'win32') {
    return join(resourcesDir, 'icon.ico')
  } else {
    return join(resourcesDir, 'icon.png')
  }
}

function saveMainWindowState(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const mainWindowState = getPersistableMainWindowState(mainWindow)
  if (!mainWindowState) return
  updateSettings({
    mainWindowState,
  })
}

function isDevServerNavigation(url: string): boolean {
  try {
    return new URL(url).origin === 'http://127.0.0.1:5173'
  } catch {
    return false
  }
}

function createWindow(): void {
  const iconPath = getIconPath()
  const iconExists = existsSync(iconPath)

  if (!iconExists) {
    console.warn('App icon not found at:', iconPath)
  }

  const isMac = process.platform === 'darwin'
  const isWindows = process.platform === 'win32'

  const titleBarOptions = isMac
    ? {
        titleBarStyle: 'hiddenInset' as const,
        trafficLightPosition: { x: 18, y: 18 },
        vibrancy: 'under-window' as const,
        visualEffectState: 'followWindow' as const,
      }
    : isWindows
      ? { titleBarStyle: 'hidden' as const }
      : {}

  const savedState = getSettings().mainWindowState
  const initialBounds = getInitialMainWindowBounds(savedState)

  mainWindow = new BrowserWindow({
    ...initialBounds,
    minWidth: MIN_MAIN_WINDOW_WIDTH,
    minHeight: MIN_MAIN_WINDOW_HEIGHT,
    icon: iconExists ? iconPath : undefined,
    show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // 实验：恢复 Chromium 的后台调度节流，避免隐藏窗口的 renderer 持续占用主线程。
      // 当前排队消息自动投递仍由 renderer 消费 STREAM_COMPLETE；隐藏窗口下可能延后，
      // 这是本分支需要与卡顿改善一起验证的行为代价。
      backgroundThrottling: true,
    },
    ...titleBarOptions,
  })
  setStoredMainWindow(mainWindow)
  installWindowsZoomInFallback(mainWindow)
  browserController.setOwnerWindow(mainWindow)

  // Load the renderer
  const isDev = !app.isPackaged
  const rendererPath = join(__dirname, 'renderer', 'index.html')
  const rendererEntryUrl = isDev ? 'http://127.0.0.1:5173' : pathToFileURL(rendererPath).toString()
  const loadMainRenderer = (): Promise<void> => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return Promise.reject(new Error('主窗口已销毁'))
    }
    return isDev
      ? mainWindow.loadURL(rendererEntryUrl)
      : mainWindow.loadFile(rendererPath)
  }

  // 主 Renderer 无法加载或崩溃时，不能让启动页无限停留；优先有限次数自动恢复。
  let hasShownRendererFailure = false
  let rendererRecoveryAttempts: number[] = []
  const showRendererFailure = (reason: string): void => {
    // 主窗口已销毁时也要清理启动页：隐藏的启动页会挡住 window-all-closed，
    // 让应用变成既无可见界面也无法退出的僵尸进程。
    dismissStartupSplash()
    if (!mainWindow || mainWindow.isDestroyed()) return

    if (hasShownRendererFailure) {
      mainWindow.show()
      return
    }

    hasShownRendererFailure = true
    const escapeHtml = (value: string): string => value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
    const page = `<!doctype html><html><head><meta charset="utf-8"><title>Proma 无法加载</title><style>body{font:14px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:48px;color:#222;background:#fff}main{max-width:680px;margin:auto}h1{font-size:20px;font-weight:600}pre{white-space:pre-wrap;background:#f3f3f3;padding:16px;border-radius:8px}a{display:inline-block;margin-top:12px;padding:9px 14px;border-radius:6px;background:#222;color:#fff;text-decoration:none}</style></head><body><main><h1>Proma 无法加载主界面</h1><pre>${escapeHtml(reason)}</pre><a href="${escapeHtml(rendererEntryUrl)}">重新加载主界面</a></main></body></html>`
    mainWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`).catch((error) => {
      console.error('[启动] 降级错误页加载失败:', error)
      mainWindow?.show()
    })
  }
  mainWindow.webContents.on('console-message', (details) => {
    logRendererConsoleMessage({
      level: details.level,
      message: details.message,
      sourceId: details.sourceId,
      lineNumber: details.lineNumber,
    })
  })
  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    logMainDiagnostic('did-fail-load', {
      errorCode,
      errorDescription,
      validatedURL,
      isMainFrame,
      windowId: mainWindow?.id,
    })
    if (!isMainFrame || errorCode === -3) return
    console.error(`[启动] 主 Renderer 加载失败 (${errorCode}): ${errorDescription} (${validatedURL})`)
    showRendererFailure(errorDescription)
  })
  mainWindow.webContents.on('did-finish-load', () => {
    // 主 Renderer 成功恢复后重新开始计数；只有连续失败才应进入错误页。
    if (!hasShownRendererFailure) rendererRecoveryAttempts = []
  })
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    const isQuitting = getIsQuitting()
    const processId = (() => {
      try {
        return mainWindow?.webContents.getProcessId()
      } catch {
        return undefined
      }
    })()
    const rendererUrl = (() => {
      try {
        return mainWindow?.webContents.getURL()
      } catch {
        return undefined
      }
    })()
    const crashContext = {
      reason: details.reason,
      exitCode: details.exitCode,
      url: rendererUrl,
      processId,
    }
    // 先落盘再决定是否恢复：clean-exit / 退出流程也要留下事件供之后核对。
    logMainDiagnostic('render-process-gone', {
      ...crashContext,
      isQuitting,
      windowId: mainWindow?.id,
    })

    // clean-exit 和应用退出不属于 Renderer 故障；避免退出过程中重新加载主窗口。
    if (isQuitting || details.reason === 'clean-exit') return

    const now = Date.now()
    rendererRecoveryAttempts = rendererRecoveryAttempts.filter(
      (attemptAt) => now - attemptAt < RENDERER_RECOVERY_WINDOW_MS,
    )
    console.error('[启动] 主 Renderer 进程异常退出:', crashContext)

    if (!hasShownRendererFailure && canRecoverRenderer(rendererRecoveryAttempts, now)) {
      rendererRecoveryAttempts.push(now)
      console.warn(`[启动] 尝试恢复主 Renderer（${rendererRecoveryAttempts.length}/2）`)
      void loadMainRenderer().catch((error) => {
        console.error('[启动] 主 Renderer 自动恢复失败:', error)
        showRendererFailure(`Renderer 进程异常退出：${details.reason}`)
      })
      return
    }

    showRendererFailure(`Renderer 进程异常退出：${details.reason}\n退出码：${details.exitCode}`)
  })

  let unresponsiveStartedAt: number | null = null
  mainWindow.on('unresponsive', () => {
    unresponsiveStartedAt = Date.now()
    console.error('[窗口] 主窗口未响应')
    logMainDiagnostic('unresponsive', { windowId: mainWindow?.id })
  })
  mainWindow.on('responsive', () => {
    const durationMs = unresponsiveStartedAt === null ? undefined : Date.now() - unresponsiveStartedAt
    unresponsiveStartedAt = null
    console.warn('[窗口] 主窗口已恢复响应')
    logMainDiagnostic('responsive', { windowId: mainWindow?.id, durationMs })
  })

  // 窗口就绪后，按保存的状态决定是否最大化
  mainWindow.once('ready-to-show', () => {
    if (savedState?.isMaximized ?? true) {
      mainWindow?.maximize()
    }
    if (process.platform === 'darwin' && app.dock) {
      app.dock.show()
    }
    // 仅在主窗口首帧已完成合成后移除原生启动页，避免冷启动时的空白与闪屏。
    dismissStartupSplash()
    mainWindow?.show()
  })

  // 持久化窗口大小和位置（防抖 500ms，避免频繁写入）
  let windowStateSaveTimer: ReturnType<typeof setTimeout> | null = null
  const scheduleWindowStateSave = (): void => {
    if (windowStateSaveTimer) clearTimeout(windowStateSaveTimer)
    windowStateSaveTimer = setTimeout(() => {
      windowStateSaveTimer = null
      saveMainWindowState()
    }, 500)
  }
  mainWindow.on('resize', scheduleWindowStateSave)
  mainWindow.on('move', scheduleWindowStateSave)

  // 拦截页面内导航，外部链接用系统浏览器打开，防止 Electron 窗口被覆盖
  mainWindow.webContents.on('will-navigate', (event, url) => {
    // 错误页上的“重新加载主界面”需要放行回到原始入口。
    if (url === rendererEntryUrl) {
      hasShownRendererFailure = false
      rendererRecoveryAttempts = []
      return
    }
    // 允许开发模式下的 Vite HMR 热重载
    if (isDev && isDevServerNavigation(url)) return
    event.preventDefault()
    if (url.startsWith('http://') || url.startsWith('https://')) {
      shell.openExternal(url)
    }
  })

  // 拦截 window.open / target="_blank" 链接
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  if (isDev) mainWindow.webContents.openDevTools()
  void loadMainRenderer().catch((error) => {
    console.error('[启动] 主 Renderer 初始加载失败:', error)
    showRendererFailure(error instanceof Error ? error.message : String(error))
  })

  // macOS: 点击关闭按钮时隐藏窗口+应用，而不是退出
  // 同时隐藏应用（类似 Cmd+H），确保点击 Dock 图标时 macOS 能正确触发 activate 事件
  if (process.platform === 'darwin') {
    mainWindow.on('close', (event) => {
      if (!getIsQuitting()) {
        // 隐藏前先刷新挂起的窗口状态保存
        if (windowStateSaveTimer) {
          clearTimeout(windowStateSaveTimer)
          windowStateSaveTimer = null
        }
        saveMainWindowState()
        event.preventDefault()
        if (mainWindow && !mainWindow.isDestroyed()) {
          hideMacMainWindowAfterClose(mainWindow, app)
        }
      }
    })
  }

  // Windows: 点击关闭按钮时隐藏窗口到托盘，而不是退出
  if (process.platform === 'win32') {
    mainWindow.on('close', (event) => {
      if (!getIsQuitting() && getTray()) {
        // 隐藏前先刷新挂起的窗口状态保存
        if (windowStateSaveTimer) {
          clearTimeout(windowStateSaveTimer)
          windowStateSaveTimer = null
        }
        saveMainWindowState()
        event.preventDefault()
        mainWindow?.hide()
      }
    })
  }

  mainWindow.on('closed', () => {
    setStoredMainWindow(null)
    browserController.dispose()
    mainWindow = null
  })
}

function sendToMainWindow(channel: string, data?: unknown): void {
  showAndFocusMainWindow()

  const win = mainWindow
  if (!win || win.isDestroyed()) return

  const send = (): void => {
    if (!win.isDestroyed()) {
      win.webContents.send(channel, data)
    }
  }

  if (win.webContents.isLoading()) {
    win.webContents.once('did-finish-load', send)
  } else {
    send()
  }
}

app.whenReady().then(bootstrap).catch(handleBootstrapFailure)

/**
 * 启动主流程。所有非关键步骤用 safeRun / safeAwait 隔离，
 * 单点失败不应阻止窗口和托盘的创建（用户至少要能看到界面）。
 */
async function bootstrap(): Promise<void> {
  // 单实例互斥锁：必须在任何后台服务（bridges / scheduler / watcher / 控制面）启动前同步获取，
  // 与独立 Headless Daemon 冲突时提示并阻止后续启动，避免双写 JSONL 与 IM 长连接互踢。
  if (!acquireElectronControlLock()) {
    app.quit()
    return
  }

  // 先把诊断日志落到 app.getPath('logs')；初始化失败也只告警，不阻断启动。
  safeRun('initializeAppLogging', () => {
    initializeAppLogging(app.getPath('logs'))
    console.log('[诊断日志] 日志目录:', app.getPath('logs'))
    logMainDiagnostic('app-started', {
      version: app.getVersion(),
      platform: process.platform,
      isPackaged: app.isPackaged,
      pid: process.pid,
    })
  })

  // 初始化 Proma 版本号（供 User-Agent 等全局标识使用）
  setPromaVersion(app.getVersion())

  // 旧版 safeStorage 密文自动迁移为 proma-enc:v2：必须早于后台服务（Bridge/调度器/控制面）
  // 读取密钥，让无头 Daemon 也能解密同一份配置；单文件失败只记录日志，不阻断启动。
  safeRun('migrateLegacySecrets', () => {
    const summary = migrateLegacySecrets({ configDir: getConfigDir() })
    if (summary.migratedSecrets > 0) {
      console.log(`[启动] 已自动迁移 ${summary.migratedSecrets} 项旧版密文（${summary.migratedFiles} 个文件）`)
    }
  })

  // 先显示不依赖 Renderer 的静态启动页；运行时检测耗时不会再变成用户可见的空白。
  createStartupSplashWindow()

  // 注册自定义协议 proma-file:// 用于内联预览本地文件。
  // 协议只接受主进程签发的 opaque token，不解析 renderer 提供的绝对路径。
  protocol.handle('proma-file', handlePromaFileRequest)

  // 运行时探测（Shell 环境加载 + Node/Bun/Git + Windows Shell 检测）含多次外部命令调用，
  // 不再在 createWindow 之前 await：这里只后台启动，需要结果的消费者（首次 Agent 请求、
  // GET_RUNTIME_STATUS）通过 runtime-init 的 getRuntimeReady() 等待同一个 Promise。
  // 探测失败时 Promise 解析为 null（已记录日志），窗口与降级路径不受影响。
  // Node.js 仅由 npx / npm 型 MCP 在实际连接时使用，或由用户从设置手动检测；
  // 启动时不应将其作为 Agent 的前置要求。
  safeRun('startRuntimeInitialization', () => {
    void startRuntimeInitialization({ skipNodeDetection: true })
  })

  // Create application menu
  const menu = createApplicationMenu()
  Menu.setApplicationMenu(menu)

  // Register IPC handlers
  registerIpcHandlers()

  // 收敛上次退出时遗留的运行中委派子会话（内存态丢失，无法续跑）
  safeRun('markRunningDelegationsAsInterrupted', markRunningDelegationsAsInterrupted)

  // 清扫已删除会话遗留的单会话外部 API Key（例如删除时写盘失败的补偿；索引/存储损坏时保守中止）
  safeRun('sweepOrphanSessionApiTokens', () => {
    const result = sweepOrphanSessionApiTokens()
    if (result.removed > 0) {
      console.log(`[启动] 已清扫 ${result.removed} 个已删除会话的孤儿外部 API Key`)
    } else if (result.aborted) {
      console.warn('[启动] 孤儿外部 API Key 清扫已保守中止')
    }
  })

  // 定时回收已登记退役且过宽限期的旧 Pi session artifact（启动后延迟执行一次）
  safeRun('startRetiredPiSessionArtifactSweep', () => {
    stopRetiredPiSessionArtifactSweep = startRetiredPiSessionArtifactSweep()
  })

  // Set dock icon on macOS
  // 确保 Dock 图标可见（dev 模式下通过 spawn 启动时可能不会自动显示）
  // 如果用户有保存的图标偏好则使用，否则用默认图标
  if (process.platform === 'darwin' && app.dock) {
    await app.dock.show()
    const { resolveAppIconPath } = require('./ipc')
    const settings = getSettings()
    const variantId = settings.appIconVariant
    const dockIconPath = resolveAppIconPath(variantId ?? 'default')
    if (dockIconPath && existsSync(dockIconPath)) {
      app.dock.setIcon(dockIconPath)
    }
  }

  // Create main window (will be shown when ready)
  createWindow()

  // 内置 Skills 一次性迁移原先若在主窗口前同步扫描全部工作区会延迟首屏，
  // 现后置到主窗口首帧就绪之后；首次发消息/读取 Skill 列表/创建项目前由
  // ensureDefaultSkillsReady() 等待完成。
  scheduleDefaultSkillsMigration()

  // Create system tray icon
  createTray({
    showMainWindow: showAndFocusMainWindow,
    openAgentSession: (sessionId, title) => {
      sendToMainWindow(TRAY_IPC_CHANNELS.OPEN_AGENT_SESSION, { sessionId, title })
    },
    createAgentSession: () => {
      sendToMainWindow(TRAY_IPC_CHANNELS.CREATE_SESSION, { mode: 'agent' })
    },
  })

  // 启动工作区文件监听（Agent MCP/Skills + 文件浏览器自动刷新）
  if (mainWindow) {
    safeRun('startWorkspaceWatcher', () => startWorkspaceWatcher(mainWindow!))
  }

  // 自动更新仅在生产环境启用，并由主进程统一检测 Agent 是否空闲。
  if (app.isPackaged && mainWindow) {
    configureUpdater(mainWindow, { hasActiveAgents: hasActiveAgentSessions })
    safeRun('initAutoUpdater', () => initAutoUpdater(mainWindow!))
  }

  // 快速任务窗口改为首次触发热键时按需创建，不在启动阶段预创建
  if (getSettings().voiceDictation?.enabled === true) {
    safeRun('createVoiceDictationWindow', createVoiceDictationWindow)
  }

  // 变更请求追踪：同步已有绑定并开始轮询 PR 状态。
  safeRun('initChangeRequestService', initChangeRequestService)

  // 续跑崩溃遗留的记忆主题归档 journal，避免索引仍引用已移动的正文。
  safeRun('recoverPendingMemoryArchives', () => {
    const result = recoverPendingMemoryArchives()
    if (result.recovered.length > 0) {
      console.log(`[记忆] 启动续跑归档 journal：${result.recovered.join('、')}`)
    }
    if (result.skipped.length > 0) {
      console.warn(`[记忆] 仍有未处理的归档 journal：${result.skipped.join('、')}`)
    }
  })

  // 飞书实时同步开启时，默认阻止系统自动休眠，保证远程群内继续可用。
  safeRun('syncFeishuSyncSleepBlocker', () => syncFeishuSyncSleepBlocker(getSettings()))

  // 注册全局快捷键
  safeRun('registerGlobalShortcut:quick-task', () =>
    registerGlobalShortcut('quick-task', toggleQuickTaskWindow),
  )
  safeRun('registerGlobalShortcut:show-main-window', () =>
    registerGlobalShortcut('show-main-window', showAndFocusMainWindow),
  )
  // 清单快速捕获：先把主窗口带到前台，再让渲染进程打开新建入口。
  safeRun('registerGlobalShortcut:quick-capture', () =>
    registerGlobalShortcut('quick-capture', () => {
      showAndFocusMainWindow()
      sendToMainWindow(PLANNING_IPC_CHANNELS.OPEN_QUICK_CAPTURE)
    }),
  )
  safeRun('registerGlobalShortcut:voice-dictation', () =>
    registerGlobalShortcut('voice-dictation', () => {
      toggleVoiceDictationWindow({ targetIsProma: mainWindow?.isFocused() === true })
    }),
  )

  // 启动所有已注册的 Bridge（飞书/钉钉/微信等）
  await safeAwait('startAllBridges', () => startAllBridges())
  safeRun('startBridgeSelfHealing', startBridgeSelfHealing)

  // 按需启动本地外部 API 控制面（仅在启用且存在会话 Token 时监听）
  await safeAwait('initExternalApiServer', () => initExternalApiServer())

  // 启动定时任务调度器（恢复持久化的 active 任务）
  safeRun('startScheduler', startScheduler)
  safeRun('startPlanningReminderScheduler', () => startPlanningReminderScheduler({
    onNotificationClick: () => {
      const target = BrowserWindow.getAllWindows().find((item) => !item.isDestroyed())
      if (!target) return
      target.show()
      target.focus()
    },
  }))

  // Computer Use 驱动更新检查：启动先推缓存结论，之后按天（带抖动）访问 CDN。
  safeRun('startCuaCdnChecks', () => {
    stopCuaCdnUpdateChecks = startCuaCdnChecks(
      join(getConfigDir(), 'computer-use-update.json'),
      (status) => {
        for (const win of BrowserWindow.getAllWindows()) {
          if (win.isDestroyed()) continue
          win.webContents.send(COMPUTER_USE_IPC_CHANNELS.UPDATE_STATUS_CHANGED, status)
        }
      },
    )
  })
  safeRun('startPlanningNativeSyncCoordinator', startPlanningNativeSyncCoordinator)
  void safeAwait('startElectronControlPlane', startElectronControlPlane)

  app.on('activate', () => {
    if (shouldSuppressVoiceDictationActivate()) {
      return
    }

    // 直接检查 mainWindow 引用，避免 getAllWindows() 包含 DevTools 等其他窗口导致误判
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow()
    } else {
      // 窗口已存在但可能被隐藏（macOS 关闭按钮 = hide），重新显示
      showAndFocusMainWindow()
    }
  })
}

/** 主窗口 ready-to-show 未触发时的兜底延迟（毫秒），保证内置 Skills 迁移最终一定执行 */
const DEFAULT_SKILLS_MIGRATION_FALLBACK_DELAY_MS = 3000

/**
 * 内置 Skills 迁移后置触发：优先等主窗口 ready-to-show 后执行，另设兜底定时器，
 * 避免加载失败或窗口被提前销毁时永不触发（消费方 ensureDefaultSkillsReady 仍会按需启动）。
 * 触发本身幂等，多次调用只会执行一次迁移检查。
 */
function scheduleDefaultSkillsMigration(): void {
  const trigger = (): void => {
    safeRun('startDefaultSkillsMigration', () => {
      void startDefaultSkillsMigration()
    })
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.once('ready-to-show', trigger)
  }
  const fallback = setTimeout(trigger, DEFAULT_SKILLS_MIGRATION_FALLBACK_DELAY_MS)
  fallback.unref()
}

/** 同步启动钩子隔离：单点失败仅记录日志，不阻断启动链。 */
function safeRun(name: string, fn: () => void): void {
  try {
    fn()
  } catch (err) {
    console.error(`[启动] ${name} 失败（已隔离）:`, err)
  }
}

/** 异步启动钩子隔离：同 safeRun，但适用于返回 Promise 的钩子。 */
async function safeAwait(name: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn()
  } catch (err) {
    console.error(`[启动] ${name} 失败（已隔离）:`, err)
  }
}

/**
 * whenReady 顶层兜底：理论上 bootstrap 内的 safeRun/safeAwait 已经把所有可预期
 * 异常隔离掉了，能走到这里说明出了 bootstrap 本身控制流的意外（极端情况），
 * 此时仍尝试创建一个降级窗口，让用户至少能看到界面、复制日志、提交反馈。
 */
function handleBootstrapFailure(err: unknown): void {
  console.error('[启动] bootstrap 致命错误，进入降级模式:', err)

  try {
    logMainDiagnostic('bootstrap-failure', {
      message: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    })
    const message = err instanceof Error ? (err.stack ?? err.message) : String(err)
    dialog.showErrorBox(
      'Proma 启动遇到错误',
      `部分功能可能不可用：\n\n${message}\n\n` +
        `日志位置：${app.getPath('logs')}\n\n` +
        `常见原因与排查：\n` +
        `1. 旧版 Proma 进程未退出（终端运行 killall Proma 后重试）\n` +
        `2. ~/.proma/ 配置损坏（重命名 ~/.proma 后重启）\n` +
        `3. 系统 Keychain 无法解密保存的凭证（删除 ~/.proma/feishu.json 等后重新登录）\n\n` +
        `如需协助请到 GitHub Issues 反馈。`,
    )
  } catch {
    /* dialog 也失败，无能为力 */
  }

  try {
    registerIpcHandlers()
    createWindow()
  } catch (fallbackErr) {
    console.error('[启动] 降级窗口创建也失败:', fallbackErr)
    // 主窗口与降级窗口都没建成时，保留隐藏的启动页会变成一个不可见也关不掉的窗口；
    // 这里主动销毁启动页，让应用按 window-all-closed 正常退出，而不是悬在那里。
    dismissStartupSplash()
  }
}

app.on('window-all-closed', () => {
  // 非 macOS：关闭所有窗口时退出应用
  // macOS：保持应用运行（可通过 tray 或 Dock 重新打开）
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('before-quit', () => {
  // 标记正在退出，让 close 事件不再阻止关闭
  setQuitting()

  // 中止所有活跃的 Agent 子进程
  stopAllAgents()
  void stopAllTerminals()
  sshPortForwardManager.stopAll()
  sshSessionManager.closeAll()
  browserController.dispose()
  // 清理更新器定时器
  cleanupUpdater()
  // 停止工作区文件监听
  stopWorkspaceWatcher()
  // 停止所有 Bridge
  stopBridgeSelfHealing()
  stopAllBridges()
  void stopExternalApiServer()
  // 先下线发现文件阻止外部新请求，并启动控制面 server 异步关闭；
  // 此时继续持有 daemon.lock，待下方全部调度器停止及同步落盘完成后再释放锁。
  removeElectronDiscoverySync()
  void stopElectronControlServerOnly()
  // 停止 Computer Use 更新检查定时器
  stopCuaCdnUpdateChecks?.()
  stopCuaCdnUpdateChecks = undefined

  // 停止定时任务调度器
  stopScheduler()
  // 停止变更请求轮询器
  disposeChangeRequestService()
  stopPlanningReminderScheduler()
  stopPlanningNativeSyncCoordinator()
  // 释放飞书同步防休眠
  stopFeishuSyncSleepBlocker()
  // 注销全局快捷键
  unregisterAllGlobalShortcuts()
  // 销毁辅助窗口
  destroyQuickTaskWindow()
  destroyVoiceDictationWindow()
  // 关闭 Pi MCP 桥接连接（释放 stdio 子进程）
  disposePiMcpConnections().catch(() => {})
  // 退出前同步落盘合批中的会话索引，避免丢失最近的元数据变更
  try {
    flushAgentSessionIndexSync()
  } catch (error) {
    console.error('[退出] 刷新 Agent 会话索引失败:', error)
  }
  // 退出前同步落盘合批中的协同看板，避免丢失最近的备注/动态
  try {
    flushCollaborationBoardPersistenceSync()
  } catch (error) {
    console.error('[退出] 刷新协同看板失败:', error)
  }
  stopRetiredPiSessionArtifactSweep?.()
  stopRetiredPiSessionArtifactSweep = undefined
  // 所有同步停服与会话索引 / 协同看板落盘均已完成，此刻才释放 daemon.lock，
  // 避免新启动的 Headless Daemon 与退出中的桌面端并发读写配置文件。
  cleanupElectronControlPlaneSync()
  // Clean up system tray before quitting
  destroyTray()
})

app.on('will-quit', () => {
  // 幂等兜底：确保退出链路结束前 daemon.lock 与发现文件已清理。
  cleanupElectronControlPlaneSync()
})
