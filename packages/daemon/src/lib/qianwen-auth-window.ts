/**
 * 千问账号授权窗口（应用内续期）。
 *
 * 上游 device-flow access token 短时效且无 refresh 契约（官方 CLI 1.13.0 实测确认），
 * 续期只能重跑 device-code 授权。本服务用**持久 partition** 的 BrowserWindow 打开
 * 经域名校验的授权页：账号网页登录态存活时页面只需点一次「授权」，这里自动完成
 * 该点击——用户点击「登录 / 续期」或显式开启自动续期即构成对这次授权的同意。
 * 登录态失效时窗口保留给用户手动登录，登录态写回同一持久 profile 供下次复用。
 *
 * 安全边界：
 * - 只允许加载 `isQianwenVerificationUri` 通过的固定千问授权域名；
 * - 自动点击只在同一信任域名下、按钮文案**精确匹配**授权词时执行一次；
 * - 窗口不开 nodeIntegration，不向页面注入任何凭据或读取页面数据。
 */

import { createRequire } from 'node:module'
/** 仅类型引用 electron（编译后完全擦除），保持包内零静态 electron 依赖。 */
type BrowserWindow = import('electron').BrowserWindow
import { sleep } from '@proma/shared'
import { isQianwenVerificationUri } from './qianwen-api-routes'

/**
 * 懒惰获取 Electron BrowserWindow 构造器：模块顶层不触碰 electron，
 * 纯 Bun/Headless 可安全加载；仅在真正打开授权窗口时解析。
 */
function getElectronBrowserWindow(): typeof import('electron').BrowserWindow {
  const runtimeRequire = createRequire(typeof __filename === 'string' ? __filename : import.meta.url)
  const electron = runtimeRequire('electron') as Partial<typeof import('electron')>
  if (!electron?.BrowserWindow) {
    throw new Error('当前环境不可用 Electron BrowserWindow，无法打开千问授权窗口')
  }
  return electron.BrowserWindow
}

/** 账号级稳定 profile：跨渠道、跨会话复用千问网页登录态。 */
export const QIANWEN_AUTH_PARTITION = 'persist:proma-qianwen-auth'

/** 自动点击允许的按钮文案（精确匹配，不做模糊/包含匹配）。 */
const CONSENT_TEXTS = ['授权', '同意授权', '确认授权', 'Authorize', 'Allow'] as const

/**
 * 在授权页查找并点击一次「授权」按钮。
 * 只匹配可见元素的完整文案；不读取页面其他内容，不修改 DOM。
 */
export const QIANWEN_AUTO_CONSENT_SCRIPT = `(() => {
  const texts = ${JSON.stringify(CONSENT_TEXTS)};
  const candidates = document.querySelectorAll('button, [role="button"], a');
  for (const el of candidates) {
    const text = (el.textContent || '').trim();
    if (!texts.includes(text)) continue;
    if (el.getClientRects().length === 0) continue;
    el.click();
    return true;
  }
  return false;
})()`

/** 自动点击只发生在千问授权域名（与授权页校验同一规则）。 */
export function isQianwenAutoConsentUrl(url: string): boolean {
  return isQianwenVerificationUri(url)
}

export interface QianwenAuthWindowOptions {
  /** 静默模式：隐藏窗口（show: false），不抢焦点；无法自动授权时通知调用方取消。 */
  silent?: boolean
  /** 静默模式下跳转到非授权页（如登录页）或未找到授权按钮时回调一次。 */
  onSilentFailed?: () => void
  /** 取消信号：触发后关闭自己拥有的窗口并中止加载，用于超时/取消时避免隐藏窗口泄漏。 */
  signal?: AbortSignal
}

interface AutoConsentDeps extends QianwenAuthWindowOptions {
  sleep?: (ms: number) => Promise<void>
}

interface ActiveAuthFlow {
  owner: symbol
  silent: boolean
  deps: AutoConsentDeps
  notifySilentFailed: () => void
}

let authWindow: BrowserWindow | null = null
let closedHandler: (() => void) | undefined
/** 当前窗口的归属流程标识：只允许打开它的流程关闭它。 */
let windowOwner: symbol | null = null
let activeFlow: ActiveAuthFlow | null = null

/** 自动点击重试：页面按钮可能晚于 load 事件渲染。 */
const AUTO_CONSENT_ATTEMPTS = 6
const AUTO_CONSENT_RETRY_MS = 500

const defaultSleep = sleep

async function runAutoConsent(win: BrowserWindow, deps: AutoConsentDeps = {}): Promise<boolean> {
  const sleep = deps.sleep ?? defaultSleep
  for (let attempt = 0; attempt < AUTO_CONSENT_ATTEMPTS; attempt++) {
    if (win.isDestroyed()) return false
    const url = win.webContents.getURL()
    if (!isQianwenAutoConsentUrl(url)) return false
    try {
      const clicked = await win.webContents.executeJavaScript(QIANWEN_AUTO_CONSENT_SCRIPT)
      if (clicked === true) return true
    } catch {
      // 页面导航中执行失败属正常，下一轮重试。
    }
    if (attempt < AUTO_CONSENT_ATTEMPTS - 1) await sleep(AUTO_CONSENT_RETRY_MS)
  }
  return false
}

