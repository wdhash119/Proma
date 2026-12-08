import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'proma-prompt-steward-'))

mock.module('electron', () => ({
  app: {
    isPackaged: true,
    getPath: () => join(home, 'Library', 'Application Support'),
    getName: () => 'Proma',
  },
  BrowserWindow: class {},
  clipboard: {},
  dialog: {},
  ipcMain: { handle: () => undefined, on: () => undefined },
  nativeImage: { createFromPath: () => ({}) },
  nativeTheme: {},
  powerMonitor: {},
  powerSaveBlocker: {},
  screen: {},
  shell: {},
  Menu: { buildFromTemplate: () => ({}), setApplicationMenu: () => undefined },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString('utf-8'),
  },
}))

afterAll(() => {
  rmSync(home, { recursive: true, force: true })
})

type PromptBuilderModule = typeof import('./agent-prompt-builder')
let buildSystemPrompt: PromptBuilderModule['buildSystemPrompt']
let buildDynamicContext: PromptBuilderModule['buildDynamicContext']

beforeAll(async () => {
  const mod = await import('./agent-prompt-builder')
  buildSystemPrompt = mod.buildSystemPrompt
  buildDynamicContext = mod.buildDynamicContext
})

const baseSystemCtx = {
  sessionId: 'session-1',
  permissionMode: 'bypassPermissions' as const,
  productivityTools: {
    todosEnabled: true,
    calendarEnabled: true,
    obsidianEnabled: false,
  },
}

describe('Super Agent 智能会话 Router 提示词与动态上下文', () => {
  test('Given isSteward=true When buildSystemPrompt Then 注入跨项目调度中枢契约', () => {
    const prompt = buildSystemPrompt({ ...baseSystemCtx, isSteward: true })
    expect(prompt).toContain('## 智能会话（跨项目调度中枢 / Router）')
    expect(prompt).toContain('sessionMode: "new"')
    expect(prompt).toContain('steward_cancel_relay')
    expect(prompt).toContain('<steward_state>')
  })

  test('Given 普通项目会话 When buildSystemPrompt Then 不注入智能会话 Router 契约', () => {
    const prompt = buildSystemPrompt({ ...baseSystemCtx, isSteward: false })
    expect(prompt).not.toContain('## 智能会话（跨项目调度中枢 / Router）')
  })

  test('Given 智能会话动态上下文 When buildDynamicContext Then 输出受管项目、运行中健康度与近期终态摘要', () => {
    const dynamic = buildDynamicContext({
      workspaceName: '智能会话',
      stewardContext: {
        projects: [
          { id: 'proj-1', name: 'Proma', runningSessionCount: 1 },
          { id: 'proj-2', name: 'Docs', runningSessionCount: 0 },
        ],
        running: [
          {
            relayId: 'relay-1',
            assignmentId: 'assign-1',
            workspaceId: 'proj-1',
            workspaceName: 'Proma',
            sessionTitle: '修复登录回归',
            status: 'running',
            elapsedMs: 960_000,
            health: 'stalled',
          },
        ],
        recentSettled: [
          {
            relayId: 'relay-2',
            assignmentId: 'assign-2',
            workspaceId: 'proj-2',
            workspaceName: 'Docs',
            sessionTitle: '更新 API 文档',
            status: 'completed',
            summary: '已补充 3 个接口示例并验证通过',
          },
        ],
      },
    })

    expect(dynamic).toContain('<steward_state>')
    expect(dynamic).toContain('Proma (id=proj-1，运行中会话 1)')
    expect(dynamic).toContain('health=stalled')
    expect(dynamic).toContain('已补充 3 个接口示例并验证通过')
    expect(dynamic).toContain('</steward_state>')
  })
})
