import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentSessionMeta } from '@proma/shared'
import { reclaimEnvMocks } from './test-support/env-mocks'

reclaimEnvMocks()
const { collectSessionTreeIds } = await import('./agent-session-manager')

describe('删除会话级联委派子会话', () => {
  test('收集会话及其递归委派子会话，不包含普通探索分支', () => {
    const sessions = [
      { id: 'root' },
      { id: 'child', sourceDelegationId: 'd1', parentSessionId: 'root', rootSessionId: 'root' },
      { id: 'grand', sourceDelegationId: 'd2', parentSessionId: 'child', rootSessionId: 'root' },
      { id: 'other-root-child', sourceDelegationId: 'd3', parentSessionId: 'other', rootSessionId: 'other' },
      { id: 'exploration', parentSessionId: 'root' },
    ] as unknown as AgentSessionMeta[]

    expect([...collectSessionTreeIds(sessions, 'root')].sort()).toEqual(['child', 'grand', 'root'])
  })

  test('删除流程先清理并删除委派子会话，再删除主会话并释放全部附件监听', () => {
    const source = readFileSync(join(import.meta.dir, 'agent-session-delete.ts'), 'utf-8')
    expect(source).toContain('listDelegatedDescendantSessionIds(id)')
    expect(source).toContain('for (const childId of descendantIds)')
    expect(source).toContain('deleteAgentSession(childId)')
    expect(source).toContain('allIds.flatMap((sessionId) => getAgentSessionMeta(sessionId)?.attachedFiles ?? [])')
    expect(source).toContain('releaseAttachedFileWatchers(attachedFiles)')
  })
})
