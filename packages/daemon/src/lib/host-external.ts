/**
 * 宿主外部链接/路径打开能力薄封装（零 Electron 依赖）。
 *
 * - Electron 宿主下走 `shell.openExternal` / `shell.openPath`；
 * - Headless Daemon 下走 OS 命令（open / cmd start / xdg-open）。
 */

import { tryGetHostPlatform } from '@proma/host-platform'

export async function openHostExternalUrl(url: string): Promise<void> {
  const platform = tryGetHostPlatform()
  if (!platform) return
  await platform.external.openUrl(url)
}

export async function openHostPath(absPath: string): Promise<string> {
  const platform = tryGetHostPlatform()
  if (!platform) return 'HostPlatform 尚未初始化'
  return await platform.external.openPath(absPath)
}
