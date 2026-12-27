import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { detectFlashSh } from './flash-sh-detector'

const BUNDLED_PATH = 'C:\\Proma\\resources\\flash-sh\\flash-sh.exe'
const SECOND_PATH = 'D:\\Proma\\resources\\flash-sh\\flash-sh.exe'

/** 默认先准备 shim 的可用结果；不触达真实用户目录。 */
const noShims = async () => ({ ok: true as const, dir: '', entries: [], error: null })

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
      ensureShims: noShims,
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
      ensureShims: noShims,
    })

    expect(result).toEqual({
      available: true,
      path: SECOND_PATH,
      version: '2.0.0',
      error: null,
    })
  })

  test('Given 内置二进制可用 When 检测 Then 在其用户可写 shim 目录准备 bash/sh', async () => {
    const root = await mkdtemp(join(tmpdir(), 'flash-sh-detector-shims-'))
    try {
      const binaryPath = join(root, 'flash-sh.exe')
      const shimDir = join(root, 'user-data', 'bin', 'flash-sh-shims')
      await writeFile(binaryPath, 'flash-sh-binary')

      const result = await detectFlashSh({
        platform: 'win32',
        candidatePaths: [binaryPath],
        readVersion: async () => '1.1.0',
        shimDir,
      })

      expect(result).toEqual({
        available: true,
        path: binaryPath,
        version: '1.1.0',
        error: null,
      })
      expect(await readFile(join(shimDir, 'bash.exe'), 'utf8')).toBe('flash-sh-binary')
      expect(await readFile(join(shimDir, 'sh.exe'), 'utf8')).toBe('flash-sh-binary')
      expect(existsSync(join(root, 'bash.exe'))).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('Given shim 准备返回失败 When 检测 Then 仍返回可用并传入二进制与 shim 目录', async () => {
    const calls: Array<{ binaryPath: string; shimDir: string }> = []
    const result = await detectFlashSh({
      platform: 'win32',
      candidatePaths: [BUNDLED_PATH],
      pathExists: () => true,
      readVersion: async () => '1.2.3',
      shimDir: 'C:\\Users\\test\\AppData\\Roaming\\Proma\\bin\\flash-sh-shims',
      ensureShims: async (binaryPath, shimDir) => {
        calls.push({ binaryPath, shimDir })
        return {
          ok: false,
          dir: shimDir,
          entries: [],
          error: 'EACCES: permission denied',
        }
      },
    })

    expect(result).toEqual({
      available: true,
      path: BUNDLED_PATH,
      version: '1.2.3',
      error: null,
    })
    expect(calls).toEqual([{
      binaryPath: BUNDLED_PATH,
      shimDir: 'C:\\Users\\test\\AppData\\Roaming\\Proma\\bin\\flash-sh-shims',
    }])
  })

  test('Given shim 准备抛错 When 检测 Then 吞错且不改变可用结果', async () => {
    const result = await detectFlashSh({
      platform: 'win32',
      candidatePaths: [BUNDLED_PATH],
      pathExists: () => true,
      readVersion: async () => '1.2.3',
      ensureShims: async () => {
        throw new Error('disk full')
      },
    })

    expect(result).toEqual({
      available: true,
      path: BUNDLED_PATH,
      version: '1.2.3',
      error: null,
    })
  })
})
