/**
 * 文本输出服务的宿主适配接口（零 Electron 依赖）。
 *
 * text-output-service 需要两样宿主能力：判定当前聚焦窗口是否就是 Proma 主窗口
 * （auto 模式的目标判定），以及把文本写入系统剪贴板（无法写入输入框时的降级路径）。
 * 这里只暴露零 Electron 依赖的注册接口：
 * - Electron 宿主在 `initElectronHostPlatform()` 中安装基于 BrowserWindow / clipboard 的实现；
 * - 未安装宿主（Headless Daemon / 纯 Bun）时安全回退：聚焦判定为 false，剪贴板写入返回 false。
 */

export interface TextOutputHost {
  /** 当前聚焦窗口是否就是 Proma 主窗口。 */
  isMainWindowFocused(): boolean
  /** 将文本写入系统剪贴板；写入成功返回 true。 */
  writeClipboardText(text: string): boolean
}

let host: TextOutputHost | null = null

/** 安装（或清除）文本输出宿主实现。 */
export function setTextOutputHost(next: TextOutputHost | null): void {
  host = next
}

/** 当前是否聚焦 Proma 主窗口；未安装宿主时回退为 false。 */
export function isTextOutputMainWindowFocused(): boolean {
  return host?.isMainWindowFocused() ?? false
}

/** 将文本写入系统剪贴板；未安装宿主（或宿主写入失败）时返回 false。 */
export function writeTextOutputClipboard(text: string): boolean {
  if (!host) return false
  return host.writeClipboardText(text) === true
}
