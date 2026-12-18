import { describe, expect, test } from 'bun:test'
import { handleMcpRequest, type McpSessionBridge } from './mcp'

function createMockBridge(): McpSessionBridge & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    async resolveSessionId() {
      return 'sess-bound'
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
      'proma_send_message',
      'proma_get_session',
      'proma_get_messages',
      'proma_stop_session',
    ])
  })

  test('executes all 4 tools and validates empty message', async () => {
    const bridge = createMockBridge()

    const sendRes = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'proma_send_message',
        arguments: { message: '检查构建状态', timeoutSeconds: 30 },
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

    expect(bridge.calls).toEqual([
      'sendMessage:sess-bound:检查构建状态:30000',
      'getSession:sess-bound',
      'getMessages:sess-bound:15',
      'stopSession:sess-bound',
    ])
  })
})
