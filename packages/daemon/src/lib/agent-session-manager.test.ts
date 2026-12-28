import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import { SessionTreeStore } from '@proma/agent-kernel'
import { normalizeSearchText } from '@proma/shared'
import { electronMockState, reclaimEnvMocks, resetEnvMocks } from './test-support/env-mocks'

type AgentSessionManager = typeof import('./agent-session-manager')
type AgentSessionContextPrompt = typeof import('./agent-session-context-prompt')

let manager: AgentSessionManager
let contextPrompt: AgentSessionContextPrompt
let tempHome: string
const originalHome = process.env.HOME
// Windows 的 os.homedir() 优先读 USERPROFILE：只设 HOME 会让夹具落到真实用户目录。
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

// electron / node:os 的 mock 统一由 ./test-support/env-mocks 注册：
// - homedir() 跟随 process.env.HOME/USERPROFILE，每个用例/文件改 env 就能换数据根；
// - app.getPath('userData' | 'appData') 取 electronMockState.app.appDataDir。
// 先把注册槽抢回来，再在 beforeAll 里动态加载业务模块。
reclaimEnvMocks()

function jsonl(rows: string[]): string {
  return rows.join('\n') + '\n'
}

function writeAgentSessionJsonl(sessionId: string, rows: string[]): void {
  const dir = join(tempHome, '.proma', 'agent-sessions')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${sessionId}.jsonl`), jsonl(rows), 'utf-8')
}

type KernelSessionEntryFixture = {
  /** 树 entry ID（可省略，由 store 生成）。 */
  id?: string
  uuid?: string
  role: 'user' | 'assistant'
  text: string
}

/** 写入真实的 Proma v2 单源 SessionTreeStore 夹具，供 fork/rewind 验证树语义。 */
function writeKernelSessionArtifact(filePath: string, entries: KernelSessionEntryFixture[]): void {
  const store = SessionTreeStore.create({
    filePath,
    sessionId: 'pi-source-session',
    cwd: tempHome,
  })
  let timestamp = 1
  for (const entry of entries) {
    const uuid = entry.uuid ?? entry.id ?? `entry-${timestamp}`
    const message = entry.role === 'assistant'
      ? {
          role: 'assistant' as const,
          content: [{ type: 'text' as const, text: entry.text }],
          api: 'openai-completions',
          provider: 'faux',
          model: 'test-model',
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'stop' as const,
          timestamp,
        }
      : { role: 'user' as const, content: entry.text, timestamp }
    store.appendMessage(message, { ...(entry.id ? { id: entry.id } : {}), uuid, timestamp })
    timestamp += 1
  }
}

function writeAgentSessionsIndex(sessions: Array<{
  id: string
  title: string
  workspaceId: string
  createdAt: number
  updatedAt: number
  agentRuntime?: string
  agentCwdMode?: 'project' | 'session'
  sdkSessionId?: string
  piSessionFile?: string
  piEntryBindings?: Record<string, string>
  activeWorktree?: { path: string; mainRepoRoot: string; branch: string; selectedAt: number }
  checkoutHistory?: Array<{
    kind: 'worktree' | 'project' | 'workbench'
    path: string
    mainRepoRoot?: string
    branch?: string
    baseCommit?: string
    since: number
  }>
  forkSourceSdkSessionId?: string
  resumeAtMessageUuid?: string
  archived?: boolean
  changeRequests?: Array<Record<string, unknown>>
  personaId?: string
  delegationPolicy?: { mode: 'default' | 'inherit' | 'specified'; channelId?: string; modelId?: string }
  sessionWorkbenchLayout?: 'legacy-context' | 'root'
}>): void {
  const dir = join(tempHome, '.proma')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'agent-sessions.json'), JSON.stringify({ version: 1, sessions }), 'utf-8')
}

function writeAgentWorkspacesIndex(workspaces: Array<{
  id: string
  name: string
  slug: string
  createdAt: number
  updatedAt: number
}>): void {
  const dir = join(tempHome, '.proma')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'agent-workspaces.json'), JSON.stringify({ version: 2, workspaces }), 'utf-8')
}

function createIndexedSessions(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `session-${index}`,
    title: `会话 ${index}`,
    workspaceId: 'workspace-a',
    createdAt: index,
    updatedAt: index,
  }))
}

beforeAll(async () => {
  tempHome = mkdtempSync(join(os.tmpdir(), 'proma-agent-session-manager-'))
  process.env.HOME = tempHome
  process.env.USERPROFILE = tempHome
  process.env.PROMA_DEV = '0'
  // 导入期就把数据根指向夹具目录：agent-session-manager 在加载阶段会确定部分默认路径。
  electronMockState.app.appDataDir = join(tempHome, 'Library', 'Application Support')
  // 全量混跑时 config-paths 可能已被更早的文件加载并缓存真实 ~/.proma：
  // 必须在动态 import 被测模块前完整重置，否则夹具会写进真实索引。
  const { resetConfigDirCacheForTests } = await import('./config-paths')
  resetConfigDirCacheForTests()
  manager = await import('./agent-session-manager')
  contextPrompt = await import('./agent-session-context-prompt')
})

afterAll(async () => {
  // 退出前把合批中的索引写入落到临时夹具目录，避免定时器在目录删除后触发。
  try {
    manager.flushAgentSessionIndexSync()
  } catch { /* 测试清理阶段忽略 */ }
  if (originalHome === undefined) {
    delete process.env.HOME
  } else {
    process.env.HOME = originalHome
  }
  if (originalUserProfile === undefined) {
    delete process.env.USERPROFILE
  } else {
    process.env.USERPROFILE = originalUserProfile
  }
  if (originalPromaDev === undefined) {
    delete process.env.PROMA_DEV
  } else {
    process.env.PROMA_DEV = originalPromaDev
  }
  // 先恢复环境再重置缓存，避免本文件的 tempHome 反向污染后续文件的 fixture。
  const { resetConfigDirCacheForTests } = await import('./config-paths')
  resetConfigDirCacheForTests()
  // FTS5 索引连接池可能仍持有临时目录内的 SQLite 文件句柄（Windows 下会阻塞删除）。
  const { resetSearchFtsPoolForTesting } = await import('./search-fts-core')
  resetSearchFtsPoolForTesting()
  rmSync(tempHome, { recursive: true, force: true })
  // 复位共享行为句柄，避免 appDataDir / 分叉产物目录指向已删除的临时目录泄漏给同进程后续文件。
  resetEnvMocks()
})

describe('Agent 会话 JSONL 读取', () => {
  test('Given 会话 JSONL 混入损坏行 When 读取 SDKMessage Then 跳过坏行并保留其它消息', () => {
    writeAgentSessionJsonl('session-with-bad-line', [
      JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '你好' }] }, parent_tool_use_id: null }),
      '{ 这不是合法 JSON',
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '仍然可读' }] }, parent_tool_use_id: null }),
    ])

    const messages = manager.getAgentSessionSDKMessages('session-with-bad-line')

    expect(messages.map((message) => message.type)).toEqual(['user', 'assistant'])
  })

  test('Given 会话 JSONL 存在损坏行 When 严格解析后改写消息 Then 抛错避免重写不完整历史', () => {
    writeAgentSessionJsonl('session-strict-bad-line', [
      JSON.stringify({ type: 'assistant', uuid: 'assistant-1', message: { content: [{ type: 'text', text: '完成' }] } }),
      '{ 这不是合法 JSON',
    ])

    expect(() => manager.removeSDKErrorMessage('session-strict-bad-line', 'assistant-1'))
      .toThrow('JSONL 第 2 行解析失败')
  })
})

describe('Agent 会话 SDKMessage 读取缓存与版本', () => {
  function sessionFilePath(id: string): string {
    return join(tempHome, '.proma', 'agent-sessions', `${id}.jsonl`)
  }

  test('Given 会话 JSONL 已读取 When 再次同步读取 Then 命中解析缓存并返回同一数组', () => {
    const id = 'sdk-messages-cache-hit'
    writeAgentSessionJsonl(id, [JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '你好' }] } })])

    const first = manager.getAgentSessionSDKMessages(id)
    const second = manager.getAgentSessionSDKMessages(id)

    expect(first).toHaveLength(1)
    expect(second).toBe(first)
  })

  test('Given 会话 JSONL 被外部等长改写 When 再次同步读取 Then 通过 mtimeMs 感知失效并返回新内容', () => {
    const id = 'sdk-messages-external-rewrite'
    const row = (text: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
    writeAgentSessionJsonl(id, [row('旧内容')])
    const before = manager.getAgentSessionSDKMessages(id)
    expect(before).toHaveLength(1)

    // 等长改写：size 不变，只有 mtimeMs 变化，校验必须同时依赖两者。
    writeAgentSessionJsonl(id, [row('新内容')])
    const future = new Date(Date.now() + 5_000)
    utimesSync(sessionFilePath(id), future, future)

    const after = manager.getAgentSessionSDKMessages(id)
    expect(after).not.toBe(before)
    expect((after[0] as { message: { content: Array<{ text: string }> } }).message.content[0]!.text).toBe('新内容')
  })

  test('Given 缓存已命中的会话 When appendSDKMessages 追加 Then 下一次读取包含新消息', () => {
    const id = 'sdk-messages-cache-append'
    writeAgentSessionsIndex([{ id, title: '缓存追加会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 }])
    writeAgentSessionJsonl(id, [JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '第一轮' }] } })])
    expect(manager.getAgentSessionSDKMessages(id)).toHaveLength(1)

    manager.appendSDKMessages(id, [{
      type: 'assistant',
      uuid: 'assistant-appended',
      message: { content: [{ type: 'text', text: '第二轮' }] },
    } as never])

    const messages = manager.getAgentSessionSDKMessages(id)
    expect(messages.map((message) => message.type)).toEqual(['user', 'assistant'])
  })

  test('Given 文件不存在 When 版本化读取 Then 返回 missing revision 且相同 knownRevision 时跳过传输', async () => {
    const id = 'sdk-messages-version-missing'

    const first = await manager.getAgentSessionSDKMessagesVersioned(id)
    expect(first).toEqual({ revision: 'missing', notModified: false, messages: [] })

    const second = await manager.getAgentSessionSDKMessagesVersioned(id, 'missing')
    expect(second).toEqual({ revision: 'missing', notModified: true })
    expect(second.messages).toBeUndefined()
  })

  test('Given 会话文件存在 When 携带相同 revision 版本化读取 Then 返回 notModified 且不携带消息数组', async () => {
    const id = 'sdk-messages-version-not-modified'
    writeAgentSessionJsonl(id, [JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '缓存内容' }] } })])

    const first = await manager.getAgentSessionSDKMessagesVersioned(id)
    expect(first.notModified).toBe(false)
    expect(first.messages?.length).toBe(1)

    const second = await manager.getAgentSessionSDKMessagesVersioned(id, first.revision)
    expect(second).toEqual({ revision: first.revision, notModified: true })
    expect(second.messages).toBeUndefined()
  })

  test('Given 会话文件已异步读取 When 再次携带不同 revision 读取 Then 复用解析缓存', async () => {
    const id = 'sdk-messages-version-async-cache'
    writeAgentSessionJsonl(id, [JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '缓存复用' }] } })])

    const first = await manager.getAgentSessionSDKMessagesVersioned(id)
    const second = await manager.getAgentSessionSDKMessagesVersioned(id, 'stale-revision')

    expect(second.notModified).toBe(false)
    expect(second.revision).toBe(first.revision)
    expect(second.messages).toBe(first.messages)
  })

  test('Given 会话文件在版本化读取后被外部改写 When 携带旧 revision 读取 Then 返回新消息与新 revision', async () => {
    const id = 'sdk-messages-version-changed'
    writeAgentSessionJsonl(id, [JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '旧' }] } })])
    const first = await manager.getAgentSessionSDKMessagesVersioned(id)
    expect(first.messages).toHaveLength(1)

    writeAgentSessionJsonl(id, [
      JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '旧' }] } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '新' }] } }),
    ])

    const second = await manager.getAgentSessionSDKMessagesVersioned(id, first.revision)
    expect(second.notModified).toBe(false)
    expect(second.revision).not.toBe(first.revision)
    expect(second.messages?.map((message) => message.type)).toEqual(['user', 'assistant'])
    expect((await manager.getAgentSessionSDKMessagesAsync(id)).map((message) => message.type)).toEqual(['user', 'assistant'])
  })
})

describe('Agent 会话 SDKMessage JSONL 增量解析', () => {
  function sessionFilePath(id: string): string {
    return join(tempHome, '.proma', 'agent-sessions', `${id}.jsonl`)
  }

  function writeIndexedMessagesSession(id: string): void {
    writeAgentSessionsIndex([{ id, title: `增量解析 ${id}`, workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 }])
  }

  function textRow(type: 'user' | 'assistant', text: string, extra: Record<string, unknown> = {}): string {
    return JSON.stringify({ type, message: { content: [{ type: 'text', text }] }, ...extra })
  }

  test('Given 已缓存会话 When appendSDKMessages 追加 Then 复用前缀对象并追加新消息', () => {
    const id = 'sdk-messages-incremental-append'
    writeIndexedMessagesSession(id)
    writeAgentSessionJsonl(id, [textRow('user', '第一轮')])

    const before = manager.getAgentSessionSDKMessages(id)
    expect(before).toHaveLength(1)

    manager.appendSDKMessages(id, [{
      type: 'assistant',
      uuid: 'assistant-incremental',
      message: { content: [{ type: 'text', text: '第二轮' }] },
    } as never])

    const after = manager.getAgentSessionSDKMessages(id)
    expect(after).not.toBe(before)
    expect(after).toHaveLength(2)
    // 前缀对象引用复用，证明没有重解析已有前缀。
    expect(after[0]).toBe(before[0])
    expect(after[1]?.type).toBe('assistant')
    expect(manager.extractSdkMessageText(after[1]!)).toBe('第二轮')
    expect(before).toHaveLength(1)
  })

  test('Given 缓存命中且连续追加多批 When 一次读取 Then 合并全部新增消息', () => {
    const id = 'sdk-messages-incremental-multi-append'
    writeIndexedMessagesSession(id)
    writeAgentSessionJsonl(id, [textRow('user', '起点')])
    const before = manager.getAgentSessionSDKMessages(id)

    manager.appendSDKMessages(id, [{
      type: 'assistant',
      uuid: 'multi-1',
      message: { content: [{ type: 'text', text: '一' }] },
    } as never])
    manager.appendSDKMessages(id, [{
      type: 'user',
      uuid: 'multi-2',
      message: { content: [{ type: 'text', text: '二' }] },
    } as never])

    const after = manager.getAgentSessionSDKMessages(id)
    expect(after.map((message) => message.type)).toEqual(['user', 'assistant', 'user'])
    expect(after[0]).toBe(before[0])
    expect(after.slice(1).map((message) => manager.extractSdkMessageText(message))).toEqual(['一', '二'])
  })

  test('Given 已发送旧 revision When 追加后携带旧 revision 异步读取 Then 返回完整新数组与新 revision', async () => {
    const id = 'sdk-messages-incremental-versioned'
    writeIndexedMessagesSession(id)
    writeAgentSessionJsonl(id, [textRow('user', '版本化起点')])

    const first = await manager.getAgentSessionSDKMessagesVersioned(id)
    expect(first.notModified).toBe(false)
    expect(first.messages).toHaveLength(1)

    manager.appendSDKMessages(id, [{
      type: 'assistant',
      uuid: 'versioned-append',
      message: { content: [{ type: 'text', text: '版本化追加' }] },
    } as never])

    const second = await manager.getAgentSessionSDKMessagesVersioned(id, first.revision)
    expect(second.notModified).toBe(false)
    expect(second.revision).not.toBe(first.revision)
    expect(second.messages).toHaveLength(2)
    expect(second.messages?.[0]).toBe(first.messages?.[0])
    expect(second.messages?.map((message) => message.type)).toEqual(['user', 'assistant'])
  })

  test('Given 前缀含中文与 emoji When 追加多字节文本 Then 解析结果无乱码', () => {
    const id = 'sdk-messages-incremental-utf8'
    writeIndexedMessagesSession(id)
    writeAgentSessionJsonl(id, [textRow('user', '你好🙂前缀')])
    const before = manager.getAgentSessionSDKMessages(id)

    manager.appendSDKMessages(id, [{
      type: 'assistant',
      uuid: 'utf8-append',
      message: { content: [{ type: 'text', text: '追加中文🚀内容' }] },
    } as never])

    const after = manager.getAgentSessionSDKMessages(id)
    expect(after[0]).toBe(before[0])
    expect(manager.extractSdkMessageText(after[0]!)).toBe('你好🙂前缀')
    expect(manager.extractSdkMessageText(after[1]!)).toBe('追加中文🚀内容')
  })

  test('Given 文件被外部改写为更长内容且前缀不同 When 读取 Then 回退全量解析', () => {
    const id = 'sdk-messages-incremental-prefix-rewrite'
    writeAgentSessionJsonl(id, [textRow('user', '原始前缀')])
    const before = manager.getAgentSessionSDKMessages(id)

    writeAgentSessionJsonl(id, [
      textRow('assistant', '外部改写后的更长前缀内容'.repeat(4)),
      textRow('user', '新增行'),
    ])
    const after = manager.getAgentSessionSDKMessages(id)

    expect(after[0]).not.toBe(before[0])
    expect(after.map((message) => message.type)).toEqual(['assistant', 'user'])
    expect(manager.extractSdkMessageText(after[0]!)).toBe('外部改写后的更长前缀内容'.repeat(4))
  })

  test('Given 文件被截断变短 When 读取 Then 回退全量解析并得到截断后消息', () => {
    const id = 'sdk-messages-incremental-truncated'
    writeAgentSessionJsonl(id, [textRow('user', '一'), textRow('assistant', '二')])
    const before = manager.getAgentSessionSDKMessages(id)
    expect(before).toHaveLength(2)

    writeAgentSessionJsonl(id, [textRow('user', '一')])
    const after = manager.getAgentSessionSDKMessages(id)

    expect(after).toHaveLength(1)
    expect(after[0]).not.toBe(before[0])
    expect(after.map((message) => message.type)).toEqual(['user'])
  })

  test('Given 文件末行不完整 When 读取 Then 回退全量解析且补齐换行后不重复旧消息', () => {
    const id = 'sdk-messages-incremental-partial-tail'
    const filePath = sessionFilePath(id)
    mkdirSync(join(tempHome, '.proma', 'agent-sessions'), { recursive: true })
    writeFileSync(filePath, textRow('user', '完整行') + '\n{"type":"assistant"', 'utf-8')

    const first = manager.getAgentSessionSDKMessages(id)
    expect(first).toHaveLength(1)

    writeFileSync(filePath, textRow('user', '完整行') + '\n' + textRow('assistant', '补齐行') + '\n', 'utf-8')
    const second = manager.getAgentSessionSDKMessages(id)

    expect(second).toHaveLength(2)
    expect(second[0]).not.toBe(first[0])
    expect(second.map((message) => message.type)).toEqual(['user', 'assistant'])
    expect(manager.extractSdkMessageText(second[1]!)).toBe('补齐行')
  })

  test('Given 追加尾部是旧 AgentMessage 格式 When 增量解析 Then 归一为 SDKMessage 且复用前缀', () => {
    const id = 'sdk-messages-incremental-legacy-tail'
    writeAgentSessionJsonl(id, [textRow('user', '新格式前缀')])
    const before = manager.getAgentSessionSDKMessages(id)

    appendFileSync(
      sessionFilePath(id),
      JSON.stringify({ role: 'user', content: '旧格式追加', createdAt: 123 }) + '\n',
      'utf-8',
    )
    const after = manager.getAgentSessionSDKMessages(id)

    expect(after).toHaveLength(2)
    expect(after[0]).toBe(before[0])
    expect(after[1]?.type).toBe('user')
    expect((after[1] as { _legacy?: boolean })._legacy).toBe(true)
    expect(manager.extractSdkMessageText(after[1]!)).toBe('旧格式追加')
  })

  test('Given 缓存已命中 When removeSDKErrorMessage 改写文件 Then 硬失效后重新全量解析', () => {
    const id = 'sdk-messages-incremental-hard-invalidate'
    writeAgentSessionJsonl(id, [
      textRow('user', '保留消息'),
      JSON.stringify({ type: 'assistant', uuid: 'error-to-remove', error: { message: '失败' }, message: { content: [{ type: 'text', text: '错误' }] } }),
    ])
    const before = manager.getAgentSessionSDKMessages(id)
    expect(before).toHaveLength(2)

    expect(manager.removeSDKErrorMessage(id, 'error-to-remove')).toBe(true)
    const after = manager.getAgentSessionSDKMessages(id)

    expect(after).toHaveLength(1)
    expect(after[0]).not.toBe(before[0])
    expect(manager.extractSdkMessageText(after[0]!)).toBe('保留消息')
  })
})

describe('Agent 会话 SDKMessage 增量协议（delta）', () => {
  function sessionFilePath(id: string): string {
    return join(tempHome, '.proma', 'agent-sessions', `${id}.jsonl`)
  }

  function textRow(type: 'user' | 'assistant', text: string, extra: Record<string, unknown> = {}): string {
    return JSON.stringify({ type, message: { content: [{ type: 'text', text }] }, ...extra })
  }

  function writeIndexedSession(id: string): void {
    // agentRuntime: 'pi' 让索引迁移按新 Pi-only 会话处理，避免被标为只读的旧 Claude transcript。
    writeAgentSessionsIndex([{
      id,
      title: `增量协议 ${id}`,
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
      agentRuntime: 'pi',
    }])
  }

  function appendAssistant(id: string, uuid: string, text: string): void {
    manager.appendSDKMessages(id, [{
      type: 'assistant',
      uuid,
      message: { content: [{ type: 'text', text }] },
    } as never])
  }

  function revisionOf(path: string): string {
    const stats = statSync(path)
    return `${stats.mtimeMs}:${stats.size}`
  }

  /** 建立一次基线读取（R0 + count 1，1 条 user 消息）。 */
  async function establishBaseline(id: string): Promise<{ revision: string; count: number }> {
    writeIndexedSession(id)
    writeAgentSessionJsonl(id, [textRow('user', `基线 ${id}`)])
    const first = await manager.getAgentSessionSDKMessagesVersioned(id)
    expect(first.notModified).toBe(false)
    expect(first.messages).toHaveLength(1)
    return { revision: first.revision, count: first.messages!.length }
  }

  test('Given 首次读取启用 acceptDelta When 无基线 Then 返回完整快照且响应不携带 delta 键', async () => {
    const id = 'sdk-delta-first-snapshot'
    writeIndexedSession(id)
    writeAgentSessionJsonl(id, [textRow('user', '甲')])

    const first = await manager.getAgentSessionSDKMessagesVersioned(id, undefined, { acceptDelta: true })

    expect(first.notModified).toBe(false)
    expect(first.messages).toHaveLength(1)
    expect('delta' in first).toBe(false)

    const second = await manager.getAgentSessionSDKMessagesVersioned(id, first.revision, {
      acceptDelta: true,
      knownMessageCount: 1,
    })
    expect(second).toEqual({ revision: first.revision, notModified: true })
    expect('delta' in second).toBe(false)
    expect(second.messages).toBeUndefined()
  })

  test('Given 已发送旧 revision 与条数 When 追加后启用 acceptDelta 读取 Then 只返回新增尾部与 delta', async () => {
    const id = 'sdk-delta-append'
    const base = await establishBaseline(id)
    appendAssistant(id, 'delta-assistant-1', '第一轮回复')

    const result = await manager.getAgentSessionSDKMessagesVersioned(id, base.revision, {
      acceptDelta: true,
      knownMessageCount: base.count,
    })

    expect(result.notModified).toBe(false)
    expect(result.revision).not.toBe(base.revision)
    expect(result.delta).toEqual({
      baseRevision: base.revision,
      baseMessageCount: 1,
      totalMessageCount: 2,
    })
    expect(result.messages).toHaveLength(1)
    expect(manager.extractSdkMessageText(result.messages![0]!)).toBe('第一轮回复')
  })

  test('Given 两次追加之间未刷新 When 一次 delta 请求 Then 返回全部新增消息', async () => {
    const id = 'sdk-delta-multi-append'
    const base = await establishBaseline(id)
    appendAssistant(id, 'delta-multi-1', '二')
    manager.appendSDKMessages(id, [{
      type: 'user',
      uuid: 'delta-multi-2',
      message: { content: [{ type: 'text', text: '三' }] },
    } as never])

    const result = await manager.getAgentSessionSDKMessagesVersioned(id, base.revision, {
      acceptDelta: true,
      knownMessageCount: base.count,
    })

    expect(result.delta).toEqual({
      baseRevision: base.revision,
      baseMessageCount: 1,
      totalMessageCount: 3,
    })
    expect(result.messages?.map((message) => manager.extractSdkMessageText(message))).toEqual(['二', '三'])
  })

  test('Given 中间有其他版本化读取推进到 R1 When 携带 R0 请求 Then 仍返回 R0 之后的合并尾部', async () => {
    const id = 'sdk-delta-multi-generation'
    const base = await establishBaseline(id)
    appendAssistant(id, 'delta-gen-2', '二')
    // 中间一次普通（不带 acceptDelta）版本化读取把缓存推进到 R1。
    const middle = await manager.getAgentSessionSDKMessagesVersioned(id, base.revision)
    expect(middle.delta).toBeUndefined()
    expect(middle.messages).toHaveLength(2)
    appendAssistant(id, 'delta-gen-3', '三')

    const result = await manager.getAgentSessionSDKMessagesVersioned(id, base.revision, {
      acceptDelta: true,
      knownMessageCount: base.count,
    })

    expect(result.delta).toEqual({
      baseRevision: base.revision,
      baseMessageCount: 1,
      totalMessageCount: 3,
    })
    expect(result.messages?.map((message) => manager.extractSdkMessageText(message))).toEqual(['二', '三'])
  })

  test('Given knownMessageCount 不一致或未开启 acceptDelta When 追加后读取 Then 回退完整快照且无 delta', async () => {
    const id = 'sdk-delta-count-mismatch'
    const base = await establishBaseline(id)
    appendAssistant(id, 'delta-mismatch-1', '回复')

    const mismatched = await manager.getAgentSessionSDKMessagesVersioned(id, base.revision, {
      acceptDelta: true,
      knownMessageCount: 99,
    })
    expect(mismatched.delta).toBeUndefined()
    expect('delta' in mismatched).toBe(false)
    expect(mismatched.messages).toHaveLength(2)

    const notRequested = await manager.getAgentSessionSDKMessagesVersioned(id, base.revision, {
      knownMessageCount: base.count,
    })
    expect(notRequested.delta).toBeUndefined()
    expect('delta' in notRequested).toBe(false)
    expect(notRequested.messages).toHaveLength(2)
  })

  test('Given 基线 revision 未知或为 missing When 文件已存在且启用 acceptDelta Then 回退完整快照', async () => {
    const id = 'sdk-delta-unknown-baseline'
    writeIndexedSession(id)
    const missingFirst = await manager.getAgentSessionSDKMessagesVersioned(id, undefined, { acceptDelta: true })
    expect(missingFirst).toEqual({ revision: 'missing', notModified: false, messages: [] })

    writeAgentSessionJsonl(id, [textRow('user', '出现后的首条')])
    // 文件之前不存在（knownRevision=missing）→ 不能增量，返回完整快照。
    const appeared = await manager.getAgentSessionSDKMessagesVersioned(id, 'missing', {
      acceptDelta: true,
      knownMessageCount: 0,
    })
    expect(appeared.delta).toBeUndefined()
    expect('delta' in appeared).toBe(false)
    expect(appeared.messages).toHaveLength(1)

    // 未知/过期 revision → 完整快照（此时缓存精确命中当前文件）。
    const unknown = await manager.getAgentSessionSDKMessagesVersioned(id, 'stale-revision', {
      acceptDelta: true,
      knownMessageCount: 1,
    })
    expect(unknown.delta).toBeUndefined()
    expect(unknown.messages).toHaveLength(1)
  })

  test('Given 文件被外部改写 When 携带旧基线启用 acceptDelta 读取 Then 回退完整快照', async () => {
    const id = 'sdk-delta-external-rewrite'
    const base = await establishBaseline(id)
    writeAgentSessionJsonl(id, [textRow('assistant', '外部改写后的长度更长内容'), textRow('user', '新')])

    const result = await manager.getAgentSessionSDKMessagesVersioned(id, base.revision, {
      acceptDelta: true,
      knownMessageCount: base.count,
    })

    expect(result.delta).toBeUndefined()
    expect('delta' in result).toBe(false)
    expect(result.messages?.map((message) => message.type)).toEqual(['assistant', 'user'])
  })

  test('Given 文件被等长改写（mtime 变化） When 携带旧基线启用 acceptDelta 读取 Then 回退完整快照', async () => {
    const id = 'sdk-delta-same-size-rewrite'
    const base = await establishBaseline(id)
    writeAgentSessionJsonl(id, [textRow('assistant', 'same-length-A')])
    const original = statSync(sessionFilePath(id)).size
    writeAgentSessionJsonl(id, [textRow('assistant', 'same-length-B')])
    expect(statSync(sessionFilePath(id)).size).toBe(original)
    const future = new Date(Date.now() + 5_000)
    utimesSync(sessionFilePath(id), future, future)

    const result = await manager.getAgentSessionSDKMessagesVersioned(id, base.revision, {
      acceptDelta: true,
      knownMessageCount: base.count,
    })

    expect(result.delta).toBeUndefined()
    expect(result.messages).toHaveLength(1)
    expect(manager.extractSdkMessageText(result.messages![0]!)).toBe('same-length-B')
  })

  test('Given 文件被截断 When 携带旧基线启用 acceptDelta 读取 Then 回退完整快照', async () => {
    const id = 'sdk-delta-truncated'
    const base = await establishBaseline(id)
    appendAssistant(id, 'delta-truncate-1', '二')
    await manager.getAgentSessionSDKMessagesVersioned(id, base.revision, {
      acceptDelta: true,
      knownMessageCount: base.count,
    })
    writeAgentSessionJsonl(id, [textRow('user', '只留一条')])

    const result = await manager.getAgentSessionSDKMessagesVersioned(id, base.revision, {
      acceptDelta: true,
      knownMessageCount: base.count,
    })

    expect(result.delta).toBeUndefined()
    expect(result.messages?.map((message) => manager.extractSdkMessageText(message))).toEqual(['只留一条'])
  })

  test('Given 文件末行为不完整半行 When 携带旧基线启用 acceptDelta 读取 Then 回退完整快照', async () => {
    const id = 'sdk-delta-partial-tail'
    const base = await establishBaseline(id)
    writeFileSync(sessionFilePath(id), textRow('user', '完整行') + '\n{"type":"assistant"', 'utf-8')

    const result = await manager.getAgentSessionSDKMessagesVersioned(id, base.revision, {
      acceptDelta: true,
      knownMessageCount: base.count,
    })

    expect(result.delta).toBeUndefined()
    expect(result.messages).toHaveLength(1)
  })

  test('Given 文件末尾无换行 When 携带旧基线启用 acceptDelta 读取 Then 回退完整快照', async () => {
    const id = 'sdk-delta-no-newline'
    const base = await establishBaseline(id)
    writeFileSync(sessionFilePath(id), textRow('user', '无换行'), 'utf-8')

    const result = await manager.getAgentSessionSDKMessagesVersioned(id, base.revision, {
      acceptDelta: true,
      knownMessageCount: base.count,
    })

    expect(result.delta).toBeUndefined()
    expect(result.messages).toHaveLength(1)
    expect(manager.extractSdkMessageText(result.messages![0]!)).toBe('无换行')
  })

  test('Given 缓存命中后 removeSDKErrorMessage 重写文件 When 携带旧基线启用 acceptDelta 读取 Then 回退完整快照', async () => {
    const id = 'sdk-delta-remove-error'
    writeIndexedSession(id)
    writeAgentSessionJsonl(id, [
      textRow('user', '保留'),
      JSON.stringify({ type: 'assistant', uuid: 'delta-error-1', error: { message: '失败' }, message: { content: [{ type: 'text', text: '错误' }] } }),
    ])
    const base = await manager.getAgentSessionSDKMessagesVersioned(id)
    expect(base.messages).toHaveLength(2)

    expect(manager.removeSDKErrorMessage(id, 'delta-error-1')).toBe(true)
    const result = await manager.getAgentSessionSDKMessagesVersioned(id, base.revision, {
      acceptDelta: true,
      knownMessageCount: 2,
    })

    expect(result.delta).toBeUndefined()
    expect(result.messages?.map((message) => manager.extractSdkMessageText(message))).toEqual(['保留'])
  })

  test('Given 缓存命中后 rewind 清空会话 When 携带旧基线启用 acceptDelta 读取 Then 回退完整快照', async () => {
    const id = 'sdk-delta-rewind-clear'
    const base = await establishBaseline(id)

    const retained = await manager.rewindPiAgentSession(id)
    expect(retained).toBe(0)

    const result = await manager.getAgentSessionSDKMessagesVersioned(id, base.revision, {
      acceptDelta: true,
      knownMessageCount: base.count,
    })

    expect(result.delta).toBeUndefined()
    expect(result.notModified).toBe(false)
    expect(result.messages).toEqual([])
  })

  test('Given 缓存命中后删除会话 When 携带旧基线启用 acceptDelta 读取 Then 返回 missing 快照', async () => {
    const id = 'sdk-delta-deleted-session'
    const base = await establishBaseline(id)

    manager.deleteAgentSession(id)
    const result = await manager.getAgentSessionSDKMessagesVersioned(id, base.revision, {
      acceptDelta: true,
      knownMessageCount: base.count,
    })

    expect(result).toEqual({ revision: 'missing', notModified: false, messages: [] })
    expect('delta' in result).toBe(false)
  })

  test('Given 缓存条目被 LRU 淘汰 When 携带旧基线启用 acceptDelta 读取 Then 无历史可用而回退完整快照', async () => {
    const ids = Array.from({ length: 17 }, (_, index) => `sdk-delta-evict-${index}`)
    writeAgentSessionsIndex(ids.map((id, index) => ({
      id, title: `淘汰 ${id}`, workspaceId: 'workspace-a', createdAt: index + 1, updatedAt: index + 1,
    })))
    for (const id of ids) writeAgentSessionJsonl(id, [textRow('user', `起点 ${id}`)])

    const baseline = await manager.getAgentSessionSDKMessagesVersioned(ids[0]!)
    expect(baseline.messages).toHaveLength(1)
    // 再读 16 个不同会话，把 ids[0] 的缓存条目挤出（缓存上限 16 条）。
    for (let index = 1; index < ids.length; index += 1) {
      await manager.getAgentSessionSDKMessagesVersioned(ids[index]!)
    }
    appendAssistant(ids[0]!, 'delta-evict-append', '追加')

    const result = await manager.getAgentSessionSDKMessagesVersioned(ids[0]!, baseline.revision, {
      acceptDelta: true,
      knownMessageCount: 1,
    })

    expect(result.delta).toBeUndefined()
    expect(result.messages).toHaveLength(2)
  })

  test('Given 同步读取已建立缓存世代 When 追加后异步 delta 请求 Then 复用同步读取的基线', async () => {
    const id = 'sdk-delta-after-sync-read'
    writeIndexedSession(id)
    writeAgentSessionJsonl(id, [textRow('user', '同步基线')])

    const syncMessages = manager.getAgentSessionSDKMessages(id)
    expect(syncMessages).toHaveLength(1)
    const baseRevision = revisionOf(sessionFilePath(id))
    appendAssistant(id, 'delta-sync-append', '同步之后追加')

    const result = await manager.getAgentSessionSDKMessagesVersioned(id, baseRevision, {
      acceptDelta: true,
      knownMessageCount: syncMessages.length,
    })

    expect(result.delta).toEqual({
      baseRevision,
      baseMessageCount: 1,
      totalMessageCount: 2,
    })
    expect(result.messages).toHaveLength(1)
    expect(manager.extractSdkMessageText(result.messages![0]!)).toBe('同步之后追加')
  })

  test('Given 追加后并发两次同基线 delta 请求 When 都启用 acceptDelta Then 两次结果一致且不重解析全量', async () => {
    const id = 'sdk-delta-concurrent-same-baseline'
    const base = await establishBaseline(id)
    appendAssistant(id, 'delta-concurrent-1', '并发追加')

    const [first, second] = await Promise.all([
      manager.getAgentSessionSDKMessagesVersioned(id, base.revision, { acceptDelta: true, knownMessageCount: base.count }),
      manager.getAgentSessionSDKMessagesVersioned(id, base.revision, { acceptDelta: true, knownMessageCount: base.count }),
    ])

    for (const result of [first, second]) {
      expect(result.revision).toBe(first.revision)
      expect(result.delta).toEqual({
        baseRevision: base.revision,
        baseMessageCount: 1,
        totalMessageCount: 2,
      })
      expect(result.messages?.map((message) => manager.extractSdkMessageText(message))).toEqual(['并发追加'])
    }
  })

  test('Given 追加后并发 delta 请求与完整快照请求 When 同时到达 Then 两者内容一致且快照无 delta', async () => {
    const id = 'sdk-delta-concurrent-mixed'
    const base = await establishBaseline(id)
    appendAssistant(id, 'delta-mixed-1', '混合追加')

    const [deltaResult, snapshot] = await Promise.all([
      manager.getAgentSessionSDKMessagesVersioned(id, base.revision, { acceptDelta: true, knownMessageCount: base.count }),
      manager.getAgentSessionSDKMessagesVersioned(id),
    ])

    expect(snapshot.delta).toBeUndefined()
    expect(snapshot.messages).toHaveLength(2)
    expect(deltaResult.delta).toEqual({
      baseRevision: base.revision,
      baseMessageCount: 1,
      totalMessageCount: 2,
    })
    expect(deltaResult.messages?.map((message) => manager.extractSdkMessageText(message))).toEqual(['混合追加'])
    // 增量尾部 + 基线前缀与完整快照内容一致。
    expect(deltaResult.messages?.[0]).toBe(snapshot.messages?.[1])
  })
})

describe('Agent 会话 runtime 元数据', () => {
  test('Given 已保存 OpenAI medium 默认值 When 新建会话 Then 始终创建并持久化 Pi 会话', () => {
    const settingsPath = join(tempHome, '.proma', 'settings.json')
    mkdirSync(join(tempHome, '.proma'), { recursive: true })
    writeFileSync(settingsPath, JSON.stringify({
      agentThinking: { type: 'adaptive' },
      agentEffort: 'max',
      defaultOpenAIThinkingLevel: 'medium',
    }), 'utf-8')

    try {
      const session = manager.createAgentSession('默认内核会话')

      expect(session.reasoningLevel).toBe('medium')
      expect(manager.getAgentSessionMeta(session.id)?.reasoningLevel).toBe('medium')
    } finally {
      rmSync(settingsPath, { force: true })
    }
  })

  test('Given 历史 Claude 会话 When 读取并尝试分叉或回退 Then 迁移为只读 transcript 并拒绝续接', async () => {
    writeAgentSessionsIndex([{
      id: 'legacy-claude-session',
      title: '历史 Claude 会话',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
      agentRuntime: 'claude',
      sdkSessionId: 'claude-artifact',
      piSessionFile: '/tmp/not-a-pi-session.jsonl',
      piEntryBindings: { 'assistant-1': 'entry-1' },
      forkSourceSdkSessionId: 'claude-source',
      resumeAtMessageUuid: 'assistant-1',
    }, {
      id: 'legacy-implicit-session',
      title: '缺少 runtime 的历史会话',
      workspaceId: 'workspace-a',
      createdAt: 2,
      updatedAt: 2,
    }])

    const migrated = manager.getAgentSessionMeta('legacy-claude-session')
    const implicitlyMigrated = manager.getAgentSessionMeta('legacy-implicit-session')

    expect(migrated).toMatchObject({
      legacyTranscript: { sourceRuntime: 'claude', continuationRequired: true },
    })
    expect(migrated?.sdkSessionId).toBeUndefined()
    expect(migrated?.piSessionFile).toBeUndefined()
    expect(migrated?.piEntryBindings).toBeUndefined()
    expect(implicitlyMigrated?.legacyTranscript).toEqual({ sourceRuntime: 'claude', continuationRequired: true })
    await expect(manager.forkAgentSession({ sessionId: 'legacy-claude-session', upToMessageUuid: 'assistant-1' }))
      .rejects.toThrow('历史 Claude transcript 为只读')
    await expect(manager.rewindPiAgentSession('legacy-claude-session', 'assistant-1'))
      .rejects.toThrow('历史 Claude transcript 为只读')
  })

  test('Given Pi session moved to another workspace When metadata is persisted Then clears the cwd-bound artifact and bindings', () => {
    writeAgentWorkspacesIndex([
      { id: 'workspace-a', name: '工作区 A', slug: 'workspace-a', createdAt: 1, updatedAt: 1 },
      { id: 'workspace-b', name: '工作区 B', slug: 'workspace-b', createdAt: 1, updatedAt: 1 },
    ])
    const oldWorktreePath = join(tempHome, 'old-project-worktree')
    mkdirSync(oldWorktreePath, { recursive: true })
    writeAgentSessionsIndex([{
      id: 'pi-session-to-move',
      title: 'Pi 会话',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
      agentRuntime: 'pi',
      agentCwdMode: 'project',
      sdkSessionId: 'pi-session-id',
      piSessionFile: '/tmp/pi-session.jsonl',
      piEntryBindings: { 'assistant-1': 'entry-1' },
      activeWorktree: { path: oldWorktreePath, mainRepoRoot: oldWorktreePath, branch: 'feat', selectedAt: 1 },
      checkoutHistory: [{
        kind: 'worktree',
        path: oldWorktreePath,
        mainRepoRoot: oldWorktreePath,
        branch: 'feat',
        since: 1,
      }],
    }])
    mkdirSync(join(tempHome, '.proma', 'agent-workspaces', 'workspace-a', 'pi-session-to-move'), { recursive: true })

    expect(manager.resolveAgentCwd({ slug: 'workspace-a' }, 'pi-session-to-move')).toBe(oldWorktreePath)
    const moved = manager.moveSessionToWorkspace('pi-session-to-move', 'workspace-b')

    expect(moved.workspaceId).toBe('workspace-b')
    expect(moved.sdkSessionId).toBeUndefined()
    expect(moved.piSessionFile).toBeUndefined()
    expect(moved.piEntryBindings).toBeUndefined()
    expect(moved.activeWorktree).toBeUndefined()
    // 旧 worktree 目录仍在，但迁移后必须从新工作区默认检出重新开始。
    expect(moved.checkoutHistory).toEqual([{
      kind: 'project',
      path: join(tempHome, '.proma', 'agent-workspaces', 'workspace-b', 'workspace-files'),
      since: 0,
    }])
    expect(manager.resolveAgentCwd({ slug: 'workspace-b' }, 'pi-session-to-move'))
      .toBe(join(tempHome, '.proma', 'agent-workspaces', 'workspace-b', 'workspace-files'))
    expect(existsSync(join(tempHome, '.proma', 'agent-workspaces', 'workspace-b', 'pi-session-to-move'))).toBe(true)
  })

  test('Given 活动 worktree 目录仍在 When 清除 worktree Then cwd 回到项目默认检出', () => {
    writeAgentWorkspacesIndex([
      { id: 'workspace-a', name: '工作区 A', slug: 'workspace-a', createdAt: 1, updatedAt: 1 },
    ])
    const oldWorktreePath = join(tempHome, 'clear-project-worktree')
    mkdirSync(oldWorktreePath, { recursive: true })
    writeAgentSessionsIndex([{
      id: 'session-clear-worktree',
      title: '清除 worktree 会话',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
      agentRuntime: 'pi',
      agentCwdMode: 'project',
      activeWorktree: { path: oldWorktreePath, mainRepoRoot: oldWorktreePath, branch: 'feat', selectedAt: 1 },
      checkoutHistory: [{
        kind: 'worktree',
        path: oldWorktreePath,
        mainRepoRoot: oldWorktreePath,
        branch: 'feat',
        since: 1,
      }],
    }])

    const session = manager.getAgentSessionMeta('session-clear-worktree')!
    expect(manager.resolveAgentCwd({ slug: 'workspace-a' }, session.id)).toBe(oldWorktreePath)

    const updates = manager.buildWorktreeClearUpdates(session)
    manager.updateAgentSessionMeta(session.id, updates)

    const projectPath = join(tempHome, '.proma', 'agent-workspaces', 'workspace-a', 'workspace-files')
    expect(manager.getAgentSessionMeta(session.id)?.activeWorktree).toBeUndefined()
    expect(manager.resolveAgentCwd({ slug: 'workspace-a' }, session.id)).toBe(projectPath)
  })

  test('Given 新安装用户保存关闭思考 When 连续新建会话 Then 不被旧版迁移改回 high', () => {
    const settingsPath = join(tempHome, '.proma', 'settings.json')
    const indexPath = join(tempHome, '.proma', 'agent-sessions.json')
    const indexBackupPath = `${indexPath}.bak`
    mkdirSync(join(tempHome, '.proma'), { recursive: true })
    rmSync(indexPath, { force: true })
    rmSync(indexBackupPath, { force: true })
    writeFileSync(settingsPath, JSON.stringify({
      agentThinking: { type: 'adaptive' },
      agentEffort: 'medium',
      defaultOpenAIThinkingLevel: 'off',
    }), 'utf-8')

    try {
      const firstSession = manager.createAgentSession('关闭思考会话一')
      const secondSession = manager.createAgentSession('关闭思考会话二')

      expect(manager.getAgentSessionMeta(firstSession.id)?.reasoningLevel).toBe('off')
      expect(manager.getAgentSessionMeta(secondSession.id)?.reasoningLevel).toBe('off')
    } finally {
      manager.flushAgentSessionIndexSync()
      rmSync(settingsPath, { force: true })
      rmSync(indexPath, { force: true })
      rmSync(indexBackupPath, { force: true })
    }
  })

  test('Given session settings When updating Then persists reasoning depth per session', () => {
    const session = manager.createAgentSession('Codex 会话')

    const updated = manager.updateAgentSessionMeta(session.id, { reasoningLevel: 'xhigh' })

    expect(updated.reasoningLevel).toBe('xhigh')
    expect(manager.getAgentSessionMeta(session.id)).toMatchObject({ reasoningLevel: 'xhigh' })
  })

  test('Given a session When star state is updated Then it persists without changing freshness or archive state', () => {
    const session = manager.createAgentSession('星标会话')
    const archived = manager.updateAgentSessionMeta(session.id, { archived: true })

    const updated = manager.updateAgentSessionMeta(session.id, { starred: true })

    expect(updated).toMatchObject({ starred: true, archived: true })
    expect(updated.updatedAt).toBe(archived.updatedAt)
    expect(manager.getAgentSessionMeta(session.id)).toMatchObject({ starred: true, archived: true })
  })
})

describe('Agent 会话正文搜索', () => {
  test('Given 用户/助手正文和内部块 When 搜索 Then 只返回最多两个不同正文消息命中', async () => {
    writeAgentSessionsIndex([{
      id: 'search-content-session',
      title: '正文搜索测试',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
    }])
    writeAgentSessionJsonl('search-content-session', [
      JSON.stringify({
        type: 'assistant',
        uuid: 'assistant-internal',
        message: {
          content: [
            { type: 'thinking', thinking: '命中词隐藏思考' },
            { type: 'tool_use', name: 'Read', input: { query: '命中词工具参数' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'user-1',
        message: { content: [{ type: 'text', text: '用户正文命中词' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'assistant-1',
        message: { content: [{ type: 'text', text: '助手正文命中词' }] },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'tool-result-user',
        message: { content: [{ type: 'tool_result', content: '命中词工具结果' }] },
      }),
    ])

    const results = await manager.searchAgentSessionMessages('命中词')

    expect(results).toHaveLength(2)
    expect(results.map((result) => result.messageId)).toEqual(['user-1', 'assistant-1'])
    expect(results.every((result) => result.role === 'user' || result.role === 'assistant')).toBe(true)
  })

  test('Given 单会话中有多个不同质量的命中 When 搜索 Then 只保留两条最佳结果并让 user 同分优先', async () => {
    writeAgentSessionsIndex([{
      id: 'ranked-search-session',
      title: '排序搜索测试',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
    }])
    writeAgentSessionJsonl('ranked-search-session', [
      JSON.stringify({ type: 'assistant', uuid: 'fuzzy', message: { content: [{ type: 'text', text: '搜索优方案' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'fragment', message: { content: [{ type: 'text', text: '搜索优化内容' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-exact', message: { content: [{ type: 'text', text: '搜索优化方案' }] } }),
      JSON.stringify({ type: 'user', uuid: 'user-exact', message: { content: [{ type: 'text', text: '搜索优化方案' }] } }),
    ])

    const results = await manager.searchAgentSessionMessages('搜索优化方案')

    expect(results.map((result) => result.messageId)).toEqual(['user-exact', 'assistant-exact'])
    expect(results.map((result) => result.role)).toEqual(['user', 'assistant'])
  })

  test('Given 重复的 Agent SDK snapshot When 搜索 Then 每个 messageId 只返回最佳命中一次', async () => {
    writeAgentSessionsIndex([{
      id: 'deduplicated-search-session',
      title: '去重搜索测试',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
    }])
    writeAgentSessionJsonl('deduplicated-search-session', [
      JSON.stringify({ type: 'assistant', uuid: 'duplicate', message: { content: [{ type: 'text', text: '搜索优方案' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'duplicate', message: { content: [{ type: 'text', text: '搜索优化方案' }] } }),
      JSON.stringify({ type: 'user', uuid: 'user-exact', message: { content: [{ type: 'text', text: '搜索优化方案' }] } }),
    ])

    const results = await manager.searchAgentSessionMessages('搜索优化方案')

    expect(results.map((result) => result.messageId)).toEqual(['user-exact', 'duplicate'])
    expect(results).toHaveLength(2)
  })

  test('Given 超过 100 个命中会话 When 搜索 Then 最多返回 100 个会话且每个最多两个命中', async () => {
    const sessions = createIndexedSessions(101)
    writeAgentSessionsIndex(sessions)
    for (const session of sessions) {
      writeAgentSessionJsonl(session.id, [
        JSON.stringify({ type: 'user', uuid: `${session.id}-1`, message: { content: [{ type: 'text', text: '命中词一' }] } }),
        JSON.stringify({ type: 'assistant', uuid: `${session.id}-2`, message: { content: [{ type: 'text', text: '命中词二' }] } }),
        JSON.stringify({ type: 'user', uuid: `${session.id}-3`, message: { content: [{ type: 'text', text: '命中词三' }] } }),
      ])
    }

    const results = await manager.searchAgentSessionMessages('命中词')
    const sessionIds = new Set(results.map((result) => result.sessionId))

    expect(sessionIds).toHaveLength(100)
    expect(results).toHaveLength(200)
    expect([...sessionIds][0]).toBe('session-100')
    expect(results.filter((result) => result.sessionId === 'session-100')).toHaveLength(2)
  })
})

describe('Agent 会话引用搜索', () => {
  test('Given 工作区有超过 20 个会话 When 请求最近 200 条 Then 按更新时间返回 200 条', async () => {
    writeAgentSessionsIndex(createIndexedSessions(220))

    const results = await manager.searchAgentSessionReferences({
      workspaceId: 'workspace-a',
      limit: 200,
    })

    expect(results).toHaveLength(200)
    expect(results[0]?.sessionId).toBe('session-219')
    expect(results.at(-1)?.sessionId).toBe('session-20')
    expect(results.every((result) => result.matchSource === 'recent')).toBe(true)
  })

  test('Given 请求数量超过性能上限 When 搜索可引用会话 Then 最多返回 200 条', async () => {
    writeAgentSessionsIndex(createIndexedSessions(220))

    const results = await manager.searchAgentSessionReferences({
      workspaceId: 'workspace-a',
      limit: 500,
    })

    expect(results).toHaveLength(200)
  })

  test('Given 未指定工作区 When 搜索可引用会话 Then 返回全部工作区的最近会话并标示来源', async () => {
    writeAgentWorkspacesIndex([
      { id: 'workspace-a', name: '产品研发', slug: 'product-dev', createdAt: 1, updatedAt: 1 },
      { id: 'workspace-b', name: '客户支持', slug: 'customer-support', createdAt: 2, updatedAt: 2 },
      { id: 'workspace-c', name: '当前项目', slug: 'current-project', createdAt: 3, updatedAt: 3 },
    ])
    writeAgentSessionsIndex([
      { id: 'workspace-a-session', title: '同名会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 },
      { id: 'workspace-b-session', title: '同名会话', workspaceId: 'workspace-b', createdAt: 2, updatedAt: 2 },
      { id: 'current-session', title: '当前会话', workspaceId: 'workspace-c', createdAt: 3, updatedAt: 3 },
    ])

    const results = await manager.searchAgentSessionReferences({
      excludeSessionId: 'current-session',
      limit: 200,
    })

    expect(results).toMatchObject([
      { sessionId: 'workspace-b-session', workspaceName: '客户支持', workspaceSlug: 'customer-support' },
      { sessionId: 'workspace-a-session', workspaceName: '产品研发', workspaceSlug: 'product-dev' },
    ])
  })

  test('Given 消息内容命中 When 搜索可引用会话 Then 异步返回匹配片段和工作区来源', async () => {
    writeAgentWorkspacesIndex([
      { id: 'workspace-b', name: '客户支持', slug: 'customer-support', createdAt: 1, updatedAt: 1 },
    ])
    writeAgentSessionsIndex([
      { id: 'message-session', title: '项目讨论', workspaceId: 'workspace-b', createdAt: 1, updatedAt: 1 },
    ])
    writeAgentSessionJsonl('message-session', [
      JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '需要核对跨工作区的会话引用。' }] } }),
    ])

    const results = await manager.searchAgentSessionReferences({ query: '跨工作区' })

    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      sessionId: 'message-session',
      workspaceName: '客户支持',
      workspaceSlug: 'customer-support',
      matchSource: 'message',
      snippet: expect.stringContaining('跨工作区'),
    })
  })

  test('Given 正文扫描预算耗尽 When 较旧会话标题命中 Then 仍返回标题命中结果', async () => {
    const scannedSessions = Array.from({ length: 50 }, (_, index) => ({
      id: `body-scan-${index}`,
      title: `普通会话 ${index}`,
      workspaceId: 'workspace-a',
      createdAt: 100 - index,
      updatedAt: 100 - index,
    }))
    writeAgentSessionsIndex([
      ...scannedSessions,
      { id: 'older-title-match', title: '目标会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 },
    ])
    for (const session of scannedSessions) {
      writeAgentSessionJsonl(session.id, [
        JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '没有匹配内容' }] } }),
      ])
    }

    const results = await manager.searchAgentSessionReferences({ query: '目标' })

    expect(results).toMatchObject([{ sessionId: 'older-title-match', matchSource: 'title' }])
  })

  test('Given 正文命中在单文件扫描上限之后 When 搜索引用 Then 不读取超出输入补全预算的历史', async () => {
    writeAgentSessionsIndex([
      { id: 'oversized-session', title: '大历史', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 },
    ])
    writeAgentSessionJsonl('oversized-session', [
      JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'text', text: `${'x'.repeat(300 * 1024)}隐藏关键词` }] },
      }),
    ])

    const results = await manager.searchAgentSessionReferences({ query: '隐藏关键词' })

    expect(results).toEqual([])
  })
})

describe('Pi entry binding recovery', () => {
  test('Given Pi branch excludes later entries When fork Then keeps only bindings in the fork artifact', async () => {
    const piSessionFile = join(tempHome, '.pi-source-fork.jsonl')
    writeKernelSessionArtifact(piSessionFile, [
      { id: 'user-1', uuid: 'user-1', role: 'user', text: '开始' },
      { id: 'entry-keep', uuid: 'assistant-keep', role: 'assistant', text: '保留' },
      { id: 'entry-stale', uuid: 'assistant-stale', role: 'assistant', text: '丢弃' },
    ])
    writeAgentSessionsIndex([{
      id: 'pi-fork-source', title: 'Pi source', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1,
      agentRuntime: 'pi', sdkSessionId: 'pi-source-session', piSessionFile,
      piEntryBindings: {
        'assistant-keep': 'entry-keep',
        'assistant-stale': 'entry-stale',
        'assistant-missing': 'missing-entry',
      },
    }])
    writeAgentSessionJsonl('pi-fork-source', [
      JSON.stringify({ type: 'user', uuid: 'user-1', message: { content: [{ type: 'text', text: '开始' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-keep', message: { content: [{ type: 'text', text: '保留' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-stale', message: { content: [{ type: 'text', text: '丢弃' }] } }),
    ])

    const forked = await manager.forkAgentSession({ sessionId: 'pi-fork-source', upToMessageUuid: 'assistant-keep' })

    expect(forked.piEntryBindings).toEqual({ 'assistant-keep': 'entry-keep' })
    expect(manager.getAgentSessionMeta(forked.id)?.piEntryBindings).toEqual({ 'assistant-keep': 'entry-keep' })
    expect(forked.piSessionFile && existsSync(forked.piSessionFile)).toBe(true)
  })

  test('Given forkKind=retry When fork Then 标题带 (重新问) 且不写探索元数据', async () => {
    const piSessionFile = join(tempHome, '.pi-source-retry.jsonl')
    writeKernelSessionArtifact(piSessionFile, [
      { id: 'user-1', uuid: 'user-1', role: 'user', text: '开始' },
      { id: 'entry-keep', uuid: 'assistant-keep', role: 'assistant', text: '保留' },
      { id: 'user-2', uuid: 'user-2', role: 'user', text: '原问题' },
    ])
    writeAgentSessionsIndex([{
      id: 'pi-retry-source', title: 'Pi retry', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1,
      agentRuntime: 'pi', sdkSessionId: 'pi-source-session', piSessionFile,
      piEntryBindings: { 'assistant-keep': 'entry-keep' },
    }])
    writeAgentSessionJsonl('pi-retry-source', [
      JSON.stringify({ type: 'user', uuid: 'user-1', message: { content: [{ type: 'text', text: '开始' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-keep', message: { content: [{ type: 'text', text: '保留' }] } }),
      JSON.stringify({ type: 'user', uuid: 'user-2', message: { content: [{ type: 'text', text: '原问题' }] } }),
    ])

    const forked = await manager.forkAgentSession({
      sessionId: 'pi-retry-source',
      upToMessageUuid: 'assistant-keep',
      forkKind: 'retry',
    })

    expect(forked.title).toBe('Pi retry (重新问)')
    expect(forked.explorationParentSessionId).toBeUndefined()
    expect(forked.explorationSourceLabel).toBeUndefined()
  })

  test('Given forkKind=explore When fork Then 标题保持 (fork) 并写入探索元数据', async () => {
    const piSessionFile = join(tempHome, '.pi-source-explore.jsonl')
    writeKernelSessionArtifact(piSessionFile, [
      { id: 'user-1', uuid: 'user-1', role: 'user', text: '开始' },
      { id: 'entry-keep', uuid: 'assistant-keep', role: 'assistant', text: '保留' },
    ])
    writeAgentSessionsIndex([{
      id: 'pi-explore-source', title: 'Pi explore', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1,
      agentRuntime: 'pi', sdkSessionId: 'pi-source-session', piSessionFile,
      piEntryBindings: { 'assistant-keep': 'entry-keep' },
    }])
    writeAgentSessionJsonl('pi-explore-source', [
      JSON.stringify({ type: 'user', uuid: 'user-1', message: { content: [{ type: 'text', text: '开始' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-keep', message: { content: [{ type: 'text', text: '保留' }] } }),
    ])

    const forked = await manager.forkAgentSession({
      sessionId: 'pi-explore-source',
      upToMessageUuid: 'assistant-keep',
      forkKind: 'explore',
      explorationSourceLabel: '这条 Agent 回复',
    })

    expect(forked.title).toBe('Pi explore (fork)')
    expect(forked.explorationParentSessionId).toBe('pi-explore-source')
    expect(forked.explorationSourceLabel).toBe('这条 Agent 回复')
  })

  test('Given 未传 forkKind When fork Then 标题保持 (fork)', async () => {
    const piSessionFile = join(tempHome, '.pi-source-default.jsonl')
    writeKernelSessionArtifact(piSessionFile, [
      { id: 'user-1', uuid: 'user-1', role: 'user', text: '开始' },
      { id: 'entry-keep', uuid: 'assistant-keep', role: 'assistant', text: '保留' },
    ])
    writeAgentSessionsIndex([{
      id: 'pi-default-source', title: 'Pi default', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1,
      agentRuntime: 'pi', sdkSessionId: 'pi-source-session', piSessionFile,
      piEntryBindings: { 'assistant-keep': 'entry-keep' },
    }])
    writeAgentSessionJsonl('pi-default-source', [
      JSON.stringify({ type: 'user', uuid: 'user-1', message: { content: [{ type: 'text', text: '开始' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-keep', message: { content: [{ type: 'text', text: '保留' }] } }),
    ])

    const forked = await manager.forkAgentSession({
      sessionId: 'pi-default-source',
      upToMessageUuid: 'assistant-keep',
    })

    expect(forked.title).toBe('Pi default (fork)')
    expect(forked.explorationParentSessionId).toBeUndefined()
  })

  test('Given 源会话带人设与委派策略 When 以其为模板新建会话 Then 继承会话级设定', () => {
    writeAgentWorkspacesIndex([
      { id: 'workspace-a', name: '工作区 A', slug: 'workspace-a', createdAt: 1, updatedAt: 1 },
    ])
    writeAgentSessionsIndex([{
      id: 'retry-source-session',
      title: '源会话',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
      agentRuntime: 'pi',
      agentCwdMode: 'session',
      sessionWorkbenchLayout: 'legacy-context',
      personaId: 'persona-writer',
      delegationPolicy: { mode: 'inherit' },
    }])

    const created = manager.createAgentSessionLikeSource('retry-source-session')

    // 标题后缀与 forkKind=retry 对齐，让两个入口在侧栏里看得出同一用途。
    expect(created.title).toBe('源会话 (重新问)')
    expect(created.workspaceId).toBe('workspace-a')
    expect(created.agentCwdMode).toBe('session')
    expect(created.sessionWorkbenchLayout).toBe('legacy-context')
    expect(created.personaId).toBe('persona-writer')
    expect(created.delegationPolicy).toEqual({ mode: 'inherit' })

    // 返回值必须与持久化结果一致，否则侧栏与输入框会读到旧值。
    const persisted = manager.getAgentSessionMeta(created.id)
    expect(persisted?.personaId).toBe('persona-writer')
    expect(persisted?.delegationPolicy).toEqual({ mode: 'inherit' })
    expect(persisted?.agentCwdMode).toBe('session')
    expect(persisted?.sessionWorkbenchLayout).toBe('legacy-context')
  })

  test('Given 源会话不存在 When 以其为模板新建会话 Then 报错而不是建出无源会话', () => {
    writeAgentSessionsIndex([])

    expect(() => manager.createAgentSessionLikeSource('missing-source')).toThrow('Agent 会话不存在')
  })

  test('Given rewind excludes transcript and artifact entries When rewinding Then keeps only valid retained assistant bindings', async () => {
    const piSessionFile = join(tempHome, '.pi-source-rewind.jsonl')
    writeKernelSessionArtifact(piSessionFile, [
      { id: 'user-entry-start', uuid: 'user-1', role: 'user', text: '开始' },
      { id: 'entry-keep', uuid: 'assistant-keep', role: 'assistant', text: '保留' },
      { id: 'user-entry-after', uuid: 'user-after', role: 'user', text: '后续' },
      { id: 'entry-stale', uuid: 'assistant-stale', role: 'assistant', text: '丢弃' },
    ])
    writeAgentSessionsIndex([{
      id: 'pi-rewind-source', title: 'Pi rewind', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1,
      agentRuntime: 'pi', sdkSessionId: 'pi-source-session', piSessionFile,
      piEntryBindings: {
        'assistant-keep': 'entry-keep',
        'assistant-stale': 'entry-stale',
        'assistant-alias': 'entry-keep',
        'assistant-broken': 'missing-entry',
      },
    }])
    writeAgentSessionJsonl('pi-rewind-source', [
      JSON.stringify({ type: 'user', uuid: 'user-1', message: { content: [{ type: 'text', text: '开始' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-keep', message: { content: [{ type: 'text', text: '保留' }] } }),
      JSON.stringify({ type: 'user', uuid: 'user-after', message: { content: [{ type: 'text', text: '后续' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-stale', message: { content: [{ type: 'text', text: '丢弃' }] } }),
    ])

    const retainedCount = await manager.rewindPiAgentSession('pi-rewind-source', 'assistant-keep')

    expect(retainedCount).toBe(2)
    expect(manager.getAgentSessionMeta('pi-rewind-source')?.piEntryBindings).toEqual({ 'assistant-keep': 'entry-keep' })
    expect(manager.getAgentSessionSDKMessages('pi-rewind-source').map((message) => (message as { uuid?: string }).uuid))
      .toEqual(['user-1', 'assistant-keep'])
  })

  test('Given rewind before first user message When assistantMessageUuid is omitted Then clears messages and resets Pi session bindings', async () => {
    const piSessionFile = join(tempHome, '.pi-source-rewind-empty.jsonl')
    writeFileSync(piSessionFile, '', 'utf-8')
    writeAgentSessionsIndex([{
      id: 'pi-rewind-empty', title: 'Pi rewind empty', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1,
      agentRuntime: 'pi', sdkSessionId: 'pi-source-session', piSessionFile,
      piEntryBindings: { 'assistant-1': 'entry-1' },
    }])
    writeAgentSessionJsonl('pi-rewind-empty', [
      JSON.stringify({ type: 'user', uuid: 'user-1', message: { content: [{ type: 'text', text: '首条提问' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-1', message: { content: [{ type: 'text', text: '首条回复' }] } }),
    ])

    const retainedCount = await manager.rewindPiAgentSession('pi-rewind-empty', undefined)

    expect(retainedCount).toBe(0)
    const updatedMeta = manager.getAgentSessionMeta('pi-rewind-empty')
    expect(updatedMeta?.sdkSessionId).toBeUndefined()
    expect(updatedMeta?.piSessionFile).toBeUndefined()
    expect(updatedMeta?.piEntryBindings).toEqual({})
    expect(manager.getAgentSessionSDKMessages('pi-rewind-empty')).toEqual([])
  })
})

describe('Agent 会话引用 prompt', () => {
  test('Given 用户显式引用跨工作区会话 When 构建发送 prompt Then 保留该会话上下文', () => {
    writeAgentSessionsIndex([
      { id: 'current-session', title: '当前工作区会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 },
      { id: 'other-workspace-session', title: '其他工作区会话', workspaceId: 'workspace-b', createdAt: 2, updatedAt: 2 },
    ])

    const processWithResourcesPath = process as NodeJS.Process & { resourcesPath?: string }
    const originalResourcesPath = processWithResourcesPath.resourcesPath
    processWithResourcesPath.resourcesPath = tempHome
    try {
      const prompt = contextPrompt.buildReferencedSessionsPrompt(
        'current-session',
        ['other-workspace-session'],
      )

      expect(prompt).toContain('id="other-workspace-session"')
      expect(prompt).toContain('title="其他工作区会话"')
      expect(prompt).not.toContain('同工作区')
    } finally {
      Object.defineProperty(processWithResourcesPath, 'resourcesPath', {
        value: originalResourcesPath,
        configurable: true,
        writable: true,
      })
    }
  })
})

describe('Agent 会话删除墓碑', () => {
  test('Given 已删除会话的晚到 SDK 输出 When 追加 Then 不重新创建 transcript', () => {
    const id = 'deleted-session-late-output'
    writeAgentSessionsIndex([{ id, title: '待删除会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 }])
    writeAgentSessionJsonl(id, [JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '原始消息' }] } })])

    manager.markAgentSessionDeleting(id)
    manager.deleteAgentSession(id)
    manager.appendSDKMessages(id, [{ type: 'result', subtype: 'success' } as never])

    expect(manager.getAgentSessionMeta(id)).toBeUndefined()
    expect(existsSync(join(tempHome, '.proma', 'agent-sessions', `${id}.jsonl`))).toBe(false)
  })
})

describe('Live Compact sidecar 清理', () => {
  function writeSidecarFixture(artifactSuffix: string): { piSessionFile: string; sidecar: string } {
    const dir = join(tempHome, '.proma', 'sdk-config', 'sessions')
    mkdirSync(dir, { recursive: true })
    const piSessionFile = join(dir, `artifact-${artifactSuffix}.jsonl`)
    writeFileSync(piSessionFile, '', 'utf-8')
    const sidecar = `${piSessionFile}.spine.jsonl`
    writeFileSync(sidecar, `${JSON.stringify({ id: 'entry-1', text: '原文' })}\n`, 'utf-8')
    return { piSessionFile, sidecar }
  }

  test('Given 会话带 Pi artifact 与 sidecar When 删除会话 Then 连带删除 sidecar', () => {
    const id = 'session-with-spine-sidecar'
    const { piSessionFile, sidecar } = writeSidecarFixture('with-sidecar')
    // agentRuntime: 'pi' 避免索引迁移把旧会话判成退役 Claude 并清空 piSessionFile。
    writeAgentSessionsIndex([{ id, title: '带存档会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1, agentRuntime: 'pi', piSessionFile }])

    expect(existsSync(sidecar)).toBe(true)
    manager.deleteAgentSession(id)

    expect(existsSync(sidecar)).toBe(false)
    // Pi artifact 本身不随会话删除（现状），本批只清 Proma 自己的衍生文件。
    expect(existsSync(piSessionFile)).toBe(true)
  })

  test('Given 会话没有 sidecar When 删除会话 Then 正常删除且不报错', () => {
    const id = 'session-without-spine-sidecar'
    const dir = join(tempHome, '.proma', 'sdk-config', 'sessions')
    mkdirSync(dir, { recursive: true })
    const piSessionFile = join(dir, 'artifact-without-sidecar.jsonl')
    writeFileSync(piSessionFile, '', 'utf-8')
    writeAgentSessionsIndex([{ id, title: '无存档会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1, agentRuntime: 'pi', piSessionFile }])

    expect(() => manager.deleteAgentSession(id)).not.toThrow()
    expect(manager.getAgentSessionMeta(id)).toBeUndefined()
  })

  test('Given 会话未记录 Pi artifact When 删除会话 Then 跳过 sidecar 清理且不报错', () => {
    const id = 'session-without-pi-artifact'
    writeAgentSessionsIndex([{ id, title: '无 artifact 会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 }])

    expect(() => manager.deleteAgentSession(id)).not.toThrow()
    expect(manager.getAgentSessionMeta(id)).toBeUndefined()
  })
})

describe('删除会话数据选项', () => {
  function writeWorkspaceSessionFixture(sessionId: string): string {
    writeAgentWorkspacesIndex([
      { id: 'workspace-a', name: '工作区 A', slug: 'workspace-a', createdAt: 1, updatedAt: 1 },
    ])
    writeAgentSessionsIndex([{
      id: sessionId,
      title: '删除数据选项会话',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
    }])
    writeAgentSessionJsonl(sessionId, [
      JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '你好' }] } }),
    ])
    const sessionDir = join(tempHome, '.proma', 'agent-workspaces', 'workspace-a', sessionId)
    mkdirSync(join(sessionDir, 'attachments'), { recursive: true })
    writeFileSync(join(sessionDir, 'plan.md'), '保留文件', 'utf-8')
    writeFileSync(join(sessionDir, 'attachments', 'note.txt'), '附件内容', 'utf-8')
    return sessionDir
  }

  test('Given deleteSessionData=false When 删除会话 Then 会话记录删除但工作区目录与文件保留', () => {
    const id = 'session-keep-workspace-data'
    const sessionDir = writeWorkspaceSessionFixture(id)

    manager.deleteAgentSession(id, { deleteSessionData: false })

    expect(manager.getAgentSessionMeta(id)).toBeUndefined()
    expect(existsSync(join(tempHome, '.proma', 'agent-sessions', `${id}.jsonl`))).toBe(false)
    expect(existsSync(join(sessionDir, 'plan.md'))).toBe(true)
    expect(existsSync(join(sessionDir, 'attachments', 'note.txt'))).toBe(true)
  })

  test('Given 缺省或 deleteSessionData=true When 删除会话 Then 工作区会话目录整体删除', () => {
    const cases: Array<[string, { deleteSessionData?: boolean } | undefined]> = [
      ['session-delete-workspace-data-default', undefined],
      ['session-delete-workspace-data-explicit', { deleteSessionData: true }],
    ]

    for (const [id, options] of cases) {
      const sessionDir = writeWorkspaceSessionFixture(id)
      manager.deleteAgentSession(id, options)
      expect(existsSync(sessionDir)).toBe(false)
    }
  })
})

describe('后台元数据不改变归档态', () => {
  test('Given 已归档会话 When 仅写入 PR 状态或检出日志 Then 保持归档且不刷新排序时间', () => {
    writeAgentSessionsIndex([{
      id: 'archived-background-meta',
      title: '已归档会话',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 100,
      agentRuntime: 'pi',
      archived: true,
    }])

    const afterChecks = manager.updateAgentSessionMeta('archived-background-meta', {
      changeRequests: [{
        url: 'https://github.com/acme/app/pull/1',
        host: 'github.com',
        owner: 'acme',
        repo: 'app',
        number: 1,
        source: 'tracked',
        createdAt: 1,
      }],
    })
    expect(afterChecks.archived).toBe(true)
    expect(afterChecks.updatedAt).toBe(100)

    const afterCheckout = manager.updateAgentSessionMeta('archived-background-meta', {
      checkoutHistory: [],
    })
    expect(afterCheckout.archived).toBe(true)
    expect(afterCheckout.updatedAt).toBe(100)
  })

  test('Given 已归档会话 When 用户正常更新标题 Then 仍自动恢复为活跃', () => {
    writeAgentSessionsIndex([{
      id: 'archived-normal-update',
      title: '已归档会话',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 100,
      agentRuntime: 'pi',
      archived: true,
    }])

    const updated = manager.updateAgentSessionMeta('archived-normal-update', { title: '新的标题' })

    expect(updated.archived).toBe(false)
    expect(updated.updatedAt).toBeGreaterThan(100)
  })
})

describe('Agent 会话索引写入合批与退出刷新', () => {
  // 每次直写夹具都推高 mtime，确保绕开模块缓存时外部改写能被 stat 校验稳定感知。
  let fixtureClock = Date.now() + 60_000

  function agentSessionsIndexPath(): string {
    return join(tempHome, '.proma', 'agent-sessions.json')
  }

  function readPersistedIndex(suffix = ''): {
    version: number
    sessions: Array<Record<string, unknown>>
  } {
    return JSON.parse(readFileSync(`${agentSessionsIndexPath()}${suffix}`, 'utf-8')) as {
      version: number
      sessions: Array<Record<string, unknown>>
    }
  }

  function resetRawIndex(sessions: Array<Record<string, unknown>>): void {
    // 先清掉前序用例可能的挂起写入，再以直写夹具作为新的磁盘基线。
    manager.flushAgentSessionIndexSync()
    const dir = join(tempHome, '.proma')
    mkdirSync(dir, { recursive: true })
    const target = agentSessionsIndexPath()
    writeFileSync(target, JSON.stringify({
      version: 2,
      sessions,
      openAIThinkingDefaultEnabledMigrationCompleted: true,
    }), 'utf-8')
    rmSync(`${target}.bak`, { force: true })
    fixtureClock += 1_000
    const stamp = new Date(fixtureClock)
    utimesSync(target, stamp, stamp)
  }

  function sessionOf(
    id: string,
    title: string,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      id,
      title,
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
      ...extra,
    }
  }

  test('Given 连续多次会话元数据更新 When 在合批窗口内检查并等待自动刷新 Then 仅最终状态落盘且内存与磁盘一致', async () => {
    const id = 'batched-index-session'
    resetRawIndex([sessionOf(id, '合批初始')])
    expect(manager.getAgentSessionMeta(id)?.title).toBe('合批初始')

    manager.updateAgentSessionMeta(id, { title: '合批中间标题' })
    manager.updateAgentSessionMeta(id, { reasoningLevel: 'high' })
    manager.updateAgentSessionMeta(id, { title: '合批终态' })

    // 合批窗口内：内存立即权威，磁盘仍保持初始夹具。
    expect(manager.getAgentSessionMeta(id)).toMatchObject({ title: '合批终态', reasoningLevel: 'high' })
    expect(readPersistedIndex().sessions.find((session) => session.id === id)?.title).toBe('合批初始')

    await Bun.sleep(200)

    expect(readPersistedIndex().sessions.find((session) => session.id === id)).toMatchObject({
      title: '合批终态',
      reasoningLevel: 'high',
    })
    // 只发生一次合并后的写入：.bak 保留合批前的磁盘状态。
    expect(readPersistedIndex('.bak').sessions.find((session) => session.id === id)?.title).toBe('合批初始')
  })

  test('Given 有待写的索引更新 When 调用 flushAgentSessionIndexSync Then 立即同步落盘且清除挂起', () => {
    const id = 'flush-index-session'
    resetRawIndex([sessionOf(id, '刷新初始')])
    expect(manager.getAgentSessionMeta(id)?.title).toBe('刷新初始')

    manager.updateAgentSessionMeta(id, { title: '刷新立即落盘' })
    expect(readPersistedIndex().sessions.find((session) => session.id === id)?.title).toBe('刷新初始')

    manager.flushAgentSessionIndexSync()

    expect(readPersistedIndex().sessions.find((session) => session.id === id)?.title).toBe('刷新立即落盘')
    expect(existsSync(`${agentSessionsIndexPath()}.bak`)).toBe(true)

    // 再次 flush 不应产生额外写入。
    const afterFlush = readFileSync(agentSessionsIndexPath(), 'utf-8')
    manager.flushAgentSessionIndexSync()
    expect(readFileSync(agentSessionsIndexPath(), 'utf-8')).toBe(afterFlush)
  })

  test('Given 已归档会话 When 仅更新完全相同的后台元数据 Then 跳过写盘且保持归档与更新时间', () => {
    const id = 'noop-background-meta'
    const binding = {
      url: 'https://github.com/acme/app/pull/1',
      host: 'github.com',
      owner: 'acme',
      repo: 'app',
      number: 1,
      source: 'tracked' as const,
      createdAt: 1,
    }
    resetRawIndex([sessionOf(id, '后台元数据会话', {
      updatedAt: 100,
      archived: true,
      changeRequests: [binding],
    })])
    const beforeMeta = manager.getAgentSessionMeta(id)
    expect(beforeMeta?.archived).toBe(true)
    const beforeContent = readFileSync(agentSessionsIndexPath(), 'utf-8')
    const beforeMtimeMs = statSync(agentSessionsIndexPath()).mtimeMs

    const returned = manager.updateAgentSessionMeta(id, { changeRequests: [{ ...binding }] })

    expect(returned.archived).toBe(true)
    expect(returned.updatedAt).toBe(100)
    expect(returned.changeRequests).toEqual([binding])
    manager.flushAgentSessionIndexSync()
    expect(readFileSync(agentSessionsIndexPath(), 'utf-8')).toBe(beforeContent)
    expect(statSync(agentSessionsIndexPath()).mtimeMs).toBe(beforeMtimeMs)
    expect(existsSync(`${agentSessionsIndexPath()}.bak`)).toBe(false)

    // 后台字段确有变化时仍需正常写盘并保持归档与更新时间。
    const changed = manager.updateAgentSessionMeta(id, {
      changeRequests: [{ ...binding, number: 2, url: 'https://github.com/acme/app/pull/2' }],
    })
    expect(changed.archived).toBe(true)
    expect(changed.updatedAt).toBe(100)
    manager.flushAgentSessionIndexSync()
    const persisted = readPersistedIndex().sessions.find((session) => session.id === id)
    expect(persisted).toMatchObject({ archived: true, updatedAt: 100 })
    expect(persisted?.changeRequests).toEqual([
      { ...binding, number: 2, url: 'https://github.com/acme/app/pull/2' },
    ])
  })

  test('Given 挂起写入期间索引被外部改写 When flush Then 不覆盖外部内容并以磁盘为准', () => {
    const id = 'external-rewrite-index'
    resetRawIndex([sessionOf(id, '外部改写前')])
    expect(manager.getAgentSessionMeta(id)?.title).toBe('外部改写前')

    manager.updateAgentSessionMeta(id, { title: '本地挂起标题' })

    const target = agentSessionsIndexPath()
    writeFileSync(target, JSON.stringify({
      version: 2,
      sessions: [sessionOf(id, '外部改写后的较长标题')],
      openAIThinkingDefaultEnabledMigrationCompleted: true,
    }), 'utf-8')
    fixtureClock += 1_000
    const stamp = new Date(fixtureClock)
    utimesSync(target, stamp, stamp)

    manager.flushAgentSessionIndexSync()

    expect(readPersistedIndex().sessions.find((session) => session.id === id)?.title).toBe('外部改写后的较长标题')
    expect(manager.getAgentSessionMeta(id)?.title).toBe('外部改写后的较长标题')
  })

  test('Given 主进程退出 When 检查 before-quit 钩子 Then 同步刷新会话索引', () => {
    const mainSource = readFileSync(join(import.meta.dir, '../../../../apps/electron/src/main/index.ts'), 'utf-8')
    expect(mainSource).toContain('flushAgentSessionIndexSync')

    const beforeQuitStart = mainSource.indexOf("app.on('before-quit'")
    expect(beforeQuitStart).toBeGreaterThanOrEqual(0)
    expect(mainSource.slice(beforeQuitStart)).toContain('flushAgentSessionIndexSync()')
  })
})

describe('搜索能力优化 P2：Agent 会话搜索（对象入参 + FTS5 + 降级扫描）', () => {
  const TOKEN = '对象入参检索令牌'

  const seedP2Sessions = (): void => {
    const now = Date.now()
    writeAgentSessionsIndex([
      {
        id: 'p2-active-a',
        title: '活跃会话 A',
        workspaceId: 'workspace-p2-a',
        createdAt: 100,
        updatedAt: now,
      },
      {
        id: 'p2-old-a',
        title: '旧会话 A',
        workspaceId: 'workspace-p2-a',
        createdAt: 100,
        updatedAt: 1_000,
      },
      {
        id: 'p2-archived-a',
        title: '归档会话 A',
        workspaceId: 'workspace-p2-a',
        createdAt: 100,
        updatedAt: now,
        archived: true,
      },
      {
        id: 'p2-active-b',
        title: '活跃会话 B',
        workspaceId: 'workspace-p2-b',
        createdAt: 100,
        updatedAt: now,
      },
    ])
    writeAgentSessionJsonl('p2-active-a', [
      JSON.stringify({ type: 'user', uuid: 'p2-a-user', message: { content: [{ type: 'text', text: `用户消息 ${TOKEN}` }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'p2-a-assistant', message: { content: [{ type: 'text', text: `助手回复 ${TOKEN} 补充` }] } }),
    ])
    writeAgentSessionJsonl('p2-old-a', [
      JSON.stringify({ type: 'user', uuid: 'p2-old-user', message: { content: [{ type: 'text', text: `旧消息 ${TOKEN}` }] } }),
    ])
    writeAgentSessionJsonl('p2-archived-a', [
      JSON.stringify({ type: 'user', uuid: 'p2-archived-user', message: { content: [{ type: 'text', text: `归档消息 ${TOKEN}` }] } }),
    ])
    writeAgentSessionJsonl('p2-active-b', [
      JSON.stringify({ type: 'user', uuid: 'p2-b-user', message: { content: [{ type: 'text', text: `另一个工作区 ${TOKEN}` }] } }),
    ])
  }

  test('Given 旧版字符串入参 When 搜索 Then 命中 FTS5 索引且包含 messageId 与摘要', async () => {
    seedP2Sessions()

    const results = await manager.searchAgentSessionMessages(TOKEN)
    const hit = results.find((item) => item.messageId === 'p2-a-user')

    expect(results.length).toBeGreaterThan(0)
    expect(hit).toBeDefined()
    expect(hit!.sessionId).toBe('p2-active-a')
    expect(hit!.snippet).toContain(TOKEN)
    expect(hit!.matchLength).toBeGreaterThan(0)
    expect(results.some((item) => item.sessionId === 'p2-archived-a')).toBe(false)
  })

  test('Given 对象入参 When 按工作区/归档/角色/时间/limit 筛选 Then 返回符合筛选的命中', async () => {
    seedP2Sessions()

    const workspaceA = await manager.searchAgentSessionMessages({
      query: TOKEN,
      workspaceId: 'workspace-p2-a',
    })
    expect(workspaceA.length).toBeGreaterThan(0)
    expect(workspaceA.every((item) => item.sessionId === 'p2-active-a' || item.sessionId === 'p2-old-a')).toBe(true)
    expect(workspaceA.some((item) => item.sessionId === 'p2-active-b')).toBe(false)

    const withArchived = await manager.searchAgentSessionMessages({
      query: TOKEN,
      includeArchived: true,
    })
    expect(withArchived.some((item) => item.messageId === 'p2-archived-user')).toBe(true)

    const userOnly = await manager.searchAgentSessionMessages({
      query: TOKEN,
      role: 'user',
    })
    expect(userOnly.length).toBeGreaterThan(0)
    expect(userOnly.every((item) => item.role === 'user')).toBe(true)
    expect(userOnly.some((item) => item.messageId === 'p2-a-assistant')).toBe(false)

    const recentOnly = await manager.searchAgentSessionMessages({
      query: TOKEN,
      since: Date.now() - 24 * 60 * 60 * 1000,
    })
    expect(recentOnly.some((item) => item.sessionId === 'p2-old-a')).toBe(false)
    expect(recentOnly.some((item) => item.sessionId === 'p2-active-a')).toBe(true)

    const limited = await manager.searchAgentSessionMessages({ query: TOKEN, limit: 1 })
    expect(limited).toHaveLength(1)
  })

  test('Given 中文单字与 ASCII 单字查询 When 搜索 Then 中文单字触发命中而 ASCII 单字被拒绝', async () => {
    writeAgentSessionsIndex([{
      id: 'p2-single-char',
      title: '单字会话',
      workspaceId: 'workspace-p2-single',
      createdAt: 1,
      updatedAt: Date.now(),
    }])
    writeAgentSessionJsonl('p2-single-char', [
      JSON.stringify({ type: 'user', uuid: 'p2-single-user', message: { content: [{ type: 'text', text: '项目使用分布式锁协调' }] } }),
    ])

    const cjkResults = await manager.searchAgentSessionMessages('锁')
    expect(cjkResults.some((item) => item.messageId === 'p2-single-user')).toBe(true)

    const asciiResults = await manager.searchAgentSessionMessages('z')
    expect(asciiResults).toEqual([])
  })

  test('Given 降级扫描匹配器 When 查询缺字或带空格多词 Then 无编辑距离误命中并按多词覆盖度打分', () => {
    const exact = manager.findNormalizedAgentSearchMatch(normalizeSearchText('搜索优化方案'), '搜索优化方案')
    expect(exact?.score).toBe(1000)
    // 旧实现允许 1 个编辑距离命中「搜索优方案」，P2 明确移除该模糊匹配
    expect(manager.findNormalizedAgentSearchMatch(normalizeSearchText('搜索优方案'), '搜索优化方案')).toBeNull()

    const partial = manager.findNormalizedAgentSearchMatch(normalizeSearchText('electron build log'), 'electron error')
    const full = manager.findNormalizedAgentSearchMatch(normalizeSearchText('electron build error log'), 'electron error')
    expect(partial).not.toBeNull()
    expect(full).not.toBeNull()
    expect(full!.score).toBeGreaterThan(partial!.score)
  })
})

describe('Agent 会话消息持久化裁剪（sanitizeOversizedMessage）', () => {
  type SanitizedMessageShape = {
    message?: { content?: Array<Record<string, unknown>> }
    error?: { message?: string }
  }
  const asShape = (value: unknown): SanitizedMessageShape => value as SanitizedMessageShape
  const asContentArray = (value: unknown): Array<Record<string, unknown>> => value as Array<Record<string, unknown>>

  test('Given Pi 形状图片块（顶层 data）When 消息超限裁剪 Then 图片剥离为占位且保留原长度与 MIME', () => {
    const dataLength = 280_000
    const msg = {
      type: 'user',
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'tool-pi-image',
          content: [
            { type: 'image', data: 'A'.repeat(dataLength), mimeType: 'image/png' },
            { type: 'text', text: '截图已完成' },
          ],
        }],
      },
    }

    const result = manager.sanitizeOversizedMessage(msg as never, 400_000)
    const toolResult = asShape(result).message?.content?.[0]
    const items = asContentArray(toolResult?.content)

    expect(items[0]).toEqual({
      type: 'image',
      _truncated: true,
      _originalLength: dataLength,
      mimeType: 'image/png',
    })
    expect(items[1]).toEqual({ type: 'text', text: '截图已完成' })
    expect(JSON.stringify(result)).not.toContain('A'.repeat(100))
  })

  test('Given Anthropic 形状图片块（source.data）When 消息超限裁剪 Then 图片剥离并记录 source.data 长度', () => {
    const dataLength = 260_000
    const msg = {
      type: 'user',
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'tool-anthropic-image',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'B'.repeat(dataLength) } },
          ],
        }],
      },
    }

    const result = manager.sanitizeOversizedMessage(msg as never, 380_000)
    const items = asContentArray(asShape(result).message?.content?.[0]?.content)

    expect(items[0]).toEqual({
      type: 'image',
      _truncated: true,
      _originalLength: dataLength,
      mimeType: 'image/jpeg',
    })
    expect(JSON.stringify(result)).not.toContain('B'.repeat(100))
  })

  test('Given 顶层 image 块与超长 text 与 error.message When 消息超限裁剪 Then 图片剥离、文本与错误各截断为预览', () => {
    const dataLength = 200_000
    const msg = {
      type: 'assistant',
      message: {
        content: [
          { type: 'image', data: 'C'.repeat(dataLength), mimeType: 'image/png' },
          { type: 'text', text: '长'.repeat(200_000) },
        ],
      },
      error: { message: 'E'.repeat(200_000) },
    }

    const result = manager.sanitizeOversizedMessage(msg as never, 500_000)
    const content = asContentArray(asShape(result).message?.content)

    expect(content[0]).toEqual({
      type: 'image',
      _truncated: true,
      _originalLength: dataLength,
      mimeType: 'image/png',
    })
    const truncatedText = content[1]?.text as string
    expect(truncatedText.startsWith('长'.repeat(2000))).toBe(true)
    expect(truncatedText).toContain('[内容已截断: 原始 488K chars 超出存储限制]')
    expect(truncatedText.length).toBeLessThan(3000)
    const errorMessage = asShape(result).error?.message ?? ''
    expect(errorMessage.startsWith('E'.repeat(2000))).toBe(true)
    expect(errorMessage).toContain('[内容已截断: 原始 488K chars 超出存储限制]')
    expect(errorMessage.length).toBeLessThan(3000)
  })

  test('Given tool_result 数组内含超长与短文本 When 消息超限裁剪 Then 仅超阈值文本被截断为预览', () => {
    const msg = {
      type: 'user',
      message: {
        content: [{
          type: 'tool_result',
          tool_use_id: 'tool-long-text',
          content: [
            { type: 'text', text: 'T'.repeat(150_000) },
            { type: 'text', text: '短文本保持原样' },
          ],
        }],
      },
    }

    const result = manager.sanitizeOversizedMessage(msg as never, 300_000)
    const items = asContentArray(asShape(result).message?.content?.[0]?.content)

    const longItem = items[0]?.text as string
    expect(longItem.startsWith('T'.repeat(2000))).toBe(true)
    expect(longItem).toContain('[内容已截断: 原始 293K chars 超出存储限制]')
    expect(longItem.length).toBeLessThan(3000)
    expect(items[1]).toEqual({ type: 'text', text: '短文本保持原样' })
  })

  test('Given 未超限的图片消息 When serializeSDKMessageForStorage Then 原样序列化不剥离图片', () => {
    const msg = {
      type: 'user',
      message: {
        content: [{
          type: 'tool_result',
          tool_use_id: 'tool-small-image',
          content: [
            { type: 'image', data: 'QUJDRA==', mimeType: 'image/png' },
            { type: 'text', text: '小图' },
          ],
        }],
      },
    }

    const serialized = manager.serializeSDKMessageForStorage(msg as never)

    expect(serialized).toBe(JSON.stringify(msg))
    expect(serialized).toContain('"data":"QUJDRA=="')
    expect(serialized).not.toContain('_truncated')
  })

  test('Given 超限的 Pi 图片消息 When serializeSDKMessageForStorage Then 输出被裁剪且图片替换为占位', () => {
    const dataLength = 300_000
    const msg = {
      type: 'user',
      message: {
        content: [{
          type: 'tool_result',
          tool_use_id: 'tool-oversized-image',
          content: [{ type: 'image', data: 'D'.repeat(dataLength), mimeType: 'image/png' }],
        }],
      },
    }

    const serialized = manager.serializeSDKMessageForStorage(msg as never)

    expect(serialized.length).toBeLessThan(10_000)
    expect(serialized).toContain('"_truncated":true')
    expect(serialized).toContain(`"_originalLength":${dataLength}`)
    expect(serialized).not.toContain('D'.repeat(100))
  })

  test('Given 超限图片消息 When appendSDKMessages 落盘 Then JSONL 不含 base64 且读取端仍可解析占位', () => {
    const id = 'sdk-messages-oversized-image'
    writeAgentSessionsIndex([{ id, title: '超限图片会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 }])
    const dataLength = 300_000

    manager.appendSDKMessages(id, [{
      type: 'user',
      message: {
        content: [{
          type: 'tool_result',
          tool_use_id: 'tool-append-image',
          content: [{ type: 'image', data: 'F'.repeat(dataLength), mimeType: 'image/png' }],
        }],
      },
    } as never])

    const raw = readFileSync(join(tempHome, '.proma', 'agent-sessions', `${id}.jsonl`), 'utf-8')
    expect(raw).toContain('"_truncated":true')
    expect(raw).not.toContain('F'.repeat(100))

    const messages = manager.getAgentSessionSDKMessages(id)
    expect(messages).toHaveLength(1)
    const toolResult = asShape(messages[0]).message?.content?.[0]
    expect(toolResult?.type).toBe('tool_result')
    const items = asContentArray(toolResult?.content)
    expect(items[0]).toEqual({
      type: 'image',
      _truncated: true,
      _originalLength: dataLength,
      mimeType: 'image/png',
    })
  })
})

describe('Agent 会话 SDKMessage 异步 worker 解析一致性', () => {
  test('Given 旧格式与损坏行混合 When 同步与异步读取 Then 归一结果一致', async () => {
    const rows = [
      JSON.stringify({ role: 'user', content: '旧格式内容', createdAt: 1 }),
      '{ 这不是合法 JSON',
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '新格式回复' }] } }),
    ]
    const syncId = 'sdk-messages-async-parity-sync'
    const asyncId = 'sdk-messages-async-parity-async'
    writeAgentSessionJsonl(syncId, rows)
    writeAgentSessionJsonl(asyncId, rows)

    const syncMessages = manager.getAgentSessionSDKMessages(syncId)
    const asyncMessages = await manager.getAgentSessionSDKMessagesAsync(asyncId)

    expect(syncMessages.map((message) => message.type)).toEqual(['user', 'assistant'])
    expect(asyncMessages).toEqual(syncMessages)
    expect(manager.extractSdkMessageText(asyncMessages[0]!)).toBe('旧格式内容')
  })
})
