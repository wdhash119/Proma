import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentSessionMeta, AgentWorkspace } from '@proma/shared'
import {
  buildCjkBigrams,
  buildFts5MatchQuery,
  clearTranscriptIndex,
  flushTranscriptDirtySessionsNow,
  getTranscriptIndexStatus,
  markTranscriptSessionDirty,
  rebuildAllTranscriptIndex,
  rebuildWorkspaceTranscriptIndex,
  resetTranscriptDirtyQueueForTesting,
  searchWorkspaceTranscriptIndex,
  setTranscriptDirtySyncDepsForTesting,
  TRANSCRIPT_INDEX_SCHEMA_VERSION,
  type TranscriptIndexDeps,
  type TranscriptSqliteDatabase,
} from './transcript-index-service'
import { resetSearchFtsPoolForTesting } from './search-fts-core'
import { searchWorkspaceTranscripts } from './transcript-search-service'

describe('transcript-index-service (Memory v2 P1-b)', () => {
  let tempDir: string
  let dbPath: string
  let workspaceAlpha: AgentWorkspace
  let workspaceBeta: AgentWorkspace
  let sessions: AgentSessionMeta[]

  const writeSessionJsonl = (sessionId: string, lines: Record<string, unknown>[]): string => {
    const filePath = join(tempDir, `${sessionId}.jsonl`)
    writeFileSync(filePath, `${lines.map((item) => JSON.stringify(item)).join('\n')}\n`, 'utf-8')
    return filePath
  }

  const createDeps = (extra?: Partial<TranscriptIndexDeps>): TranscriptIndexDeps => ({
    dbPath,
    listSessions: () => sessions,
    getSessionMeta: (id) => sessions.find((s) => s.id === id),
    getWorkspaceBySlug: (slug) => {
      if (slug === workspaceAlpha.slug || slug === workspaceAlpha.id) return workspaceAlpha
      if (slug === workspaceBeta.slug || slug === workspaceBeta.id) return workspaceBeta
      return undefined
    },
    getMessagesPath: (id) => join(tempDir, `${id}.jsonl`),
    ...extra,
  })

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'proma-transcript-fts5-'))
    dbPath = join(tempDir, 'cache', 'transcript-index.sqlite')
    workspaceAlpha = {
      id: 'ws-alpha-id',
      name: 'Alpha',
      slug: 'alpha',
      createdAt: 1000,
      updatedAt: 1000,
    }
    workspaceBeta = {
      id: 'ws-beta-id',
      name: 'Beta',
      slug: 'beta',
      createdAt: 1000,
      updatedAt: 1000,
    }
    sessions = [
      {
        id: 'sess-alpha-1',
        title: 'CI 构建与端口排查',
        workspaceId: 'ws-alpha-id', // 使用 workspace.id，验证归一化
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_100_000,
      },
      {
        id: 'sess-alpha-2',
        title: '记忆系统架构讨论',
        workspaceId: 'alpha', // 使用 workspace.slug，验证归一化
        createdAt: 1_700_000_200_000,
        updatedAt: 1_700_000_300_000,
      },
      {
        id: 'sess-alpha-dream',
        title: '后台 Dreaming 整理',
        workspaceId: 'ws-alpha-id',
        memoryDreamMode: true,
        createdAt: 1_700_000_400_000,
        updatedAt: 1_700_000_500_000,
      },
      {
        id: 'sess-alpha-child',
        title: '委派子会话',
        workspaceId: 'ws-alpha-id',
        parentSessionId: 'sess-alpha-1',
        createdAt: 1_700_000_450_000,
        updatedAt: 1_700_000_550_000,
      },
      {
        id: 'sess-beta-1',
        title: 'Beta 独立工作区',
        workspaceId: 'ws-beta-id',
        createdAt: 1_700_000_600_000,
        updatedAt: 1_700_000_700_000,
      },
    ]

    writeSessionJsonl('sess-alpha-1', [
      {
        uuid: 'msg-a1-1',
        type: 'user',
        _createdAt: 1_700_000_010_000,
        message: { role: 'user', content: 'Windows 构建失败，SQLite FTS5 索引报权限错误' },
      },
      {
        uuid: 'msg-a1-2',
        type: 'assistant',
        _createdAt: 1_700_000_020_000,
        message: { role: 'assistant', content: '已定位到 electronBuilder cache 目录需要切换到 configDir/cache' },
      },
    ])

    writeSessionJsonl('sess-alpha-2', [
      {
        uuid: 'msg-a2-1',
        type: 'user',
        _createdAt: 1_700_000_210_000,
        message: { role: 'user', content: '我们决定将主控端口固定在 9421，并启用增量同步机制' },
      },
    ])

    writeSessionJsonl('sess-alpha-dream', [
      {
        uuid: 'msg-dream-1',
        type: 'assistant',
        _createdAt: 1_700_000_410_000,
        message: { role: 'assistant', content: 'Dreaming 内部整理日志：不应出现在 9421 或 FTS5 检索结果里' },
      },
    ])

    writeSessionJsonl('sess-alpha-child', [
      {
        uuid: 'msg-child-1',
        type: 'assistant',
        _createdAt: 1_700_000_460_000,
        message: { role: 'assistant', content: '子会话中间结果：9421 端口排查草稿' },
      },
    ])

    writeSessionJsonl('sess-beta-1', [
      {
        uuid: 'msg-b1-1',
        type: 'user',
        _createdAt: 1_700_000_610_000,
        message: { role: 'user', content: 'Beta 工作区也提到了 9421 端口与增量同步' },
      },
    ])
  })

  const flushDirtySession = (sessionId: string, deps: TranscriptIndexDeps): void => {
    setTranscriptDirtySyncDepsForTesting(deps)
    markTranscriptSessionDirty(sessionId)
    flushTranscriptDirtySessionsNow()
    setTranscriptDirtySyncDepsForTesting(null)
  }

  afterEach(() => {
    resetTranscriptDirtyQueueForTesting()
    setTranscriptDirtySyncDepsForTesting(null)
    resetSearchFtsPoolForTesting()
    rmSync(tempDir, { recursive: true, force: true })
  })

  test('buildCjkBigrams 与 buildFts5MatchQuery 正确处理中英文与特殊标点', () => {
    expect(buildCjkBigrams('增量同步机制')).toBe('增量 量同 同步 步机 机制')
    const query = buildFts5MatchQuery('增量同步 electronBuilder "foo:bar"')
    expect(query).not.toBeNull()
    expect(query).toContain('tokens_cjk:"增量"')
    expect(query).toContain('content:"electronBuilder"*')
    expect(buildFts5MatchQuery('   ')).toBeNull()
  })

  test('FTS5 索引支持中英文检索、工作区隔离与排除 Dreaming/委派子会话', () => {
    const deps = createDeps()

    const cjkHits = searchWorkspaceTranscriptIndex(
      { workspaceSlug: 'alpha', query: '增量同步' },
      deps,
    )
    expect(cjkHits).not.toBeNull()
    expect(cjkHits).toHaveLength(1)
    expect(cjkHits![0]!.sessionId).toBe('sess-alpha-2')
    expect(cjkHits![0]!.messageId).toBe('msg-a2-1')

    const enHits = searchWorkspaceTranscriptIndex(
      { workspaceSlug: 'alpha', query: 'electronBuilder' },
      deps,
    )
    expect(enHits).not.toBeNull()
    expect(enHits).toHaveLength(1)
    expect(enHits![0]!.sessionId).toBe('sess-alpha-1')
    expect(enHits![0]!.messageId).toBe('msg-a1-2')

    // 验证 9421 仅命中 sess-alpha-2，不泄露 beta、dream 与 child 会话
    const portHits = searchWorkspaceTranscriptIndex(
      { workspaceSlug: 'alpha', query: '9421' },
      deps,
    )
    expect(portHits).not.toBeNull()
    expect(portHits!.map((h) => h.sessionId)).toEqual(['sess-alpha-2'])

    const status = getTranscriptIndexStatus('alpha', deps)
    expect(status.available).toBe(true)
    expect(status.fts5Supported).toBe(true)
    expect(status.exists).toBe(true)
    expect(status.workspaceIndexedSessions).toBe(2)
    expect(status.workspaceIndexedChunks).toBe(3)
  })

  test('rebuildAllTranscriptIndex 逐个工作区重建并聚合统计，状态带 schema 版本', () => {
    const deps = createDeps({ listWorkspaces: () => [workspaceAlpha, workspaceBeta] })
    const first = rebuildAllTranscriptIndex(deps)
    expect(first.status.available).toBe(true)
    expect(first.status.exists).toBe(true)
    expect(first.status.schemaVersion).toBe(TRANSCRIPT_INDEX_SCHEMA_VERSION)
    // 基础夹具：alpha 两个有效会话（3 块）+ beta 一个会话（1 块）
    expect(first.indexedSessions).toBe(3)
    expect(first.indexedChunks).toBe(4)
    expect(first.removedSessions).toBe(0)
    expect(first.status.indexedSessions).toBe(3)
    expect(first.status.indexedChunks).toBe(4)

    // 重复重建幂等：不会重复累计旧条目，工作区隔离仍成立
    const second = rebuildAllTranscriptIndex(deps)
    expect(second.indexedSessions).toBe(3)
    expect(second.indexedChunks).toBe(4)
    expect(second.status.indexedSessions).toBe(3)
    expect(searchWorkspaceTranscriptIndex({ workspaceSlug: 'alpha', query: '9421' }, deps)?.map((hit) => hit.sessionId)).toEqual(['sess-alpha-2'])
    expect(searchWorkspaceTranscriptIndex({ workspaceSlug: 'beta', query: '9421' }, deps)?.map((hit) => hit.sessionId)).toEqual(['sess-beta-1'])
  })

  test('增量同步与 AFTER DELETE 触发器保证旧内容被清理不漂移', () => {
    const deps = createDeps()
    const first = searchWorkspaceTranscriptIndex({ workspaceSlug: 'alpha', query: '9421' }, deps)
    expect(first).toHaveLength(1)

    // 修改 sess-alpha-2：把 9421 替换为 8848，size 和 mtime 均变化
    writeSessionJsonl('sess-alpha-2', [
      {
        uuid: 'msg-a2-1',
        type: 'user',
        _createdAt: 1_700_000_210_000,
        message: { role: 'user', content: '已改为使用新端口 8848，旧端口彻底弃用，补足长度确保文件体积变化' },
      },
    ])
    // 写时增量队列：会话管理侧标记脏会话后仅同步该会话
    flushDirtySession('sess-alpha-2', deps)

    const oldHits = searchWorkspaceTranscriptIndex({ workspaceSlug: 'alpha', query: '9421' }, deps)
    expect(oldHits).toHaveLength(0)

    const newHits = searchWorkspaceTranscriptIndex({ workspaceSlug: 'alpha', query: '8848' }, deps)
    expect(newHits).toHaveLength(1)
    expect(newHits![0]!.sessionId).toBe('sess-alpha-2')
  })

  test('当运行时不支持 FTS5 时自动探测失败，searchWorkspaceTranscripts 无缝降级回流式扫描', async () => {
    const noFts5Db: TranscriptSqliteDatabase = {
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

    const deps = createDeps({ openDatabase: () => noFts5Db })
    const indexHits = searchWorkspaceTranscriptIndex({ workspaceSlug: 'alpha', query: '9421' }, deps)
    expect(indexHits).toBeNull()

    const status = getTranscriptIndexStatus('alpha', deps)
    expect(status.available).toBe(false)
    expect(status.fts5Supported).toBe(false)
    expect(status.unavailableReason).toContain('no such module: fts5')

    // 通过 searchWorkspaceTranscripts（显式 preferIndex + 注入返回 null 的 searchIndex）验证无缝降级
    const fallbackHits = await searchWorkspaceTranscripts(
      { workspaceSlug: 'alpha', query: '9421', preferIndex: true },
      {
        listSessions: deps.listSessions,
        getSessionMeta: deps.getSessionMeta,
        getWorkspaceBySlug: deps.getWorkspaceBySlug,
        getMessagesPath: deps.getMessagesPath,
        searchIndex: (input) => searchWorkspaceTranscriptIndex(input, deps),
      },
    )
    expect(fallbackHits).toHaveLength(1)
    expect(fallbackHits[0]!.sessionId).toBe('sess-alpha-2')
  })

  test('损坏的 sqlite 缓存文件自动降级且可一键 rebuild 恢复', () => {
    const deps = createDeps()
    // 写入损坏内容到 sqlite 路径
    const cacheDir = join(tempDir, 'cache')
    rmSync(cacheDir, { recursive: true, force: true })
    rebuildWorkspaceTranscriptIndex('alpha', deps)
    writeFileSync(dbPath, 'not-a-valid-sqlite-database-file-corrupted-bytes', 'utf-8')

    // 损坏时返回 null（触发调用方降级）
    const corruptedSearch = searchWorkspaceTranscriptIndex({ workspaceSlug: 'alpha', query: '9421' }, deps)
    expect(corruptedSearch).toBeNull()

    // rebuild 自动清理损坏文件并重建成功
    const rebuilt = rebuildWorkspaceTranscriptIndex('alpha', deps)
    expect(rebuilt.status.available).toBe(true)
    expect(rebuilt.indexedSessions).toBe(2)
    expect(rebuilt.indexedChunks).toBe(3)

    const recoveredHits = searchWorkspaceTranscriptIndex({ workspaceSlug: 'alpha', query: '9421' }, deps)
    expect(recoveredHits).toHaveLength(1)
  })

  test('按工作区清空缓存不影响其他工作区，全局清空删除磁盘文件', () => {
    const deps = createDeps()
    rebuildWorkspaceTranscriptIndex('alpha', deps)
    rebuildWorkspaceTranscriptIndex('beta', deps)

    const afterAlphaClear = clearTranscriptIndex('alpha', deps)
    expect(afterAlphaClear.exists).toBe(true)
    expect(afterAlphaClear.workspaceIndexedSessions).toBe(0)
    expect(afterAlphaClear.indexedSessions).toBe(1) // beta 仍在

    const afterFullClear = clearTranscriptIndex(undefined, deps)
    expect(afterFullClear.exists).toBe(false)
    expect(afterFullClear.indexedSessions).toBe(0)
  })

  test('searchWorkspaceTranscripts 在达到阈值时自动走 FTS5 索引路径', async () => {
    const deps = createDeps()
    let indexCalled = false
    const hits = await searchWorkspaceTranscripts(
      { workspaceSlug: 'alpha', query: '9421', indexSessionThreshold: 2 },
      {
        listSessions: deps.listSessions,
        getSessionMeta: deps.getSessionMeta,
        getWorkspaceBySlug: deps.getWorkspaceBySlug,
        getMessagesPath: deps.getMessagesPath,
        searchIndex: (input) => {
          indexCalled = true
          return searchWorkspaceTranscriptIndex(input, deps)
        },
      },
    )
    expect(indexCalled).toBe(true)
    expect(hits).toHaveLength(1)
    expect(hits[0]!.sessionId).toBe('sess-alpha-2')
  })

  test('会话归属工作区变化后清理旧工作区孤儿 chunk，不泄露旧片段', () => {
    const deps = createDeps()
    // 先索引 alpha
    const before = searchWorkspaceTranscriptIndex({ workspaceSlug: 'alpha', query: '增量同步' }, deps)
    expect(before).toHaveLength(1)

    // 把 sess-alpha-2 改归 beta，并在 beta 同步一次
    sessions = sessions.map((session) =>
      session.id === 'sess-alpha-2' ? { ...session, workspaceId: 'ws-beta-id' } : session,
    )
    flushDirtySession('sess-alpha-2', deps)
    const betaHits = searchWorkspaceTranscriptIndex({ workspaceSlug: 'beta', query: '我们决定将主控端口' }, deps)
    expect(betaHits).toHaveLength(1)
    expect(betaHits![0]!.sessionId).toBe('sess-alpha-2')

    // alpha 侧同步后不应再搜到已迁走的会话片段
    const alphaHits = searchWorkspaceTranscriptIndex({ workspaceSlug: 'alpha', query: '我们决定将主控端口' }, deps)
    expect(alphaHits).not.toBeNull()
    expect(alphaHits!.map((h) => h.sessionId)).not.toContain('sess-alpha-2')
  })
})
