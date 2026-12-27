import { describe, expect, test } from 'bun:test'
import { handleMcpRequest, type McpSessionBridge } from './mcp'

function createMockBridge(): McpSessionBridge & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    async resolveSessionId() {
      return 'sess-bound'
    },
    async listSessions(limit, workspaceId) {
      calls.push(`listSessions:${limit}:${workspaceId ?? ''}`)
      return { sessions: [{ id: 'sess-bound', title: 'Bound Session' }] }
    },
    async createSession(input) {
      calls.push(`createSession:${input.title ?? ''}:${input.workspaceId ?? ''}`)
      return { id: 'sess-new', title: input.title ?? 'New Session' }
    },
    async getSession(sessionId) {
      calls.push(`getSession:${sessionId}`)
      return { id: sessionId, title: 'Bound Session', busy: false }
    },
    async getMessages(sessionId, limit) {
      calls.push(`getMessages:${sessionId}:${limit}`)
      return { sessionId, messages: [{ role: 'assistant', text: 'hi' }] }
    },
    async sendMessage(sessionId, message, timeoutMs) {
      calls.push(`sendMessage:${sessionId}:${message}:${timeoutMs ?? 'default'}`)
      return {
        runId: 'r-1',
        sessionId,
        status: 'completed',
        text: `Reply to: ${message}`,
        durationMs: 42,
      }
    },
    async stopSession(sessionId) {
      calls.push(`stopSession:${sessionId}`)
      return { ok: true, sessionId }
    },
    async getWeChatStatus() {
      calls.push('getWeChatStatus')
      return { status: 'connected', bindings: [{ chatId: 'wx-1', sessionId: 'sess-bound' }] }
    },
    async sendWeChat(params) {
      calls.push(`sendWeChat:${params.chatId ?? ''}:${params.sessionId ?? ''}:${params.text}`)
      return { ok: true, chatId: params.chatId ?? 'wx-1' }
    },
    async listStewardRelays(sessionId, opts) {
      calls.push(`listStewardRelays:${sessionId}:${opts?.status ?? ''}:${opts?.workspaceId ?? ''}:${opts?.limit ?? ''}`)
      return {
        sessionId,
        relays: [{ relayId: 'relay-1', assignmentId: 'as-1', status: opts?.status ?? 'running', sessionTitle: '任务一' }],
      }
    },
    async cancelStewardRelay(sessionId, relayId, reason) {
      calls.push(`cancelStewardRelay:${sessionId}:${relayId}:${reason ?? ''}`)
      return { ok: true, relay: { relayId, status: 'cancelled' }, alreadySettled: false }
    },
    async setStewardExecutionMode(sessionId, body) {
      calls.push(`setStewardExecutionMode:${sessionId}:${String(body.executionMode ?? '')}:${String(body.channelId ?? '')}:${String(body.maxConcurrent ?? '')}:${String(body.thinkingLevel ?? '')}`)
      return {
        ok: true,
        sessionId,
        dispatchedExecutionMode: body.executionMode,
        dispatchedDelegationPolicy: null,
      }
    },
  }
}