/**
 * 打开授权窗口后返回的句柄。
 *
 * 窗口是进程内单例（持久 profile 只能有一个），手动登录与自动续期可能短时间并发；
 * 各流程只能通过自己的句柄关闭窗口，避免先结束的流程把另一条流程正在用的窗口关掉。
 */
export interface QianwenAuthWindowHandle {
  /** 只关闭自己打开且仍归自己所有的窗口；已销毁、或已被后续流程接管时是无操作。 */
  close: () => void
}

/** 关闭指定归属流程持有的窗口；归属不匹配时不做任何事（不误关别人的窗口）。 */
function closeOwnedWindow(owner: symbol): void {
  if (windowOwner !== owner) return
  windowOwner = null
  activeFlow = null
  closedHandler = undefined
  const win = authWindow
  authWindow = null
  if (win && !win.isDestroyed()) win.destroy()
}

/**
 * 打开（或复用）千问授权窗口并加载经校验的授权页。
 *
 * @param onClosed 用户手动关闭窗口时回调（用于取消进行中的登录）；
 *                 服务主动 close 不触发，避免误取消后续登录流程。
 * @returns 只代表本流程的窗口句柄；正常结束流程时用它关闭窗口。
 */
/** 授权窗口仅允许 https 导航，阻止页面跳向 file:/javascript: 等本地或脚本协议。 */
function isAllowedAuthNavigationUrl(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * 加载授权页，并在取消信号触发时立即拒绝、关闭本流程拥有的窗口。
 * 加载失败时在仅拥有该窗口的前提下关闭窗口，避免静默流程遗留持久 profile 的隐藏窗口。
 */
async function loadAuthUrlWithAbort(
  win: BrowserWindow,
  url: string,
  owner: symbol,
  signal: AbortSignal | undefined,
  closeOnFailure: boolean,
): Promise<void> {
  try {
    const loadPromise = win.loadURL(url)
    if (!signal) {
      await loadPromise
      return
    }
    if (signal.aborted) throw new Error('千问授权窗口已取消')
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        closeOwnedWindow(owner)
        reject(new Error('千问授权窗口已取消'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      Promise.resolve(loadPromise).then(
        (value) => {
          signal.removeEventListener('abort', onAbort)
          resolve(value)
        },
        (error) => {
          signal.removeEventListener('abort', onAbort)
          reject(error)
        },
      )
    })
  } catch (error) {
    if (closeOnFailure) closeOwnedWindow(owner)
    throw error
  }
}

export async function openQianwenAuthWindow(
  url: string,
  onClosed?: () => void,
  deps: AutoConsentDeps = {},
): Promise<QianwenAuthWindowHandle> {
  if (!isQianwenVerificationUri(url)) {
    throw new Error('千问授权页面地址不可信，已拒绝打开')
  }
  const owner = Symbol('qianwen-auth-window')
  const silent = deps.silent === true
  const existingWindow = authWindow && !authWindow.isDestroyed() ? authWindow : null
  // 静默流程不得抢占用户手动打开的可见授权窗口（会改归属且随后被自动关闭）。
  if (silent && existingWindow && activeFlow && !activeFlow.silent) {
    throw new Error('已有用户手动进行的千问授权窗口，已跳过静默续期')
  }
  if (deps.signal?.aborted) {
    throw new Error('千问授权窗口已取消')
  }
  let silentFailedNotified = false
  const notifySilentFailed = () => {
    if (silentFailedNotified || windowOwner !== owner) return
    silentFailedNotified = true
    deps.onSilentFailed?.()
  }

  closedHandler = onClosed
  windowOwner = owner
  activeFlow = { owner, silent, deps, notifySilentFailed }
  const handle: QianwenAuthWindowHandle = { close: () => closeOwnedWindow(owner) }

  if (existingWindow) {
    if (!silent) {
      existingWindow.show?.()
      existingWindow.focus()
    }
    // did-finish-load 会触发自动授权检查，这里不重复发起。
    await loadAuthUrlWithAbort(existingWindow, url, owner, deps.signal, silent || Boolean(deps.signal))
    return handle
  }

  const BrowserWindowCtor = getElectronBrowserWindow()
  const win = new BrowserWindowCtor({
    width: 520,
    height: 700,
    title: '千问账号授权',
    show: !silent,
    autoHideMenuBar: true,
    webPreferences: {
      partition: QIANWEN_AUTH_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  authWindow = win

  // 授权窗口不需要弹窗；拒绝新窗口，避免子窗口继承持久 profile。
  if (typeof win.webContents.setWindowOpenHandler === 'function') {
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  }
  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedAuthNavigationUrl(targetUrl)) event.preventDefault()
  })
  win.webContents.on('did-finish-load', () => {
    if (win.isDestroyed()) return
    const flow = activeFlow
    if (!flow) return
    if (!isQianwenAutoConsentUrl(win.webContents.getURL())) {
      if (flow.silent) flow.notifySilentFailed()
      return
    }
    void runAutoConsent(win, flow.deps).then((clicked) => {
      if (!clicked && flow.silent && !win.isDestroyed()) {
        flow.notifySilentFailed()
      }
    })
  })
  win.on('closed', () => {
    if (authWindow === win) {
      authWindow = null
      windowOwner = null
      activeFlow = null
    }
    const handler = closedHandler
    closedHandler = undefined
    handler?.()
  })

  await loadAuthUrlWithAbort(win, url, owner, deps.signal, silent || Boolean(deps.signal))
  return handle
}
