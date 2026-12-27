import { describe, expect, test } from 'bun:test'
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { createTempWorkspace } from '../tools/test-helpers.ts'
import {
  exportLegacyPiSessionAsV2,
  isLegacyPiSessionFile,
  readLegacyPiSession,
} from './legacy-pi-reader.ts'
import { SessionTreeStore } from './session-tree-store.ts'

async function writeJsonl(filePath: string, values: unknown[]): Promise<void> {
  await fs.writeFile(filePath, `${values.map((value) => JSON.stringify(value)).join('\n')}\n`, 'utf-8')
}

const FULL_USAGE = {
  input: 2,
  output: 3,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 5,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

function buildLegacyV2Lines(): unknown[] {
  const ts = '2026-01-01T00:00:01.000Z'
  return [
    {
      type: 'session',
      version: 2,
      id: 'legacy-v2',
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd: '/old/workspace',
    },
    {
      type: 'message',
      id: 'e1',
      parentId: null,
      timestamp: ts,
      message: {
        role: 'user',
        content: '旧问题',
        timestamp: Date.parse(ts),
      },
    },
    {
      type: 'message',
      id: 'e2',
      parentId: 'e1',
      timestamp: ts,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: '旧回答' }],
        api: 'anthropic-messages',
        provider: 'anthropic',
        model: 'claude-x',
        usage: FULL_USAGE,
        stopReason: 'stop',
        timestamp: Date.parse(ts),
      },
    },
    {
      type: 'custom_message',
      id: 'e3',
      parentId: 'e2',
      timestamp: ts,
      customType: 'live-compact-output-recovery',
      content: '恢复指令',
      display: false,
      details: { producer: 'proma-live-compact', kind: 'output-recovery', version: 1 },
    },
    {
      type: 'compaction',
      id: 'e4',
      parentId: 'e3',
      timestamp: ts,
      summary: '旧会话摘要',
      firstKeptEntryId: 'e2',
      tokensBefore: 1234,
      details: { note: 'keep' },
    },
    {
      type: 'context_edit',
      id: 'e5',
      parentId: 'e4',
      timestamp: ts,
      targetId: 'e2',
      replacement: { content: [{ type: 'text', text: '已编辑回答' }] },
    },
    {
      type: 'branch_summary',
      id: 'e6',
      parentId: 'e5',
      timestamp: ts,
      fromId: 'e1',
      summary: '分支摘要',
      details: { branch: true },
    },
    {
      type: 'label',
      id: 'e7',
      parentId: 'e6',
      timestamp: ts,
      targetId: 'e2',
      label: '重要',
    },
  ]
}

