/**
 * 管家中继 BDD 测试。
 *
 * 使用临时 homedir、fake headless runner 与 fake Bridge 出站注册表；
 * 不启动真实 Agent，也不真正发送 IM 消息。
 */

import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { dirname, join } from 'node:path'
import type { AgentMessage, SDKMessage } from '@proma/shared'

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

let home = mkdtempSync(join(os.tmpdir(), 'proma-steward-relay-'))

// ---- 可控的测试替身状态（必须在 mock.module 之前声明） ----

interface OutboundCall {
  platform: string
  chatId: string
  text: string
  contextToken?: string
}

let outboundCalls: OutboundCall[] = []
let outboundMode: 'ok' | 'unregistered' | 'throw' = 'ok'
let busySessionIds = new Set<string>()
let activeSessionIds: string[] = []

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

// 出站发送可切换为“未注册 / 抛错 / 成功”，用于验证 deliveryError 可见。
mock.module('./bridge-outbound-registry', () => ({
  registerBridgeOutbound: () => {},
  sendBridgeText: async (
    platform: string,
    chatId: string,
    text: string,
    meta?: { contextToken?: string },
  ): Promise<boolean> => {
    if (outboundMode === 'unregistered') return false
    if (outboundMode === 'throw') throw new Error('IM 通道发送失败')
    outboundCalls.push({ platform, chatId, text, contextToken: meta?.contextToken })
    return true
  },
}))

type WorkspaceManager = typeof import('./agent-workspace-manager')
type ConfigPaths = typeof import('./config-paths')
type StewardService = typeof import('./steward-service')
type RelayService = typeof import('./steward-relay-service')
type RunnerRegistry = typeof import('./agent-headless-runner-registry')
type SessionManager = typeof import('./agent-session-manager')
type OriginRegistry = typeof import('./bridge-origin-registry')
type ActiveRegistry = typeof import('./agent-active-session-registry')

let manager: WorkspaceManager
let configPaths: ConfigPaths
let steward: StewardService
let relays: RelayService
let registry: RunnerRegistry
let sessions: SessionManager
let origins: OriginRegistry
let active: ActiveRegistry

interface RunCompleteOptions {
  stoppedByUser?: boolean
  startedAt?: number
}

interface RunnerCall {
  input: { sessionId: string; startedAt?: number; channelId: string; modelId?: string }
  callbacks: {
    onError: (error: string) => void
    onComplete: (messages?: AgentMessage[], opts?: RunCompleteOptions) => void
    onTitleUpdated: (title: string) => void
  }
}

let runnerCalls: RunnerCall[] = []
let stopCalls: string[] = []

beforeAll(async () => {
  configPaths = await import('./config-paths')
  manager = await import('./agent-workspace-manager')
  steward = await import('./steward-service')
  relays = await import('./steward-relay-service')
  registry = await import('./agent-headless-runner-registry')
  sessions = await import('./agent-session-manager')
  origins = await import('./bridge-origin-registry')
  active = await import('./agent-active-session-registry')

  registry.setHeadlessAgentRunner(async (input, callbacks) => {
    runnerCalls.push({
      input: { sessionId: input.sessionId, startedAt: input.startedAt, channelId: input.channelId, modelId: input.modelId },
      callbacks,
    })
  })
  registry.setAgentStopper((sessionId) => {
    stopCalls.push(sessionId)
  })
})

