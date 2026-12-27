import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MemoryCandidateRecord } from '@proma/shared'
import {
  createMemoryMcpBridge,
  handleMemoryMcpRequest,
  listMemoryMcpTools,
} from './memory-mcp'
import { resolveWorkspaceSlugByProjectRoot } from '../memory-offline'

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function getResultText(resp: Awaited<ReturnType<typeof handleMemoryMcpRequest>>): string {
  const result = resp?.result as { content?: Array<{ text?: string }> } | undefined
  return result?.content?.[0]?.text ?? ''
}

function getIsError(resp: Awaited<ReturnType<typeof handleMemoryMcpRequest>>): boolean {
  const result = resp?.result as { isError?: boolean } | undefined
  return result?.isError === true
}

describe('proma memory-mcp', () => {
  let configDir: string
  let projectRoot: string
  let nestedProjectRoot: string
  let server: Server | null = null
  let apiBaseUrl = ''

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), 'proma-mem-mcp-cfg-'))
    projectRoot = mkdtempSync(join(tmpdir(), 'proma-mem-mcp-proj-'))
    nestedProjectRoot = join(projectRoot, 'packages', 'sub-app')
    mkdirSync(nestedProjectRoot, { recursive: true })
    mkdirSync(join(projectRoot, 'src', 'deep'), { recursive: true })

    mkdirSync(join(configDir, 'memory'), { recursive: true })
    writeFileSync(
      join(configDir, 'memory', 'user_profile.md'),
      '# 全局画像\n- 偏好中文沟通与 Bun 工具链\n- 回复尽量简洁准确\n',
      'utf-8',
    )

    const wsAlphaMem = join(configDir, 'agent-workspaces', 'alpha', 'memory')
    const wsSubMem = join(configDir, 'agent-workspaces', 'sub-app', 'memory')
    mkdirSync(wsAlphaMem, { recursive: true })
    mkdirSync(wsSubMem, { recursive: true })

    writeFileSync(
      join(wsAlphaMem, 'MEMORY.md'),
      '# 项目记忆索引\n- [架构约定](architecture.md) — 服务边界与 IPC 规则\n',
      'utf-8',
    )
    writeFileSync(
      join(wsAlphaMem, 'architecture.md'),
      '# 架构约定\n- 所有持久化使用安全原子写。\n- ExternalApiServer 仅监听 127.0.0.1。\n',
      'utf-8',
    )
    writeFileSync(
      join(wsSubMem, 'MEMORY.md'),
      '# Sub App 索引\n- 子包独立测试配置\n',
      'utf-8',
    )

    writeFileSync(
      join(configDir, 'agent-workspaces.json'),
      JSON.stringify({
        version: 4,
        workspaces: [
          {
            id: 'ws-alpha',
            name: 'Alpha Project',
            slug: 'alpha',
            projectRootPath: projectRoot,
            createdAt: 1700000000000,
            updatedAt: 1700000002000,
          },
          {
            id: 'ws-sub',
            name: 'Sub App',
            slug: 'sub-app',
            projectRootPath: nestedProjectRoot,
            createdAt: 1700000000000,
            updatedAt: 1700000001000,
          },
        ],
      }),
      'utf-8',
    )
  })

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()))
      server = null
    }
    rmSync(configDir, { recursive: true, force: true })
    rmSync(projectRoot, { recursive: true, force: true })
  })

  test('handles initialize, ping, notifications, and least-privilege tool gating', async () => {
    const readOnlyBridge = createMemoryMcpBridge({ pathOpts: { configDir }, projectRoot })
    const init = await handleMemoryMcpRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    }, readOnlyBridge)
    expect((init?.result as { serverInfo?: { name?: string }; protocolVersion?: string })?.serverInfo?.name).toBe('proma-memory-mcp')
    expect((init?.result as { protocolVersion?: string })?.protocolVersion).toBe('2025-03-26')

    const notif = await handleMemoryMcpRequest({ jsonrpc: '2.0', method: 'notifications/initialized' }, readOnlyBridge)
    expect(notif).toBeNull()

    const ping = await handleMemoryMcpRequest({ jsonrpc: '2.0', id: 2, method: 'ping' }, readOnlyBridge)
    expect(ping?.result).toEqual({})

    const roTools = listMemoryMcpTools(readOnlyBridge).map((t) => t.name)
    expect(roTools).toEqual([
      'proma_memory_list_workspaces',
      'proma_memory_context',
      'proma_memory_search',
      'proma_memory_inspect',
    ])

    // Calling propose or update without permission flags must fail
    const deniedPropose = await handleMemoryMcpRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'proma_memory_propose', arguments: { rule: 'r', evidence: 'e' } },
    }, readOnlyBridge)
    expect(getIsError(deniedPropose)).toBe(true)

    const deniedUpdate = await handleMemoryMcpRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'proma_memory_update',
        arguments: {
          target: 'architecture.md',
          revision: sha256(''),
          operations: [{ op: 'add', entry: '- test' }],
          summary: 'test',
        },
      },
    }, readOnlyBridge)
    expect(getIsError(deniedUpdate)).toBe(true)

    const proposeOnly = listMemoryMcpTools({ allowPropose: true, allowWrite: false }).map((t) => t.name)
    expect(proposeOnly).toContain('proma_memory_propose')
    expect(proposeOnly).not.toContain('proma_memory_update')

    const fullTools = listMemoryMcpTools({ allowPropose: true, allowWrite: true }).map((t) => t.name)
    expect(fullTools).toContain('proma_memory_propose')
    expect(fullTools).toContain('proma_memory_update')
  })

  test('resolves workspace by cwd subdirectory and nested longest-prefix match', () => {
    expect(resolveWorkspaceSlugByProjectRoot(projectRoot, { configDir })).toBe('alpha')
    expect(resolveWorkspaceSlugByProjectRoot(join(projectRoot, 'src', 'deep'), { configDir })).toBe('alpha')
    expect(resolveWorkspaceSlugByProjectRoot(nestedProjectRoot, { configDir })).toBe('sub-app')
    expect(resolveWorkspaceSlugByProjectRoot(join(tmpdir(), 'unrelated-dir-xyz'), { configDir })).toBeUndefined()
  })

  test('offline fallback serves read tools, enforces path traversal protection, and appends compatible JSONL candidates', async () => {
    const bridge = createMemoryMcpBridge({
      pathOpts: { configDir },
      projectRoot: join(projectRoot, 'src', 'deep'),
      allowPropose: true,
      allowWrite: true,
    })

    // 1. list workspaces
    const listResp = await handleMemoryMcpRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'proma_memory_list_workspaces', arguments: {} },
    }, bridge)
    const listJson = JSON.parse(getResultText(listResp)) as { mode: string; workspaces: Array<{ slug: string; themeCount: number }> }
    expect(listJson.mode).toBe('offline')
    expect(listJson.workspaces.map((w) => w.slug)).toContain('alpha')

    // 2. context auto-resolves alpha workspace and applies tier budget
    const ctxResp = await handleMemoryMcpRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'proma_memory_context', arguments: { tier: 'subagent' } },
    }, bridge)
    const ctxJson = JSON.parse(getResultText(ctxResp)) as {
      mode: string
      workspaceSlug: string
      profileBlock?: string
      indexBlock?: string
      notice: string
    }
    expect(ctxJson.mode).toBe('offline')
    expect(ctxJson.workspaceSlug).toBe('alpha')
    expect(ctxJson.profileBlock).toBeUndefined() // subagent profile budget = 0
    expect(ctxJson.indexBlock).toContain('架构约定')
    expect(ctxJson.notice).toContain('离线静态快照')

    // 3. search
    const searchResp = await handleMemoryMcpRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'proma_memory_search', arguments: { query: '127.0.0.1' } },
    }, bridge)
    const searchJson = JSON.parse(getResultText(searchResp)) as {
      mode: string
      results: Array<{ target: string; line: number; text: string }>
    }
    expect(searchJson.mode).toBe('offline')
    expect(searchJson.results[0]?.target).toBe('architecture.md')
    expect(searchJson.results[0]?.line).toBe(3)

    // 4. inspect returns content + 64-char sha256 revision
    const inspectResp = await handleMemoryMcpRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'proma_memory_inspect', arguments: { target: 'architecture.md' } },
    }, bridge)
    const inspectJson = JSON.parse(getResultText(inspectResp)) as {
      mode: string
      content: string
      revision: string
    }
    expect(inspectJson.mode).toBe('offline')
    expect(inspectJson.revision).toBe(sha256(inspectJson.content))

    // 5. inspect blocks path traversal and hidden dirs
    for (const badTarget of ['../user_profile.md', 'sub/a.md', '.candidates/external-mcp.jsonl', 'Memory.md']) {
      const badResp = await handleMemoryMcpRequest({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'proma_memory_inspect', arguments: { target: badTarget } },
      }, bridge)
      expect(getIsError(badResp)).toBe(true)
    }

    // 6. propose appends compatible JSONL record without mutating .md files
    const proposeResp = await handleMemoryMcpRequest({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'proma_memory_propose',
        arguments: {
          rule: 'CLI 禁止引入 Electron 依赖',
          evidence: 'apps/electron/scripts/build-cli.ts 使用 --target=node',
          pitfall: '引入 Bun API 会破坏 Node 运行时',
          target: 'architecture.md',
          source: 'claude-code',
        },
      },
    }, bridge)
    expect(getIsError(proposeResp)).toBe(false)
    const candidateFile = join(configDir, 'agent-workspaces', 'alpha', 'memory', '.candidates', 'external-mcp.jsonl')
    expect(existsSync(candidateFile)).toBe(true)
    const lines = readFileSync(candidateFile, 'utf-8').trim().split('\n')
    expect(lines).toHaveLength(1)
    const record = JSON.parse(lines[0]!) as MemoryCandidateRecord
    expect(record.candidateId.startsWith('cand_')).toBe(true)
    expect(record.parentSessionId).toBe('external-mcp')
    expect(record.childSessionId).toBe('claude-code')
    expect(record.workspaceSlug).toBe('alpha')
    expect(record.status).toBe('pending')
    expect(record.rule).toBe('CLI 禁止引入 Electron 依赖')

    // 7. offline update must always be rejected
    const updateResp = await handleMemoryMcpRequest({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'proma_memory_update',
        arguments: {
          target: 'architecture.md',
          revision: inspectJson.revision,
          operations: [{ op: 'add', entry: '- 不应写入' }],
          summary: '测试离线拒绝',
        },
      },
    }, bridge)
    expect(getIsError(updateResp)).toBe(true)
    expect(getResultText(updateResp)).toContain('离线')
  })

  test('prefers online API when available, does not downgrade on HTTP 403, and downgrades on unreachable port', async () => {
    server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/v1/memory/workspaces') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          workspaces: [{ slug: 'alpha', name: 'Alpha Online', themeCount: 1, totalChars: 99 }],
        }))
        return
      }
      if (url.pathname === '/v1/memory/search') {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'forbidden', message: '禁止跨工作区' } }))
        return
      }
      if (url.pathname === '/v1/memory/update' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, target: 'architecture.md', revision: sha256('updated'), chars: 42 }))
        return
      }
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'not_found', message: 'not found' } }))
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address()
    apiBaseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`

    const onlineBridge = createMemoryMcpBridge({
      baseUrl: apiBaseUrl,
      token: 'pm_test_token',
      pathOpts: { configDir },
      projectRoot,
      allowWrite: true,
    })

    // Online succeeds with mode: 'online'
    const wsResp = await handleMemoryMcpRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'proma_memory_list_workspaces', arguments: {} },
    }, onlineBridge)
    const wsJson = JSON.parse(getResultText(wsResp)) as { mode: string; workspaces: Array<{ name: string }> }
    expect(wsJson.mode).toBe('online')
    expect(wsJson.workspaces[0]?.name).toBe('Alpha Online')

    // HTTP 403 must NOT fall back to offline
    const forbiddenResp = await handleMemoryMcpRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'proma_memory_search', arguments: { query: '127.0.0.1', workspaceSlug: 'sub-app' } },
    }, onlineBridge)
    expect(getIsError(forbiddenResp)).toBe(true)
    expect(getResultText(forbiddenResp)).toContain('禁止跨工作区')

    // Reject full-content overwrite on update tool
    const contentRejected = await handleMemoryMcpRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'proma_memory_update',
        arguments: {
          target: 'architecture.md',
          revision: sha256('x'),
          content: 'override',
          operations: [{ op: 'add', entry: '- ok' }],
          summary: 'bad',
        },
      },
    }, onlineBridge)
    expect(getIsError(contentRejected)).toBe(true)

    // Valid online update succeeds
    const updateResp = await handleMemoryMcpRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'proma_memory_update',
        arguments: {
          target: 'architecture.md',
          revision: sha256('old'),
          operations: [{ op: 'add', entry: '- 新增事实' }],
          summary: '在线增量更新',
        },
      },
    }, onlineBridge)
    const updateJson = JSON.parse(getResultText(updateResp)) as { mode: string; ok: boolean; chars: number }
    expect(updateJson.mode).toBe('online')
    expect(updateJson.ok).toBe(true)

    // Unreachable port smoothly downgrades read tools to offline
    await new Promise<void>((resolve) => server!.close(() => resolve()))
    server = null
    const downResp = await handleMemoryMcpRequest({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'proma_memory_list_workspaces', arguments: {} },
    }, onlineBridge)
    const downJson = JSON.parse(getResultText(downResp)) as { mode: string }
    expect(downJson.mode).toBe('offline')
  })
})
