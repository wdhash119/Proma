import { describe, expect, test } from 'bun:test'
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { createTempWorkspace } from '../tools/test-helpers.ts'
import { SessionTreeStore, validateToolCallPairing } from './session-tree-store.ts'
import type { KernelAssistantMessage, KernelMessage, KernelToolResultMessage, KernelUserMessage } from '../types/message.ts'

function deterministicFactories(): { idFactory: () => string; uuidFactory: () => string; now: () => number } {
  let id = 0
  let uuid = 0
  let now = 1000
  return {
    idFactory: () => `e${++id}`,
    uuidFactory: () => `u${++uuid}`,
    now: () => ++now,
  }
}

function user(content: string, uuid?: string): KernelUserMessage {
  return {
    role: 'user',
    content,
    timestamp: 1,
    ...(uuid ? { uuid } : {}),
  }
}

function assistantText(text: string, uuid?: string): KernelAssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'openai-responses',
    provider: 'p',
    model: 'm',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop',
    timestamp: 2,
    ...(uuid ? { uuid } : {}),
  }
}

describe('SessionTreeStore 基础持久化与树结构', () => {
  test('Given 创建文件会话 When 追加消息/压缩/编辑/事件/检查点 Then JSONL 追加且 reopen 一致', async () => {
    const workspace = await createTempWorkspace()
    try {
      const filePath = path.join(workspace.dir, 'nested', 'session.jsonl')
      const factories = deterministicFactories()
      const store = SessionTreeStore.create({
        filePath,
        cwd: workspace.dir,
        sessionId: 'sess-1',
        createdAt: 500,
        ...factories,
      })
      expect(store.getHeader()).toEqual({
        type: 'header',
        version: 2,
        sessionId: 'sess-1',
        cwd: workspace.dir,
        createdAt: 500,
      })
      expect(store.getLeafId()).toBeNull()

      const m1 = store.appendMessage(user('你好', 'ui-u1'))
      expect(m1).toMatchObject({ type: 'message', id: 'e1', parentId: null, uuid: 'ui-u1' })
      const m2 = store.appendMessage(assistantText('回答', 'ui-a1'))
      expect(m2.parentId).toBe('e1')
      const toolResult: KernelToolResultMessage = {
        role: 'toolResult',
        toolCallId: 'call-1',
        toolName: 'read',
        content: [{ type: 'text', text: 'file' }],
        isError: false,
        timestamp: 3,
      }
      const m3 = store.appendMessage(toolResult)
      expect(m3.uuid.length).toBeGreaterThan(0)
      expect(m3.message).toMatchObject({ role: 'toolResult', uuid: m3.uuid })

      const compaction = store.appendCompaction({
        summary: '摘要',
        firstKeptEntryId: m2.id,
        tokensBefore: 100,
        estimatedTokensAfter: 40,
        reason: 'manual',
      })
      const edit = store.appendContextEdit(m1.id, { content: '编辑后' }, 'live-compact')
      const event = store.appendSystemEvent('compact_boundary', { at: 1 })
      const checkpoint = store.appendBranchCheckpoint(edit.id, '检查点')
      expect(store.getLeafId()).toBe(checkpoint.id)
      expect(store.getEntries().map((entry) => entry.id))
        .toEqual(['e1', 'e2', 'e3', compaction.id, edit.id, event.id, checkpoint.id])

      const rawLines = (await fs.readFile(filePath, 'utf-8')).trim().split('\n')
      expect(rawLines).toHaveLength(1 + 7)
      expect(JSON.parse(rawLines[0] ?? '')).toEqual(store.getHeader())

      const reopened = SessionTreeStore.open(filePath)
      expect(reopened.getHeader()).toEqual(store.getHeader())
      expect(reopened.getEntries()).toEqual(store.getEntries())
      expect(reopened.getLeafId()).toBe(checkpoint.id)
      expect(reopened.findEntryByMessageUuid('ui-u1')?.id).toBe(m1.id)
      expect(reopened.findEntryByMessageUuid('ui-a1')?.id).toBe(m2.id)
      expect(reopened.getBranch().map((entry) => entry.id))
        .toEqual(['e1', 'e2', 'e3', compaction.id, edit.id, event.id, checkpoint.id])
      expect(reopened.getBranch(m2.id).map((entry) => entry.id)).toEqual(['e1', 'e2'])
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given 入参缺少 uuid When appendMessage Then 自动分配并写回消息与条目', () => {
    const factories = deterministicFactories()
    const store = SessionTreeStore.inMemory({ sessionId: 's', cwd: '/x', createdAt: 1, ...factories })
    const entry = store.appendMessage(user('no uuid'))
    expect(entry.uuid).toBe('u1')
    expect(entry.message.uuid).toBe('u1')
    expect(store.findEntryByMessageUuid('u1')).toEqual(entry)
  })
})

describe('SessionTreeStore 投影与 context_edit', () => {
  test('Given 消息多次 context_edit When buildProjection Then 最新编辑生效且原始条目不变', () => {
    const store = SessionTreeStore.inMemory({ sessionId: 's', cwd: '/x', createdAt: 1 })
    const m1 = store.appendMessage(user('原始用户内容'))
    const m2 = store.appendMessage(assistantText('原始助手内容'))
    store.appendMessage(user('保留内容'))

    store.appendContextEdit(m1.id, { content: '第一版' }, 'live-compact')
    store.appendContextEdit(m1.id, { content: '最终版' }, 'live-compact')
    store.appendContextEdit(m2.id, {
      content: [{ type: 'text', text: '替换后的助手内容' }],
    }, 'system')

    const projection = store.buildProjection()
    expect(projection.messages).toHaveLength(3)
    const first = projection.messages[0]
    expect(first?.role === 'user' ? first.content : undefined).toBe('最终版')
    const second = projection.messages[1]
    expect(second?.role === 'assistant' ? second.content : undefined)
      .toEqual([{ type: 'text', text: '替换后的助手内容' }])
    const third = projection.messages[2]
    expect(third?.role === 'user' ? third.content : undefined).toBe('保留内容')

    // context_edit 条目本身不出现在模型消息里，但保留在投影 provenance 中
    const editEntries = projection.entries.filter((entry) => entry.sourceEntry.type === 'context_edit')
    expect(editEntries).toHaveLength(3)
    expect(editEntries.every((entry) => entry.messages.length === 0)).toBe(true)

    // 原始条目绝不被改写
    const rawFirst = store.getEntry(m1.id)
    expect(rawFirst?.type === 'message' && rawFirst.message.role === 'user'
      ? rawFirst.message.content
      : undefined).toBe('原始用户内容')
    const rawSecond = store.getEntry(m2.id)
    expect(rawSecond?.type === 'message' && rawSecond.message.role === 'assistant'
      ? rawSecond.message.content
      : undefined).toEqual([{ type: 'text', text: '原始助手内容' }])
  })

  test('Given replacement 为 null When buildProjection Then 目标条目被省略（不删除原条目）', () => {
    const store = SessionTreeStore.inMemory({ sessionId: 's', cwd: '/x', createdAt: 1 })
    const m1 = store.appendMessage(user('保留'))
    const m2 = store.appendMessage(user('要省略'))
    store.appendContextEdit(m2.id, null, 'system')
    const projection = store.buildProjection()
    expect(projection.messages).toHaveLength(1)
    expect(projection.messages[0]?.uuid).toBe(m1.uuid)
    expect(store.getEntries().some((entry) => entry.id === m2.id)).toBe(true)
  })

  test('Given 字符串 replacement 作用于助手与 toolResult When buildProjection Then 包装为 text 块', () => {
    const store = SessionTreeStore.inMemory({ sessionId: 's', cwd: '/x', createdAt: 1 })
    const assistant = store.appendMessage(assistantText('旧'))
    const toolResult = store.appendMessage({
      role: 'toolResult',
      toolCallId: 'c1',
      toolName: 'read',
      content: [{ type: 'text', text: 'raw' }],
      isError: false,
      timestamp: 1,
    })
    store.appendContextEdit(assistant.id, { content: '新助手' }, 'system')
    store.appendContextEdit(toolResult.id, { content: '新结果' }, 'live-compact')
    const messages = store.buildProjection().messages
    expect(messages[0]?.role === 'assistant' ? messages[0].content : undefined)
      .toEqual([{ type: 'text', text: '新助手' }])
    expect(messages[1]?.role === 'toolResult' ? messages[1].content : undefined)
      .toEqual([{ type: 'text', text: '新结果' }])
  })

  test('Given context_edit 使用消息 uuid 寻址 When buildProjection Then 同样生效', () => {
    const store = SessionTreeStore.inMemory({ sessionId: 's', cwd: '/x', createdAt: 1 })
    const m1 = store.appendMessage(user('原文', 'u-target'))
    store.appendContextEdit('u-target', { content: '按 uuid 编辑' }, 'system')
    const projection = store.buildProjection()
    expect(projection.messages[0]?.role === 'user' ? projection.messages[0].content : undefined)
      .toBe('按 uuid 编辑')
    expect(store.getEntry(m1.id)?.type).toBe('message')
  })
})

describe('SessionTreeStore compaction 边界投影', () => {
  test('Given 最近 compaction When buildProjection Then 摘要作为前文并仅保留 firstKeptEntryId 及之后条目', () => {
    const store = SessionTreeStore.inMemory({ sessionId: 's', cwd: '/x', createdAt: 1 })
    const m1 = store.appendMessage(user('很早的内容'))
    const m2 = store.appendMessage(assistantText('较早回复'))
    const m3 = store.appendMessage(user('保留的问题'))
    const compaction = store.appendCompaction({
      summary: '历史摘要内容',
      firstKeptEntryId: m2.id,
      tokensBefore: 500,
      reason: 'manual',
    })
    const m4 = store.appendMessage(assistantText('最新回复'))

    const projection = store.buildProjection()
    expect(projection.entries.map((entry) => entry.sourceEntry.id))
      .toEqual([compaction.id, m2.id, m3.id, m4.id])
    expect(projection.entries[0]?.sourceEntry.type).toBe('compaction')
    expect(projection.messages).toHaveLength(4)
    const summaryMessage = projection.messages[0]
    expect(summaryMessage?.role).toBe('user')
    expect(typeof summaryMessage?.content === 'string' ? summaryMessage.content : '')
      .toContain('历史摘要内容')
    expect(projection.messages.some((message) => message.uuid === m1.uuid)).toBe(false)
    expect(projection.messages.slice(1).map((message) => message.uuid))
      .toEqual([m2.uuid, m3.uuid, m4.uuid])

    // 切到 compaction 之前的 leaf 仍可看到完整历史
    const beforeCompaction = store.buildProjection(m3.id)
    expect(beforeCompaction.messages.map((message) => message.uuid))
      .toEqual([m1.uuid, m2.uuid, m3.uuid])
  })

  test('Given 旧 compaction 落在保留区间 When buildProjection Then 仅最新边界贡献摘要', () => {
    const store = SessionTreeStore.inMemory({ sessionId: 's', cwd: '/x', createdAt: 1 })
    const m1 = store.appendMessage(user('m1'))
    const c1 = store.appendCompaction({
      summary: '旧摘要',
      firstKeptEntryId: m1.id,
      tokensBefore: 10,
      reason: 'manual',
    })
    const m2 = store.appendMessage(assistantText('m2'))
    const c2 = store.appendCompaction({
      summary: '新摘要',
      firstKeptEntryId: m1.id,
      tokensBefore: 20,
      reason: 'manual',
    })
    const m3 = store.appendMessage(user('m3'))

    const projection = store.buildProjection()
    expect(projection.entries.map((entry) => entry.sourceEntry.id))
      .toEqual([c2.id, m1.id, c1.id, m2.id, m3.id])
    // 旧 compaction 在投影中不贡献摘要消息
    const oldProjected = projection.entries.find((entry) => entry.sourceEntry.id === c1.id)
    expect(oldProjected?.messages).toEqual([])
    const summaryTexts = projection.messages
      .filter((message) => message.role === 'user' && typeof message.content === 'string')
      .map((message) => (message.role === 'user' && typeof message.content === 'string' ? message.content : ''))
    expect(summaryTexts.some((text) => text.includes('新摘要'))).toBe(true)
    expect(summaryTexts.some((text) => text.includes('旧摘要'))).toBe(false)
  })
})

describe('SessionTreeStore fork / rewind', () => {
  test('Given 会话树 When 按 entryId 或消息 uuid 分叉 Then 新文件仅包含目标分支且原子可打开', async () => {
    const workspace = await createTempWorkspace()
    try {
      const basePath = path.join(workspace.dir, 'base.jsonl')
      const store = SessionTreeStore.create({
        filePath: basePath,
        cwd: workspace.dir,
        sessionId: 'base-sess',
        createdAt: 10,
      })
      const m1 = store.appendMessage(user('第一问', 'msg-u1'))
      const m2 = store.appendMessage(assistantText('第一答', 'assistant-u1'))
      store.appendMessage(user('第二问', 'msg-u2'))
      store.appendSystemEvent('note', { v: 1 })

      const forkPath = path.join(workspace.dir, 'fork.jsonl')
      const forked = store.forkBranch('assistant-u1', forkPath, {
        sessionId: 'fork-sess',
        createdAt: 20,
      })
      const header = forked.getHeader()
      expect(header).toEqual({
        type: 'header',
        version: 2,
        sessionId: 'fork-sess',
        cwd: workspace.dir,
        createdAt: 20,
        forkedFrom: { sessionId: 'base-sess', entryId: m2.id },
      })
      expect(forked.getEntries().map((entry) => entry.id)).toEqual([m1.id, m2.id])
      expect(forked.getLeafId()).toBe(m2.id)
      expect(store.getEntries()).toHaveLength(4)

      // 按 entry id 分叉同一点
      const forkById = store.forkBranch(m2.id, path.join(workspace.dir, 'fork2.jsonl'), {
        sessionId: 'fork-2',
        createdAt: 30,
      })
      expect(forkById.getEntries().map((entry) => entry.id)).toEqual([m1.id, m2.id])

      // 新分支继续追加不污染源会话
      const forkedNext = forked.appendMessage(user('分支追加', 'branch-new'))
      expect(forkedNext.parentId).toBe(m2.id)
      expect(store.getEntry(forkedNext.id)).toBeUndefined()
      // 重新打开验证文件内容
      const reopenedFork = SessionTreeStore.open(forkPath)
      expect(reopenedFork.getEntries().map((entry) => entry.id)).toEqual([m1.id, m2.id, forkedNext.id])
      await expect(fs.access(path.join(workspace.dir, 'fork3.jsonl'))).rejects.toThrow()
      expect(() => store.forkBranch('missing-ref', path.join(workspace.dir, 'x.jsonl')))
        .toThrow('找不到目标条目或消息')
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given rewindTo 目标 When 后续追加 Then 形成新分支且旧分支仍可访问', () => {
    const store = SessionTreeStore.inMemory({ sessionId: 's', cwd: '/x', createdAt: 1 })
    const m1 = store.appendMessage(user('m1', 'uuid-m1'))
    const m2 = store.appendMessage(assistantText('m2', 'uuid-m2'))
    const m3 = store.appendMessage(user('m3', 'uuid-m3'))

    const target = store.rewindTo('uuid-m2')
    expect(target.id).toBe(m2.id)
    expect(store.getLeafId()).toBe(m2.id)
    expect(store.buildProjection().messages.map((message) => message.uuid))
      .toEqual([m1.uuid, m2.uuid])

    const branchEntry = store.appendMessage(user('after rewind', 'uuid-branch'))
    expect(branchEntry.parentId).toBe(m2.id)
    expect(store.getLeafId()).toBe(branchEntry.id)
    expect(store.buildProjection().messages.map((message) => message.uuid))
      .toEqual([m1.uuid, m2.uuid, branchEntry.uuid])
    // 旧分支 m3 仍然存在
    expect(store.getBranch(m3.id).map((entry) => entry.id)).toEqual([m1.id, m2.id, m3.id])
    expect(store.buildProjection(m3.id).messages.map((message) => message.uuid))
      .toEqual([m1.uuid, m2.uuid, m3.uuid])
    expect(() => store.rewindTo('missing')).toThrow('找不到目标条目或消息')
  })
})

describe('SessionTreeStore 损坏与非法输入诊断', () => {
  test('Given 缺失文件/空文件/坏 header/坏 JSON/悬空 parent/重复 id When open Then 明确报错', async () => {
    const workspace = await createTempWorkspace()
    try {
      expect(() => SessionTreeStore.open(path.join(workspace.dir, 'missing.jsonl')))
        .toThrow('会话文件不存在')

      const emptyPath = path.join(workspace.dir, 'empty.jsonl')
      await fs.writeFile(emptyPath, '\n\n', 'utf-8')
      expect(() => SessionTreeStore.open(emptyPath)).toThrow('缺少 header')

      const badHeaderPath = path.join(workspace.dir, 'bad-header.jsonl')
      await fs.writeFile(badHeaderPath, `${JSON.stringify({ type: 'header', version: 1, sessionId: 'x', cwd: '/', createdAt: 1 })}\n`, 'utf-8')
      expect(() => SessionTreeStore.open(badHeaderPath)).toThrow('不支持的会话文件版本：1')

      const goodHeader = { type: 'header', version: 2, sessionId: 's', cwd: '/', createdAt: 1 }
      const badJsonPath = path.join(workspace.dir, 'bad-json.jsonl')
      await fs.writeFile(badJsonPath, `${JSON.stringify(goodHeader)}\n{broken\n`, 'utf-8')
      expect(() => SessionTreeStore.open(badJsonPath)).toThrow('第 2 行 JSON 损坏')

      const danglingParentPath = path.join(workspace.dir, 'dangling.jsonl')
      const danglingEntry = {
        type: 'message',
        id: 'e1',
        parentId: 'missing',
        timestamp: 1,
        uuid: 'u1',
        message: user('x', 'u1'),
      }
      await fs.writeFile(
        danglingParentPath,
        `${JSON.stringify(goodHeader)}\n${JSON.stringify(danglingEntry)}\n`,
        'utf-8',
      )
      expect(() => SessionTreeStore.open(danglingParentPath)).toThrow('parentId 不存在：missing')

      const duplicatePath = path.join(workspace.dir, 'dup.jsonl')
      const entry1 = { ...danglingEntry, parentId: null }
      await fs.writeFile(
        duplicatePath,
        `${JSON.stringify(goodHeader)}\n${JSON.stringify(entry1)}\n${JSON.stringify(entry1)}\n`,
        'utf-8',
      )
      expect(() => SessionTreeStore.open(duplicatePath)).toThrow('条目 id 重复')
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given 非法 append 参数 When 调用 append* Then 抛出明确错误', () => {
    const store = SessionTreeStore.inMemory({ sessionId: 's', cwd: '/x', createdAt: 1 })
    const m1 = store.appendMessage(user('x'))
    expect(() => store.appendCompaction({
      summary: 's',
      firstKeptEntryId: 'missing',
      tokensBefore: 1,
      reason: 'manual',
    })).toThrow('firstKeptEntryId 不存在')
    expect(() => store.appendContextEdit('missing', { content: 'y' })).toThrow('targetId 不存在')
    expect(() => store.appendBranchCheckpoint('missing')).toThrow('targetEntryId 不存在')
    expect(() => store.appendSystemEvent('', {})).toThrow('subtype')
    expect(() => store.appendMessage(user('x'), { parentId: 'missing' })).toThrow('父条目不存在')
    expect(store.getBranch().map((entry) => entry.id)).toEqual([m1.id])
  })
})

describe('ToolCall / ToolResult 配对不变量辅助', () => {
  test('Given 完整配对/孤儿结果/悬空调用 When validateToolCallPairing Then 精确报告', () => {
    const callMessage: KernelAssistantMessage = {
      ...assistantText(''),
      content: [
        { type: 'text', text: '调用' },
        { type: 'toolCall', id: 'call-1', name: 'read', arguments: {} },
      ],
      stopReason: 'toolUse',
    }
    const resultMessage: KernelToolResultMessage = {
      role: 'toolResult',
      toolCallId: 'call-1',
      toolName: 'read',
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
      timestamp: 1,
    }
    const paired = validateToolCallPairing([callMessage, resultMessage])
    expect(paired).toEqual({ ok: true, orphanToolResultIds: [], danglingToolCallIds: [] })

    const orphan = validateToolCallPairing([
      resultMessage,
      { ...resultMessage, toolCallId: 'orphan-2' },
    ])
    expect(orphan.ok).toBe(false)
    expect(orphan.orphanToolResultIds).toEqual(['call-1', 'orphan-2'])

    const dangling = validateToolCallPairing([callMessage])
    expect(dangling.ok).toBe(false)
    expect(dangling.danglingToolCallIds).toEqual(['call-1'])
  })
})

// 类型引用保持测试可读性
const _messageTypes: KernelMessage[] = [user('noop')]
void _messageTypes
