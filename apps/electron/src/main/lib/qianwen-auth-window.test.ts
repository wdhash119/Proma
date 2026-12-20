import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { electronMockState, reclaimEnvMocks, resetEnvMocks } from './test-support/env-mocks'

/**
 * 千问授权窗口的行为契约。
 *
 * 用假 BrowserWindow 验证：域名校验、持久 profile、自动授权点击的触发边界、
 * 窗口复用与关闭回调语义。测试不创建真实窗口、不访问网络。
 */

const TRUSTED_URL = 'https://account.qianwenai.com/cli/device/verify?code=abc'

/** 模拟页面是否存在可点击的授权按钮；默认存在，脚本执行一次即成功。 */
let pageHasConsentButton = true

class FakeWebContents {
  url = ''
  executed: string[] = []
  private handlers = new Map<string, Array<() => void>>()

  on(event: string, cb: () => void): void {
    const list = this.handlers.get(event) ?? []
    list.push(cb)
    this.handlers.set(event, list)
  }

  emit(event: string): void {
    for (const cb of this.handlers.get(event) ?? []) cb()
  }

  getURL(): string {
    return this.url
  }

  async executeJavaScript(script: string): Promise<boolean> {
    this.executed.push(script)
    return pageHasConsentButton
  }

  async loadURL(url: string): Promise<void> {
    this.url = url
    this.emit('did-finish-load')
  }
}

class FakeBrowserWindow {
  static instances: FakeBrowserWindow[] = []
  webContents = new FakeWebContents()
  focused = 0
  shown = 0
  destroyed = false
  opts: Record<string, unknown>
  private handlers = new Map<string, Array<() => void>>()

  constructor(opts: Record<string, unknown>) {
    this.opts = opts
    FakeBrowserWindow.instances.push(this)
  }

  on(event: string, cb: () => void): void {
    const list = this.handlers.get(event) ?? []
    list.push(cb)
    this.handlers.set(event, list)
  }

  emit(event: string): void {
    for (const cb of this.handlers.get(event) ?? []) cb()
  }

  async loadURL(url: string): Promise<void> {
    await this.webContents.loadURL(url)
  }

  show(): void {
    this.shown += 1
  }

  focus(): void {
    this.focused += 1
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.emit('closed')
  }
}

/**
 * 窗口工厂：本文件不再替换 electron 的注册。
 *
 * 契约建立在窗口语义上（webPreferences.partition、页面加载完成后的自动授权脚本、closed
 * 回调、窗口复用），而 helper 的 MockBrowserWindow 只保证「能构造」——不保存构造参数、
 * 不派发 did-finish-load。因此用 helper 的工厂钩子 `electronMockState.createBrowserWindow`
 * 交出下面的假窗口：`new BrowserWindow(opts)` 直接返回本文件的实例，其余 electron 导出仍是
 * 单点注册的完整形状，不再需要自己 mock.module('electron') 也不影响同进程后续文件。
 */
reclaimEnvMocks()

const {
  QIANWEN_AUTH_PARTITION,
  QIANWEN_AUTO_CONSENT_SCRIPT,
  isQianwenAutoConsentUrl,
  openQianwenAuthWindow,
} = await import('./qianwen-auth-window')

/** 自动授权重试使用注入的即时 sleep，测试不等待真实定时器。 */
const immediateDeps = { sleep: async () => undefined }

beforeEach(() => {
  // 上一用例遗留的窗口在模块里仍是单例；像用户关窗一样销毁它们以复位模块状态（不触发 onClosed 的业务关闭已由句柄覆盖）。
  for (const win of FakeBrowserWindow.instances) win.destroy()
  FakeBrowserWindow.instances = []
  pageHasConsentButton = true
  // 窗口工厂钩子：交由本文件的假窗口接管 new BrowserWindow(opts)，每例显式设置一次
  // （afterEach 的 resetEnvMocks 会清空）。
  electronMockState.createBrowserWindow = (options) =>
    new FakeBrowserWindow(options as Record<string, unknown>)
})

afterEach(() => {
  // 复位共享行为：工厂钩子与 electron 默认行为都不留给下一个用例/文件。
  resetEnvMocks()
})

describe('千问授权窗口：域名校验', () => {
  test('Given 非信任地址 When 打开窗口 Then 拒绝且不创建窗口', async () => {
    for (const url of [
      'http://account.qianwenai.com/verify',
      'https://evil.example.com/verify',
      'https://account.qianwenai.com:8443/verify',
      'https://account.qianwenai.com.evil.example.com/verify',
      'not-a-url',
    ]) {
      await expect(openQianwenAuthWindow(url)).rejects.toThrow('不可信')
    }
    expect(FakeBrowserWindow.instances.length).toBe(0)
  })

  test('Given 信任授权地址 When 判断自动授权 URL Then 通过', () => {
    expect(isQianwenAutoConsentUrl(TRUSTED_URL)).toBe(true)
    expect(isQianwenAutoConsentUrl('https://evil.example.com/')).toBe(false)
  })
})