describe('proma mcp stdio protocol', () => {
  test('handles initialize, ping, notifications, and tools/list', async () => {
    const bridge = createMockBridge()

    const init = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' },
    }, bridge)
    expect(init?.id).toBe(1)
    expect((init?.result as { serverInfo?: { name?: string } })?.serverInfo?.name).toBe('proma-session-mcp')

    const notif = await handleMcpRequest({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    }, bridge)
    expect(notif).toBeNull()

    const ping = await handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'ping' }, bridge)
    expect(ping?.result).toEqual({})

    const list = await handleMcpRequest({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, bridge)
    const tools = (list?.result as { tools: Array<{ name: string }> }).tools
    expect(tools.map((t) => t.name)).toEqual([
      'proma_list_sessions',
      'proma_create_session',
      'proma_send_message',
      'proma_get_session',
      'proma_get_messages',
      'proma_stop_session',
      'proma_wechat_status',
      'proma_wechat_send',
    ])
  })

  test('executes all 8 tools, explicit sessionId override, and validates empty inputs', async () => {
    const bridge = createMockBridge()

    const listRes = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'proma_list_sessions', arguments: { limit: 10, workspaceId: 'ws-1' } },
    }, bridge)
    expect((listRes?.result as { content: Array<{ text: string }> }).content[0]?.text).toContain('sess-bound')

    const createRes = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'proma_create_session', arguments: { title: 'Worker 1' } },
    }, bridge)
    expect((createRes?.result as { content: Array<{ text: string }> }).content[0]?.text).toContain('sess-new')

    const sendRes = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'proma_send_message',
        arguments: { sessionId: 'sess-new', message: '检查构建状态', timeoutSeconds: 30 },
      },
    }, bridge)
    const sendContent = (sendRes?.result as { content: Array<{ text: string }> }).content[0]?.text
    expect(sendContent).toBe('Reply to: 检查构建状态')

    const emptyRes = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'proma_send_message', arguments: { message: '   ' } },
    }, bridge)
    expect((emptyRes?.result as { isError?: boolean }).isError).toBe(true)

    const sessionRes = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'proma_get_session', arguments: {} },
    }, bridge)
    expect((sessionRes?.result as { content: Array<{ text: string }> }).content[0]?.text).toContain('Bound Session')

    const msgRes = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: { name: 'proma_get_messages', arguments: { limit: 15 } },
    }, bridge)
    expect((msgRes?.result as { content: Array<{ text: string }> }).content[0]?.text).toContain('"hi"')

    const stopRes = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: { name: 'proma_stop_session', arguments: {} },
    }, bridge)
    expect((stopRes?.result as { content: Array<{ text: string }> }).content[0]?.text).toContain('"ok": true')

    const wxStatus = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 15,
      method: 'tools/call',
      params: { name: 'proma_wechat_status', arguments: {} },
    }, bridge)
    expect((wxStatus?.result as { content: Array<{ text: string }> }).content[0]?.text).toContain('connected')

    const wxSend = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 16,
      method: 'tools/call',
      params: { name: 'proma_wechat_send', arguments: { text: '任务已完成', sessionId: 'sess-bound' } },
    }, bridge)
    expect((wxSend?.result as { content: Array<{ text: string }> }).content[0]?.text).toContain('wx-1')

    expect(bridge.calls).toEqual([
      'listSessions:10:ws-1',
      'createSession:Worker 1:',
      'sendMessage:sess-new:检查构建状态:30000',
      'getSession:sess-bound',
      'getMessages:sess-bound:15',
      'stopSession:sess-bound',
      'getWeChatStatus',
      'sendWeChat::sess-bound:任务已完成',
    ])
  })

  test('negotiates unknown protocol version and hides global-only tool for session-scoped keys', async () => {
    const bridge = createMockBridge()
    const initRes = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '9999-01-01' },
    }, bridge)
    expect((initRes?.result as { protocolVersion: string }).protocolVersion).toBe('2024-11-05')

    const scopedBridge: McpSessionBridge = { ...bridge, getTokenScope: async () => 'session' }
    const scopedList = await handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, scopedBridge)
    const scopedTools = (scopedList?.result as { tools: Array<{ name: string }> }).tools
    expect(scopedTools.map((tool) => tool.name)).not.toContain('proma_create_session')
    expect(scopedTools).toHaveLength(7)

    const globalList = await handleMcpRequest(
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      { ...bridge, getTokenScope: async () => 'global' },
    )
    const globalTools = (globalList?.result as { tools: Array<{ name: string }> }).tools
    expect(globalTools).toHaveLength(11)
    expect(globalTools.map((tool) => tool.name)).toEqual(expect.arrayContaining([
      'proma_steward_list_relays',
      'proma_steward_cancel_relay',
      'proma_steward_set_execution_mode',
    ]))
  })
})

