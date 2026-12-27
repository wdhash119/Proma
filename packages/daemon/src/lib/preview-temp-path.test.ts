import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { getPreviewTempDir } from './preview-temp-path'

describe('临时预览目录授权', () => {
  test('Given 剪贴板长文本草稿 When 写入临时预览目录 Then 与系统临时目录下的 proma-preview 一致', () => {
    expect(getPreviewTempDir()).toBe(join(tmpdir(), 'proma-preview'))
  })

  test('Given 主进程显式预览目录授权 When 读取源码 Then 包含临时预览目录', () => {
    const source = readFileSync(join(import.meta.dir, '../../../../apps/electron/src/main/ipc.ts'), 'utf8')
    const start = source.indexOf('function getExplicitPreviewDirectoryRoots')
    const end = source.indexOf('function getExplicitPreviewFilePaths')
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const body = source.slice(start, end)

    // 回归背景：剪贴板长文本草稿位于临时预览目录，若未列入显式授权，点击附件后
    // file:resolve-and-read 会返回 null，右侧预览空白。
    expect(body).toContain('add(getPreviewTempDir())')
  })
})
