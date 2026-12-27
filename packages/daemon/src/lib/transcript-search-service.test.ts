import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentSessionMeta, AgentWorkspace } from '@proma/shared'
import {
  readWorkspaceTranscriptWindow,
  sanitizeTranscriptText,
  searchWorkspaceTranscripts,
  type TranscriptSearchDeps,
} from './transcript-search-service'

describe('transcript-search-service (Memory v2 P1-a)', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'proma-transcript-test-'))
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  function writeJsonl(sessionId: string, lines: unknown[]): string {
    const filePath = join(tempDir, `${sessionId}.jsonl`)
    writeFileSync(filePath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf-8')
    return filePath
  }

  function makeWorkspace(id: string, slug: string): AgentWorkspace {
    return {
      id,
      name: slug,
      slug,
      createdAt: 1000,
      updatedAt: 1000,
    }
  }

  function makeSession(overrides: Partial<AgentSessionMeta> & { id: string }): AgentSessionMeta {
    return {
      title: `Session ${overrides.id}`,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      ...overrides,
    }
  }

  test('归一化匹配 workspace.id 与 workspace.slug，并排除 Dreaming 与委派子会话', async () => {
    const ws = makeWorkspace('ws-uuid-001', 'proma-demo')
    const sessions: AgentSessionMeta[] = [
      makeSession({ id: 's-by-id', workspaceId: 'ws-uuid-001', title: '按 ID 绑定', updatedAt: 3000 }),
      makeSession({ id: 's-by-slug', workspaceId: 'proma-demo', title: '按 Slug 绑定', updatedAt: 2500 }),
      makeSession({ id: 's-dream', workspaceId: 'ws-uuid-001', title: '[Dreaming]', memoryDreamMode: true, updatedAt: 4000 }),
      makeSession({ id: 's-sub', workspaceId: 'ws-uuid-001', title: '子代理会话', parentSessionId: 's-by-id', updatedAt: 3500 }),
      makeSession({ id: 's-other', workspaceId: 'other-ws', title: '其他工作区', updatedAt: 5000 }),
    ]

    writeJsonl('s-by-id', [
      { type: 'user', uuid: 'msg-id-1', message: { content: [{ type: 'text', text: '我们决定用 node:sqlite 存派生索引' }] }, _createdAt: 3000 },
    ])
    writeJsonl('s-by-slug', [
      { type: 'assistant', uuid: 'msg-slug-1', message: { content: [{ type: 'text', text: '确认 node:sqlite 在 Electron 43 可用' }] }, _createdAt: 2500 },
    ])
    writeJsonl('s-dream', [
      { type: 'assistant', uuid: 'msg-dream-1', message: { content: [{ type: 'text', text: 'Dreaming 内部提到 node:sqlite' }] }, _createdAt: 4000 },
    ])
    writeJsonl('s-sub', [
      { type: 'assistant', uuid: 'msg-sub-1', message: { content: [{ type: 'text', text: '委派子代理提到 node:sqlite' }] }, _createdAt: 3500 },
    ])
    writeJsonl('s-other', [
      { type: 'user', uuid: 'msg-other-1', message: { content: [{ type: 'text', text: '其他工作区提到 node:sqlite' }] }, _createdAt: 5000 },
    ])

    const deps: TranscriptSearchDeps = {
      listSessions: () => sessions,
      getSessionMeta: (id) => sessions.find((s) => s.id === id),
      getWorkspaceBySlug: (slug) => (slug === 'proma-demo' ? ws : undefined),
      getMessagesPath: (id) => join(tempDir, `${id}.jsonl`),
    }

    const hits = await searchWorkspaceTranscripts({ workspaceSlug: 'proma-demo', query: 'node:sqlite' }, deps)
    expect(hits.map((h) => h.sessionId).sort()).toEqual(['s-by-id', 's-by-slug'])
    expect(hits.map((h) => h.messageId).sort()).toEqual(['msg-id-1', 'msg-slug-1'])
  })

  test('TranscriptRead 按稳定 messageId 返回上下文窗口并拒绝跨工作区与 Dreaming 会话', () => {
    const ws = makeWorkspace('ws-uuid-001', 'proma-demo')
    const sessions: AgentSessionMeta[] = [
      makeSession({ id: 's-main', workspaceId: 'ws-uuid-001', title: '主会话' }),
      makeSession({ id: 's-other', workspaceId: 'other-ws', title: '他处会话' }),
      makeSession({ id: 's-dream', workspaceId: 'ws-uuid-001', title: 'Dream', memoryDreamMode: true }),
    ]

    writeJsonl('s-main', [
      { type: 'user', uuid: 'm1', message: { content: [{ type: 'text', text: '第一句' }] }, _createdAt: 100 },
      { type: 'assistant', uuid: 'm2', message: { content: [{ type: 'text', text: '第二句' }] }, _createdAt: 200 },
      { type: 'user', uuid: 'm3', message: { content: [{ type: 'text', text: '第三句锚点' }] }, _createdAt: 300 },
      { type: 'assistant', uuid: 'm4', message: { content: [{ type: 'text', text: '第四句' }] }, _createdAt: 400 },
      { type: 'user', uuid: 'm5', message: { content: [{ type: 'text', text: '第五句' }] }, _createdAt: 500 },
    ])

    const deps: TranscriptSearchDeps = {
      listSessions: () => sessions,
      getSessionMeta: (id) => sessions.find((s) => s.id === id),
      getWorkspaceBySlug: (slug) => (slug === 'proma-demo' ? ws : undefined),
      getMessagesPath: (id) => join(tempDir, `${id}.jsonl`),
    }

    const window = readWorkspaceTranscriptWindow(
      { workspaceSlug: 'proma-demo', sessionId: 's-main', aroundMessageId: 'm3', radius: 1 },
      deps,
    )
    expect(window.totalMessages).toBe(5)
    expect(window.messages.map((m) => m.messageId)).toEqual(['m2', 'm3', 'm4'])

    expect(() =>
      readWorkspaceTranscriptWindow(
        { workspaceSlug: 'proma-demo', sessionId: 's-other', aroundMessageId: 'm1' },
        deps,
      ),
    ).toThrow(/不属于当前工作区/)

    expect(() =>
      readWorkspaceTranscriptWindow(
        { workspaceSlug: 'proma-demo', sessionId: 's-dream', aroundMessageId: 'm1' },
        deps,
      ),
    ).toThrow(/不属于当前工作区/)
  })

  test('sanitizeTranscriptText 剥离 base64 图片并按上限截断', () => {
    const raw = `前置文本 data:image/png;base64,${'A'.repeat(500)} 后置文本`
    const cleaned = sanitizeTranscriptText(raw, 100)
    expect(cleaned).toContain('[base64-omitted]')
    expect(cleaned).not.toContain('AAAA')
    expect(cleaned.length).toBeLessThanOrEqual(100)
  })
})
