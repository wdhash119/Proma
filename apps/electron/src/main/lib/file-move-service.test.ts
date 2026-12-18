import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { movePathSafely } from './file-move-service'

describe('movePathSafely', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'proma-move-test-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  test('支持将文件移动到另一个目录', () => {
    const srcDir = join(root, 'session')
    const dstDir = join(root, 'project')
    mkdirSync(srcDir)
    mkdirSync(dstDir)
    const srcFile = join(srcDir, 'report.md')
    writeFileSync(srcFile, '# hello', 'utf8')

    const moved = movePathSafely(srcFile, dstDir)
    expect(moved).toBe(join(dstDir, 'report.md'))
    expect(existsSync(srcFile)).toBe(false)
    expect(readFileSync(moved, 'utf8')).toBe('# hello')
  })

  test('拒绝将文件夹移动到自身或其子目录中', () => {
    const folder = join(root, 'folder')
    const child = join(folder, 'sub')
    mkdirSync(child, { recursive: true })

    expect(() => movePathSafely(folder, folder)).toThrow('不能将文件夹移动到自身或其子目录中')
    expect(() => movePathSafely(folder, child)).toThrow('不能将文件夹移动到自身或其子目录中')
  })

  test('目标存在同名文件时拒绝覆盖', () => {
    const srcDir = join(root, 'src')
    const dstDir = join(root, 'dst')
    mkdirSync(srcDir)
    mkdirSync(dstDir)
    writeFileSync(join(srcDir, 'dup.txt'), 'new', 'utf8')
    writeFileSync(join(dstDir, 'dup.txt'), 'old', 'utf8')

    expect(() => movePathSafely(join(srcDir, 'dup.txt'), dstDir)).toThrow('目标文件已存在')
    expect(readFileSync(join(dstDir, 'dup.txt'), 'utf8')).toBe('old')
  })
})
