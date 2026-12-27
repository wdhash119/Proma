/**
 * 宿主电源与防休眠能力薄封装（零 Electron 依赖）。
 *
 * 将 powerMonitor / powerSaveBlocker 调用统一路由至 `HostPlatform.power`：
 * - Electron 宿主下由 `ElectronHostPlatform` 转发至真实 powerMonitor / powerSaveBlocker；
 * - Headless Daemon 或纯单测下安全降级为 no-op。
 */

import { tryGetHostPlatform, type SleepBlockerType } from '@proma/host-platform'

export function onHostPowerResume(listener: () => void): () => void {
  return tryGetHostPlatform()?.power.onResume(listener) ?? (() => {})
}

export function onHostUnlockScreen(listener: () => void): () => void {
  return tryGetHostPlatform()?.power.onUnlockScreen(listener) ?? (() => {})
}

export function getHostSystemIdleTimeSeconds(): number {
  return tryGetHostPlatform()?.power.getSystemIdleTimeSeconds() ?? 0
}

export function startHostSleepBlocker(type: SleepBlockerType): number {
  return tryGetHostPlatform()?.power.startSleepBlocker(type) ?? -1
}

export function stopHostSleepBlocker(id: number): void {
  if (id < 0) return
  tryGetHostPlatform()?.power.stopSleepBlocker(id)
}

export function isHostSleepBlockerStarted(id: number): boolean {
  if (id < 0) return false
  return tryGetHostPlatform()?.power.isSleepBlockerStarted(id) ?? false
}
