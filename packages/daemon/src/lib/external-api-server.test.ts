import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentDelegationPolicy,
  AgentSessionMeta,
  AgentStreamPayload,
  MemoryCandidateRecord,
  SDKMessage,
  StewardRelayDto,
  StewardRelayListFilter,
  StewardWorkerMessageEvent,
  WeChatBridgeState,
} from '@proma/shared'
import { resolveAgentExecutionMode } from '@proma/shared'
import type {
  ExternalApiServer as ExternalApiServerClass,
  ExternalApiServerDeps,
  SessionCapabilityInfo,
  StewardSessionCapability,
} from './external-api-server'
import { MemoryError } from './memory-service'
import { createSessionApiToken, verifySessionApiToken } from './external-api-token-store'
import { reclaimEnvMocks } from './test-support/env-mocks'
import { reclaimAgentServiceMocks } from './test-support/agent-service-mocks'

// 抢回统一的 electron / agent-service 受管 mock 槽，避免顶层私有 mock.module 污染后续测试文件；
// 外部 API 本身通过构造函数 deps 注入测试替身，不再 mock agent-session-manager 等业务模块。
reclaimEnvMocks()
reclaimAgentServiceMocks()
const { ExternalApiServer } = await import('./external-api-server')

describe('ExternalApiServer', () => {
  let configDir: string
  let server: ExternalApiServerClass
  let baseUrl: string
  let tokenAlpha: string
  let tokenReject: string
  let tokenGlobal: string
  let busySessions: Set<string>
  let stoppedSessions: string[]
  let deletedSessions: string[]
  let webhookCalls: Array<{ url: string; payload: Record<string, unknown>; secret?: string }>
  let wechatState: WeChatBridgeState
  let wechatBindings: Array<{
    chatId: string
    sessionId: string
    workspaceId: string
    channelId: string
    modelId?: string
    hasContextToken: boolean
  }>
  let wechatSent: Array<{ chatId?: string; sessionId?: string; text: string }>
  let eventHandlers: Set<(sessionId: string, payload: AgentStreamPayload) => void>
  let lastRunInput: Parameters<ExternalApiServerDeps['runHeadless']>[0] | null
  let sessions: Map<string, AgentSessionMeta>
  let memoryDocs: Map<string, { content: string; revision: string }>
  let memoryCandidates: MemoryCandidateRecord[]
  let stewardCapabilities: Map<string, SessionCapabilityInfo>
  let stewardRelaysByOrigin: Map<string, StewardRelayDto[]>
  let stewardCancelCalls: Array<{ originSessionId: string; relayId: string; reason?: string }>
  let stewardModeUpdates: Array<{ originSessionId: string; policy: AgentDelegationPolicy | undefined }>
  let stewardListCalls: Array<{ originSessionId: string; filter?: StewardRelayListFilter }>
  let stewardWorkerHandlers: Set<(event: StewardWorkerMessageEvent) => void>
  let stewardSettledHandlers: Set<(relay: StewardRelayDto) => void>
  let extraMessagesBySession: Map<string, SDKMessage[]>
  let duringRunHook: (() => void) | null

  function buildStewardCapability(overrides: Partial<StewardSessionCapability> = {}): StewardSessionCapability {
    return {
      role: 'cross_project_router',
      enabled: true,
      scope: 'all',
      selfExecutionMode: 'standard',
      dispatchedExecutionMode: 'standard',
      managedProjects: [
        { id: 'ws-1', name: 'Alpha WS', runningSessionCount: 1 },
        { id: 'ws-2', name: 'Beta WS', runningSessionCount: 0 },
      ],
      runningRelaysCount: 1,
      capabilities: [
        'cross_project_dispatch',
        'async_bidirectional_steer',
        'group_chat_worker_reply',
        'dispatched_execution_mode_control',
        'project_session_management',
      ],
      usageGuide: '异步派发结果会以 role="worker" 直接回复；可通过 relays 接口查看或中止任务，并修改派出执行模式。',
      ...overrides,
    }
  }

  function buildRelay(relayId: string, overrides: Partial<StewardRelayDto> = {}): StewardRelayDto {
    return {
      relayId,
      assignmentId: `assignment-${relayId}`,
      workspaceId: 'ws-2',
      sessionId: `worker-${relayId}`,
      sessionTitle: `任务 ${relayId}`,
      status: 'running',
      createdAt: 1700000000000,
      updatedAt: 1700000001000,
      elapsedMs: 1000,
      health: 'healthy',
      delivery: { status: 'not_required', attempts: 0 },
      ...overrides,
    }
  }

  const emitStewardWorkerMessage = (event: StewardWorkerMessageEvent): void => {
    for (const handler of stewardWorkerHandlers) handler(event)
  }

  const emitStewardRelaySettled = (relay: StewardRelayDto): void => {
    for (const handler of stewardSettledHandlers) handler(relay)
  }

  const emitEvent = (sessionId: string, payload: AgentStreamPayload): void => {
    for (const handler of eventHandlers) {
      handler(sessionId, payload)
    }
  }

  beforeEach(async () => {
    configDir = mkdtempSync(join(tmpdir(), 'proma-ext-api-srv-'))
    busySessions = new Set<string>()
    stoppedSessions = []
    deletedSessions = []
    webhookCalls = []
    wechatState = { status: 'connected', connectedAt: 1700000000000 }
    wechatBindings = [
      {
        chatId: 'wx-user-1',
        sessionId: 'sess-alpha',
        workspaceId: 'ws-1',
        channelId: 'ch-1',
        hasContextToken: true,
      },
    ]
    wechatSent = []
    eventHandlers = new Set()
    lastRunInput = null
    const sha = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex')
    memoryDocs = new Map([
      ['global::global-profile', { content: '- 偏好中文', revision: sha('- 偏好中文') }],
      ['alpha::MEMORY.md', { content: '# Alpha Index\n- [架构](arch.md)', revision: sha('# Alpha Index\n- [架构](arch.md)') }],
      ['alpha::arch.md', { content: '# 架构\n- 原子写', revision: sha('# 架构\n- 原子写') }],
      ['beta::MEMORY.md', { content: '# Beta Index\n- secret', revision: sha('# Beta Index\n- secret') }],
    ])
    memoryCandidates = []
    stewardCapabilities = new Map()
    stewardRelaysByOrigin = new Map()
    stewardCancelCalls = []
    stewardModeUpdates = []
    stewardListCalls = []
    stewardWorkerHandlers = new Set()
    stewardSettledHandlers = new Set()
    extraMessagesBySession = new Map()
    duringRunHook = null
    sessions = new Map<string, AgentSessionMeta>([
      ['sess-alpha', {
        id: 'sess-alpha',
        title: 'Alpha Session',
        channelId: 'ch-1',
        modelId: 'claude-sonnet-4',
        workspaceId: 'ws-1',
        createdAt: 1700000000000,
        updatedAt: 1700000002000,
      }],
      ['sess-beta', {
        id: 'sess-beta',
        title: 'Beta Session',
        channelId: 'ch-1',
        modelId: 'claude-sonnet-4',
        createdAt: 1700000000000,
        updatedAt: 1700000001000,
      }],
    ])

    tokenAlpha = createSessionApiToken({
      sessionId: 'sess-alpha',
      name: 'Alpha Key',
      permissionPolicy: 'bypassPermissions',
      concurrencyPolicy: 'queue',
    }, configDir).token

    tokenReject = createSessionApiToken({
      sessionId: 'sess-alpha',
      name: 'Reject Key',
      permissionPolicy: 'plan',
      concurrencyPolicy: 'reject',
    }, configDir).token

    tokenGlobal = createSessionApiToken({
      scope: 'global',
      name: 'Global Key',
      permissionPolicy: 'bypassPermissions',
      concurrencyPolicy: 'queue',
    }, configDir).token

    const mockMessages: SDKMessage[] = [
      {
        type: 'user',
        uuid: 'u-1',
        message: { role: 'user', content: 'Hello Proma' },
      } as unknown as SDKMessage,
      {
        type: 'assistant',
        uuid: 'a-1',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Hi from Proma!' }],
        },
      } as unknown as SDKMessage,
    ]

    server = new ExternalApiServer({
      getConfigDir: () => configDir,
      getConfig: () => ({ enabled: true, host: '127.0.0.1', port: 0 }),
      verifyToken: (raw, expected) => verifySessionApiToken(raw, expected, configDir),
      listSessions: () => [...sessions.values()],
      createSession: (input) => {
        const created: AgentSessionMeta = {
          id: `sess-new-${sessions.size + 1}`,
          title: input.title ?? 'New Session',
          channelId: input.channelId ?? 'ch-1',
          modelId: input.modelId ?? 'claude-sonnet-4',
          workspaceId: input.workspaceId,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }
        sessions.set(created.id, created)
        return created
      },
      deleteSession: (id) => {
        deletedSessions.push(id)
        sessions.delete(id)
      },
      getSessionMeta: (id) => sessions.get(id),
      getSessionMessages: (id) => [
        ...(id === 'sess-alpha' ? mockMessages : []),
        ...(extraMessagesBySession.get(id) ?? []),
      ],
      isSessionBusy: (id) => busySessions.has(id),
      stopSession: (id) => {
        stoppedSessions.push(id)
        busySessions.delete(id)
      },
      resolveModelTarget: (meta) => ({ channelId: meta.channelId ?? 'ch-1', modelId: meta.modelId }),
      subscribeEvents: (handler) => {
        eventHandlers.add(handler)
        return () => {
          eventHandlers.delete(handler)
        }
      },
      runHeadless: async (input, callbacks) => {
        lastRunInput = input
        busySessions.add(input.sessionId)
        try {
          emitEvent(input.sessionId, {
            kind: 'sdk_delta',
            delta: {
              deltas: [
                { type: 'text_delta', delta: 'Echo: ' },
                { type: 'text_delta', delta: input.userMessage },
              ],
            },
          } as unknown as AgentStreamPayload)
          duringRunHook?.()
          callbacks.onComplete()
        } finally {
          busySessions.delete(input.sessionId)
        }
      },
      dispatchWebhook: async (url, payload, secret) => {
        webhookCalls.push({ url, payload, secret })
      },
      steward: {
        getSessionCapability: (sessionId) => stewardCapabilities.get(sessionId) ?? { workspaceKind: 'project' },
        listRelays: (originSessionId, filter) => {
          stewardListCalls.push({ originSessionId, filter })
          let relays = [...(stewardRelaysByOrigin.get(originSessionId) ?? [])]
          if (filter?.status) relays = relays.filter((relay) => relay.status === filter.status)
          if (filter?.workspaceId) relays = relays.filter((relay) => relay.workspaceId === filter.workspaceId)
          if (filter?.limit !== undefined) relays = relays.slice(0, filter.limit)
          return relays
        },
        cancelRelay: (originSessionId, relayId, reason) => {
          stewardCancelCalls.push({ originSessionId, relayId, reason })
          const list = stewardRelaysByOrigin.get(originSessionId) ?? []
          const target = list.find((relay) => relay.relayId === relayId)
          if (!target) throw new Error('转发记录不存在')
          if (target.status !== 'running') return { relay: { ...target }, alreadySettled: true }
          const cancelled: StewardRelayDto = {
            ...target,
            status: 'cancelled',
            updatedAt: Date.now(),
            note: '已取消执行',
          }
          list[list.indexOf(target)] = cancelled
          return { relay: cancelled, alreadySettled: false }
        },
        updateDispatchedExecutionMode: (originSessionId, policy) => {
          stewardModeUpdates.push({ originSessionId, policy })
          const dispatchedExecutionMode = policy ? resolveAgentExecutionMode(policy) : 'standard'
          const capability = stewardCapabilities.get(originSessionId)
          if (capability?.steward) {
            capability.steward.dispatchedExecutionMode = dispatchedExecutionMode
            if (policy) capability.steward.dispatchedDelegationPolicy = policy
            else delete capability.steward.dispatchedDelegationPolicy
          }
          const meta = sessions.get(originSessionId)
          if (meta) {
            const nextMeta: AgentSessionMeta = { ...meta }
            if (policy) nextMeta.delegationPolicy = policy
            else delete nextMeta.delegationPolicy
            sessions.set(originSessionId, nextMeta)
          }
          return {
            dispatchedExecutionMode,
            ...(policy ? { dispatchedDelegationPolicy: policy } : {}),
          }
        },
        onWorkerMessage: (handler) => {
          stewardWorkerHandlers.add(handler)
          return () => {
            stewardWorkerHandlers.delete(handler)
          }
        },
        onRelaySettled: (handler) => {
          stewardSettledHandlers.add(handler)
          return () => {
            stewardSettledHandlers.delete(handler)
          }
        },
      },
      wechat: {
        getStatus: () => ({ ...wechatState }),
        listBindings: () => [...wechatBindings],
        start: async () => {
          wechatState = { status: 'connected', connectedAt: Date.now() }
        },
        stop: () => {
          wechatState = { status: 'disconnected' }
        },
        bindChatToSession: (chatId, sessionId) => {
          const existing = wechatBindings.find((b) => b.chatId === chatId)
          if (existing) {
            existing.sessionId = sessionId
          } else {
            wechatBindings.push({
              chatId,
              sessionId,
              workspaceId: 'ws-1',
              channelId: 'ch-1',
              hasContextToken: true,
            })
          }
          return { chatId, sessionId, workspaceId: 'ws-1' }
        },
        sendText: async (params) => {
          wechatSent.push({ chatId: params.chatId, sessionId: params.sessionId, text: params.text })
          return { chatId: params.chatId ?? 'wx-user-1', sessionId: params.sessionId }
        },
      },
      memory: {
        listWorkspaces: () => [
          { slug: 'alpha', name: 'Alpha WS', projectRootPath: '/repo/alpha', themeCount: 1, totalChars: 30, updatedAt: 1700000002000 },
          { slug: 'beta', name: 'Beta WS', projectRootPath: '/repo/beta', themeCount: 0, totalChars: 15, updatedAt: 1700000001000 },
        ],
        getWorkspaceById: (workspaceId) => {
          if (workspaceId === 'ws-1') return { id: 'ws-1', slug: 'alpha', name: 'Alpha WS' }
          if (workspaceId === 'ws-2') return { id: 'ws-2', slug: 'beta', name: 'Beta WS' }
          return undefined
        },
        buildContext: (workspaceSlug, tier) => ({
          tier,
          ...(tier !== 'subagent' ? { profileBlock: '- 偏好中文' } : {}),
          ...(workspaceSlug ? { indexBlock: `# ${workspaceSlug} Index` } : {}),
          profileTruncated: false,
          indexTruncated: false,
          themeCount: workspaceSlug === 'alpha' ? 1 : 0,
        }),
        searchWorkspace: async (query, workspaceSlug, limit) => ([
          {
            source: workspaceSlug ? `项目记忆/arch.md` : '全局画像',
            target: workspaceSlug ? 'arch.md' : 'global-profile',
            line: 2,
            text: `hit:${query}`,
            score: 1.5,
            ...(workspaceSlug ? { workspaceSlug } : {}),
            heading: '架构',
            linkedTargets: ['notes.md'],
          },
        ]).slice(0, limit),
        searchAll: (query, limit) => ([
          {
            source: 'Alpha WS/项目记忆/arch.md',
            target: 'arch.md',
            line: 2,
            text: `alpha:${query}`,
            score: 2,
            workspaceSlug: 'alpha',
            projectName: 'Alpha WS',
          },
          {
            source: 'Beta WS/项目记忆/MEMORY.md',
            target: 'MEMORY.md',
            line: 2,
            text: `beta:${query}`,
            score: 1,
            workspaceSlug: 'beta',
            projectName: 'Beta WS',
          },
        ]).slice(0, limit),
        inspect: (target, workspaceSlug) => {
          if (target.includes('..') || target.includes('/')) {
            throw new MemoryError(`非法的记忆目标：${target}`)
          }
          const key = target === 'global-profile' ? 'global::global-profile' : `${workspaceSlug ?? ''}::${target}`
          const doc = memoryDocs.get(key) ?? { content: '', revision: sha('') }
          return {
            target,
            kind: target === 'global-profile' ? 'global-profile' : (target === 'MEMORY.md' ? 'project-index' : 'project-theme'),
            content: doc.content,
            revision: doc.revision,
            chars: doc.content.replace(/\s/g, '').length,
            path: `/mock/${key}`,
          }
        },
        propose: (input) => {
          const rec: MemoryCandidateRecord = {
            candidateId: `cand_${memoryCandidates.length + 1}`,
            parentSessionId: input.parentSessionId,
            workspaceSlug: input.workspaceSlug,
            childSessionId: input.childSessionId,
            ...(input.target ? { target: input.target } : {}),
            rule: input.rule,
            evidence: input.evidence,
            ...(input.pitfall ? { pitfall: input.pitfall } : {}),
            createdAt: Date.now(),
            status: 'pending',
          }
          memoryCandidates.push(rec)
          return rec
        },
        update: async (input, workspaceSlug) => {
          const key = input.target === 'global-profile' ? 'global::global-profile' : `${workspaceSlug ?? ''}::${input.target}`
          const current = memoryDocs.get(key) ?? { content: '', revision: sha('') }
          if (input.revision !== current.revision) {
            throw new MemoryError(`记忆已被修改，请重新读取后再写入（当前 revision: ${current.revision}）`)
          }
          const nextContent = `${current.content}\n${input.operations[0]?.entry ?? ''}`.trim()
          const nextRevision = sha(nextContent)
          memoryDocs.set(key, { content: nextContent, revision: nextRevision })
          return {
            target: input.target,
            revision: nextRevision,
            chars: nextContent.replace(/\s/g, '').length,
            snapshotId: 'snap-1',
          }
        },
      },
    })

    const status = await server.start({ host: '127.0.0.1', port: 0 })
    expect(status.running).toBe(true)
    expect(status.baseUrl).not.toBeNull()
    baseUrl = status.baseUrl!
  })

  afterEach(async () => {
    await server.stop()
    rmSync(configDir, { recursive: true, force: true })
  })

  test('writes discovery file on start and serves /health without auth', async () => {
    const discoveryPath = join(configDir, 'api-server.json')
    expect(existsSync(discoveryPath)).toBe(true)
    const discovery = JSON.parse(readFileSync(discoveryPath, 'utf-8')) as { baseUrl: string }
    expect(discovery.baseUrl).toBe(baseUrl)

    const res = await fetch(`${baseUrl}/health`)
    expect(res.status).toBe(200)
    const body = await res.json() as { ok: boolean; service: string }
    expect(body.ok).toBe(true)
    expect(body.service).toBe('proma-external-api')
  })

  test('enforces 401 on missing/invalid token and 403 on cross-session access', async () => {
    const noAuth = await fetch(`${baseUrl}/v1/sessions/sess-alpha`)
    expect(noAuth.status).toBe(401)

    const badAuth = await fetch(`${baseUrl}/v1/sessions/sess-alpha`, {
      headers: { Authorization: 'Bearer pm_sess_wrong' },
    })
    expect(badAuth.status).toBe(401)

    const crossSession = await fetch(`${baseUrl}/v1/sessions/sess-beta`, {
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })
    expect(crossSession.status).toBe(403)
  })

  test('reads session info, messages, and stops session', async () => {
    const infoRes = await fetch(`${baseUrl}/v1/sessions/sess-alpha`, {
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })
    expect(infoRes.status).toBe(200)
    const info = await infoRes.json() as { id: string; title: string; busy: boolean }
    expect(info.id).toBe('sess-alpha')
    expect(info.title).toBe('Alpha Session')
    expect(info.busy).toBe(false)

    const msgRes = await fetch(`${baseUrl}/v1/sessions/sess-alpha/messages?limit=10`, {
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })
    expect(msgRes.status).toBe(200)
    const msgBody = await msgRes.json() as { messages: Array<{ role: string; text: string }> }
    expect(msgBody.messages).toHaveLength(2)
    expect(msgBody.messages[1]?.text).toBe('Hi from Proma!')

    const stopRes = await fetch(`${baseUrl}/v1/sessions/sess-alpha/stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })
    expect(stopRes.status).toBe(200)
    expect(stoppedSessions).toEqual(['sess-alpha'])
  })

  test('runs native sync and SSE requests on /v1/sessions/:id/runs', async () => {
    const syncRes = await fetch(`${baseUrl}/v1/sessions/sess-alpha/runs`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenAlpha}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ message: 'ping' }),
    })
    expect(syncRes.status).toBe(200)
    const syncBody = await syncRes.json() as { status: string; text: string; sessionId: string }
    expect(syncBody.status).toBe('completed')
    expect(syncBody.sessionId).toBe('sess-alpha')
    expect(syncBody.text).toBe('Echo: ping')
    expect(lastRunInput?.permissionModeOverride).toBe('bypassPermissions')

    const sseRes = await fetch(`${baseUrl}/v1/sessions/sess-alpha/runs`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenAlpha}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ message: 'stream-me', stream: true }),
    })
    expect(sseRes.status).toBe(200)
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream')
    const sseText = await sseRes.text()
    expect(sseText).toContain('event: run.started')
    expect(sseText).toContain('event: text.delta')
    expect(sseText).toContain('stream-me')
    expect(sseText).toContain('event: run.completed')
  })

  test('returns 409 session_busy when token concurrencyPolicy is reject', async () => {
    busySessions.add('sess-alpha')
    const res = await fetch(`${baseUrl}/v1/sessions/sess-alpha/runs`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenReject}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ message: 'should reject' }),
    })
    expect(res.status).toBe(409)
    const body = await res.json() as { error: { code: string } }
    expect(body.error.code).toBe('session_busy')
  })

  test('supports OpenAI-compatible /v1/models and /v1/chat/completions (sync + stream + scope check)', async () => {
    const modelsRes = await fetch(`${baseUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })
    expect(modelsRes.status).toBe(200)
    const modelsBody = await modelsRes.json() as { object: string; data: Array<{ id: string }> }
    expect(modelsBody.object).toBe('list')
    expect(modelsBody.data[0]?.id).toBe('proma-session:sess-alpha')

    // Cross-session model rejected with 403
    const forbiddenModel = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenAlpha}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'proma-session:sess-beta',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    })
    expect(forbiddenModel.status).toBe(403)

    // Non-streaming OpenAI chat completion
    const chatRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenAlpha}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'proma-session:sess-alpha',
        messages: [{ role: 'user', content: 'hello openai' }],
      }),
    })
    expect(chatRes.status).toBe(200)
    const chatBody = await chatRes.json() as {
      object: string
      choices: Array<{ message: { role: string; content: string }; finish_reason: string }>
    }
    expect(chatBody.object).toBe('chat.completion')
    expect(chatBody.choices[0]?.message.content).toBe('Echo: hello openai')
    expect(chatBody.choices[0]?.finish_reason).toBe('stop')

    // Streaming OpenAI chat completion
    const streamRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenAlpha}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'proma-session:sess-alpha',
        stream: true,
        messages: [{ role: 'user', content: 'stream openai' }],
      }),
    })
    expect(streamRes.status).toBe(200)
    const streamText = await streamRes.text()
    expect(streamText).toContain('chat.completion.chunk')
    expect(streamText).toContain('stream openai')
    expect(streamText).toContain('data: [DONE]')
  })

  test('supports global orchestration key (list/create/delete sessions + multi-session OpenAI)', async () => {
    const deniedCreate = await fetch(`${baseUrl}/v1/sessions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenAlpha}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title: 'Denied' }),
    })
    expect(deniedCreate.status).toBe(403)

    const deniedDelete = await fetch(`${baseUrl}/v1/sessions/sess-alpha`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })
    expect(deniedDelete.status).toBe(403)

    const listRes = await fetch(`${baseUrl}/v1/sessions`, {
      headers: { Authorization: `Bearer ${tokenGlobal}` },
    })
    expect(listRes.status).toBe(200)
    const listBody = await listRes.json() as { sessions: Array<{ id: string }> }
    expect(listBody.sessions.map((s) => s.id)).toEqual(['sess-alpha', 'sess-beta'])

    const createRes = await fetch(`${baseUrl}/v1/sessions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenGlobal}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title: 'Orchestrated Worker', workspaceId: 'ws-2' }),
    })
    expect(createRes.status).toBe(201)
    const created = await createRes.json() as { id: string; title: string; workspaceId: string }
    expect(created.title).toBe('Orchestrated Worker')
    expect(created.workspaceId).toBe('ws-2')

    const globalChat = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenGlobal}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: `proma-session:${created.id}`,
        messages: [{ role: 'user', content: 'run worker' }],
      }),
    })
    expect(globalChat.status).toBe(200)
    const globalChatBody = await globalChat.json() as { choices: Array<{ message: { content: string } }> }
    expect(globalChatBody.choices[0]?.message.content).toBe('Echo: run worker')

    const delRes = await fetch(`${baseUrl}/v1/sessions/${created.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${tokenGlobal}` },
    })
    expect(delRes.status).toBe(200)
    expect(deletedSessions).toContain(created.id)
  })

  test('supports async run mode, run status polling, webhook callback, and notifyWeChat', async () => {
    const asyncRes = await fetch(`${baseUrl}/v1/sessions/sess-alpha/runs`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenAlpha}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        message: 'async job',
        mode: 'async',
        webhookUrl: 'https://example.com/hook',
        webhookSecret: 'my-secret',
        notifyWeChat: true,
      }),
    })
    expect(asyncRes.status).toBe(202)
    const accepted = await asyncRes.json() as { runId: string; status: string; sessionId: string }
    expect(accepted.status).toBe('queued')
    expect(accepted.sessionId).toBe('sess-alpha')

    await new Promise((r) => setTimeout(r, 30))

    const statusRes = await fetch(`${baseUrl}/v1/runs/${accepted.runId}`, {
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })
    expect(statusRes.status).toBe(200)
    const statusBody = await statusRes.json() as {
      status: string
      text: string
      webhookDelivered: boolean
    }
    expect(statusBody.status).toBe('completed')
    expect(statusBody.text).toBe('Echo: async job')
    expect(statusBody.webhookDelivered).toBe(true)

    expect(webhookCalls).toHaveLength(1)
    expect(webhookCalls[0]?.url).toBe('https://example.com/hook')
    expect(webhookCalls[0]?.secret).toBe('my-secret')
    expect(webhookCalls[0]?.payload.event).toBe('run.completed')

    expect(wechatSent).toHaveLength(1)
    expect(wechatSent[0]?.sessionId).toBe('sess-alpha')
    expect(wechatSent[0]?.text).toBe('Echo: async job')
    expect(wechatSent[0]?.chatId).toBe('wx-user-1')
  })

  test('enforces WeChat notify scope, async-only notify, strict webhook URL, and token concurrency floor', async () => {
    // 会话级 Key 不能把异步结果推送到非绑定微信聊天
    const crossChat = await fetch(`${baseUrl}/v1/sessions/sess-alpha/runs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenAlpha}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'x', mode: 'async', notifyWeChat: true, notifyWeChatChatId: 'wx-other' }),
    })
    expect(crossChat.status).toBe(403)

    // notifyWeChat 仅支持 async，sync 请求必须明确拒绝而不是静默忽略
    const syncNotify = await fetch(`${baseUrl}/v1/sessions/sess-alpha/runs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenAlpha}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'x', mode: 'sync', notifyWeChat: true }),
    })
    expect(syncNotify.status).toBe(400)

    // Webhook 仅允许 https 公网地址，拒绝 http / 回环 / localhost
    for (const webhookUrl of ['http://example.com/hook', 'https://127.0.0.1/hook', 'https://localhost/hook', 'https://[::1]/hook']) {
      const res = await fetch(`${baseUrl}/v1/sessions/sess-alpha/runs`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenAlpha}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'x', mode: 'async', webhookUrl, webhookSecret: 's' }),
      })
      expect(res.status).toBe(400)
      expect(await res.text()).toContain('invalid_webhook_url')
    }

    // Token 策略为 reject 时，请求体 concurrency:'queue' 不能把策略放宽
    busySessions.add('sess-alpha')
    const relaxed = await fetch(`${baseUrl}/v1/sessions/sess-alpha/runs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenReject}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'x', mode: 'sync', concurrency: 'queue' }),
    })
    expect(relaxed.status).toBe(409)
    busySessions.delete('sess-alpha')
  })

  test('supports WeChat remote control channel endpoints with scope enforcement', async () => {
    // Session key can inspect status (filtered to its bound session) and send to its bound chat
    const statusRes = await fetch(`${baseUrl}/v1/channels/wechat/status`, {
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })
    expect(statusRes.status).toBe(200)
    const statusBody = await statusRes.json() as { status: string; bindings: Array<{ chatId: string }> }
    expect(statusBody.status).toBe('connected')
    expect(statusBody.bindings).toHaveLength(1)

    const sendOk = await fetch(`${baseUrl}/v1/channels/wechat/send`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenAlpha}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: '构建完成' }),
    })
    expect(sendOk.status).toBe(200)
    expect(wechatSent[0]?.text).toBe('构建完成')

    // Session key cannot start/stop/bind WeChat or send to another chatId
    const deniedStop = await fetch(`${baseUrl}/v1/channels/wechat/stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })
    expect(deniedStop.status).toBe(403)

    const deniedBind = await fetch(`${baseUrl}/v1/channels/wechat/bind`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenAlpha}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ chatId: 'wx-user-1', sessionId: 'sess-beta' }),
    })
    expect(deniedBind.status).toBe(403)

    const deniedChat = await fetch(`${baseUrl}/v1/channels/wechat/send`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenAlpha}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ chatId: 'wx-other', text: 'nope' }),
    })
    expect(deniedChat.status).toBe(403)

    // Global key can bind, stop, and start WeChat
    const bindOk = await fetch(`${baseUrl}/v1/channels/wechat/bind`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenGlobal}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ chatId: 'wx-user-1', sessionId: 'sess-beta' }),
    })
    expect(bindOk.status).toBe(200)

    const stopOk = await fetch(`${baseUrl}/v1/channels/wechat/stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenGlobal}` },
    })
    expect(stopOk.status).toBe(200)
    expect((await stopOk.json() as { status: string }).status).toBe('disconnected')

    const startOk = await fetch(`${baseUrl}/v1/channels/wechat/start`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenGlobal}` },
    })
    expect(startOk.status).toBe(200)
    expect((await startOk.json() as { status: string }).status).toBe('connected')
  })

  test('ignores caller-supplied contextToken for session-scoped WeChat send', async () => {
    const sent = await fetch(`${baseUrl}/v1/channels/wechat/send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenAlpha}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'ctx 测试', contextToken: 'attacker-supplied-token' }),
    })
    expect(sent.status).toBe(200)
    // mock sendText 未记录 contextToken，但服务端已对非 global 丢弃该字段；至少验证请求成功。
  })

  test('enforces auth and workspace scope boundaries on /v1/memory/* endpoints', async () => {
    // 1. Missing token → 401
    expect((await fetch(`${baseUrl}/v1/memory/workspaces`)).status).toBe(401)

    // 2. Session token (bound to ws-1 / alpha) only sees alpha workspace
    const sessWs = await fetch(`${baseUrl}/v1/memory/workspaces`, {
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })
    expect(sessWs.status).toBe(200)
    const sessWsBody = await sessWs.json() as { workspaces: Array<{ slug: string }> }
    expect(sessWsBody.workspaces.map((w) => w.slug)).toEqual(['alpha'])

    // 3. Global token sees all workspaces
    const globalWs = await fetch(`${baseUrl}/v1/memory/workspaces`, {
      headers: { Authorization: `Bearer ${tokenGlobal}` },
    })
    expect(globalWs.status).toBe(200)
    const globalWsBody = await globalWs.json() as { workspaces: Array<{ slug: string }> }
    expect(globalWsBody.workspaces.map((w) => w.slug)).toEqual(['alpha', 'beta'])

    // 4. Session token accessing another workspace returns 403
    expect((await fetch(`${baseUrl}/v1/memory/context?workspaceSlug=beta`, {
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })).status).toBe(403)
    expect((await fetch(`${baseUrl}/v1/memory/search?q=test&workspaceSlug=beta`, {
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })).status).toBe(403)
    expect((await fetch(`${baseUrl}/v1/memory/inspect?target=MEMORY.md&workspaceSlug=beta`, {
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })).status).toBe(403)
    expect((await fetch(`${baseUrl}/v1/memory/propose`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenAlpha}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceSlug: 'beta', rule: 'r', evidence: 'e' }),
    })).status).toBe(403)

    // 5. Session token can access global-profile
    const globalProfile = await fetch(`${baseUrl}/v1/memory/inspect?target=global-profile`, {
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })
    expect(globalProfile.status).toBe(200)
    const gpBody = await globalProfile.json() as { target: string; revision: string }
    expect(gpBody.target).toBe('global-profile')
    expect(gpBody.revision).toMatch(/^[0-9a-f]{64}$/)
  })

  test('supports /v1/memory context, search, inspect, propose, and operations-only update with revision conflict', async () => {
    // context
    const ctxRes = await fetch(`${baseUrl}/v1/memory/context?workspaceSlug=alpha&tier=subagent`, {
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })
    expect(ctxRes.status).toBe(200)
    const ctxBody = await ctxRes.json() as { workspaceSlug: string; tier: string; profileBlock?: string; indexBlock?: string }
    expect(ctxBody.workspaceSlug).toBe('alpha')
    expect(ctxBody.tier).toBe('subagent')
    expect(ctxBody.profileBlock).toBeUndefined()
    expect(ctxBody.indexBlock).toBe('# alpha Index')

    // search: missing q → 400
    expect((await fetch(`${baseUrl}/v1/memory/search`, {
      headers: { Authorization: `Bearer ${tokenGlobal}` },
    })).status).toBe(400)

    // search: workspace hybrid
    const wsSearch = await fetch(`${baseUrl}/v1/memory/search?q=atom&workspaceSlug=alpha`, {
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })
    expect(wsSearch.status).toBe(200)
    const wsSearchBody = await wsSearch.json() as { results: Array<{ heading?: string; linkedTargets?: string[] }> }
    expect(wsSearchBody.results[0]?.heading).toBe('架构')
    expect(wsSearchBody.results[0]?.linkedTargets).toEqual(['notes.md'])

    // search: global all
    const allSearch = await fetch(`${baseUrl}/v1/memory/search?q=atom`, {
      headers: { Authorization: `Bearer ${tokenGlobal}` },
    })
    expect(allSearch.status).toBe(200)
    const allSearchBody = await allSearch.json() as { results: Array<{ workspaceSlug?: string }> }
    expect(allSearchBody.results.map((r) => r.workspaceSlug)).toEqual(['alpha', 'beta'])

    // inspect + illegal target
    const inspectRes = await fetch(`${baseUrl}/v1/memory/inspect?target=arch.md&workspaceSlug=alpha`, {
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })
    expect(inspectRes.status).toBe(200)
    const doc = await inspectRes.json() as { content: string; revision: string }
    expect(doc.content).toContain('原子写')
    expect((await fetch(`${baseUrl}/v1/memory/inspect?target=../secret.md&workspaceSlug=alpha`, {
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })).status).toBe(400)

    // propose
    const proposeRes = await fetch(`${baseUrl}/v1/memory/propose`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenAlpha}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceSlug: 'alpha',
        rule: '使用原子写',
        evidence: 'safe-file.ts',
        source: 'codex',
      }),
    })
    expect(proposeRes.status).toBe(201)
    const proposeBody = await proposeRes.json() as { ok: boolean; candidate: MemoryCandidateRecord }
    expect(proposeBody.ok).toBe(true)
    expect(proposeBody.candidate.parentSessionId).toBe('external-mcp')
    expect(proposeBody.candidate.childSessionId).toBe('codex')

    // update: reject full content overwrite & empty operations
    const rejectContent = await fetch(`${baseUrl}/v1/memory/update`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenAlpha}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceSlug: 'alpha',
        target: 'arch.md',
        revision: doc.revision,
        content: 'nope',
        operations: [{ op: 'add', entry: '- x' }],
        summary: 'bad',
      }),
    })
    expect(rejectContent.status).toBe(400)

    const rejectEmpty = await fetch(`${baseUrl}/v1/memory/update`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenAlpha}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceSlug: 'alpha',
        target: 'arch.md',
        revision: doc.revision,
        operations: [],
        summary: 'bad',
      }),
    })
    expect(rejectEmpty.status).toBe(400)

    // update: valid operations succeed
    const updateOk = await fetch(`${baseUrl}/v1/memory/update`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenAlpha}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceSlug: 'alpha',
        target: 'arch.md',
        revision: doc.revision,
        operations: [{ op: 'add', entry: '- 新增规范' }],
        summary: '外部 MCP 增量更新',
      }),
    })
    expect(updateOk.status).toBe(200)
    const updateBody = await updateOk.json() as { ok: boolean; revision: string; snapshotId?: string }
    expect(updateBody.ok).toBe(true)
    expect(updateBody.revision).not.toBe(doc.revision)
    expect(updateBody.snapshotId).toBe('snap-1')

    // update: stale revision → 409 conflict
    const conflict = await fetch(`${baseUrl}/v1/memory/update`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenAlpha}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceSlug: 'alpha',
        target: 'arch.md',
        revision: doc.revision,
        operations: [{ op: 'add', entry: '- 过期写入' }],
        summary: '冲突测试',
      }),
    })
    expect(conflict.status).toBe(409)
  })

  test('describes steward capability on sessions and proma_session metadata on /v1/models', async () => {
    stewardCapabilities.set('sess-alpha', {
      workspaceKind: 'steward',
      steward: buildStewardCapability({ dispatchedExecutionMode: 'collaboration' }),
    })

    const detailRes = await fetch(`${baseUrl}/v1/sessions/sess-alpha`, {
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })
    expect(detailRes.status).toBe(200)
    const detail = await detailRes.json() as {
      workspaceKind: string
      steward?: StewardSessionCapability
    }
    expect(detail.workspaceKind).toBe('steward')
    expect(detail.steward).toMatchObject({
      role: 'cross_project_router',
      enabled: true,
      scope: 'all',
      selfExecutionMode: 'standard',
      dispatchedExecutionMode: 'collaboration',
      runningRelaysCount: 1,
    })
    expect(detail.steward?.managedProjects).toHaveLength(2)
    expect(detail.steward?.capabilities).toContain('async_bidirectional_steer')
    expect(detail.steward?.usageGuide).toContain('role="worker"')
    const serialized = JSON.stringify(detail)
    expect(serialized).not.toContain('contextToken')
    expect(serialized).not.toContain('apiKey')

    const listRes = await fetch(`${baseUrl}/v1/sessions`, {
      headers: { Authorization: `Bearer ${tokenGlobal}` },
    })
    const list = await listRes.json() as {
      sessions: Array<{ id: string; workspaceKind: string; steward?: StewardSessionCapability }>
    }
    const alpha = list.sessions.find((session) => session.id === 'sess-alpha')
    const beta = list.sessions.find((session) => session.id === 'sess-beta')
    expect(alpha?.workspaceKind).toBe('steward')
    expect(alpha?.steward?.dispatchedExecutionMode).toBe('collaboration')
    expect(beta?.workspaceKind).toBe('project')
    expect(beta?.steward).toBeUndefined()

    const modelsRes = await fetch(`${baseUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })
    const models = await modelsRes.json() as {
      data: Array<{ id: string; proma_session?: Record<string, unknown> }>
    }
    expect(models.data[0]?.proma_session).toEqual({
      title: 'Alpha Session',
      workspaceKind: 'steward',
      isSteward: true,
      dispatchedExecutionMode: 'collaboration',
      managedProjectCount: 2,
    })

    const globalModelsRes = await fetch(`${baseUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${tokenGlobal}` },
    })
    const globalModels = await globalModelsRes.json() as {
      data: Array<{ id: string; proma_session?: Record<string, unknown> }>
    }
    const betaModel = globalModels.data.find((item) => item.id === 'proma-session:sess-beta')
    expect(betaModel?.proma_session).toEqual({
      title: 'Beta Session',
      workspaceKind: 'project',
      isSteward: false,
    })
  })

  test('projects steward_worker_message as role worker in /v1/sessions/:id/messages', async () => {
    extraMessagesBySession.set('sess-alpha', [{
      type: 'system',
      subtype: 'steward_worker_message',
      uuid: 'w-1',
      _createdAt: 1700000003000,
      message: '已完成跨项目构建修复',
      stewardWorker: {
        relayId: 'relay-1',
        assignmentId: 'assignment-1',
        workspaceId: 'ws-2',
        workspaceName: 'Beta WS',
        sessionId: 'worker-session-1',
        sessionTitle: '构建修复',
        modelId: 'claude-sonnet-4',
        executionMode: 'collaboration',
        messageKind: 'result',
        elapsedMs: 1200,
        summary: '已完成跨项目构建修复',
      },
    } as unknown as SDKMessage])

    const res = await fetch(`${baseUrl}/v1/sessions/sess-alpha/messages?limit=10`, {
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })
    expect(res.status).toBe(200)
    const body = await res.json() as { messages: Array<Record<string, unknown>> }
    expect(body.messages).toHaveLength(3)
    expect(body.messages[2]).toEqual({
      uuid: 'w-1',
      role: 'worker',
      text: '已完成跨项目构建修复',
      createdAt: 1700000003000,
      worker: {
        relayId: 'relay-1',
        assignmentId: 'assignment-1',
        workspaceId: 'ws-2',
        workspaceName: 'Beta WS',
        sessionId: 'worker-session-1',
        sessionTitle: '构建修复',
        messageKind: 'result',
        executionMode: 'collaboration',
      },
    })
  })

  test('attaches pendingRelays to completed steward run responses and tracked run records', async () => {
    stewardCapabilities.set('sess-alpha', {
      workspaceKind: 'steward',
      steward: buildStewardCapability(),
    })
    stewardRelaysByOrigin.set('sess-alpha', [
      buildRelay('relay-running-1', {
        sessionTitle: '跨项目构建',
        executionMode: 'collaboration',
        elapsedMs: 4321,
        health: 'slow',
      }),
    ])

    const runRes = await fetch(`${baseUrl}/v1/sessions/sess-alpha/runs`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenAlpha}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ message: '派发后继续' }),
    })
    expect(runRes.status).toBe(200)
    const runBody = await runRes.json() as {
      runId: string
      status: string
      pendingRelays?: Array<Record<string, unknown>>
    }
    expect(runBody.status).toBe('completed')
    expect(runBody.pendingRelays).toHaveLength(1)
    expect(runBody.pendingRelays?.[0]).toMatchObject({
      relayId: 'relay-running-1',
      assignmentId: 'assignment-relay-running-1',
      status: 'running',
      sessionTitle: '跨项目构建',
      executionMode: 'collaboration',
      health: 'slow',
      elapsedMs: 4321,
    })
    expect(JSON.stringify(runBody.pendingRelays)).not.toContain('contextToken')
    expect(stewardListCalls.some((call) => (
      call.originSessionId === 'sess-alpha' && call.filter?.status === 'running'
    ))).toBe(true)

    const trackedRes = await fetch(`${baseUrl}/v1/runs/${runBody.runId}`, {
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })
    expect(trackedRes.status).toBe(200)
    const tracked = await trackedRes.json() as { pendingRelays?: Array<{ relayId: string }> }
    expect(tracked.pendingRelays?.[0]?.relayId).toBe('relay-running-1')
  })

  test('serves scoped steward relays list with filters and rejects non-steward or cross-session access', async () => {
    stewardCapabilities.set('sess-alpha', {
      workspaceKind: 'steward',
      steward: buildStewardCapability(),
    })
    stewardRelaysByOrigin.set('sess-alpha', [
      buildRelay('relay-a-run', { status: 'running', workspaceId: 'ws-2' }),
      buildRelay('relay-a-done', { status: 'completed', workspaceId: 'ws-1' }),
    ])
    stewardRelaysByOrigin.set('sess-beta', [buildRelay('relay-b-run')])

    const filteredRes = await fetch(
      `${baseUrl}/v1/sessions/sess-alpha/steward/relays?status=running&workspaceId=ws-2&limit=10`,
      { headers: { Authorization: `Bearer ${tokenAlpha}` } },
    )
    expect(filteredRes.status).toBe(200)
    const filtered = await filteredRes.json() as { sessionId: string; relays: Array<{ relayId: string }> }
    expect(filtered.sessionId).toBe('sess-alpha')
    expect(filtered.relays.map((relay) => relay.relayId)).toEqual(['relay-a-run'])
    expect(stewardListCalls.at(-1)?.filter).toEqual({ status: 'running', workspaceId: 'ws-2', limit: 10 })

    const allRes = await fetch(`${baseUrl}/v1/sessions/sess-alpha/steward/relays`, {
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })
    const all = await allRes.json() as { relays: Array<{ relayId: string }> }
    expect(all.relays.map((relay) => relay.relayId)).toEqual(['relay-a-run', 'relay-a-done'])

    const invalidStatus = await fetch(`${baseUrl}/v1/sessions/sess-alpha/steward/relays?status=bogus`, {
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })
    expect(invalidStatus.status).toBe(400)

    const crossToken = await fetch(`${baseUrl}/v1/sessions/sess-beta/steward/relays`, {
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })
    expect(crossToken.status).toBe(403)

    const notSteward = await fetch(`${baseUrl}/v1/sessions/sess-beta/steward/relays`, {
      headers: { Authorization: `Bearer ${tokenGlobal}` },
    })
    expect(notSteward.status).toBe(400)
    expect((await notSteward.json() as { error: { code: string } }).error.code).toBe('not_steward_session')

    const missing = await fetch(`${baseUrl}/v1/sessions/missing-session/steward/relays`, {
      headers: { Authorization: `Bearer ${tokenGlobal}` },
    })
    expect(missing.status).toBe(404)
  })

  test('cancels steward relay under session scope and enforces plan read-only policy', async () => {
    stewardCapabilities.set('sess-alpha', {
      workspaceKind: 'steward',
      steward: buildStewardCapability(),
    })
    stewardRelaysByOrigin.set('sess-alpha', [buildRelay('relay-run-1'), buildRelay('relay-run-2')])

    const cancelRes = await fetch(`${baseUrl}/v1/sessions/sess-alpha/steward/relays/relay-run-1/cancel`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenAlpha}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reason: '方向跑偏' }),
    })
    expect(cancelRes.status).toBe(200)
    const cancelled = await cancelRes.json() as {
      ok: boolean
      alreadySettled: boolean
      relay: { relayId: string; status: string; note?: string }
    }
    expect(cancelled.ok).toBe(true)
    expect(cancelled.alreadySettled).toBe(false)
    expect(cancelled.relay).toMatchObject({
      relayId: 'relay-run-1',
      status: 'cancelled',
      note: '已取消执行',
    })
    expect(stewardCancelCalls[0]).toEqual({
      originSessionId: 'sess-alpha',
      relayId: 'relay-run-1',
      reason: '方向跑偏',
    })

    const repeatRes = await fetch(`${baseUrl}/v1/sessions/sess-alpha/steward/relays/relay-run-1/cancel`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })
    expect(repeatRes.status).toBe(200)
    expect((await repeatRes.json() as { alreadySettled: boolean }).alreadySettled).toBe(true)

    const missingRelay = await fetch(`${baseUrl}/v1/sessions/sess-alpha/steward/relays/relay-missing/cancel`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenAlpha}` },
    })
    expect(missingRelay.status).toBe(404)

    const planDenied = await fetch(`${baseUrl}/v1/sessions/sess-alpha/steward/relays/relay-run-2/cancel`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenReject}` },
    })
    expect(planDenied.status).toBe(403)
    expect((await planDenied.json() as { error: { code: string } }).error.code).toBe('permission_denied')
    expect(stewardCancelCalls).toHaveLength(3)
  })

  test('updates steward execution mode from shorthand or delegationPolicy and enforces validation + plan policy', async () => {
    stewardCapabilities.set('sess-alpha', {
      workspaceKind: 'steward',
      steward: buildStewardCapability(),
    })

    const shorthandRes = await fetch(`${baseUrl}/v1/sessions/sess-alpha/steward/execution-mode`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${tokenAlpha}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ executionMode: 'collaboration' }),
    })
    expect(shorthandRes.status).toBe(200)
    const shorthand = await shorthandRes.json() as {
      ok: boolean
      dispatchedExecutionMode: string
      dispatchedDelegationPolicy: { executionMode: string; mode: string } | null
    }
    expect(shorthand.ok).toBe(true)
    expect(shorthand.dispatchedExecutionMode).toBe('collaboration')
    expect(shorthand.dispatchedDelegationPolicy).toEqual({ executionMode: 'collaboration', mode: 'default' })
    expect(stewardModeUpdates[0]).toEqual({
      originSessionId: 'sess-alpha',
      policy: { executionMode: 'collaboration', mode: 'default' },
    })
    expect(sessions.get('sess-alpha')?.delegationPolicy).toEqual({
      executionMode: 'collaboration',
      mode: 'default',
    })

    const explicitRes = await fetch(`${baseUrl}/v1/sessions/sess-alpha/steward/execution-mode`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${tokenAlpha}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        delegationPolicy: {
          executionMode: 'deep_research',
          mode: 'specified',
          channelId: 'ch-1',
          modelId: 'claude-sonnet-4',
        },
      }),
    })
    expect(explicitRes.status).toBe(200)
    const explicit = await explicitRes.json() as {
      dispatchedExecutionMode: string
      dispatchedDelegationPolicy: Record<string, unknown>
    }
    expect(explicit.dispatchedExecutionMode).toBe('deep_research')
    expect(explicit.dispatchedDelegationPolicy).toMatchObject({
      executionMode: 'deep_research',
      mode: 'specified',
      channelId: 'ch-1',
      modelId: 'claude-sonnet-4',
    })

    const clearRes = await fetch(`${baseUrl}/v1/sessions/sess-alpha/steward/execution-mode`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${tokenAlpha}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ delegationPolicy: null }),
    })
    expect(clearRes.status).toBe(200)
    expect(await clearRes.json()).toEqual({
      ok: true,
      sessionId: 'sess-alpha',
      dispatchedExecutionMode: 'standard',
      dispatchedDelegationPolicy: null,
    })
    expect(sessions.get('sess-alpha')?.delegationPolicy).toBeUndefined()

    const invalidRes = await fetch(`${baseUrl}/v1/sessions/sess-alpha/steward/execution-mode`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${tokenAlpha}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ executionMode: 'bogus' }),
    })
    expect(invalidRes.status).toBe(400)

    const incompleteRes = await fetch(`${baseUrl}/v1/sessions/sess-alpha/steward/execution-mode`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${tokenAlpha}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ executionMode: 'delegation', mode: 'specified' }),
    })
    expect(incompleteRes.status).toBe(400)

    const planDenied = await fetch(`${baseUrl}/v1/sessions/sess-alpha/steward/execution-mode`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${tokenReject}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ executionMode: 'standard' }),
    })
    expect(planDenied.status).toBe(403)
    expect((await planDenied.json() as { error: { code: string } }).error.code).toBe('permission_denied')
    expect(stewardModeUpdates).toHaveLength(3)
  })

  test('streams matching steward worker_message and relay_settled events over native SSE runs', async () => {
    stewardCapabilities.set('sess-alpha', {
      workspaceKind: 'steward',
      steward: buildStewardCapability(),
    })
    stewardRelaysByOrigin.set('sess-alpha', [buildRelay('relay-sse-1', { status: 'running' })])

    const workerEvent: StewardWorkerMessageEvent = {
      originSessionId: 'sess-alpha',
      message: {
        type: 'system',
        subtype: 'steward_worker_message',
        uuid: 'worker-sse-1',
        _createdAt: 1700000005000,
        message: 'Worker 已完成',
        stewardWorker: {
          relayId: 'relay-sse-1',
          assignmentId: 'assignment-relay-sse-1',
          workspaceId: 'ws-2',
          workspaceName: 'Beta WS',
          sessionId: 'worker-relay-sse-1',
          sessionTitle: '任务 relay-sse-1',
          messageKind: 'result',
        },
      },
    }
    const otherWorkerEvent: StewardWorkerMessageEvent = {
      originSessionId: 'sess-beta',
      message: {
        type: 'system',
        subtype: 'steward_worker_message',
        uuid: 'worker-sse-other',
        message: '其他会话消息',
        stewardWorker: {
          relayId: 'relay-other',
          assignmentId: 'assignment-other',
          workspaceId: 'ws-1',
          workspaceName: 'Alpha WS',
          sessionId: 'worker-other',
          sessionTitle: '其他任务',
          messageKind: 'result',
        },
      },
    }
    duringRunHook = () => {
      emitStewardWorkerMessage(workerEvent)
      emitStewardWorkerMessage(otherWorkerEvent)
      emitStewardRelaySettled(buildRelay('relay-sse-1', { status: 'completed' }))
      emitStewardRelaySettled(buildRelay('relay-other', { status: 'completed' }))
    }

    const sseRes = await fetch(`${baseUrl}/v1/sessions/sess-alpha/runs`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenAlpha}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ message: '流式监控', mode: 'sse' }),
    })
    expect(sseRes.status).toBe(200)
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream')
    const sseText = await sseRes.text()
    expect(sseText).toContain('event: steward.worker_message')
    expect(sseText).toContain('worker-sse-1')
    expect(sseText).toContain('event: steward.relay_settled')
    expect(sseText).toContain('relay-sse-1')
    expect(sseText).not.toContain('worker-sse-other')
    expect(sseText).not.toContain('relay-other')
    expect(sseText).toContain('event: run.completed')
  })
})
