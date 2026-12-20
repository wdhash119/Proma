/**
 * 快速任务窗口管理
 *
 * 按需创建：首次触发全局快捷键时创建并显示，避免启动阶段预创建窗口的开销。
 * 无边框 + 透明 + 置顶，失焦自动隐藏。
 */

import { BrowserWindow, screen } from 'electron'
import { join } from 'path'
import { app } from 'electron'

/** 快速任务窗口单例 */
let quickTaskWindow: BrowserWindow | null = null
/** 页面是否已就绪（ready-to-show / did-finish-load 任一先到即视为就绪） */
let quickTaskReady = false
/** 页面就绪前已请求显示时，就绪后立即显示 */
let quickTaskShowWhenReady = false
/** ready-to-show 迟迟不触发时的兜底定时器 */
let quickTaskFallbackTimer: ReturnType<typeof setTimeout> | null = null

/** 窗口宽高 */
const WINDOW_WIDTH = 680
const WINDOW_HEIGHT = 320
/** 等待窗口就绪的兜底超时；超时后仍按当前窗口直接显示，避免快捷键无响应 */
const READY_TIMEOUT_MS = 1500

function clearFallbackTimer(): void {
  if (quickTaskFallbackTimer !== null) {
    clearTimeout(quickTaskFallbackTimer)
    quickTaskFallbackTimer = null
  }
}

/** 窗口就绪（或加载失败/超时兜底）：若之前请求过显示，则定位并显示 */
function markReadyAndReveal(): void {
  clearFallbackTimer()
  quickTaskReady = true
  if (!quickTaskShowWhenReady) return
  quickTaskShowWhenReady = false
  positionAndShow()
}

/**
 * 创建快速任务窗口（隐藏状态）
 *
 * 首次触发热键时调用；若窗口已存在则复用。
 */
export function createQuickTaskWindow(): void {
  if (quickTaskWindow && !quickTaskWindow.isDestroyed()) return

  quickTaskReady = false
  quickTaskShowWhenReady = false
  clearFallbackTimer()

  const win = new BrowserWindow({
    width: WINDOW_WIDTH,
    height: WINDOW_HEIGHT,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    hasShadow: false,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  quickTaskWindow = win

  const isCurrent = (): boolean => quickTaskWindow === win && !win.isDestroyed()

  // 正常就绪路径
  win.once('ready-to-show', () => {
    if (isCurrent()) markReadyAndReveal()
  })

  // ready-to-show 未触发但页面已完成加载时的等价就绪信号
  const webContents = win.webContents
  if (webContents && typeof webContents.once === 'function') {
    webContents.once('did-finish-load', () => {
      if (isCurrent()) markReadyAndReveal()
    })
    // 加载失败兜底：仍显示窗口，避免热键按下后无任何反馈
    webContents.once('did-fail-load', (_event, errorCode, errorDescription) => {
      console.warn(`[快速任务窗口] 页面加载失败（${errorCode} ${errorDescription}），回退为直接显示`)
      if (isCurrent()) markReadyAndReveal()
    })
  }

  // 加载渲染进程（附带 query 参数区分窗口类型）
  const isDev = !app.isPackaged
  const loadResult = isDev
    ? win.loadURL('http://127.0.0.1:5173?window=quick-task')
    : win.loadFile(join(__dirname, 'renderer', 'index.html'), {
        query: { window: 'quick-task' },
      })
  // loadURL/loadFile 的 rejection 同样兜底，避免未处理拒绝且窗口永不显示
  if (loadResult && typeof loadResult.catch === 'function') {
    loadResult.catch((error: unknown) => {
      console.warn('[快速任务窗口] 加载页面失败，回退为直接显示', error)
      if (isCurrent()) markReadyAndReveal()
    })
  }

  // 失焦自动隐藏
  win.on('blur', () => {
    if (!win.isDestroyed()) {
      win.hide()
    }
  })

  win.on('closed', () => {
    if (quickTaskWindow !== win) return
    clearFallbackTimer()
    quickTaskWindow = null
    quickTaskReady = false
    quickTaskShowWhenReady = false
  })

  console.log('[快速任务窗口] 已创建')
}

/** 请求显示窗口：已就绪则立即显示，否则等待就绪（含超时兜底） */
function requestShow(): void {
  if (!quickTaskWindow || quickTaskWindow.isDestroyed()) return
  if (quickTaskReady) {
    quickTaskShowWhenReady = false
    positionAndShow()
    return
  }
  quickTaskShowWhenReady = true
  if (quickTaskFallbackTimer !== null) return
  quickTaskFallbackTimer = setTimeout(() => {
    quickTaskFallbackTimer = null
    if (!quickTaskWindow || quickTaskWindow.isDestroyed()) return
    if (!quickTaskShowWhenReady) return
    console.warn('[快速任务窗口] 等待就绪超时，回退为直接显示')
    quickTaskReady = true
    quickTaskShowWhenReady = false
    positionAndShow()
  }, READY_TIMEOUT_MS)
}

/**
 * 切换快速任务窗口显示/隐藏
 *
 * 首次调用时按需创建窗口；就绪前重复触发不会重复创建窗口。
 * 窗口居中于鼠标所在显示器的上方 25% 位置。
 */
export function toggleQuickTaskWindow(): void {
  if (!quickTaskWindow || quickTaskWindow.isDestroyed()) {
    createQuickTaskWindow()
  }

  if (!quickTaskWindow || quickTaskWindow.isDestroyed()) return

  if (quickTaskWindow.isVisible()) {
    quickTaskShowWhenReady = false
    clearFallbackTimer()
    quickTaskWindow.hide()
    return
  }

  requestShow()
}

/** 定位到鼠标所在显示器并显示 */
function positionAndShow(): void {
  if (!quickTaskWindow || quickTaskWindow.isDestroyed()) return

  // 获取鼠标所在的显示器
  const cursorPoint = screen.getCursorScreenPoint()
  const display = screen.getDisplayNearestPoint(cursorPoint)
  const { x, y, width, height } = display.workArea

  // 居中水平，垂直方向位于屏幕上方 25%
  const posX = Math.round(x + (width - WINDOW_WIDTH) / 2)
  const posY = Math.round(y + height * 0.25)

  quickTaskWindow.setBounds({
    x: posX,
    y: posY,
    width: WINDOW_WIDTH,
    height: WINDOW_HEIGHT,
  })

  quickTaskWindow.show()
  quickTaskWindow.focus()

  // 通知渲染进程聚焦输入框
  quickTaskWindow.webContents.send('quick-task:focus')
}

/**
 * 隐藏快速任务窗口
 */
export function hideQuickTaskWindow(): void {
  quickTaskShowWhenReady = false
  clearFallbackTimer()
  if (quickTaskWindow && !quickTaskWindow.isDestroyed() && quickTaskWindow.isVisible()) {
    quickTaskWindow.hide()
  }
}

/**
 * 销毁快速任务窗口（应用退出时调用）
 */
export function destroyQuickTaskWindow(): void {
  clearFallbackTimer()
  quickTaskShowWhenReady = false
  quickTaskReady = false
  if (quickTaskWindow && !quickTaskWindow.isDestroyed()) {
    quickTaskWindow.destroy()
  }
  quickTaskWindow = null
}
