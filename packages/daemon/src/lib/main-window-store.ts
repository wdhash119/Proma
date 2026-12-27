/**
 * 主窗口句柄存储（electron-free 结构化接口）。
 *
 * Electron 宿主在创建主窗口后以 BrowserWindow 实例注入（结构上满足 MainWindowHandle），
 * 关闭时传 null；纯 Bun / Headless 环境从未设置时返回 null。业务模块只依赖这里暴露的
 * 句柄能力，不直接引用 Electron 运行时类型。
 */
export interface MainWindowHandle {
  isDestroyed(): boolean
  show(): void
  focus(): void
  isMinimized(): boolean
  isFocused(): boolean
  getTitle(): string
  /** 仅类型引用 electron（编译后完全擦除），不产生运行时依赖。 */
  readonly webContents: import('electron').WebContents
}

let mainWindow: MainWindowHandle | null = null

/** 由应用入口维护、供底层服务安全读取的主窗口句柄。 */
export function setMainWindow(window: MainWindowHandle | null): void {
  mainWindow = window
}

export function getMainWindow(): MainWindowHandle | null {
  return mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
}
