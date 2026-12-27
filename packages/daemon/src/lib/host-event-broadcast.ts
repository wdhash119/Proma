/**
 * 宿主事件广播薄封装（零 Electron 依赖）。
 *
 * 所有原直接调用 `BrowserWindow.getAllWindows().forEach(w => w.webContents.send(...))`
 * 的后台服务统一改调此函数：
 * - Electron 宿主下，由 `initElectronHostPlatform()` 转发给所有存活 BrowserWindow 与 WS 订阅者；
 * - Headless Daemon 下，由 `NodeHostPlatform` 转发给 LocalControlServer WS 订阅者；
 * - 单元测试中若未初始化 HostPlatform，静默 no-op（测试也可通过 `configureHostPlatform` 断言事件）。
 */

import { tryGetHostPlatform } from '@proma/host-platform'

export function broadcastHostEvent(channel: string, payload?: unknown): void {
  tryGetHostPlatform()?.events.broadcast(channel, payload)
}
