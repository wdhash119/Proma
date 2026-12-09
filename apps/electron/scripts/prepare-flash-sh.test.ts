import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  copyLocalAssetVerified,
  isAllowedDownloadUrl,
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
        remoteUrl: 'https://raw.githubusercontent.com/LarryE135/fl-bash/v1.1.0/LICENSE',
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
        remoteUrl: 'https://raw.githubusercontent.com/LarryE135/fl-bash/v1.1.0/LICENSE',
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