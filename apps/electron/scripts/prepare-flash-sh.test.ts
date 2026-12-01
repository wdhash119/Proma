import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isAllowedDownloadUrl, sha256File } from './prepare-flash-sh'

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