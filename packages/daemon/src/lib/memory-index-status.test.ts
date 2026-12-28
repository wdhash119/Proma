import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clearMemoryIndex,
  getMemoryIndexStatus,
  searchMemoryHybrid,
} from './memory-index-service'
import * as memoryService from './memory-service'
import type { TranscriptSqliteDatabase } from './transcript-index-service'

describe('getMemoryIndexStatus 派生记忆索引健康态', () => {
  let tempRoot: string
  let workspaceSlug: string
  let indexDbPath: string

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'proma-memory-index-status-'))
    workspaceSlug = 'health-ws'
    memoryService.setMemoryRootsForTesting({
      globalMemoryDir: join(tempRoot, 'global'),
      projectMemoryDir: (slug: string) => join(tempRoot, 'workspaces', slug, 'memory'),
    })
    const memoryDir = memoryService.peekWorkspaceMemoryDirectory(workspaceSlug)
    mkdirSync(memoryDir, { recursive: true })
    writeFileSync(
      join(memoryDir, 'architecture.md'),
      [
        '# 架构',
        '',
        '## 索引缓存',
        '- 记忆 FTS 索引为纯派生缓存，可按需重建。',
        '- 健康态诊断只读，不触发同步。',
        '',
      ].join('\n'),
      'utf-8',
    )
    indexDbPath = join(tempRoot, 'cache', 'memory-index.sqlite')
  })

  afterEach(() => {
    clearMemoryIndex(indexDbPath)
    memoryService.setMemoryRootsForTesting(undefined)
    rmSync(tempRoot, { recursive: true, force: true })
  })

  test('Given 缓存尚未建立 When 读取状态 Then 返回空态且不创建缓存文件', () => {
    const status = getMemoryIndexStatus({ dbPath: indexDbPath })
    expect(status.available).toBe(true)
    expect(status.fts5Supported).toBe(true)
    expect(status.exists).toBe(false)
    expect(status.indexedChunks).toBe(0)
    expect(status.indexedFiles).toBe(0)
    expect(status.schemaVersion).toBeUndefined()
    expect(status.dbSizeBytes).toBe(0)
    expect(existsSync(indexDbPath)).toBe(false)
  })

  test('Given 触发混合检索建立索引 When 读取状态 Then 返回分块数、文件数、schema 版本与最近更新时间', () => {
    searchMemoryHybrid('派生缓存', workspaceSlug, 10, { dbPath: indexDbPath })
    const status = getMemoryIndexStatus({ dbPath: indexDbPath })
    expect(status.available).toBe(true)
    expect(status.exists).toBe(true)
    expect(status.indexedFiles).toBeGreaterThanOrEqual(1)
    expect(status.indexedChunks).toBeGreaterThanOrEqual(1)
    expect(status.schemaVersion).toBeGreaterThanOrEqual(1)
    expect(typeof status.lastUpdatedAt).toBe('number')
    expect(status.dbSizeBytes).toBeGreaterThan(0)
  })

  test('Given 运行时无 FTS5 When 读取状态 Then 返回不可用原因且不抛错', () => {
    const brokenDb: TranscriptSqliteDatabase = {
      exec(sql: string) {
        if (sql.includes('USING fts5')) {
          throw new Error('no such module: fts5')
        }
      },
      prepare() {
        return { all: () => [], get: () => undefined, run: () => ({}) }
      },
      close() {},
    }
    const status = getMemoryIndexStatus({
      dbPath: join(tempRoot, 'cache', 'missing', 'memory-index.sqlite'),
      openDatabase: () => brokenDb,
    })
    expect(status.available).toBe(false)
    expect(status.fts5Supported).toBe(false)
    expect(status.indexedChunks).toBe(0)
    expect(status.unavailableReason).toContain('fts5')
  })
})