beforeEach(() => {
  home = mkdtempSync(join(os.tmpdir(), 'proma-steward-relay-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.PROMA_DEV = '1'
  configPaths.resetConfigDirCacheForTests()
  runnerCalls = []
  stopCalls = []
  outboundCalls = []
  outboundMode = 'ok'
  busySessionIds = new Set()
  activeSessionIds = []
  // 运行中 / 排队占用通过注册表注入，走真实的忙碌判定路径。
  active.setActiveSessionIdProvider(() => activeSessionIds)
  active.setBusySessionIdProvider((sessionId) => busySessionIds.has(sessionId))
  relays.setStewardRelayTimeoutForTests()
})

afterEach(() => {
  relays.setStewardRelayTimeoutForTests()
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

function createRelay(
  workspaceId: string,
  overrides: Partial<Parameters<RelayService['createStewardRelay']>[0]> = {},
) {
  return relays.createStewardRelay({
    workspaceId,
    message: '帮我看看构建问题',
    originSessionId: 'steward-session',
    channelId: 'test-channel',
    ...overrides,
  })
}

function freshMessage(text: string): AgentMessage {
  return {
    id: `m-${Math.random().toString(36).slice(2)}`,
    role: 'assistant',
    content: text,
    createdAt: Date.now() + 5,
  }
}

function completeRun(call: RunnerCall | undefined, text?: string, opts: RunCompleteOptions = {}): void {
  if (!call) throw new Error('runner 尚未被调用')
  call.callbacks.onComplete(text === undefined ? [] : [freshMessage(text)], opts)
}

/** 等待异步落库与回传完成（settleRelay 是异步的）。 */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 60))
}

describe('管家中继', () => {
  describe('目标会话选择', () => {
    test('复用项目里最近活跃的普通会话', async () => {
      const { workspaceId } = await setupProject()
      sessions.createAgentSession('旧会话', 'test-channel', workspaceId)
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
  })

  describe('执行模型传递', () => {
    test('Given 显式传入模型 When 创建中继 Then runner 输入与记录都用该模型', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId, { modelId: 'requested-model' })
      expect(relay.modelId).toBe('requested-model')
      expect(relay.channelId).toBe('test-channel')
      expect(runnerCalls[0]?.input.modelId).toBe('requested-model')
      expect(runnerCalls[0]?.input.channelId).toBe('test-channel')
    })

    test('Given 未传模型 When 创建中继 Then 模型保持为空由调用方上下文决定', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)
      expect(relay.modelId).toBeUndefined()
      expect(runnerCalls[0]?.input.modelId).toBeUndefined()
    })

    test('Given 显式传入渠道 When 创建中继 Then runner 输入与记录都用该渠道', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId, { channelId: 'other-channel', modelId: 'other-model' })
      expect(relay.channelId).toBe('other-channel')
      expect(relay.modelId).toBe('other-model')
      expect(runnerCalls[0]?.input.channelId).toBe('other-channel')
      expect(runnerCalls[0]?.input.modelId).toBe('other-model')
    })
  })

  describe('并发占位', () => {
    test('连续创建不会选中同一条正在运行的会话', async () => {
      const { workspaceId } = await setupProject()
      const only = sessions.createAgentSession('唯一会话', 'test-channel', workspaceId)

      const first = createRelay(workspaceId)
      const second = createRelay(workspaceId)

      expect(first.sessionId).toBe(only.id)
      expect(second.sessionId).not.toBe(only.id)
      expect(runnerCalls).toHaveLength(2)
    })

    test('候选会话被排队占用时跳过', async () => {
      const { workspaceId } = await setupProject()
      const a = sessions.createAgentSession('会话 A', 'test-channel', workspaceId)
      const b = sessions.createAgentSession('会话 B', 'test-channel', workspaceId)
      busySessionIds.add(b.id)

      expect(createRelay(workspaceId).sessionId).toBe(a.id)
    })

    test('显式指定的目标正在运行时拒绝', async () => {
      const { workspaceId } = await setupProject()
      const session = sessions.createAgentSession('忙会话', 'test-channel', workspaceId)
      createRelay(workspaceId, { sessionId: session.id })

      expect(() => createRelay(workspaceId, { sessionId: session.id })).toThrow('目标会话正在运行')
    })

    test('显式指定的目标被队列占用时拒绝', async () => {
      const { workspaceId } = await setupProject()
      const session = sessions.createAgentSession('排队会话', 'test-channel', workspaceId)
      busySessionIds.add(session.id)

      expect(() => createRelay(workspaceId, { sessionId: session.id })).toThrow('目标会话正在运行')
    })
  })

  describe('结果与终态', () => {
    test('完成后只取本轮新产生的 assistant 文本', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)

      completeRun(runnerCalls[0], '转发任务已完成')
      await settle()

      const updated = relays.getStewardRelay(relay.id)
      expect(updated?.status).toBe('completed')
      expect(updated?.resultSummary).toBe('转发任务已完成')
    })

    test('不会把会话里的旧答案当成结果', async () => {
      const { workspaceId } = await setupProject()
      const session = sessions.createAgentSession('历史会话', 'test-channel', workspaceId)
      const messagePath = configPaths.getAgentSessionMessagesPath(session.id)
      mkdirSync(dirname(messagePath), { recursive: true })
      writeFileSync(
        messagePath,
        `${JSON.stringify({ type: 'assistant', uuid: 'old-answer', message: { content: [{ type: 'text', text: '上一轮的旧答案' }] } })}\n`,
        'utf-8',
      )
      // 前提：会话里确实存在可读的旧 assistant 文本。
      expect(sessions.readLastAssistantText(session.id)).toBe('上一轮的旧答案')

      origins.setBridgeSessionOrigin('steward-session', { platform: 'wechat', chatId: 'chat-a' })
      const relay = createRelay(workspaceId, { sessionId: session.id })
      completeRun(runnerCalls[0])
      await settle()

      const updated = relays.getStewardRelay(relay.id)
      expect(updated?.status).toBe('completed')
      expect(updated?.resultSummary).toBe('执行结束，但没有新的文本回复。')
      expect(updated?.resultSummary).not.toContain('旧答案')
      expect(outboundCalls[0]?.text).not.toContain('旧答案')
    })

    test('早于本轮开始的 assistant 文本被忽略', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)
      const startedAt = runnerCalls[0]?.input.startedAt ?? relay.startedAt ?? 0

      runnerCalls[0]?.callbacks.onComplete([
        { id: 'm-old', role: 'assistant', content: '开始前的回答', createdAt: startedAt - 10 },
        { id: 'm-new', role: 'assistant', content: '本轮的最终回答', createdAt: startedAt + 10 },
      ])
      await settle()

      expect(relays.getStewardRelay(relay.id)?.resultSummary).toBe('本轮的最终回答')
    })

    test('用户停止记为 cancelled 且不回传 IM', async () => {
      const { workspaceId } = await setupProject()
      origins.setBridgeSessionOrigin('steward-session', { platform: 'wechat', chatId: 'chat-a' })
      const relay = createRelay(workspaceId)

      completeRun(runnerCalls[0], '被中断的回答', { stoppedByUser: true })
      await settle()

      const updated = relays.getStewardRelay(relay.id)
      expect(updated?.status).toBe('cancelled')
      expect(updated?.resultSummary).toBeUndefined()
      expect(outboundCalls).toHaveLength(0)
    })

    test('超时后停止目标会话并落 failed', async () => {
      relays.setStewardRelayTimeoutForTests(20)
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)

      await new Promise((resolve) => setTimeout(resolve, 120))

      const updated = relays.getStewardRelay(relay.id)
      expect(updated?.status).toBe('failed')
      expect(updated?.error).toBe('执行超时')
      expect(stopCalls).toContain(relay.sessionId)
    })

    test('迟到的完成或失败回调不会覆盖已落定结果', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)

      completeRun(runnerCalls[0], '最终结果')
      await settle()
      runnerCalls[0]?.callbacks.onError('迟到的错误')
      completeRun(runnerCalls[0], '重复回调')
      await settle()

      const updated = relays.getStewardRelay(relay.id)
      expect(updated?.status).toBe('completed')
      expect(updated?.resultSummary).toBe('最终结果')
      expect(outboundCalls).toHaveLength(1)
    })
  })

  describe('来源快照与回传', () => {
    test('A/B 两个聊天的结果各自回到自己的聊天', async () => {
      const { workspaceId } = await setupProject()
      origins.setBridgeSessionOrigin('steward-a', {
        platform: 'wechat',
        chatId: 'chat-a',
        contextToken: 'token-a',
      })
      origins.setBridgeSessionOrigin('steward-b', {
        platform: 'feishu',
        chatId: 'chat-b',
        contextToken: 'token-b',
      })

      createRelay(workspaceId, { originSessionId: 'steward-a' })
      createRelay(workspaceId, { originSessionId: 'steward-b' })

      completeRun(runnerCalls[0], 'A 的结果')
      completeRun(runnerCalls[1], 'B 的结果')
      await settle()

      expect(outboundCalls).toHaveLength(2)
      const toA = outboundCalls.find((call) => call.chatId === 'chat-a')
      const toB = outboundCalls.find((call) => call.chatId === 'chat-b')
      expect(toA?.platform).toBe('wechat')
      expect(toA?.contextToken).toBe('token-a')
      expect(toA?.text).toContain('A 的结果')
      expect(toB?.platform).toBe('feishu')
      expect(toB?.contextToken).toBe('token-b')
      expect(toB?.text).toContain('B 的结果')
    })

    test('创建后来源注册表被改写仍使用快照', async () => {
      const { workspaceId } = await setupProject()
      origins.setBridgeSessionOrigin('steward-session', {
        platform: 'wechat',
        chatId: 'chat-original',
        contextToken: 'token-original',
      })
      createRelay(workspaceId)
      origins.setBridgeSessionOrigin('steward-session', { platform: 'wechat', chatId: 'chat-later' })

      completeRun(runnerCalls[0], '快照结果')
      await settle()

      expect(outboundCalls).toHaveLength(1)
      expect(outboundCalls[0]?.chatId).toBe('chat-original')
      expect(outboundCalls[0]?.contextToken).toBe('token-original')
    })

    test('发送通道未注册时记录可见的 deliveryError', async () => {
      outboundMode = 'unregistered'
      const { workspaceId } = await setupProject()
      origins.setBridgeSessionOrigin('steward-session', { platform: 'wechat', chatId: 'chat-a' })
      const relay = createRelay(workspaceId)

      completeRun(runnerCalls[0], '结果')
      await settle()

      const updated = relays.getStewardRelay(relay.id)
      expect(updated?.status).toBe('completed')
      expect(updated?.deliveryError).toContain('未注册发送通道')
    })

    test('发送抛错时记录可见的 deliveryError', async () => {
      outboundMode = 'throw'
      const { workspaceId } = await setupProject()
      origins.setBridgeSessionOrigin('steward-session', { platform: 'feishu', chatId: 'chat-a' })
      const relay = createRelay(workspaceId)

      completeRun(runnerCalls[0], '结果')
      await settle()

      const updated = relays.getStewardRelay(relay.id)
      expect(updated?.status).toBe('completed')
      expect(updated?.deliveryError).toBe('IM 通道发送失败')
    })
  })

  describe('配置可见性', () => {
    test('停用管家后不再返回中继', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)

      steward.disableSteward()

      expect(relays.listStewardRelays()).toHaveLength(0)
      expect(relays.getStewardRelay(relay.id)).toBeUndefined()
    })

    test('项目移出管辖范围后不再返回中继', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)

      steward.updateStewardConfig({ scope: 'selected', workspaceIds: [] })

      expect(relays.listStewardRelays()).toHaveLength(0)
      expect(relays.getStewardRelay(relay.id)).toBeUndefined()
    })
  })

  describe('prune 与重启恢复', () => {
    test('目标会话归档时先停止运行再落 cancelled', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)
      sessions.updateAgentSessionMeta(relay.sessionId, { archived: true })

      const listed = relays.listStewardRelays()
      expect(listed).toHaveLength(1)
      expect(listed[0]?.status).toBe('cancelled')
      expect(listed[0]?.error).toContain('目标会话已归档')
      expect(stopCalls).toContain(relay.sessionId)
    })

    test('目标会话删除后清理终态中继记录', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)
      completeRun(runnerCalls[0], '已完成')
      await settle()

      sessions.deleteAgentSession(relay.sessionId)

      expect(relays.listStewardRelays()).toHaveLength(0)
    })

    test('重启后遗留的 running 标记为失败且幂等', async () => {
      const { workspaceId } = await setupProject()
      const session = sessions.createAgentSession('上次运行的会话', 'test-channel', workspaceId)
      const now = Date.now()
      const relayPath = configPaths.getStewardRelaysPath()
      mkdirSync(dirname(relayPath), { recursive: true })
      writeFileSync(relayPath, JSON.stringify({
        version: 1,
        relays: [{
          id: 'relay-from-previous-boot',
          workspaceId,
          sessionId: session.id,
          sessionTitle: session.title,
          origin: { sessionId: 'steward-session' },
          message: '上一个进程的任务',
          status: 'running',
          startedAt: now - 1_000,
          runOwnerId: 'previous-boot',
          createdAt: now - 1_000,
          updatedAt: now - 1_000,
        }],
      }), 'utf-8')

      const first = relays.listStewardRelays()
      expect(first).toHaveLength(1)
      expect(first[0]?.status).toBe('failed')
      expect(first[0]?.error).toContain('重启')

      const completedAt = first[0]?.completedAt
      const second = relays.listStewardRelays()
      expect(second[0]?.status).toBe('failed')
      expect(second[0]?.completedAt).toBe(completedAt)
    })

    test('本进程中超时的 running 记录在 prune 中先落失败终态再停止', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)
      // 伪造“已超时但仍停在 running”的持久化状态，runOwnerId 保持本进程，
      // 因此不会被重启恢复分支处理，只能走 prune 的超时分支。
      const relayPath = configPaths.getStewardRelaysPath()
      const raw = JSON.parse(readFileSync(relayPath, 'utf-8')) as {
        relays: Array<Record<string, unknown>>
      }
      const stale = Date.now() - 3 * 60 * 60 * 1000
      for (const record of raw.relays) {
        record.startedAt = stale
        record.createdAt = stale
        record.updatedAt = stale
      }
      writeFileSync(relayPath, JSON.stringify(raw), 'utf-8')

      const listed = relays.listStewardRelays()
      expect(listed[0]?.status).toBe('failed')
      expect(listed[0]?.error).toBe('执行超时')
      expect(stopCalls).toContain(relay.sessionId)
    })
  })

  describe('SDK 格式持久化兼容', () => {
    /** 写入与 orchestrator 落盘形态一致的真实 SDK assistant 行。 */
    function appendSdkAssistant(sessionId: string, text: string, createdAt: number): void {
      sessions.appendSDKMessages(sessionId, [{
        type: 'assistant',
        uuid: `sdk-${Math.random().toString(36).slice(2)}`,
        session_id: sessionId,
        parent_tool_use_id: null,
        message: { role: 'assistant', content: [{ type: 'text', text }] },
        _createdAt: createdAt,
      } as unknown as SDKMessage])
    }

    test('Given 目标会话以 SDK 格式回答 When 用真实读回的消息完成 Then 摘要取到本轮答案', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)
      const startedAt = relay.startedAt ?? Date.now()
      appendSdkAssistant(relay.sessionId, '上一轮的旧答案', startedAt - 5_000)
      appendSdkAssistant(relay.sessionId, '文件列表：a.ts、b.ts、c.ts', startedAt + 5_000)

      // orchestrator 的 completeRun 传的正是 getAgentSessionMessages 读回的原始行
      const call = runnerCalls[0]
      if (!call) throw new Error('runner 尚未被调用')
      call.callbacks.onComplete(sessions.getAgentSessionMessages(relay.sessionId), { startedAt })
      await settle()

      const updated = relays.getStewardRelay(relay.id)
      expect(updated?.status).toBe('completed')
      expect(updated?.resultSummary).toBe('文件列表：a.ts、b.ts、c.ts')
    })

    test('Given 只有旧 SDK 答案 When 本轮完成 Then 仍报没有新文本而不复用旧答案', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)
      const startedAt = relay.startedAt ?? Date.now()
      appendSdkAssistant(relay.sessionId, '上一轮的旧答案', startedAt - 5_000)

      const call = runnerCalls[0]
      if (!call) throw new Error('runner 尚未被调用')
      call.callbacks.onComplete(sessions.getAgentSessionMessages(relay.sessionId), { startedAt })
      await settle()

      expect(relays.getStewardRelay(relay.id)?.resultSummary).toBe('执行结束，但没有新的文本回复。')
    })
  })
})