describe('旧版 Pi 会话只读解析与导出', () => {
  test('Given Pi v2 JSONL When 只读解析 Then 转换全部条目且源文件字节不变', async () => {
    const workspace = await createTempWorkspace()
    try {
      const sourcePath = path.join(workspace.dir, 'legacy-v2.jsonl')
      await writeJsonl(sourcePath, buildLegacyV2Lines())
      const beforeBytes = await fs.readFile(sourcePath)

      expect(isLegacyPiSessionFile(sourcePath)).toBe(true)
      const view = readLegacyPiSession(sourcePath)
      expect(view.legacyVersion).toBe(2)
      expect(view.legacyHeader).toMatchObject({
        type: 'session',
        version: 2,
        id: 'legacy-v2',
        cwd: '/old/workspace',
      })
      expect(view.entries).toHaveLength(7)
      expect(view.entries.map((entry) => entry.type)).toEqual([
        'message',
        'message',
        'message',
        'compaction',
        'context_edit',
        'system_event',
        'system_event',
      ])

      const userEntry = view.entries[0]
      expect(userEntry?.type === 'message' ? userEntry.message.role : undefined).toBe('user')
      expect(userEntry?.type === 'message' ? userEntry.uuid : undefined).toBe('legacy-msg-e1')
      expect(userEntry?.type === 'message' ? userEntry.message.uuid : undefined).toBe('legacy-msg-e1')
      const assistantEntry = view.entries[1]
      if (assistantEntry?.type === 'message' && assistantEntry.message.role === 'assistant') {
        expect(assistantEntry.message.content).toEqual([{ type: 'text', text: '旧回答' }])
        expect(assistantEntry.message.api).toBe('anthropic-messages')
        expect(assistantEntry.message.stopReason).toBe('stop')
        expect(assistantEntry.message.usage.output).toBe(3)
      } else {
        throw new Error('assistant 条目转换失败')
      }
      const customEntry = view.entries[2]
      expect(customEntry?.type === 'message' && customEntry.message.role === 'custom'
        ? {
            customType: customEntry.message.customType,
            content: customEntry.message.content,
            display: customEntry.message.display,
            details: customEntry.message.details,
          }
        : undefined).toEqual({
          customType: 'live-compact-output-recovery',
          content: '恢复指令',
          display: false,
          details: { producer: 'proma-live-compact', kind: 'output-recovery', version: 1 },
        })

      const compaction = view.entries[3]
      expect(compaction).toMatchObject({
        type: 'compaction',
        id: 'e4',
        parentId: 'e3',
        summary: '旧会话摘要',
        firstKeptEntryId: 'e2',
        tokensBefore: 1234,
        reason: 'manual',
      })
      const edit = view.entries[4]
      expect(edit).toMatchObject({
        type: 'context_edit',
        id: 'e5',
        targetId: 'e2',
        replacement: { content: [{ type: 'text', text: '已编辑回答' }] },
        source: 'system',
      })
      const branchSummary = view.entries[5]
      expect(branchSummary).toMatchObject({
        type: 'system_event',
        subtype: 'branch_summary',
        payload: { fromId: 'e1', summary: '分支摘要', details: { branch: true } },
      })
      const label = view.entries[6]
      expect(label?.type === 'system_event' ? label.subtype : undefined).toBe('label')

      const afterBytes = await fs.readFile(sourcePath)
      expect(afterBytes.equals(beforeBytes)).toBe(true)
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given v2 视图 When exportAsV2 Then 原子导出 Proma v2 JSONL 并保留投影语义', async () => {
    const workspace = await createTempWorkspace()
    try {
      const sourcePath = path.join(workspace.dir, 'legacy.jsonl')
      const destPath = path.join(workspace.dir, 'exported', 'proma-v2.jsonl')
      await writeJsonl(sourcePath, buildLegacyV2Lines())

      const exported = exportLegacyPiSessionAsV2(sourcePath, destPath, { sessionId: 'upgraded-1' })
      const reopened = SessionTreeStore.open(destPath)
      expect(reopened.getHeader()).toEqual({
        type: 'header',
        version: 2,
        sessionId: 'upgraded-1',
        cwd: '/old/workspace',
        createdAt: Date.parse('2026-01-01T00:00:00.000Z'),
      })
      expect(reopened.getEntries()).toHaveLength(7)
      expect(reopened.getEntries().map((entry) => entry.id)).toEqual([
        'e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7',
      ])
      expect(exported.getLeafId()).toBe('e7')

      const projection = reopened.buildProjection()
      expect(projection.messages.map((message) => message.role))
        .toEqual(['user', 'assistant', 'custom'])
      const summary = projection.messages[0]
      expect(summary?.role === 'user' && typeof summary.content === 'string' ? summary.content : '')
        .toContain('旧会话摘要')
      const editedAssistant = projection.messages[1]
      expect(editedAssistant?.role === 'assistant' ? editedAssistant.content : undefined)
        .toEqual([{ type: 'text', text: '已编辑回答' }])

      // 源文件仍为旧版内容（未被改写为 v2）
      const sourceRaw = await fs.readFile(sourcePath, 'utf-8')
      expect(sourceRaw.split('\n')[0]).toContain('"type":"session"')
      expect(isLegacyPiSessionFile(destPath)).toBe(false)
      expect(() => readLegacyPiSession(destPath)).toThrow('不是旧版 Pi 会话文件')
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given Pi v1 无 id/parentId 条目 When 解析导出 Then 生成稳定顺序链并支持 v3', async () => {
    const workspace = await createTempWorkspace()
    try {
      const v1Path = path.join(workspace.dir, 'v1.jsonl')
      const ts = '2026-02-01T00:00:00.000Z'
      await writeJsonl(v1Path, [
        { type: 'session', id: 'legacy-v1', timestamp: ts, cwd: '/v1' },
        { type: 'message', timestamp: ts, message: { role: 'user', content: 'v1 问题' } },
        {
          type: 'message',
          timestamp: ts,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'v1 回答' }],
            api: 'openai-completions',
            provider: 'openai',
            model: 'gpt',
            usage: FULL_USAGE,
            stopReason: 'stop',
          },
        },
        { type: 'custom_message', customType: 'note', content: '隐藏说明', timestamp: ts },
      ])
      const v1 = readLegacyPiSession(v1Path, { now: () => 999 })
      expect(v1.legacyVersion).toBe(1)
      expect(v1.entries.map((entry) => ({ id: entry.id, parentId: entry.parentId }))).toEqual([
        { id: 'legacy-1', parentId: null },
        { id: 'legacy-2', parentId: 'legacy-1' },
        { id: 'legacy-3', parentId: 'legacy-2' },
      ])
      const destV1 = path.join(workspace.dir, 'v1-export.jsonl')
      const exportedV1 = v1.exportAsV2(destV1)
      expect(exportedV1.getHeader().sessionId).toBe('legacy-v1')
      expect(exportedV1.getEntries()).toHaveLength(3)

      const v3Path = path.join(workspace.dir, 'v3.jsonl')
      await writeJsonl(v3Path, [
        { type: 'session', version: 3, id: 'legacy-v3', timestamp: ts, cwd: '/v3' },
        {
          type: 'message',
          id: 'x1',
          parentId: null,
          timestamp: ts,
          message: { role: 'user', content: 'v3' },
        },
        {
          type: 'custom',
          id: 'x2',
          parentId: 'x1',
          timestamp: ts,
          customType: 'state',
          data: { count: 2 },
        },
      ])
      const v3 = readLegacyPiSession(v3Path)
      expect(v3.legacyVersion).toBe(3)
      expect(v3.entries[1]).toMatchObject({
        type: 'system_event',
        subtype: 'custom',
        payload: { customType: 'state', data: { count: 2 } },
      })
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given 缺失/损坏/非 session/未知版本 When 读取或探测 Then 给出明确诊断', async () => {
    const workspace = await createTempWorkspace()
    try {
      const missing = path.join(workspace.dir, 'missing.jsonl')
      expect(isLegacyPiSessionFile(missing)).toBe(false)
      expect(() => readLegacyPiSession(missing)).toThrow('会话文件不存在')

      const badJson = path.join(workspace.dir, 'bad.jsonl')
      await fs.writeFile(badJson, '{"type":"session","id":"x"}\n{{bad\n', 'utf-8')
      expect(isLegacyPiSessionFile(badJson)).toBe(true)
      expect(() => readLegacyPiSession(badJson)).toThrow('第 2 行 JSON 损坏')

      const notSession = path.join(workspace.dir, 'not-session.jsonl')
      await fs.writeFile(notSession, '{"type":"header","version":2,"sessionId":"s","cwd":"/","createdAt":1}\n', 'utf-8')
      expect(isLegacyPiSessionFile(notSession)).toBe(false)
      expect(() => readLegacyPiSession(notSession)).toThrow('不是旧版 Pi 会话文件')

      const future = path.join(workspace.dir, 'future.jsonl')
      await writeJsonl(future, [{ type: 'session', version: 4, id: 'x', cwd: '/' }])
      expect(() => readLegacyPiSession(future)).toThrow('不支持的旧版 Pi 会话版本：4')

      const malformed = path.join(workspace.dir, 'malformed.jsonl')
      await fs.writeFile(malformed, 'not json\n', 'utf-8')
      expect(isLegacyPiSessionFile(malformed)).toBe(false)
    } finally {
      await workspace.cleanup()
    }
  })
})
