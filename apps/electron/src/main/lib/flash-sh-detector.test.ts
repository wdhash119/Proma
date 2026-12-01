import { describe, expect, test } from 'bun:test'
import { detectFlashSh } from './flash-sh-detector'

const BUNDLED_PATH = 'C:\\Proma\\resources\\flash-sh\\flash-sh.exe'
const SECOND_PATH = 'D:\\Proma\\resources\\flash-sh\\flash-sh.exe'

describe('flash-sh 内置运行时检测', () => {
  test('Given 非 Windows 平台 When 检测 Then 返回不可用且说明平台原因', async () => {
    const result = await detectFlashSh({
      platform: 'darwin',
      candidatePaths: [BUNDLED_PATH],
      pathExists: () => true,
      readVersion: async () => '1.2.3',
    })

    expect(result).toEqual({
      available: false,
      path: null,
      version: null,
      error: '非 Windows 平台',
    })
  })

  test('Given 没有任何候选路径 When 检测 Then 返回不可用且不抛错', async () => {
    const result = await detectFlashSh({
      platform: 'win32',
      candidatePaths: [],
      pathExists: () => true,
    })

    expect(result.available).toBe(false)
    expect(result.path).toBeNull()
    expect(result.error).toContain('资源路径')
  })

  test('Given 候选文件均不存在 When 检测 Then 返回不可用并提示重装', async () => {
    const result = await detectFlashSh({
      platform: 'win32',
      candidatePaths: [BUNDLED_PATH, SECOND_PATH],
      pathExists: () => false,
      readVersion: async () => '1.2.3',
    })

    expect(result).toEqual({
      available: false,
      path: null,
      version: null,
      error: '内置 flash-sh 不存在或无法运行，请重新安装 Proma',
    })
  })

  test('Given 首个候选可读取版本 When 检测 Then 返回可用及版本', async () => {
    const result = await detectFlashSh({
      platform: 'win32',
      candidatePaths: [BUNDLED_PATH],
      pathExists: (path) => path === BUNDLED_PATH,
      readVersion: async () => '1.2.3',
    })

    expect(result).toEqual({
      available: true,
      path: BUNDLED_PATH,
      version: '1.2.3',
      error: null,
    })
  })

  test('Given 版本读取返回空 When 检测 Then 视为不可用', async () => {
    const result = await detectFlashSh({
      platform: 'win32',
      candidatePaths: [BUNDLED_PATH],
      pathExists: () => true,
      readVersion: async () => null,
    })

    expect(result.available).toBe(false)
    expect(result.path).toBeNull()
    expect(result.version).toBeNull()
    expect(result.error).toContain('请重新安装 Proma')
  })

  test('Given 版本读取抛错 When 检测 Then 吞错并视为不可用', async () => {
    const result = await detectFlashSh({
      platform: 'win32',
      candidatePaths: [BUNDLED_PATH],
      pathExists: () => true,
      readVersion: async () => {
        throw new Error('spawn failed')
      },
    })

    expect(result).toMatchObject({
      available: false,
      path: null,
      version: null,
    })
  })

  test('Given 首个候选版本读取失败 When 第二个候选成功 Then 使用第二个候选', async () => {
    const result = await detectFlashSh({
      platform: 'win32',
      candidatePaths: [BUNDLED_PATH, SECOND_PATH],
      pathExists: () => true,
      readVersion: async (path) => (path === SECOND_PATH ? '2.0.0' : null),
    })

    expect(result).toEqual({
      available: true,
      path: SECOND_PATH,
      version: '2.0.0',
      error: null,
    })
  })
})