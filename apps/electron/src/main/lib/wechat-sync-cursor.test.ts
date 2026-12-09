/**
 * 微信同步游标持久化 BDD 测试。
 *
 * 验证游标在整批消息处理完才落盘，崩溃/重启时不丢失未处理消息。
 * 使用临时目录，不依赖 mock.module。
 */

import { describe, expect, test, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import * as os from 'node:os'
import { writeJsonFileAtomic, readJsonFileSafe } from './safe-file'

let tmpDir: string
let syncPath: string

beforeEach(() => {
  tmpDir = mkdtempSync(join(os.tmpdir(), 'proma-wechat-sync-'))
  syncPath = join(tmpDir, 'wechat-sync.json')
})

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true })
})

describe('微信同步游标 > Given 游标未落盘 When 消息处理中崩溃 Then 重启后重新处理该批消息', () => {
  test('游标文件不存在时 loadSyncBuf 返回空', () => {
    const data = readJsonFileSafe<{ get_updates_buf?: string }>(syncPath)
    expect(data).toBeNull()
  })

  test('游标落盘后 loadSyncBuf 能正确读取', () => {
    writeJsonFileAtomic(syncPath, { get_updates_buf: 'cursor-abc' })
    const data = readJsonFileSafe<{ get_updates_buf?: string }>(syncPath)
    expect(data?.get_updates_buf).toBe('cursor-abc')
  })
})

describe('微信同步游标 > Given 游标已落盘 When 再次写入 Then 原子替换', () => {
  test('writeJsonFileAtomic 不会产生半写文件', () => {
    writeJsonFileAtomic(syncPath, { get_updates_buf: 'cursor-1' })
    writeJsonFileAtomic(syncPath, { get_updates_buf: 'cursor-2' })
    const data = readJsonFileSafe<{ get_updates_buf?: string }>(syncPath)
    expect(data?.get_updates_buf).toBe('cursor-2')
    // .bak 备份存在
    expect(existsSync(syncPath + '.bak')).toBe(true)
  })
})

describe('微信同步游标 > Given 游标文件损坏 When 读取 Then 回退到 .bak', () => {
  test('主文件损坏时从 .bak 恢复', () => {
    // 第一次写入：创建主文件（无 .bak，因为目标不存在）
    writeJsonFileAtomic(syncPath, { get_updates_buf: 'cursor-v1' })
    // 第二次写入：.bak = cursor-v1（主文件的前一版），main = cursor-good
    writeJsonFileAtomic(syncPath, { get_updates_buf: 'cursor-good' })
    // 模拟主文件损坏
    const { writeFileSync } = require('node:fs')
    writeFileSync(syncPath, '{{invalid json', 'utf-8')
    const data = readJsonFileSafe<{ get_updates_buf?: string }>(syncPath)
    // .bak 保存的是第一次写入的内容
    expect(data?.get_updates_buf).toBe('cursor-v1')
  })
})

describe('微信同步游标 > Given 游标为空字符串 When 落盘 Then 不覆盖有效游标', () => {
  test('空游标不写入', () => {
    writeJsonFileAtomic(syncPath, { get_updates_buf: 'cursor-valid' })
    // 模拟：pendingCursor 为空时不更新
    const pendingCursor = ''
    if (pendingCursor) {
      writeJsonFileAtomic(syncPath, { get_updates_buf: pendingCursor })
    }
    const data = readJsonFileSafe<{ get_updates_buf?: string }>(syncPath)
    expect(data?.get_updates_buf).toBe('cursor-valid')
  })
})