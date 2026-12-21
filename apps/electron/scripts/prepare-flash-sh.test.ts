import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  copyLocalAssetVerified,
  describeVerificationFailure,
  findLocalAssetPath,
  isAllowedDownloadUrl,
  planLocalSourceDirs,
  removeLegacyShims,
  resolveLocalAssetPath,
  sha256File,
  type Asset,
} from './prepare-flash-sh'

describe('isAllowedDownloadUrl', () => {
  test('接受固定来源使用的 HTTPS GitHub 主机', () => {
    expect(isAllowedDownloadUrl(new URL('https://raw.githubusercontent.com/a/b/c'))).toBe(true)
    expect(isAllowedDownloadUrl(new URL('https://github.com/a/b/releases/download/v1/x'))).toBe(true)
    expect(isAllowedDownloadUrl(new URL('https://objects.githubusercontent.com/x'))).toBe(true)
  })

  test('拒绝明文 HTTP 与非 GitHub 主机', () => {
    expect(isAllowedDownloadUrl(new URL('http://raw.githubusercontent.com/a'))).toBe(false)
    expect(isAllowedDownloadUrl(new URL('https://example.com/flash-sh.exe'))).toBe(false)
    expect(isAllowedDownloadUrl(new URL('https://githubusercontent.com.evil.test/a'))).toBe(false)
  })
})