describe('千问授权窗口：创建与复用', () => {
  test('Given 信任地址 When 首次打开 Then 使用持久 profile 创建窗口并加载', async () => {
    await openQianwenAuthWindow(TRUSTED_URL, undefined, immediateDeps)
    expect(FakeBrowserWindow.instances.length).toBe(1)
    const win = FakeBrowserWindow.instances[0]!
    const prefs = win.opts.webPreferences as Record<string, unknown>
    expect(prefs.partition).toBe(QIANWEN_AUTH_PARTITION)
    expect(QIANWEN_AUTH_PARTITION.startsWith('persist:')).toBe(true)
    expect(prefs.nodeIntegration).toBe(false)
    expect(prefs.sandbox).toBe(true)
    expect(win.webContents.url).toBe(TRUSTED_URL)
  })

  test('Given 已有窗口 When 再次打开 Then 复用并聚焦不新建', async () => {
    await openQianwenAuthWindow(TRUSTED_URL, undefined, immediateDeps)
    await openQianwenAuthWindow(TRUSTED_URL, undefined, immediateDeps)
    expect(FakeBrowserWindow.instances.length).toBe(1)
    expect(FakeBrowserWindow.instances[0]!.focused).toBe(1)
  })
})

describe('千问授权窗口：自动授权点击', () => {
  test('Given 信任授权页 When 加载完成 Then 执行自动授权脚本', async () => {
    await openQianwenAuthWindow(TRUSTED_URL, undefined, immediateDeps)
    const win = FakeBrowserWindow.instances[0]!
    expect(win.webContents.executed.length).toBeGreaterThan(0)
    expect(win.webContents.executed[0]).toBe(QIANWEN_AUTO_CONSENT_SCRIPT)
  })

  test('Given 页面跳转到非信任域 When 加载完成 Then 不执行自动授权脚本', async () => {
    await openQianwenAuthWindow(TRUSTED_URL, undefined, immediateDeps)
    const win = FakeBrowserWindow.instances[0]!
    win.webContents.executed = []
    await win.loadURL('https://evil.example.com/phishing')
    expect(win.webContents.executed.length).toBe(0)
  })

  test('Given 授权按钮已点击成功 When 自动授权运行 Then 只执行一次脚本', async () => {
    await openQianwenAuthWindow(TRUSTED_URL, undefined, immediateDeps)
    const win = FakeBrowserWindow.instances[0]!
    // 脚本返回 true 后不应再重试。
    expect(win.webContents.executed.length).toBe(1)
  })

  test('Given 页面没有授权按钮 When 自动授权运行 Then 有限重试后停止', async () => {
    pageHasConsentButton = false
    await openQianwenAuthWindow(TRUSTED_URL, undefined, immediateDeps)
    // 用一个宏任务 flush 重试循环的全部微任务。
    await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
    const win = FakeBrowserWindow.instances[0]!
    expect(win.webContents.executed.length).toBe(6)
  })

  test('Given 自动授权脚本 When 检查内容 Then 精确匹配授权文案且不注入 DOM', () => {
    for (const text of ['授权', '同意授权', '确认授权', 'Authorize', 'Allow']) {
      expect(QIANWEN_AUTO_CONSENT_SCRIPT).toContain(text)
    }
    expect(QIANWEN_AUTO_CONSENT_SCRIPT).not.toContain('innerHTML')
    expect(QIANWEN_AUTO_CONSENT_SCRIPT).not.toContain('eval')
    expect(QIANWEN_AUTO_CONSENT_SCRIPT).toContain('.trim()')
  })
})

describe('千问授权窗口：关闭语义', () => {
  test('Given 用户手动关窗 When closed 触发 Then 回调 onClosed', async () => {
    let closed = 0
    await openQianwenAuthWindow(TRUSTED_URL, () => { closed += 1 }, immediateDeps)
    FakeBrowserWindow.instances[0]!.destroy()
    expect(closed).toBe(1)
  })

  test('Given 登录完成 When 服务主动关闭 Then 不触发 onClosed 且幂等', async () => {
    let closed = 0
    const handle = await openQianwenAuthWindow(TRUSTED_URL, () => { closed += 1 }, immediateDeps)
    handle.close()
    handle.close()
    expect(closed).toBe(0)
    expect(FakeBrowserWindow.instances[0]!.destroyed).toBe(true)
  })

  test('Given 窗口已关闭 When 再次打开 Then 创建新窗口', async () => {
    const handle = await openQianwenAuthWindow(TRUSTED_URL, undefined, immediateDeps)
    handle.close()
    await openQianwenAuthWindow(TRUSTED_URL, undefined, immediateDeps)
    expect(FakeBrowserWindow.instances.length).toBe(2)
  })
})

