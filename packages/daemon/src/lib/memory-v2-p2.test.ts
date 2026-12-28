import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyMemoryOperations, MemoryError } from './memory-entry-metadata'
import { auditMemory, extractLinkTargetsByKind, extractWikiLinks } from './memory-audit'
import {
  clearMemoryIndex,
  searchMemoryHybrid,
  splitMarkdownSections,
} from './memory-index-service'
import {
  CANDIDATE_GC_MAX_AGE_MS,
  formatPendingCandidatesForWake,
  gcMemoryCandidates,
  getParentCandidatesFilePath,
  listPendingMemoryCandidates,
  markMemoryCandidatesStatus,
  proposeMemoryCandidate,
} from './memory-candidate-service'
import * as memoryService from './memory-service'
import type { TranscriptSqliteDatabase } from './transcript-index-service'

describe('Memory v2 P2: 块级操作 + Wiki 审计 + 混合检索 + 单写者候选通道', () => {
  let tempRoot: string
  let workspaceSlug: string
  let memoryDir: string
  let indexDbPath: string

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'proma-memory-p2-'))
    workspaceSlug = 'p2-workspace'
    const globalMemoryDir = join(tempRoot, 'global')
    const projectMemoryRoot = join(tempRoot, 'workspaces')
    memoryService.setMemoryRootsForTesting({
      globalMemoryDir,
      projectMemoryDir: (slug: string) => join(projectMemoryRoot, slug, 'memory'),
    })
    memoryDir = memoryService.peekWorkspaceMemoryDirectory(workspaceSlug)
    mkdirSync(memoryDir, { recursive: true })
    indexDbPath = join(tempRoot, 'cache', 'memory-index.sqlite')
  })

  afterEach(() => {
    clearMemoryIndex(indexDbPath)
    memoryService.setMemoryRootsForTesting(undefined)
    rmSync(tempRoot, { recursive: true, force: true })
  })

  test('§6.1 upsert-section 与 remove-section 支持按二级/三级标题块级增改删并保持幂等', () => {
    const initial = [
      '# 工程经验',
      '',
      '### 经验：SQLite FTS5 探测',
      '- 结论：使用 temp._fts5_probe 探测 FTS5 可用性',
      '- 避坑：不要写 CREATE TEMP VIRTUAL TABLE',
      '',
      '### 经验：CRLF 文件编辑',
      '- 结论：优先使用单行锚点',
      '',
    ].join('\n')

    // 原地更新已有小节，不影响其他小节
    const updated = applyMemoryOperations(initial, [
      {
        op: 'upsert-section',
        heading: '### 经验：SQLite FTS5 探测',
        body: [
          '- 结论：首次打开执行 CREATE VIRTUAL TABLE temp._fts5_probe USING fts5(x)',
          '- 避坑：失败时自动降级回流式扫描',
        ].join('\n'),
      },
    ])
    expect(updated).toContain('CREATE VIRTUAL TABLE temp._fts5_probe USING fts5(x)')
    expect(updated).toContain('### 经验：CRLF 文件编辑')
    expect(updated).not.toContain('不要写 CREATE TEMP VIRTUAL TABLE')

    // 幂等：内容完全一致时不改变
    const idempotent = applyMemoryOperations(updated, [
      {
        op: 'upsert-section',
        heading: '### 经验：SQLite FTS5 探测',
        body: [
          '- 结论：首次打开执行 CREATE VIRTUAL TABLE temp._fts5_probe USING fts5(x)',
          '- 避坑：失败时自动降级回流式扫描',
        ].join('\n'),
      },
    ])
    expect(idempotent).toBe(updated)

    // 新增小节
    const appended = applyMemoryOperations(updated, [
      {
        op: 'upsert-section',
        heading: '经验：新增长期决策',
        body: '- 结论：所有衍生索引存放于 configDir/cache/',
      },
    ])
    expect(appended).toContain('### 经验：新增长期决策')
    expect(appended).toContain('configDir/cache/')

    // 删除指定小节
    const removed = applyMemoryOperations(appended, [
      { op: 'remove-section', heading: '### 经验：CRLF 文件编辑' },
    ])
    expect(removed).not.toContain('### 经验：CRLF 文件编辑')
    expect(removed).toContain('### 经验：SQLite FTS5 探测')
    expect(removed).toContain('### 经验：新增长期决策')

    // 拒绝一级标题
    expect(() =>
      applyMemoryOperations(initial, [
        { op: 'upsert-section', heading: '# 非法一级标题', body: '- 测试' },
      ]),
    ).toThrow(MemoryError)

    // upsert-section 不允许制造重复的 - 条目（body 内部或与文件其他位置）
    expect(() =>
      applyMemoryOperations(initial, [
        {
          op: 'upsert-section',
          heading: '### 经验：重复条目',
          body: ['- 结论：新增一条', '- 结论：新增一条'].join('\n'),
        },
      ]),
    ).toThrow(/重复/)

    expect(() =>
      applyMemoryOperations(initial, [
        {
          op: 'upsert-section',
          heading: '### 经验：与已有条目重复',
          body: '- 结论：优先使用单行锚点',
        },
      ]),
    ).toThrow(/重复/)
  })

  test('§6.1 轻量 Wiki 双向链接审计检出 broken-wikilink、orphan-theme 与重复小节标题', () => {
    writeFileSync(
      join(memoryDir, 'MEMORY.md'),
      '# 项目记忆索引\n\n- [架构](architecture.md) — 核心架构\n- [经验](lessons.md) — 工程经验\n',
      'utf-8',
    )
    writeFileSync(
      join(memoryDir, 'architecture.md'),
      [
        '# 架构',
        '',
        '### 经验：索引缓存',
        '- 参考 [[lessons.md|工程经验]] 与 [[missing-doc]]',
        '',
        '### 经验：索引缓存',
        '- 重复标题测试',
      ].join('\n'),
      'utf-8',
    )
    writeFileSync(
      join(memoryDir, 'lessons.md'),
      '# 工程经验\n\n- 回链到 [架构](architecture.md)\n',
      'utf-8',
    )
    writeFileSync(
      join(memoryDir, 'orphan.md'),
      '# 孤立主题\n\n- 这是一条既无索引路由也无任何双向链接的孤立事实\n',
      'utf-8',
    )

    expect(extractWikiLinks('参考 [[lessons.md|工程经验]] 与 `[[ignored.md]]` 与 [[foo]]')).toEqual([
      'lessons.md',
      'foo.md',
    ])

    const report = auditMemory(workspaceSlug)
    const broken = report.findings.filter((f) => f.kind === 'broken-wikilink')
    expect(broken).toHaveLength(1)
    expect(broken[0]!.target).toBe('architecture.md')
    expect(broken[0]!.route).toBe('missing-doc.md')

    const orphans = report.findings.filter((f) => f.kind === 'orphan-theme')
    expect(orphans).toHaveLength(1)
    expect(orphans[0]!.target).toBe('orphan.md')

    const dupHeadings = report.findings.filter(
      (f) => f.kind === 'exact-duplicate' && f.target === 'architecture.md',
    )
    expect(dupHeadings.length).toBeGreaterThanOrEqual(1)
  })

  test('§6.2 混合检索融合精确词法与 FTS5 小节、附带 1-hop linkedTargets，并在 FTS5 不可用时无缝降级', () => {
    const content = [
      '# 架构决策',
      '',
      '### 经验：增量索引与图谱扩展',
      '- 检索时结合 RRF 融合排序与 [[lessons.md]] 关联主题',
      '- 缓存目录位于 configDir/cache/memory-index.sqlite',
    ].join('\n')
    writeFileSync(join(memoryDir, 'architecture.md'), content, 'utf-8')
    writeFileSync(join(memoryDir, 'lessons.md'), '# 经验\n\n- 先跑单测再提交\n', 'utf-8')

    const chunks = splitMarkdownSections(content)
    expect(chunks.some((c) => c.heading === '经验：增量索引与图谱扩展' && c.linkedTargets.includes('lessons.md'))).toBe(true)

    const hits = searchMemoryHybrid('RRF 融合排序', workspaceSlug, 10, { dbPath: indexDbPath })
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]!.target).toBe('architecture.md')
    expect(hits[0]!.linkedTargets).toContain('lessons.md')

    // 模拟外部编辑后通过 mtime/size 自动惰性重索引
    writeFileSync(
      join(memoryDir, 'architecture.md'),
      `${content}\n\n### 经验：外部编辑热更新\n- 新增唯一关键字 QuantumCacheToken9981 供惰性失效验证\n`,
      'utf-8',
    )
    const refreshedHits = searchMemoryHybrid('QuantumCacheToken9981', workspaceSlug, 10, { dbPath: indexDbPath })
    expect(refreshedHits.length).toBeGreaterThan(0)
    expect(refreshedHits[0]!.target).toBe('architecture.md')

    // 模拟 FTS5 不可用：仍通过词法路返回结果并保留 1-hop linkedTargets
    const brokenDb: TranscriptSqliteDatabase = {
      exec() {
        throw new Error('no such module: fts5')
      },
      prepare() {
        return { all: () => [], get: () => undefined, run: () => ({}) }
      },
      close() {},
    }
    const degradedHits = searchMemoryHybrid('QuantumCacheToken9981', workspaceSlug, 10, {
      dbPath: indexDbPath,
      openDatabase: () => brokenDb,
    })
    expect(degradedHits.length).toBeGreaterThan(0)
    expect(degradedHits[0]!.target).toBe('architecture.md')
    expect(degradedHits[0]!.linkedTargets).toContain('lessons.md')
  })

  test('§6.3 委派单写者持久化候选记忆通道（.candidates/<parentSessionId>.jsonl）完整闭环', () => {
    const parentId = 'parent-sess-001'
    const c1 = proposeMemoryCandidate({
      workspaceSlug,
      parentSessionId: parentId,
      childSessionId: 'child-sess-a',
      delegationId: 'del-001',
      target: 'lessons.md',
      rule: 'Electron 主进程优先使用 node:sqlite，测试环境兼容 bun:sqlite',
      evidence: 'apps/electron/src/main/lib/transcript-index-service.ts',
      pitfall: 'SQLite 探测必须写 CREATE VIRTUAL TABLE temp._fts5_probe',
    })
    const c2 = proposeMemoryCandidate({
      workspaceSlug,
      parentSessionId: parentId,
      childSessionId: 'child-sess-b',
      rule: '记忆文件修改后 watcher 300ms 防抖增量重索引',
      evidence: 'apps/electron/src/main/lib/workspace-memory-change-watcher.ts',
    })

    // 落盘于 .candidates/<parentSessionId>.jsonl 且不污染可见主题列表
    const filePath = getParentCandidatesFilePath(workspaceSlug, parentId)
    expect(existsSync(filePath)).toBe(true)
    expect(memoryService.listProjectThemeNames(memoryDir)).not.toContain('.candidates')

    const pending = listPendingMemoryCandidates(workspaceSlug, parentId)
    expect(pending.map((item) => item.candidateId)).toEqual([c1.candidateId, c2.candidateId])

    const wakeText = formatPendingCandidatesForWake(workspaceSlug, parentId)
    expect(wakeText).not.toBeNull()
    expect(wakeText).toContain(c1.candidateId)
    expect(wakeText).toContain('lessons.md')
    expect(wakeText).toContain('ConsumeMemoryCandidates')

    const consumed = markMemoryCandidatesStatus(workspaceSlug, parentId, [c1.candidateId], 'consumed')
    expect(consumed.updatedCount).toBe(1)
    expect(consumed.remainingPendingCount).toBe(1)

    const remaining = listPendingMemoryCandidates(workspaceSlug, parentId)
    expect(remaining.map((item) => item.candidateId)).toEqual([c2.candidateId])

    // GC：已消费记录超过保留期后清理，pending 保留
    markMemoryCandidatesStatus(workspaceSlug, parentId, [c2.candidateId], 'dismissed')
    const removed = gcMemoryCandidates(workspaceSlug, Date.now() + CANDIDATE_GC_MAX_AGE_MS + 1000)
    expect(removed).toBeGreaterThanOrEqual(1)
    expect(listPendingMemoryCandidates(workspaceSlug, parentId)).toHaveLength(0)
  })

  test('§6.3 契约：委派子会话屏蔽 MemoryUpdate 与 buildMemoryExtraTools，改为注入 MemoryPropose', () => {
    const adapterSource = readFileSync(
      join(process.cwd(), 'packages/daemon/src/lib/adapters/proma-product-tools.ts'),
      'utf-8',
    )
    const builtinSource = readFileSync(
      join(process.cwd(), 'packages/daemon/src/lib/adapters/pi-builtin-tools.ts'),
      'utf-8',
    )

    expect(adapterSource).toContain("...(isDelegation ? [] : [defineKernelTool({")
    expect(adapterSource).toContain("name: 'MemoryPropose'")
    expect(adapterSource).toContain("name: 'ConsumeMemoryCandidates'")
    expect(builtinSource).toContain("if (ctx.triggeredBy !== 'delegation')")
  })

  test('§6.2 图谱边类型提取：双向链接与 Markdown 路由按 kind 拆分，注水链接与代码块被忽略', () => {
    const content = [
      '- 依赖 [[alpha.md]] 与 [[alpha|别名]]',
      '- 参见 [Beta](beta.md) 与 [外链](https://example.com/x.md)',
      '- 反引号内的 `[[ignored.md]]` 与 `[x](ignored.md)` 不算链接',
      '```',
      '[[fenced.md]]',
      '```',
    ].join('\n')
    const { wikilinks, markdownLinks } = extractLinkTargetsByKind(content)
    expect(wikilinks).toEqual(['alpha.md'])
    expect(markdownLinks).toEqual(['beta.md'])
    // 兼容入口仍同时包含两类链接
    expect(extractWikiLinks(content).sort()).toEqual(['alpha.md', 'beta.md'])
  })
})