describe('sha256File', () => {
  test('按文件内容计算小写十六进制摘要', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'prepare-flash-sh-'))
    try {
      const filePath = join(dir, 'sample.txt')
      await writeFile(filePath, 'flash-sh')
      // 对照 `printf 'flash-sh' | sha256sum`
      expect(await sha256File(filePath)).toBe(
        '83ac3738efb0e9015e50d49f44128f5c7d1918508d7511c9826ad5a0c02db276',
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('本地 fl-bash 资产复制与校验', () => {
  test('Given 本地目录存在匹配资产 When 校验复制 Then 原子落盘且内容一致', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'prepare-flash-sh-local-'))
    try {
      const sourcePath = join(dir, 'LICENSE')
      const destPath = join(dir, 'out-LICENSE')
      const tempPath = join(dir, '.tmp-LICENSE')
      await writeFile(sourcePath, 'flash-sh')

      const asset: Asset = {
        remoteUrl: 'https://raw.githubusercontent.com/wdhash119/fl-bash/v1.1.0/LICENSE',
        localPath: 'LICENSE',
        fileName: 'LICENSE',
        sha256: '83ac3738efb0e9015e50d49f44128f5c7d1918508d7511c9826ad5a0c02db276',
        sizeBytes: 8,
      }

      expect(resolveLocalAssetPath(asset, dir)).toBe(sourcePath)
      expect(await copyLocalAssetVerified(sourcePath, asset, destPath, tempPath)).toBe(true)
      expect(await readFile(destPath, 'utf8')).toBe('flash-sh')
      expect(existsSync(tempPath)).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('Given 本地文件哈希不匹配 When 校验复制 Then 拒绝落盘', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'prepare-flash-sh-mismatch-'))
    try {
      const sourcePath = join(dir, 'LICENSE')
      const destPath = join(dir, 'out-LICENSE')
      const tempPath = join(dir, '.tmp-LICENSE')
      await writeFile(sourcePath, 'tampered')

      const asset: Asset = {
        remoteUrl: 'https://raw.githubusercontent.com/wdhash119/fl-bash/v1.1.0/LICENSE',
        localPath: 'LICENSE',
        fileName: 'LICENSE',
        sha256: '83ac3738efb0e9015e50d49f44128f5c7d1918508d7511c9826ad5a0c02db276',
        sizeBytes: 8,
      }

      expect(await copyLocalAssetVerified(sourcePath, asset, destPath, tempPath)).toBe(false)
      expect(existsSync(destPath)).toBe(false)
      expect(existsSync(tempPath)).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
describe('planLocalSourceDirs 本地源探测顺序', () => {
  // 纯函数用例，不触达真实文件系统与 git。
  const workspaceRoot = resolve('/fake/projects/proma-src')
  const mainCheckout = resolve(workspaceRoot, 'Proma')
  const siblingFlBash = resolve(workspaceRoot, 'fl-bash')
  const worktreeRelative = resolve(mainCheckout, '.worktrees', 'feat-x', 'fl-bash')

  test('Given 主检出 When 规划候选 Then git 候选与相对路径去重为一条', () => {
    const probes = planLocalSourceDirs({
      relativeDir: siblingFlBash,
      mainCheckoutDir: mainCheckout,
    })
    expect(probes).toEqual([{ dir: siblingFlBash, origin: 'git-common-dir' }])
  })

  test('Given worktree 开发 When 规划候选 Then 先用 git 主检出同级目录再回落相对路径', () => {
    const probes = planLocalSourceDirs({
      relativeDir: worktreeRelative,
      mainCheckoutDir: mainCheckout,
    })
    expect(probes.map((probe) => probe.origin)).toEqual(['git-common-dir', 'relative'])
    expect(probes[0]?.dir).toBe(siblingFlBash)
    expect(probes[1]?.dir).toBe(worktreeRelative)
  })

  test('Given git 不可用 When 规划候选 Then 只保留相对路径兜底', () => {
    const probes = planLocalSourceDirs({ relativeDir: worktreeRelative, mainCheckoutDir: null })
    expect(probes).toEqual([{ dir: worktreeRelative, origin: 'relative' }])
  })

  test('Given 显式环境变量 When 规划候选 Then env 优先级最高且与其它候选去重', () => {
    const envProbes = planLocalSourceDirs({
      envDir: siblingFlBash,
      relativeDir: worktreeRelative,
      mainCheckoutDir: mainCheckout,
    })
    // env 与 git 候选同目录时只保留 env，相对路径仍作为最后的兜底。
    expect(envProbes.map((probe) => probe.origin)).toEqual(['env', 'relative'])
    expect(envProbes[0]).toEqual({ dir: siblingFlBash, origin: 'env' })

    const customEnvProbes = planLocalSourceDirs({
      envDir: resolve('/fake/custom/fl-bash'),
      relativeDir: siblingFlBash,
      mainCheckoutDir: mainCheckout,
    })
    expect(customEnvProbes.map((probe) => probe.origin)).toEqual(['env', 'git-common-dir'])
  })

  test('Given 环境变量为空白 When 规划候选 Then 忽略该候选', () => {
    const probes = planLocalSourceDirs({
      envDir: '   ',
      relativeDir: siblingFlBash,
      mainCheckoutDir: null,
    })
    expect(probes).toEqual([{ dir: siblingFlBash, origin: 'relative' }])
  })
})

describe('findLocalAssetPath 候选命中', () => {
  const asset: Asset = {
    remoteUrl: 'https://raw.githubusercontent.com/wdhash119/fl-bash/v1.1.0/LICENSE',
    localPath: 'LICENSE',
    fileName: 'LICENSE',
    sha256: '83ac3738efb0e9015e50d49f44128f5c7d1918508d7511c9826ad5a0c02db276',
    sizeBytes: 8,
  }

  test('Given 首个候选落空 When 查找 Then 返回后续命中的路径与来源', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'prepare-flash-sh-probe-'))
    try {
      await writeFile(join(dir, 'LICENSE'), 'flash-sh')
      const hit = findLocalAssetPath(asset, [
        { dir: join(dir, 'missing-fl-bash'), origin: 'git-common-dir' },
        { dir, origin: 'relative' },
      ])
      expect(hit?.path).toBe(join(dir, 'LICENSE'))
      expect(hit?.probe.origin).toBe('relative')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('Given 全部候选落空 When 查找 Then 返回 null', () => {
    const probes = [{ dir: join(tmpdir(), 'no-such-fl-bash'), origin: 'relative' as const }]
    expect(findLocalAssetPath(asset, probes)).toBeNull()
  })
})

describe('removeLegacyShims 旧版 shim 清理', () => {
  test('Given 资源目录存在旧 bash.exe/sh.exe When 清理 Then 删除两者并保留其他文件', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'prepare-flash-sh-legacy-'))
    try {
      await writeFile(join(dir, 'flash-sh.exe'), 'flash-sh')
      await writeFile(join(dir, 'bash.exe'), 'flash-sh')
      await writeFile(join(dir, 'sh.exe'), 'flash-sh')
      await writeFile(join(dir, 'LICENSE'), 'license')

      expect(await removeLegacyShims(dir)).toEqual(['bash.exe', 'sh.exe'])
      expect(existsSync(join(dir, 'bash.exe'))).toBe(false)
      expect(existsSync(join(dir, 'sh.exe'))).toBe(false)
      expect(existsSync(join(dir, 'flash-sh.exe'))).toBe(true)
      expect(existsSync(join(dir, 'LICENSE'))).toBe(true)

      // 清理后重复调用幂等。
      expect(await removeLegacyShims(dir)).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('Given 旧 shim 路径被目录占用 When 清理 Then 跳过失败项且继续清理其他文件', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'prepare-flash-sh-legacy-dir-'))
    try {
      const { mkdir } = await import('node:fs/promises')
      await mkdir(join(dir, 'bash.exe'))
      await writeFile(join(dir, 'sh.exe'), 'flash-sh')

      expect(await removeLegacyShims(dir)).toEqual(['sh.exe'])
      expect(existsSync(join(dir, 'bash.exe'))).toBe(true)
      expect(existsSync(join(dir, 'sh.exe'))).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('describeVerificationFailure 可诊断原因', () => {
  const asset: Asset = {
    remoteUrl: 'https://raw.githubusercontent.com/wdhash119/fl-bash/v1.1.0/LICENSE',
    localPath: 'LICENSE',
    fileName: 'LICENSE',
    sha256: '83ac3738efb0e9015e50d49f44128f5c7d1918508d7511c9826ad5a0c02db276',
    sizeBytes: 8,
  }

  test('Given 文件缺失 When 诊断 Then 报告文件不存在', async () => {
    expect(await describeVerificationFailure(join(tmpdir(), 'no-such-asset'), asset)).toBe('文件不存在')
  })

  test('Given 大小不符 When 诊断 Then 输出预期与实际字节数', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'prepare-flash-sh-size-'))
    try {
      const filePath = join(dir, 'LICENSE')
      await writeFile(filePath, 'tampered-license')
      expect(await describeVerificationFailure(filePath, asset)).toBe(
        '大小不匹配：预期 8 字节，实际 16 字节',
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('Given 同尺寸但内容不同 When 诊断 Then 输出预期与实际哈希', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'prepare-flash-sh-hash-'))
    try {
      const filePath = join(dir, 'LICENSE')
      await writeFile(filePath, 'tampered')
      const actual = await sha256File(filePath)
      expect(actual).not.toBe(asset.sha256)
      expect(await describeVerificationFailure(filePath, asset)).toBe(
        `SHA-256 不匹配：预期 ${asset.sha256}，实际 ${actual}`,
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