describe('proma mcp 智能会话能力感知与控制', () => {
  const stewardCapability = {
    role: 'cross_project_router' as const,
    enabled: true,
    scope: 'selected' as const,
    selfExecutionMode: 'standard' as const,
    dispatchedExecutionMode: 'collaboration' as const,
    managedProjects: [{ id: 'ws-1', name: '项目甲', runningSessionCount: 1 }],
    runningRelaysCount: 2,
    capabilities: ['cross_project_dispatch', 'async_bidirectional_steer'],
    usageGuide: '智能会话异步派发指引',
  }

  test('Given 智能会话 When initialize Then 返回精炼中文 instructions', async () => {
    const bridge: McpSessionBridge = {
      ...createMockBridge(),
      getStewardCapability: async () => ({
        isSteward: true,
        sessionId: 'sess-bound',
        steward: stewardCapability,
      }),
    }
    const resp = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' },
    }, bridge)
    const result = resp?.result as { instructions?: string; serverInfo?: { name: string } }
    expect(result.serverInfo?.name).toBe('proma-session-mcp')
    const instructions = result.instructions ?? ''
    expect(instructions).toContain('智能会话（跨项目调度中枢）')
    expect(instructions).toContain('standard 标准模式')
    expect(instructions).toContain('项目甲')
    expect(instructions).toContain('collaboration')
    expect(instructions).toContain('role: "worker"')
    expect(instructions).toContain('pendingRelays')
    expect(instructions).toContain('proma_steward_list_relays')
    expect(instructions).toContain('proma_steward_cancel_relay')
    expect(instructions).toContain('proma_steward_set_execution_mode')
  })

  test('Given 普通单会话 When initialize 与 tools/list Then 不返回 Steward instructions 且隐藏 3 个工具', async () => {
    const bridge: McpSessionBridge = {
      ...createMockBridge(),
      getTokenScope: async () => 'session',
      getStewardCapability: async () => ({ isSteward: false, sessionId: 'sess-bound' }),
    }
    const init = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' }, bridge)
    expect((init?.result as { instructions?: string }).instructions).toBeUndefined()

    const list = await handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, bridge)
    const tools = (list?.result as { tools: Array<{ name: string; description: string }> }).tools
    expect(tools.map((tool) => tool.name)).not.toContain('proma_steward_list_relays')
    expect(tools.map((tool) => tool.name)).not.toContain('proma_steward_cancel_relay')
    expect(tools.map((tool) => tool.name)).not.toContain('proma_steward_set_execution_mode')
    expect(tools).toHaveLength(7)
    const sendTool = tools.find((tool) => tool.name === 'proma_send_message')
    expect(sendTool?.description).not.toContain('跨项目派发')
    expect(sendTool?.description).not.toContain('pendingRelays')
  })

  test('Given 智能会话或全局 Key When tools/list Then 暴露 3 个 Steward 工具并增强说明', async () => {
    const sessionBridge: McpSessionBridge = {
      ...createMockBridge(),
      getTokenScope: async () => 'session',
      getStewardCapability: async () => ({
        isSteward: true,
        sessionId: 'sess-bound',
        steward: stewardCapability,
      }),
    }
    const sessionList = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, sessionBridge)
    const sessionTools = (sessionList?.result as { tools: Array<{ name: string; description: string }> }).tools
    expect(sessionTools.map((tool) => tool.name)).toEqual(expect.arrayContaining([
      'proma_send_message',
      'proma_get_messages',
      'proma_steward_list_relays',
      'proma_steward_cancel_relay',
      'proma_steward_set_execution_mode',
    ]))
    expect(sessionTools.map((tool) => tool.name)).not.toContain('proma_create_session')
    expect(sessionTools).toHaveLength(10)
    const sendTool = sessionTools.find((tool) => tool.name === 'proma_send_message')
    expect(sendTool?.description).toContain('跨项目派发')
    expect(sendTool?.description).toContain('pendingRelays')
    const messagesTool = sessionTools.find((tool) => tool.name === 'proma_get_messages')
    expect(messagesTool?.description).toContain('role: "worker"')

    const globalBridge: McpSessionBridge = {
      ...createMockBridge(),
      getTokenScope: async () => 'global',
    }
    const globalList = await handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, globalBridge)
    const globalTools = (globalList?.result as { tools: Array<{ name: string }> }).tools
    expect(globalTools).toHaveLength(11)
    expect(globalTools.map((tool) => tool.name)).toEqual(expect.arrayContaining([
      'proma_create_session',
      'proma_steward_list_relays',
      'proma_steward_cancel_relay',
      'proma_steward_set_execution_mode',
    ]))
  })

  test('Given 桥接未实现 getStewardCapability When 全局 Key 会话列表含智能会话 Then initialize 仍能识别并返回 instructions', async () => {
    const bridge: McpSessionBridge = {
      ...createMockBridge(),
      getTokenScope: async () => 'global',
      listSessions: async () => ({
        sessions: [
          { id: 'sess-normal', title: '普通会话', workspaceKind: 'project' },
          { id: 'sess-steward', title: '智能会话', workspaceKind: 'steward', steward: stewardCapability },
        ],
      }),
    }
    const init = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' }, bridge)
    const instructions = (init?.result as { instructions?: string }).instructions ?? ''
    expect(instructions).toContain('智能会话（跨项目调度中枢）')
    expect(instructions).toContain('项目甲')
    expect(instructions).toContain('collaboration')
  })

  test('Given 握手时能力查询异常 When initialize 与 tools/list Then 优雅降级不阻断', async () => {
    const bridge: McpSessionBridge = {
      ...createMockBridge(),
      getStewardCapability: async () => {
        throw new Error('network down')
      },
    }
    const init = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' },
    }, bridge)
    expect((init?.result as { protocolVersion: string }).protocolVersion).toBe('2024-11-05')
    expect((init?.result as { instructions?: string }).instructions).toBeUndefined()
    const list = await handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, bridge)
    const tools = (list?.result as { tools: Array<{ name: string }> }).tools
    expect(tools).toHaveLength(8)
    expect(tools.map((tool) => tool.name)).not.toContain('proma_steward_list_relays')
  })

  test('Given 智能会话工具 When tools/call Then 透传列表/取消/执行模式并在 send_message 附带 pendingRelays 提示', async () => {
    const bridge: McpSessionBridge = {
      ...createMockBridge(),
      getTokenScope: async () => 'session',
      getStewardCapability: async () => ({
        isSteward: true,
        sessionId: 'sess-bound',
        steward: stewardCapability,
      }),
    }

    const listRes = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'proma_steward_list_relays',
        arguments: { status: 'running', workspaceId: 'ws-1', limit: 5 },
      },
    }, bridge)
    const listText = (listRes?.result as { content: Array<{ text: string }> }).content[0]?.text ?? ''
    expect(listText).toContain('relay-1')

    const cancelRes = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'proma_steward_cancel_relay',
        arguments: { relayId: 'relay-1', reason: '方向跑偏' },
      },
    }, bridge)
    expect((cancelRes?.result as { content: Array<{ text: string }> }).content[0]?.text).toContain('cancelled')

    const modeRes = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'proma_steward_set_execution_mode',
        arguments: {
          executionMode: 'collaboration',
          mode: 'default',
          channelId: 'ch-1',
          maxConcurrent: 3,
          thinkingLevel: 'high',
        },
      },
    }, bridge)
    const modeText = (modeRes?.result as { content: Array<{ text: string }> }).content[0]?.text ?? ''
    expect(modeText).toContain('collaboration')

    const invalidMode = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'proma_steward_set_execution_mode',
        arguments: { executionMode: 'bogus' },
      },
    }, bridge)
    expect((invalidMode?.result as { isError?: boolean }).isError).toBe(true)

    const bridgeCalls = (bridge as unknown as { calls: string[] }).calls
    expect(bridgeCalls).toContain('listStewardRelays:sess-bound:running:ws-1:5')
    expect(bridgeCalls).toContain('cancelStewardRelay:sess-bound:relay-1:方向跑偏')
    expect(bridgeCalls).toContain('setStewardExecutionMode:sess-bound:collaboration:ch-1:3:high')

    const pendingBridge: McpSessionBridge = {
      ...bridge,
      sendMessage: async (sessionId) => ({
        runId: 'r-1',
        sessionId,
        status: 'completed',
        text: '已派发到项目',
        durationMs: 12,
        pendingRelays: [{
          relayId: 'relay-1',
          assignmentId: 'as-1',
          workspaceId: 'ws-1',
          sessionId: 'worker-1',
          sessionTitle: '跨项目构建修复',
          status: 'running',
          createdAt: 1700000000000,
          updatedAt: 1700000001000,
        }],
      }),
    }
    const sendRes = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'proma_send_message', arguments: { message: '派发任务' } },
    }, pendingBridge)
    const sendText = (sendRes?.result as { content: Array<{ text: string }> }).content[0]?.text ?? ''
    expect(sendText).toContain('已派发到项目')
    expect(sendText).toContain('pendingRelays')
    expect(sendText).toContain('relay-1')
    expect(sendText).toContain('as-1')
    expect(sendText).toContain('跨项目构建修复')
  })
})

