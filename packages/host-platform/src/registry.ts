/**
 * HostPlatform 全局注册容器。
 *
 * - Electron 启动早期调用 `configureHostPlatform(createElectronHostPlatform())`；
 * - Headless Daemon 启动早期调用 `configureHostPlatform(createNodeHostPlatform(...))`；
 * - 测试中可调用 `configureHostPlatform(mock)` 与 `resetHostPlatformForTests()`。
 */

import type { HostPlatform } from './types'

let activePlatform: HostPlatform | null = null
let fallbackFactory: (() => HostPlatform) | null = null

/** 显式注册当前进程的 HostPlatform 实现 */
export function configureHostPlatform(platform: HostPlatform): void {
  activePlatform = platform
}

/**
 * 注册一个懒回退工厂（仅用于兼容旧单测：模块直接导入但未显式调用 configureHostPlatform 时）。
 * Electron 入口可注册 Electron 回退，或由 Node 宿主注册默认回退。
 */
export function registerHostPlatformFallback(factory: () => HostPlatform): void {
  fallbackFactory = factory
}

/** 尝试获取当前已配置的 HostPlatform，未配置且无回退时返回 null */
export function tryGetHostPlatform(): HostPlatform | null {
  if (activePlatform) return activePlatform
  if (fallbackFactory) {
    activePlatform = fallbackFactory()
    return activePlatform
  }
  return null
}

/** 获取当前 HostPlatform；若尚未配置且无回退则抛出明确错误 */
export function getHostPlatform(): HostPlatform {
  const platform = tryGetHostPlatform()
  if (!platform) {
    throw new Error(
      '[host-platform] HostPlatform 尚未初始化。请先在启动入口调用 configureHostPlatform(...)。',
    )
  }
  return platform
}

/** 仅用于测试：重置全局 HostPlatform 状态 */
export function resetHostPlatformForTests(): void {
  activePlatform = null
  fallbackFactory = null
}
