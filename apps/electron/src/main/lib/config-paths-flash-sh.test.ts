/**
 * flash-sh 运行时 shim 目录解析测试。
 *
 * 验证统一入口在 Electron 下位于用户可写的 userData/bin/flash-sh-shims，
 * 不依赖安装目录（可能只读）。
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { electronMockState, reclaimEnvMocks, resetEnvMocks } from './test-support/env-mocks'

reclaimEnvMocks()

const { getFlashShShimDir } = await import('./config-paths')

beforeEach(() => {
  electronMockState.app.appDataDir = join(tmpdir(), 'proma-config-paths-flash-sh')
})

afterEach(() => {
  resetEnvMocks()
})

describe('getFlashShShimDir', () => {
  test('Given Electron userData 可用 When 解析 shim 目录 Then 位于 userData/bin/flash-sh-shims', () => {
    const userData = join(tmpdir(), 'proma-config-paths-flash-sh', 'userData')
    electronMockState.app.appDataDir = userData

    expect(getFlashShShimDir()).toBe(join(userData, 'bin', 'flash-sh-shims'))
  })
})
