/**
 * Electron 文本输出宿主实现测试。
 *
 * 覆盖 text-output-service 迁出 electron 后的 Electron 侧适配（electron-host-platform 中注册）：
 * 1. writeClipboardText() 走 Electron clipboard.writeText() 并返回 true；
 * 2. isMainWindowFocused() 与原 text-output-service 内的
 *    `BrowserWindow.getFocusedWindow() === getMainWindow()` 判定等价（含双方都为 null 的旧语义）；
 * 3. initElectronHostPlatform() 会把这套实现安装进 text-output-host 注册表。
 *
 * electron 模块统一走 test-support/env-mocks 的共享 mock（不使用 mock.module）。
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { BrowserWindow as ElectronBrowserWindow } from 'electron'
import { electronMockState, reclaimEnvMocks, resetEnvMocks } from '@proma/daemon/lib/test-support/env-mocks'
import { setMainWindow } from '@proma/daemon/lib/main-window-store'
import {
  isTextOutputMainWindowFocused,
  setTextOutputHost,
  writeTextOutputClipboard,
} from '../lib/text-output-host'

reclaimEnvMocks()

const electron = await import('electron')
const { BrowserWindow } = electron
const { createElectronTextOutputHost, initElectronHostPlatform } = await import('./electron-host-platform')

type FocusedWindowGetter = () => unknown
const browserWindowStatics = BrowserWindow as unknown as { getFocusedWindow: FocusedWindowGetter }
let originalGetFocusedWindow: FocusedWindowGetter

/** 只提供文本输出判定关心的最小窗口形状，按 Electron 的 BrowserWindow 类型交给被测代码。 */
function createFakeWindow(): ElectronBrowserWindow {
  return {
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, send: () => undefined },
  } as unknown as ElectronBrowserWindow
}

function patchFocusedWindow(getter: FocusedWindowGetter): void {
  browserWindowStatics.getFocusedWindow = getter
}

beforeEach(() => {
  originalGetFocusedWindow = browserWindowStatics.getFocusedWindow
  setMainWindow(null)
  setTextOutputHost(null)
})

afterEach(() => {
  browserWindowStatics.getFocusedWindow = originalGetFocusedWindow
  setMainWindow(null)
  setTextOutputHost(null)
  // 复位共享 electron mock 状态，并把 HostPlatform 恢复为 mock 注册的 test 宿主。
  resetEnvMocks()
})

describe('createElectronTextOutputHost', () => {
  test('writeClipboardText() 调用 Electron clipboard 并返回 true', () => {
    electronMockState.clipboard.text = ''
    const host = createElectronTextOutputHost()

    expect(host.writeClipboardText('听写文本')).toBe(true)
    expect(electronMockState.clipboard.text).toBe('听写文本')
  })

  test('聚焦窗口就是主窗口时 isMainWindowFocused() 为 true', () => {
    const mainWindow = createFakeWindow()
    setMainWindow(mainWindow)
    patchFocusedWindow(() => mainWindow)
    const host = createElectronTextOutputHost()

    expect(host.isMainWindowFocused()).toBe(true)
  })

  test('聚焦窗口是其他窗口、或没有窗口聚焦时 isMainWindowFocused() 为 false', () => {
    const mainWindow = createFakeWindow()
    const otherWindow = createFakeWindow()
    setMainWindow(mainWindow)
    const host = createElectronTextOutputHost()

    patchFocusedWindow(() => otherWindow)
    expect(host.isMainWindowFocused()).toBe(false)

    patchFocusedWindow(() => null)
    expect(host.isMainWindowFocused()).toBe(false)
  })

  test('主窗口与聚焦窗口都不存在时保留旧语义（null === null 判定为 true）', () => {
    setMainWindow(null)
    patchFocusedWindow(() => null)
    const host = createElectronTextOutputHost()

    expect(host.isMainWindowFocused()).toBe(true)
  })
})

describe('initElectronHostPlatform 注册', () => {
  test('初始化后 text-output-host 已安装 Electron 实现', () => {
    const mainWindow = createFakeWindow()
    setMainWindow(mainWindow)
    patchFocusedWindow(() => mainWindow)

    initElectronHostPlatform()

    expect(isTextOutputMainWindowFocused()).toBe(true)
    expect(writeTextOutputClipboard('由 Electron clipboard 写入')).toBe(true)
    expect(electronMockState.clipboard.text).toBe('由 Electron clipboard 写入')
  })
})
