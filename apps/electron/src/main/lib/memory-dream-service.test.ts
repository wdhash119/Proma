import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentSessionMeta, MemoryDreamProposalItem } from '@proma/shared'
import {
  listMemoryTargets,
  readMemoryDocument,
  setMemoryRootsForTesting,
  updateMemory,
} from './memory-service'
import {
  applyDreamProposalItems,
  dismissDreamProposal,
  gcDreamProposals,
  getWorkspaceDreamsDir,
  IDLE_DREAM_MIN_INTERVAL_MS,
  isSafeAutoApplyDreamItem,
  listDreamProposals,
  MAX_DREAM_PROPOSALS_PER_WORKSPACE,
  shouldTriggerIdleDream,
  submitDreamProposal,
  type MemoryDreamRootsOverride,
} from './memory-dream-service'

describe('memory-dream-service (Memory v2 P1-a)', () => {
  let tempDir: string
  let roots: MemoryDreamRootsOverride
  const workspaceSlug = 'demo-ws'

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'proma-dream-test-'))
    const globalMemoryDir = join(tempDir, 'global-memory')
    const projectMemoryDir = join(tempDir, 'project-memory')
    mkdirSync(globalMemoryDir, { recursive: true })
    mkdirSync(projectMemoryDir, { recursive: true })
    writeFileSync(join(projectMemoryDir, 'MEMORY.md'), '# 项目记忆\n- 架构：Electron + React\n', 'utf-8')
    roots = { projectMemoryDir }
    setMemoryRootsForTesting({ globalMemoryDir, projectMemoryDir: () => projectMemoryDir })
  })

  afterEach(() => {
    setMemoryRootsForTesting(undefined)
    rmSync(tempDir, { recursive: true, force: true })
  })

  test('提交提案落盘到 .dreams/ 且不被 listMemoryTargets 污染，批准后正确写入并生成快照', async () => {
    const docBefore = readMemoryDocument('MEMORY.md', workspaceSlug)
    const proposal = submitDreamProposal(
      workspaceSlug,
      {
        summary: '补充 SQLite 架构决策',
        sourceSessionIds: ['sess-1'],
        items: [
          {
            kind: 'add',
            target: 'MEMORY.md',
            baseRevision: docBefore.revision,
            rationale: '用户明确采用 node:sqlite',
            confidence: 'high',
            evidence: [{ sessionId: 'sess-1', messageId: 'msg-42', quote: '用 node:sqlite' }],
            operations: [{ op: 'add', entry: '- 派生索引使用 Node 22 内置 node:sqlite。' }],
          },
        ],
      },
      roots,
    )

    expect(existsSync(join(getWorkspaceDreamsDir(workspaceSlug, roots), `${proposal.id}.json`))).toBe(true)
    expect(listMemoryTargets(workspaceSlug).some((t) => t.target.includes('.dreams'))).toBe(false)

    const applied = await applyDreamProposalItems(
      { workspaceSlug, proposalId: proposal.id },
      roots,
    )
    expect(applied.appliedItemIds).toHaveLength(1)
    expect(applied.staleItemIds).toHaveLength(0)
    expect(applied.proposal.status).toBe('applied')
    expect(applied.proposal.items[0]?.appliedSnapshotId).toBeTruthy()

    const docAfter = readMemoryDocument('MEMORY.md', workspaceSlug)
    expect(docAfter.content).toContain('派生索引使用 Node 22 内置 node:sqlite')
  })

  test('baseRevision 冲突时标记 stale 且绝不覆盖用户手动修改', async () => {
    const docBefore = readMemoryDocument('MEMORY.md', workspaceSlug)
    const proposal = submitDreamProposal(
      workspaceSlug,
      {
        summary: '尝试更新架构条目',
        items: [
          {
            kind: 'add',
            target: 'MEMORY.md',
            baseRevision: docBefore.revision,
            rationale: '补充构建说明',
            operations: [{ op: 'add', entry: '- 构建工具：Vite。' }],
          },
        ],
      },
      roots,
    )

    // 模拟用户中途手动修改 MEMORY.md
    updateMemory(
      {
        target: 'MEMORY.md',
        revision: docBefore.revision,
        summary: '用户手动编辑',
        operations: [{ op: 'add', entry: '- 用户手动写入的规则。' }],
      },
      workspaceSlug,
    )

    const applied = await applyDreamProposalItems(
      { workspaceSlug, proposalId: proposal.id },
      roots,
    )
    expect(applied.appliedItemIds).toHaveLength(0)
    expect(applied.staleItemIds).toEqual([proposal.items[0]!.itemId])
    expect(applied.proposal.items[0]?.status).toBe('stale')

    const docAfter = readMemoryDocument('MEMORY.md', workspaceSlug)
    expect(docAfter.content).toContain('用户手动写入的规则')
    expect(docAfter.content).not.toContain('构建工具：Vite')
  })

  test('单份提案超过 256 KiB 被拒绝，GC 限制每工作区最多保留 20 份', () => {
    const doc = readMemoryDocument('MEMORY.md', workspaceSlug)
    expect(() =>
      submitDreamProposal(
        workspaceSlug,
        {
          summary: '超大提案',
          items: [
            {
              kind: 'correct',
              target: 'MEMORY.md',
              baseRevision: doc.revision,
              rationale: '超大正文',
              content: 'x'.repeat(270 * 1024),
            },
          ],
        },
        roots,
      ),
    ).toThrow(/体积超限/)

    for (let i = 0; i < MAX_DREAM_PROPOSALS_PER_WORKSPACE + 4; i++) {
      submitDreamProposal(
        workspaceSlug,
        {
          summary: `提案 ${i}`,
          items: [
            {
              kind: 'add',
              target: 'MEMORY.md',
              baseRevision: doc.revision,
              rationale: `理由 ${i}`,
              operations: [{ op: 'add', entry: `- 规则 ${i}` }],
            },
          ],
        },
        roots,
      )
    }

    expect(listDreamProposals(workspaceSlug, roots).length).toBeLessThanOrEqual(MAX_DREAM_PROPOSALS_PER_WORKSPACE)

    const first = listDreamProposals(workspaceSlug, roots)[0]!
    const dismissed = dismissDreamProposal({ workspaceSlug, proposalId: first.id }, roots)
    expect(dismissed.status).toBe('dismissed')
    // 31 天后 GC 清理已忽略的提案
    const removed = gcDreamProposals(workspaceSlug, Date.now() + 31 * 24 * 60 * 60 * 1000, roots)
    expect(removed).toBeGreaterThanOrEqual(1)
  })

  test('isSafeAutoApplyDreamItem 严格限定高置信度、非全局画像、纯 add 操作', () => {
    const base: MemoryDreamProposalItem = {
      itemId: 'i1',
      kind: 'add',
      target: 'MEMORY.md',
      baseRevision: 'a'.repeat(64),
      rationale: '安全新增',
      evidence: [],
      operations: [{ op: 'add', entry: '- 新事实' }],
      confidence: 'high',
      status: 'pending',
    }
    expect(isSafeAutoApplyDreamItem(base)).toBe(true)
    expect(isSafeAutoApplyDreamItem({ ...base, target: 'global-profile' })).toBe(false)
    expect(isSafeAutoApplyDreamItem({ ...base, confidence: 'medium' })).toBe(false)
    expect(isSafeAutoApplyDreamItem({ ...base, kind: 'correct' })).toBe(false)
    expect(isSafeAutoApplyDreamItem({ ...base, operations: [{ op: 'remove', match: '- 旧事实' }] })).toBe(false)
  })

  test('shouldTriggerIdleDream 默认 off 不触发，满足 24h + 3 新会话时允许触发', () => {
    const now = 2_000_000_000_000
    const fakeSessions: AgentSessionMeta[] = [1, 2, 3].map((n) => ({
      id: `s-${n}`,
      title: `S${n}`,
      createdAt: now - 1000,
      updatedAt: now - 500,
    }))

    expect(
      shouldTriggerIdleDream(workspaceSlug, now, {
        getDreamState: () => ({ autoMode: 'off' }),
        listRecentSessions: () => fakeSessions,
      }).eligible,
    ).toBe(false)

    expect(
      shouldTriggerIdleDream(workspaceSlug, now, {
        getDreamState: () => ({ autoMode: 'idle_propose', lastDreamedAt: now - 1000 }),
        listRecentSessions: () => fakeSessions,
      }).eligible,
    ).toBe(false)

    expect(
      shouldTriggerIdleDream(workspaceSlug, now, {
        getDreamState: () => ({ autoMode: 'idle_propose', lastDreamedAt: now - IDLE_DREAM_MIN_INTERVAL_MS - 1000 }),
        listRecentSessions: () => fakeSessions.slice(0, 2),
      }).eligible,
    ).toBe(false)

    const ok = shouldTriggerIdleDream(workspaceSlug, now, {
      getDreamState: () => ({ autoMode: 'idle_propose', lastDreamedAt: now - IDLE_DREAM_MIN_INTERVAL_MS - 1000 }),
      listRecentSessions: () => fakeSessions,
    })
    expect(ok.eligible).toBe(true)
    expect(ok.newSessionIds).toHaveLength(3)
  })
})
