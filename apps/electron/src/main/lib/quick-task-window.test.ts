import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readAppFile } from '../../test-support/read-app-file'
import { electronMockState, reclaimEnvMocks, resetEnvMocks } from '@proma/daemon/lib/test-support/env-mocks'

/**
 * 快速任务窗口契约：
 * 1) 启动路径不预创建窗口，首次触发热键才按需创建；
 * 2) 首次按需创建路径在正常就绪 / did-finish-load / 加载失败 / 超时下都能显示，
 *    且创建过程中重复 toggle 不会重复创建窗口。
 */

class FakeWebContents {
  sent: Array<[string, unknown]> = []
  private handlers = new Map<string, Array<(...args: unknown[]) => void>>()

  on(event: string, cb: (...args: unknown[]) => void): void {
    const list = this.handlers.get(event) ?? []
    list.push(cb)
    this.handlers.set(event, list)
  }

  once(event: string, cb: (...args: unknown[]) => void): void {
    this.on(event, cb)
  }

  emit(event: string, ...args: unknown[]): void {
    for (const cb of this.handlers.get(event) ?? []) cb(...args)
  }

  send(channel: string, ...args: unknown[]): void {
    this.sent.push([channel, args])
  }
}

class FakeBrowserWindow {
  static instances: FakeBrowserWindow[] = []
  static rejectNextLoad = false
  webContents = new FakeWebContents()
  opts: Record<string, unknown>
  visible = false
  focused = 0
  shown = 0
  destroyed = false
  bounds: Record<string, number> | null = null
  private handlers = new Map<string, Array<(...args: unknown[]) => void>>()

  constructor(opts: Record<string, unknown>) {
    this.opts = opts
    FakeBrowserWindow.instances.push(this)
  }

  on(event: string, cb: (...args: unknown[]) => void): this {
    const list = this.handlers.get(event) ?? []
    list.push(cb)
    this.handlers.set(event, list)
    return this
  }

  once(event: string, cb: (...args: unknown[]) => void): this {
    const wrapper = (...args: unknown[]) => {
      this.remove(event, wrapper)
      cb(...args)
    }
    return this.on(event, wrapper)
  }

  private remove(event: string, cb: (...args: unknown[]) => void): void {
    const list = this.handlers.get(event) ?? []
    this.handlers.set(
      event,
      list.filter((item) => item !== cb),
    )
  }

