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
    expect((globalList?.result as { tools: Array<{ name: string }> }).tools).toHaveLength(8)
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