describe('千问授权窗口：归属与并发', () => {
  test('Given 两条流程共用同一窗口 When 先结束的流程关闭句柄 Then 窗口仍供后一条流程使用', async () => {
    const first = await openQianwenAuthWindow(TRUSTED_URL, undefined, immediateDeps)
    const second = await openQianwenAuthWindow(TRUSTED_URL, undefined, immediateDeps)
    const win = FakeBrowserWindow.instances[0]!
    expect(FakeBrowserWindow.instances.length).toBe(1)

    first.close()
    expect(win.destroyed).toBe(false)

    second.close()
    expect(win.destroyed).toBe(true)
  })

  test('Given 自己打开的窗口 When 句柄关闭两次 Then 幂等且不触发 onClosed', async () => {
    let closed = 0
    const handle = await openQianwenAuthWindow(TRUSTED_URL, () => { closed += 1 }, immediateDeps)
    handle.close()
    handle.close()
    expect(FakeBrowserWindow.instances[0]!.destroyed).toBe(true)
    expect(closed).toBe(0)
  })

  test('Given 用户已手动关窗 When 流程结束后关闭句柄 Then 无操作且不报错', async () => {
    const handle = await openQianwenAuthWindow(TRUSTED_URL, undefined, immediateDeps)
    FakeBrowserWindow.instances[0]!.destroy()
    expect(() => handle.close()).not.toThrow()
    expect(FakeBrowserWindow.instances[0]!.destroyed).toBe(true)
  })

  test('Given 两条流程先后使用窗口 When 用户关窗 Then 只回调最近一次流程的 onClosed', async () => {
    let firstClosed = 0
    let secondClosed = 0
    await openQianwenAuthWindow(TRUSTED_URL, () => { firstClosed += 1 }, immediateDeps)
    await openQianwenAuthWindow(TRUSTED_URL, () => { secondClosed += 1 }, immediateDeps)
    FakeBrowserWindow.instances[0]!.destroy()
    expect({ firstClosed, secondClosed }).toEqual({ firstClosed: 0, secondClosed: 1 })
  })
})

describe('千问授权窗口：静默模式', () => {
  test('Given silent=true When 创建或复用窗口 Then 隐藏且不抢焦点；手动打开时重新显示并聚焦', async () => {
    await openQianwenAuthWindow(TRUSTED_URL, undefined, { ...immediateDeps, silent: true })
    const win = FakeBrowserWindow.instances[0]!
    expect(win.opts.show).toBe(false)
    expect(win.focused).toBe(0)
    expect(win.shown).toBe(0)

    await openQianwenAuthWindow(TRUSTED_URL, undefined, { ...immediateDeps, silent: true })
    expect(FakeBrowserWindow.instances.length).toBe(1)
    expect(win.focused).toBe(0)
    expect(win.shown).toBe(0)

    await openQianwenAuthWindow(TRUSTED_URL, undefined, immediateDeps)
    expect(win.shown).toBe(1)
    expect(win.focused).toBe(1)
  })

  test('Given silent=true When 页面重定向到登录页 Then 触发 onSilentFailed 一次', async () => {
    let failed = 0
    await openQianwenAuthWindow(TRUSTED_URL, undefined, {
      ...immediateDeps,
      silent: true,
      onSilentFailed: () => { failed += 1 },
    })
    const win = FakeBrowserWindow.instances[0]!
    await win.loadURL('https://passport.aliyun.com/login')
    await win.loadURL('https://passport.aliyun.com/login?retry=1')
    expect(failed).toBe(1)
  })

  test('Given silent=true 且页面无授权按钮 When 自动点击耗尽重试 Then 触发 onSilentFailed', async () => {
    pageHasConsentButton = false
    let failed = 0
    await openQianwenAuthWindow(TRUSTED_URL, undefined, {
      ...immediateDeps,
      silent: true,
      onSilentFailed: () => { failed += 1 },
    })
    await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
    expect(failed).toBe(1)
  })

  test('Given 用户手动打开的授权窗口进行中 When 静默流程尝试打开 Then 拒绝且不掠夺窗口归属', async () => {
    const manual = await openQianwenAuthWindow(TRUSTED_URL, undefined, immediateDeps)
    const win = FakeBrowserWindow.instances[0]!

    await expect(openQianwenAuthWindow(TRUSTED_URL, undefined, { ...immediateDeps, silent: true }))
      .rejects.toThrow('手动')
    expect(FakeBrowserWindow.instances.length).toBe(1)

    // 原手动流程仍拥有窗口，关闭句柄才会销毁它。
    manual.close()
    expect(win.destroyed).toBe(true)
  })

  test('Given silent=true 且取消信号已触发 When 打开窗口 Then 不创建窗口并抛错', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(openQianwenAuthWindow(TRUSTED_URL, undefined, {
      ...immediateDeps,
      silent: true,
      signal: controller.signal,
    })).rejects.toThrow('已取消')
    expect(FakeBrowserWindow.instances.length).toBe(0)
  })
})