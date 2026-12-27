/**
 * M2 收尾契约：三个曾直接引用 electron 的服务文件必须保持零 electron 引用。
 *
 * 与 scripts/check-daemon-electron-boundary.ts 的门禁互补：
 * - 门禁在 `bun run typecheck` 时锁定 DECOUPLED_ZERO_ELECTRON 清单；
 * - 本文件在 `bun test` 时直接对源码断言，包括 import type 与动态 import('electron') 写法，
 *   并确认解耦后的替代接线仍在（HostPlatform 打包状态 / text-output-host 宿主适配）。
 */

import { describe, expect, test } from 'bun:test'
import { readAppFile } from './test-support/read-app-file'

const DECOUPLED_SERVICE_FILES = [
  'src/main/lib/mac-eventkit-native-addon.ts',
  'src/main/lib/doubao-asr-service.ts',
  'src/main/lib/text-output-service.ts',
] as const

const ELECTRON_REFERENCE_PATTERN =
  /(?:from\s+['"]electron['"]|require\(\s*['"]electron['"]\)|import\(\s*['"]electron['"]\s*\))/

describe('M2 收尾：解耦服务零 Electron 引用', () => {
  for (const file of DECOUPLED_SERVICE_FILES) {
    test(`${file} 不直接引用 electron`, () => {
      expect(readAppFile(file)).not.toMatch(ELECTRON_REFERENCE_PATTERN)
    })
  }

  test('mac-eventkit-native-addon 打包状态取自 HostPlatform', () => {
    const source = readAppFile('src/main/lib/mac-eventkit-native-addon.ts')
    expect(source).toContain("from '@proma/host-platform'")
    expect(source).toContain('tryGetHostPlatform()?.runtime.isPackaged ?? false')
  })

  test('text-output-service 通过宿主适配接口读取聚焦判定与剪贴板写入', () => {
    const source = readAppFile('src/main/lib/text-output-service.ts')
    expect(source).toContain("from './text-output-host'")
    expect(source).toContain('isTextOutputMainWindowFocused()')
    expect(source).toContain('writeTextOutputClipboard(')
  })

  test('electron-host-platform 初始化时安装 Electron 文本输出宿主', () => {
    const source = readAppFile('src/main/platform/electron-host-platform.ts')
    expect(source).toContain('createElectronTextOutputHost')
    expect(source).toContain('setTextOutputHost(createElectronTextOutputHost())')
  })
})
