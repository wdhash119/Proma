import { describe, expect, test } from 'bun:test'
import type {
  MemoryIndexStatus,
  TranscriptIndexStatus,
  WorkspaceFileIndexCacheStatus,
} from '@proma/shared'
import {
  describeMemoryIndexHealth,
  describeTranscriptIndexHealth,
  describeWorkspaceFileCacheHealth,
  formatIndexDuration,
  formatIndexTimestamp,
} from './search-index-health'

function transcriptStatus(overrides: Partial<TranscriptIndexStatus> = {}): TranscriptIndexStatus {
  return {
    available: true,
    fts5Supported: true,
    exists: true,
    dbSizeBytes: 2048,
    indexedSessions: 12,
    indexedChunks: 87,
    schemaVersion: 2,
    lastUpdatedAt: 1_700_000_000_000,
    ...overrides,
  }
}

function memoryStatus(overrides: Partial<MemoryIndexStatus> = {}): MemoryIndexStatus {
  return {
    available: true,
    fts5Supported: true,
    exists: true,
    dbSizeBytes: 4096,
    indexedChunks: 33,
    indexedFiles: 5,
    schemaVersion: 1,
    lastUpdatedAt: 1_700_000_100_000,
    ...overrides,
  }
}

function fileCacheStatus(overrides: Partial<WorkspaceFileIndexCacheStatus> = {}): WorkspaceFileIndexCacheStatus {
  return {
    rgAvailable: true,
    rgPath: 'rg',
    cacheEntries: 2,
    activeScans: 0,
    ttlMs: 60_000,
    staleMaxAgeMs: 600_000,
    lastScanDurationMs: 420,
    lastScanCompletedAt: 1_700_000_200_000,
    ...overrides,
  }
}

describe('搜索索引健康态纯函数', () => {
  test('Given 缺失或非法时间戳 When 格式化 Then 返回暂无记录', () => {
    expect(formatIndexTimestamp(undefined)).toBe('暂无记录')
    expect(formatIndexTimestamp(0)).toBe('暂无记录')
    expect(formatIndexTimestamp(Number.NaN)).toBe('暂无记录')
  })

  test('Given 合法时间戳 When 格式化 Then 输出本地 YYYY-MM-DD HH:mm', () => {
    const ts = new Date(2026, 11, 29, 9, 5, 30).getTime()
    expect(formatIndexTimestamp(ts)).toBe('2026-12-29 09:05')
  })

  test('Given 不同量级耗时 When 格式化 Then 分别使用 ms、秒与分钟', () => {
    expect(formatIndexDuration(undefined)).toBe('暂无记录')
    expect(formatIndexDuration(420)).toBe('420 ms')
    expect(formatIndexDuration(1500)).toBe('1.5 秒')
    expect(formatIndexDuration(120_000)).toBe('2.0 分钟')
  })

  test('Given 会话全文索引可用 When 描述 Then 展示 schema 版本、会话/分块数与最近同步', () => {
    const view = describeTranscriptIndexHealth(transcriptStatus())
    expect(view.level).toBe('healthy')
    expect(view.badge).toBe('可用')
    expect(view.summary).toContain('12 个会话')
    expect(view.fields).toEqual(expect.arrayContaining([
      { label: '索引格式', value: 'v2' },
      { label: '已索引会话', value: '12 个' },
      { label: '已索引分块', value: '87 个' },
    ]))
    const lastSync = view.fields.find((field) => field.label === '最近同步')
    expect(lastSync?.value).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  })

  test('Given 运行时无 FTS5 When 描述会话索引 Then 明确不可用并说明降级', () => {
    const view = describeTranscriptIndexHealth(transcriptStatus({
      available: false,
      fts5Supported: false,
      exists: false,
      indexedSessions: 0,
      indexedChunks: 0,
      unavailableReason: 'no such module: fts5',
    }))
    expect(view.level).toBe('unavailable')
    expect(view.badge).toBe('不可用')
    expect(view.summary).toContain('回退')
    expect(view.fields).toEqual(expect.arrayContaining([
      { label: '不可用原因', value: 'no such module: fts5' },
    ]))
    expect(view.note).toBeTruthy()
  })

  test('Given 缓存尚未建立或状态未获取 When 描述会话索引 Then 分别输出空态与未知态', () => {
    const empty = describeTranscriptIndexHealth(transcriptStatus({ exists: false, indexedSessions: 0, indexedChunks: 0 }))
    expect(empty.level).toBe('empty')
    expect(empty.badge).toBe('尚未建立')
    expect(empty.summary).toContain('首次会话搜索')

    const unknown = describeTranscriptIndexHealth(null)
    expect(unknown.level).toBe('unknown')
    expect(unknown.fields).toHaveLength(0)
  })

  test('Given 记忆 FTS 索引可用或不可用 When 描述 Then 输出对应字段与降级说明', () => {
    const healthy = describeMemoryIndexHealth(memoryStatus())
    expect(healthy.level).toBe('healthy')
    expect(healthy.fields).toEqual(expect.arrayContaining([
      { label: '索引格式', value: 'v1' },
      { label: '已分块小节', value: '33 个' },
      { label: '已收录文件', value: '5 个' },
    ]))

    const unavailable = describeMemoryIndexHealth(memoryStatus({
      available: false,
      fts5Supported: false,
      unavailableReason: 'FTS5 不可用',
    }))
    expect(unavailable.level).toBe('unavailable')
    expect(unavailable.summary).toContain('词法检索')
    expect(unavailable.fields).toEqual(expect.arrayContaining([
      { label: '不可用原因', value: 'FTS5 不可用' },
    ]))

    expect(describeMemoryIndexHealth(null).level).toBe('unknown')
  })

  test('Given 工作区文件索引缓存 When 描述 Then 展示扫描引擎、缓存条目、耗时与有效期', () => {
    const ready = describeWorkspaceFileCacheHealth(fileCacheStatus())
    expect(ready.level).toBe('healthy')
    expect(ready.badge).toBe('缓存就绪')
    expect(ready.fields).toEqual(expect.arrayContaining([
      { label: '缓存条目', value: '2 条' },
      { label: '最近扫描耗时', value: '420 ms' },
      { label: '缓存有效期', value: '60 秒' },
    ]))
    expect(ready.note).toBeUndefined()

    const degraded = describeWorkspaceFileCacheHealth(fileCacheStatus({
      rgAvailable: false,
      rgPath: undefined,
      cacheEntries: 0,
    }))
    expect(degraded.level).toBe('empty')
    expect(degraded.badge).toBe('待命中')
    expect(degraded.note).toContain('ripgrep')
    expect(degraded.fields).toEqual(expect.arrayContaining([
      { label: '文件列举引擎', value: '未检测到 rg，降级为目录扫描' },
    ]))

    expect(describeWorkspaceFileCacheHealth(null).level).toBe('unknown')
  })
})
