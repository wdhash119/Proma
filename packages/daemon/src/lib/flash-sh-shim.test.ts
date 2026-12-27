import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import {
  copyFile as realCopyFile,
  link as realLink,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ensureFlashShShims,
  FLASH_SH_SHIM_NAMES,
  type FlashShShimFs,
} from './flash-sh-shim'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'proma-flash-sh-shim-'))
  tempDirs.push(dir)
  return dir
}

async function writeSource(dir: string, content: string): Promise<string> {
  const sourcePath = join(dir, 'flash-sh.exe')
  await writeFile(sourcePath, content)
  return sourcePath
}

/** 原子替换源二进制（临时文件 + rename），模拟升级/重装时安装目录里的整文件替换。 */
async function atomicReplaceSource(
  sourcePath: string,
  content: string,
  mtime?: Date,
): Promise<void> {
  const tempPath = `${sourcePath}.next-${Date.now()}-${Math.random().toString(16).slice(2)}`
  await writeFile(tempPath, content)
  if (mtime) await utimes(tempPath, mtime, mtime)
  await rename(tempPath, sourcePath)
}

function shimPath(shimDir: string, name: string): string {
  return join(shimDir, name)
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('ensureFlashShShims 首次创建', () => {
  test('Given shim 目录不存在 When 首次确保 Then 创建目录与两个内容一致的 shim', async () => {
    const root = await makeTempDir()
    const sourcePath = await writeSource(root, 'flash-sh-binary-v1')
    const shimDir = join(root, 'nested', 'bin', 'flash-sh-shims')
    const sourceStat = await stat(sourcePath)

    const result = await ensureFlashShShims({ binaryPath: sourcePath, shimDir })

    expect(result.ok).toBe(true)
    expect(result.error).toBeNull()
    expect(result.dir).toBe(shimDir)
    expect(result.entries.map((entry) => entry.name)).toEqual([...FLASH_SH_SHIM_NAMES])

    for (const name of FLASH_SH_SHIM_NAMES) {
      const targetPath = shimPath(shimDir, name)
      expect(existsSync(targetPath)).toBe(true)
      expect(await readFile(targetPath, 'utf8')).toBe('flash-sh-binary-v1')
      const targetStat = await stat(targetPath)
      expect(targetStat.size).toBe(sourceStat.size)
      expect(Math.floor(targetStat.mtimeMs)).toBe(Math.floor(sourceStat.mtimeMs))
    }
  })

  test('Given 同卷支持硬链接 When 首次确保 Then 优先硬链接且不复制', async () => {
    const root = await makeTempDir()
    const sourcePath = await writeSource(root, 'flash-sh-hardlink')
    const shimDir = join(root, 'shims')
    const linkCalls: string[] = []
    let copyCalls = 0

    const result = await ensureFlashShShims({
      binaryPath: sourcePath,
      shimDir,
      fs: {
        link: async (existingPath, newPath) => {
          linkCalls.push(newPath)
          await realLink(existingPath, newPath)
        },
        copyFile: async () => {
          copyCalls += 1
        },
      },
    })

    expect(result.ok).toBe(true)
    expect(result.entries.map((entry) => entry.action)).toEqual(['linked', 'linked'])
    expect(linkCalls).toHaveLength(2)
    expect(copyCalls).toBe(0)
    for (const name of FLASH_SH_SHIM_NAMES) {
      expect(await readFile(shimPath(shimDir, name), 'utf8')).toBe('flash-sh-hardlink')
    }
  })
})

describe('ensureFlashShShims 幂等与刷新', () => {
  test('Given shim 已创建且与源一致 When 重复确保 Then 全部 unchanged 且不写文件', async () => {
    const root = await makeTempDir()
    const sourcePath = await writeSource(root, 'flash-sh-binary-v1')
    const shimDir = join(root, 'shims')
    const first = await ensureFlashShShims({ binaryPath: sourcePath, shimDir })
    expect(first.ok).toBe(true)

    const before = await Promise.all(
      FLASH_SH_SHIM_NAMES.map(async (name) => stat(shimPath(shimDir, name))),
    )
    let linkCalls = 0
    let copyCalls = 0
    const second = await ensureFlashShShims({
      binaryPath: sourcePath,
      shimDir,
      fs: {
        link: async () => {
          linkCalls += 1
        },
        copyFile: async () => {
          copyCalls += 1
        },
      },
    })

    expect(second.ok).toBe(true)
    expect(second.entries.map((entry) => entry.action)).toEqual(['unchanged', 'unchanged'])
    expect(linkCalls).toBe(0)
    expect(copyCalls).toBe(0)
    for (const [index, name] of FLASH_SH_SHIM_NAMES.entries()) {
      const after = await stat(shimPath(shimDir, name))
      expect(after.size).toBe(before[index]!.size)
      expect(after.mtimeMs).toBe(before[index]!.mtimeMs)
    }
  })

  test('Given 目标已存在旧尺寸文件 When 确保 Then 原子替换为与源一致的内容', async () => {
    const root = await makeTempDir()
    const sourcePath = await writeSource(root, 'flash-sh-binary-new-size')
    const shimDir = join(root, 'shims')
    await mkdir(shimDir, { recursive: true })
    await writeFile(shimPath(shimDir, 'bash.exe'), 'old')
    await writeFile(shimPath(shimDir, 'sh.exe'), 'stale-old-content')

    const result = await ensureFlashShShims({ binaryPath: sourcePath, shimDir })

    expect(result.ok).toBe(true)
    expect(result.entries.every((entry) => entry.action !== 'unchanged')).toBe(true)
    for (const name of FLASH_SH_SHIM_NAMES) {
      expect(await readFile(shimPath(shimDir, name), 'utf8')).toBe('flash-sh-binary-new-size')
    }
    const leftovers = (await readdir(shimDir)).filter((entry) => entry.startsWith('.shim-'))
    expect(leftovers).toEqual([])
  })

  test('Given flash-sh 升级为不同大小 On 确保 Then 刷新已存在的 shim', async () => {
    const root = await makeTempDir()
    const sourcePath = await writeSource(root, 'flash-sh-binary-v1')
    const shimDir = join(root, 'shims')
    expect((await ensureFlashShShims({ binaryPath: sourcePath, shimDir })).ok).toBe(true)

    await atomicReplaceSource(sourcePath, 'flash-sh-binary-v2-updated-with-longer-name')
    const refreshed = await ensureFlashShShims({ binaryPath: sourcePath, shimDir })

    expect(refreshed.ok).toBe(true)
    expect(refreshed.entries.map((entry) => entry.action)).toEqual(['linked', 'linked'])
    const sourceStat = await stat(sourcePath)
    for (const name of FLASH_SH_SHIM_NAMES) {
      const targetPath = shimPath(shimDir, name)
      expect(await readFile(targetPath, 'utf8')).toBe(
        'flash-sh-binary-v2-updated-with-longer-name',
      )
      const targetStat = await stat(targetPath)
      expect(targetStat.size).toBe(sourceStat.size)
      expect(Math.floor(targetStat.mtimeMs)).toBe(Math.floor(sourceStat.mtimeMs))
    }
  })

  test('Given flash-sh 仅 mtime 变化且大小相同 When 确保 Then 按 mtime 刷新 shim', async () => {
    const oldTime = new Date('2026-01-01T00:00:00.000Z')
    const newTime = new Date('2026-02-01T00:00:00.000Z')
    const root = await makeTempDir()
    const sourcePath = await writeSource(root, 'flash-sh-same-size')
    await utimes(sourcePath, oldTime, oldTime)
    const shimDir = join(root, 'shims')
    expect((await ensureFlashShShims({ binaryPath: sourcePath, shimDir })).ok).toBe(true)

    await atomicReplaceSource(sourcePath, 'flash-sh-same-size', newTime)
    const refreshed = await ensureFlashShShims({ binaryPath: sourcePath, shimDir })

    expect(refreshed.ok).toBe(true)
    expect(refreshed.entries.map((entry) => entry.action)).toEqual(['linked', 'linked'])
    for (const name of FLASH_SH_SHIM_NAMES) {
      const targetStat = await stat(shimPath(shimDir, name))
      expect(Math.floor(targetStat.mtimeMs)).toBe(newTime.getTime())
    }
  })
})

describe('ensureFlashShShims 硬链接不可用回退复制', () => {
  test('Given 硬链接不可用 When 确保 Then 回退复制、保留 mtime 且重复调用不变', async () => {
    const root = await makeTempDir()
    const sourcePath = await writeSource(root, 'flash-sh-copy-fallback')
    const sourceStat = await stat(sourcePath)
    const shimDir = join(root, 'shims')
    let copyCalls = 0
    const fs: Partial<FlashShShimFs> = {
      link: async () => {
        throw Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' })
      },
      copyFile: async (source, destination) => {
        copyCalls += 1
        await realCopyFile(source, destination)
      },
    }

    const first = await ensureFlashShShims({ binaryPath: sourcePath, shimDir, fs })
    expect(first.ok).toBe(true)
    expect(first.entries.map((entry) => entry.action)).toEqual(['copied', 'copied'])
    expect(copyCalls).toBe(2)
    for (const name of FLASH_SH_SHIM_NAMES) {
      const targetPath = shimPath(shimDir, name)
      expect(await readFile(targetPath, 'utf8')).toBe('flash-sh-copy-fallback')
      const targetStat = await stat(targetPath)
      expect(targetStat.size).toBe(sourceStat.size)
      expect(Math.floor(targetStat.mtimeMs)).toBe(Math.floor(sourceStat.mtimeMs))
    }

    // 复制路径也回写了源 mtime，因此重复调用不再触发复制。
    const second = await ensureFlashShShims({ binaryPath: sourcePath, shimDir, fs })
    expect(second.ok).toBe(true)
    expect(second.entries.map((entry) => entry.action)).toEqual(['unchanged', 'unchanged'])
    expect(copyCalls).toBe(2)
  })

  test('Given 硬链接不可用且源升级 When 确保 Then 复制的 shim 同步刷新', async () => {
    const root = await makeTempDir()
    const sourcePath = await writeSource(root, 'flash-sh-copy-v1')
    const shimDir = join(root, 'shims')
    let copyCalls = 0
    const fs: Partial<FlashShShimFs> = {
      link: async () => {
        throw Object.assign(new Error('hardlink unavailable'), { code: 'EPERM' })
      },
      copyFile: async (source, destination) => {
        copyCalls += 1
        await realCopyFile(source, destination)
      },
    }
    expect((await ensureFlashShShims({ binaryPath: sourcePath, shimDir, fs })).ok).toBe(true)

    await atomicReplaceSource(sourcePath, 'flash-sh-copy-v2-updated')
    const refreshed = await ensureFlashShShims({ binaryPath: sourcePath, shimDir, fs })

    expect(refreshed.ok).toBe(true)
    expect(refreshed.entries.map((entry) => entry.action)).toEqual(['copied', 'copied'])
    expect(copyCalls).toBe(4)
    for (const name of FLASH_SH_SHIM_NAMES) {
      expect(await readFile(shimPath(shimDir, name), 'utf8')).toBe('flash-sh-copy-v2-updated')
    }
  })
})

describe('ensureFlashShShims 失败降级', () => {
  test('Given shim 目录不可写 When 确保 Then 返回 ok:false 且不抛错', async () => {
    const root = await makeTempDir()
    const sourcePath = await writeSource(root, 'flash-sh-binary-v1')
    const shimDir = join(root, 'readonly-shims')

    const result = await ensureFlashShShims({
      binaryPath: sourcePath,
      shimDir,
      fs: {
        mkdir: async () => {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
        },
      },
    })

    expect(result.ok).toBe(false)
    expect(result.dir).toBe(shimDir)
    expect(result.entries).toEqual([])
    expect(result.error).toContain('创建 shim 目录失败')
  })

  test('Given 单个 shim 写入失败 When 确保 Then 其余仍继续且整体 ok:false 不抛错', async () => {
    const root = await makeTempDir()
    const sourcePath = await writeSource(root, 'flash-sh-binary-v1')
    const shimDir = join(root, 'shims')

    const result = await ensureFlashShShims({
      binaryPath: sourcePath,
      shimDir,
      fs: {
        link: async () => {
          throw Object.assign(new Error('hardlink unavailable'), { code: 'EXDEV' })
        },
        copyFile: async (source, destination) => {
          if (destination.includes('bash.exe')) {
            throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
          }
          await realCopyFile(source, destination)
        },
      },
    })

    expect(result.ok).toBe(false)
    expect(result.entries.map((entry) => entry.action)).toEqual(['failed', 'copied'])
    expect(result.entries[0]?.error).toContain('EACCES')
    expect(result.error).toContain('bash.exe')
    expect(existsSync(shimPath(shimDir, 'bash.exe'))).toBe(false)
    expect(await readFile(shimPath(shimDir, 'sh.exe'), 'utf8')).toBe('flash-sh-binary-v1')
  })

  test('Given 源二进制不存在 When 确保 Then 返回 ok:false 且不创建目录', async () => {
    const root = await makeTempDir()
    const shimDir = join(root, 'shims')

    const result = await ensureFlashShShims({
      binaryPath: join(root, 'missing.exe'),
      shimDir,
    })

    expect(result.ok).toBe(false)
    expect(result.error).toContain('flash-sh 源文件不可用')
    expect(existsSync(shimDir)).toBe(false)
  })
})
