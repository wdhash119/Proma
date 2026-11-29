/**
 * 管家中继测试。
 *
 * 使用临时 homedir 与 fake headless runner；不启动真实 Agent。
 */

import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { dirname, join } from 'node:path'

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

let home = mkdtempSync(join(os.tmpdir(), 'proma-steward-relay-'))

mock.module('electron', () => ({
  app: { isPackaged: true, getPath: () => join(home, 'Library', 'Application Support') },
  BrowserWindow: class {},
  clipboard: {},
  dialog: {},
  nativeImage: { createFromPath: () => ({}) },
  nativeTheme: {},
  powerMonitor: {},
  powerSaveBlocker: {},
  screen: {},
  shell: {},
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString('utf-8'),
  },
}))

mock.module('node:os', () => ({ ...os, homedir: () => home }))

type WorkspaceManager = typeof import('./agent-workspace-manager')
type ConfigPaths = typeof import('./config-paths')
type StewardService = typeof import('./steward-service')
type RelayService = typeof import('./steward-relay-service')
type RunnerRegistry = typeof import('./agent-headless-runner-registry')
type SessionManager = typeof import('./agent-session-manager')

let manager: WorkspaceManager
let configPaths: ConfigPaths
let steward: StewardService
let relays: RelayService
let registry: RunnerRegistry
let sessions: SessionManager

interface RunnerCall {
  input: { sessionId: string }
  callbacks: { onError: (error: string) => void; onComplete: () => void; onTitleUpdated: (title: string) => void }
}

let runnerCalls: RunnerCall[] = []

beforeAll(async () => {
  configPaths = await import('./config-paths')
  manager = await import('./agent-workspace-manager')
  steward = await import('./steward-service')
  relays = await import('./steward-relay-service')
  registry = await import('./agent-headless-runner-registry')
  sessions = await import('./agent-session-manager')

  registry.setHeadlessAgentRunner(async (input, callbacks) => {
    runnerCalls.push({ input: { sessionId: input.sessionId }, callbacks })
    const messagePath = configPaths.getAgentSessionMessagesPath(input.sessionId)
    mkdirSync(dirname(messagePath), { recursive: true })
    writeFileSync(
      messagePath,
      `${JSON.stringify({ type: 'assistant', uuid: 'relay-result', message: { content: [{ type: 'text', text: '转发任务已完成' }] } })}\n`,
      'utf-8',
    )
  })
})

beforeEach(() => {
  home = mkdtempSync(join(os.tmpdir(), 'proma-steward-relay-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.PROMA_DEV = '1'
  configPaths.resetConfigDirCacheForTests()
  runnerCalls = []
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = originalUserProfile
  if (originalPromaDev === undefined) delete process.env.PROMA_DEV
  else process.env.PROMA_DEV = originalPromaDev
  configPaths.resetConfigDirCacheForTests()
})

async function setupProject(): Promise<{ workspaceId: string }> {
  await steward.enableSteward()
  const project = await manager.createAgentWorkspace('测试项目')
  return { workspaceId: project.id }
}

function createRelay(workspaceId: string, overrides: Partial<Parameters<RelayService['createStewardRelay']>[0]> = {}) {
  return relays.createStewardRelay({
    workspaceId,
    message: '帮我看看构建问题',
    originSessionId: 'steward-session',
    channelId: 'test-channel',
    ...overrides,
  })
}

describe('管家中继', () => {
  test('复用项目里最近活跃的普通会话', async () => {
    const { workspaceId } = await setupProject()
    const older = sessions.createAgentSession('旧会话', 'test-channel', workspaceId)
    sessions.updateAgentSessionMeta(older.id, { title: '旧会话' })
    const newer = sessions.createAgentSession('新会话', 'test-channel', workspaceId)

    const relay = createRelay(workspaceId)
    expect(relay.sessionId).toBe(newer.id)
    expect(runnerCalls).toHaveLength(1)
    expect(runnerCalls[0]?.input.sessionId).toBe(newer.id)
  })

  test('没有可用会话时新建转发会话', async () => {
    const { workspaceId } = await setupProject()
    const relay = createRelay(workspaceId)
    expect(relay.sessionTitle).toContain('管家转发')
    expect(sessions.getAgentSessionMeta(relay.sessionId)?.workspaceId).toBe(workspaceId)
  })

  test('可以明确指定目标会话', async () => {
    const { workspaceId } = await setupProject()
    const older = sessions.createAgentSession('指定会话', 'test-channel', workspaceId)
    sessions.createAgentSession('更新的会话', 'test-channel', workspaceId)

    const relay = createRelay(workspaceId, { sessionId: older.id })
    expect(relay.sessionId).toBe(older.id)
  })

  test('拒绝未授权或已归档项目', async () => {
    await steward.enableSteward()
    steward.updateStewardConfig({ scope: 'selected', workspaceIds: [] })
    const project = await manager.createAgentWorkspace('未授权项目')
    expect(() => createRelay(project.id)).toThrow('不在管家管辖范围内')

    steward.updateStewardConfig({ scope: 'all' })
    manager.archiveAgentWorkspace(project.id)
    expect(() => createRelay(project.id)).toThrow('目标项目已归档')
  })

  test('执行完成后记录结果摘要', async () => {
    const { workspaceId } = await setupProject()
    const relay = createRelay(workspaceId)

    runnerCalls[0]?.callbacks.onComplete()
    await new Promise((resolve) => setTimeout(resolve, 80))

    const updated = relays.getStewardRelay(relay.id)
    expect(updated?.status).toBe('completed')
    expect(updated?.resultSummary).toBe('转发任务已完成')
  })

  test('长会话只读尾部即可拿到最后 assistant 文本', async () => {
    const { workspaceId } = await setupProject()
    const session = sessions.createAgentSession('长会话', 'test-channel', workspaceId)
    const messagePath = configPaths.getAgentSessionMessagesPath(session.id)
    mkdirSync(dirname(messagePath), { recursive: true })
    const filler = Array.from({ length: 3000 }, (_, index) => JSON.stringify({
      type: 'user',
      uuid: `u-${index}`,
      message: { content: [{ type: 'text', text: 'x'.repeat(200) }] },
    }))
    const last = JSON.stringify({
      type: 'assistant',
      uuid: 'a-last',
      message: { content: [{ type: 'text', text: '最后结果' }] },
    })
    writeFileSync(messagePath, `${[...filler, last].join('\n')}\n`, 'utf-8')

    expect(sessions.readLastAssistantText(session.id)).toBe('最后结果')
  })

  test('目标会话归档后清理中继记录', async () => {
    const { workspaceId } = await setupProject()
    const relay = createRelay(workspaceId)
    sessions.updateAgentSessionMeta(relay.sessionId, { archived: true })

    expect(relays.listStewardRelays()).toHaveLength(0)
  })
})