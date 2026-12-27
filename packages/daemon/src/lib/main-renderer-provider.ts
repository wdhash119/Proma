/**
 * 主渲染器 WebContents 提供者（electron-free）。
 *
 * 业务模块（agent-service 等）需要向主渲染器窗口推送事件，但模块自身不能直接值导入
 * `electron`，否则纯 Bun/Headless 环境无法加载。这里只暴露零 Electron 依赖的注册接口：
 * Electron 宿主在 `initElectronHostPlatform()` 中安装基于 BrowserWindow 的实现；
 * 未安装提供者（Headless / 纯 Bun）时返回 null。
 */

// 仅类型引用 electron（编译后完全擦除）：写成 import() 类型以通过仓库的 Electron 边界门禁，
// 不产生任何运行时 electron 依赖。
type WebContents = import('electron').WebContents

export interface MainRendererProvider {
  /** 返回当前主渲染器窗口的存活 WebContents；不存在时返回 null。 */
  getMainRendererWebContents(): WebContents | null
}

let provider: MainRendererProvider | null = null

/** 安装（或清除）主渲染器提供者。 */
export function setMainRendererProvider(next: MainRendererProvider | null): void {
  provider = next
}

/** 获取主渲染器 WebContents；未安装 Electron 提供者时返回 null。 */
export function getMainRendererWebContents(): WebContents | null {
  return provider?.getMainRendererWebContents() ?? null
}