  emit(event: string, ...args: unknown[]): void {
    for (const cb of [...(this.handlers.get(event) ?? [])]) cb(...args)
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  isVisible(): boolean {
    return this.visible
  }

  show(): void {
    this.shown += 1
    this.visible = true
  }

  hide(): void {
    this.visible = false
  }

  focus(): void {
    this.focused += 1
  }

  setBounds(bounds: Record<string, number>): void {
    this.bounds = bounds
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.visible = false
    this.emit('closed')
  }

  loadURL(_url: string): Promise<void> {
    return this.makeLoadPromise()
  }

  loadFile(_path: string, _opts?: unknown): Promise<void> {
    return this.makeLoadPromise()
  }

  private makeLoadPromise(): Promise<void> {
    if (FakeBrowserWindow.rejectNextLoad) {
      FakeBrowserWindow.rejectNextLoad = false
      return Promise.reject(new Error('mock load failure'))
    }
    return Promise.resolve()
  }
}

reclaimEnvMocks()

const {
  createQuickTaskWindow,
  destroyQuickTaskWindow,
  hideQuickTaskWindow,
  toggleQuickTaskWindow,
} = await import('./quick-task-window')

function windows(): FakeBrowserWindow[] {
  return FakeBrowserWindow.instances as unknown as FakeBrowserWindow[]
}

beforeEach(() => {
  FakeBrowserWindow.instances = []
  FakeBrowserWindow.rejectNextLoad = false
  electronMockState.app.isPackaged = true
  electronMockState.screen.primary.workArea = { x: 0, y: 0, width: 1920, height: 1080 }
  electronMockState.createBrowserWindow = (options) =>
    new FakeBrowserWindow(options as Record<string, unknown>)
})

afterEach(() => {
  destroyQuickTaskWindow()
  resetEnvMocks()
})

describe('快速任务窗口启动契约', () => {
  test('Given 主进程启动路径 When 检查 Then 不再预创建 quick-task 窗口', () => {
    const source = readAppFile('src/main/index.ts')
    expect(source).toContain("from './lib/quick-task-window'")
    expect(source).not.toContain('createQuickTaskWindow')
    expect(source).toContain('registerGlobalShortcut(\'quick-task\', toggleQuickTaskWindow)')
    expect(source).toContain('destroyQuickTaskWindow()')
  })
})

describe('快速任务窗口首次按需创建', () => {
  test('Given 启动后未触发热键 When 检查 Then 不创建窗口', () => {
    expect(windows()).toHaveLength(0)
  })

  test('Given 首次触发热键 When ready-to-show 触发 Then 创建单个窗口并定位显示', () => {
    toggleQuickTaskWindow()
    expect(windows()).toHaveLength(1)
    const win = windows()[0]!
    expect(win.opts.show).toBe(false)
    expect(win.opts.transparent).toBe(true)
    expect(win.opts.alwaysOnTop).toBe(true)
    expect(win.visible).toBe(false)

    win.emit('ready-to-show')
    expect(win.visible).toBe(true)
    expect(win.shown).toBe(1)
    expect(win.focused).toBe(1)
    expect(win.bounds).toEqual({ x: 620, y: 270, width: 680, height: 320 })
    expect(win.webContents.sent.some(([channel]) => channel === 'quick-task:focus')).toBe(true)
  })

  test('Given 创建过程中连续 toggle When 未就绪 Then 只创建一个窗口且就绪后仅显示一次', () => {
    toggleQuickTaskWindow()
    toggleQuickTaskWindow()
    toggleQuickTaskWindow()
    expect(windows()).toHaveLength(1)
    const win = windows()[0]!
    win.emit('ready-to-show')
    expect(win.shown).toBe(1)
    expect(win.visible).toBe(true)
  })

  test('Given 窗口已显示 When 再次 toggle Then 隐藏且不重复创建', () => {
    toggleQuickTaskWindow()
    const win = windows()[0]!
    win.emit('ready-to-show')
    toggleQuickTaskWindow()
    expect(win.visible).toBe(false)
    expect(windows()).toHaveLength(1)
  })

  test('Given 窗口已创建并隐藏 When 再次 toggle Then 直接定位显示不重新创建', () => {
    toggleQuickTaskWindow()
    const win = windows()[0]!
    win.emit('ready-to-show')
    toggleQuickTaskWindow()
    expect(win.visible).toBe(false)
    toggleQuickTaskWindow()
    expect(windows()).toHaveLength(1)
    expect(win.visible).toBe(true)
    expect(win.shown).toBe(2)
  })

  test('Given 窗口显示中 When 失焦 Then 自动隐藏', () => {
    toggleQuickTaskWindow()
    const win = windows()[0]!
    win.emit('ready-to-show')
    win.emit('blur')
    expect(win.visible).toBe(false)
  })

  test('Given ready-to-show 不触发 When did-finish-load 到达 Then 仍能显示', () => {
    toggleQuickTaskWindow()
    const win = windows()[0]!
    win.webContents.emit('did-finish-load')
    expect(win.visible).toBe(true)
    expect(win.shown).toBe(1)
    // 之后 ready-to-show 再到达不会重复显示
    win.emit('ready-to-show')
    expect(win.shown).toBe(1)
  })

  test('Given 页面加载失败 When did-fail-load 到达 Then 兜底显示窗口', () => {
    toggleQuickTaskWindow()
    const win = windows()[0]!
    win.webContents.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED')
    expect(win.visible).toBe(true)
    expect(win.shown).toBe(1)
  })

  test('Given loadFile 抛错 When load promise reject Then 兜底显示窗口', async () => {
    FakeBrowserWindow.rejectNextLoad = true
    toggleQuickTaskWindow()
    const win = windows()[0]!
    await Promise.resolve()
    await Promise.resolve()
    expect(win.visible).toBe(true)
    expect(win.shown).toBe(1)
  })

  test('Given 就绪前调用隐藏 When ready-to-show 稍后到达 Then 保持隐藏', () => {
    toggleQuickTaskWindow()
    const win = windows()[0]!
    hideQuickTaskWindow()
    win.emit('ready-to-show')
    expect(win.visible).toBe(false)
    expect(win.shown).toBe(0)
  })

  test('Given 窗口已销毁 When toggle Then 重新按需创建新窗口', () => {
    toggleQuickTaskWindow()
    const first = windows()[0]!
    first.emit('ready-to-show')
    destroyQuickTaskWindow()
    expect(first.destroyed).toBe(true)

    toggleQuickTaskWindow()
    expect(windows()).toHaveLength(2)
    const second = windows()[1]!
    second.emit('ready-to-show')
    expect(second.visible).toBe(true)
  })

  test('Given 窗口已存在 When 显式调用 createQuickTaskWindow Then 复用不重复创建', () => {
    createQuickTaskWindow()
    createQuickTaskWindow()
    expect(windows()).toHaveLength(1)
  })

  test('Given 从未创建窗口 When 调用 hide/destroy Then 不抛错', () => {
    expect(() => hideQuickTaskWindow()).not.toThrow()
    expect(() => destroyQuickTaskWindow()).not.toThrow()
  })

  test('Given 长时间未就绪 When 超过兜底超时 Then 回退为直接显示', async () => {
    toggleQuickTaskWindow()
    const win = windows()[0]!
    expect(win.visible).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 1600))
    expect(win.visible).toBe(true)
    expect(win.shown).toBe(1)
  })
})