describe('proma mcp 取消在途请求', () => {
  test('Given 长耗时 send_message 正在等待 When 收到 abort signal Then 透传 signal 并返回取消错误', async () => {
    const bridge = createMockBridge()
    let capturedSignal: AbortSignal | undefined
    bridge.sendMessage = async (_sessionId, _message, _timeoutMs, signal) => {
      capturedSignal = signal
      await new Promise<void>((_resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error('aborted'))
          return
        }
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
      return { runId: 'r', sessionId: 's', status: 'cancelled', text: '', durationMs: 0 }
    }

    const controller = new AbortController()
    const pending = handleMcpRequest({
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: { name: 'proma_send_message', arguments: { message: '慢任务' } },
    }, bridge, { signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 0))
    controller.abort()
    const resp = await pending
    expect(capturedSignal).toBe(controller.signal)
    expect(capturedSignal?.aborted).toBe(true)
    const result = resp?.result as { isError?: boolean; content?: Array<{ text?: string }> }
    expect(result.isError).toBe(true)
    expect(result.content?.[0]?.text).toContain('aborted')
  })

  test('Given 已取消的 signal When 调用 send_message Then 直接返回请求已取消且不调用 bridge', async () => {
    const bridge = createMockBridge()
    const controller = new AbortController()
    controller.abort()
    const resp = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 22,
      method: 'tools/call',
      params: { name: 'proma_send_message', arguments: { message: '不应执行' } },
    }, bridge, { signal: controller.signal })
    const result = resp?.result as { isError?: boolean; content?: Array<{ text?: string }> }
    expect(result.isError).toBe(true)
    expect(result.content?.[0]?.text).toContain('请求已取消')
    expect(bridge.calls).toEqual([])
  })
})
