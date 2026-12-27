import { afterEach, describe, expect, test } from 'bun:test'
import { createInMemoryEventSink } from '@proma/host-platform'
import {
  AGENT_IPC_CHANNELS,
  AUTOMATION_IPC_CHANNELS,
  CHANNEL_IPC_CHANNELS,
  CONTROL_RPC_ERROR_CODES,
  CONTROL_RPC_PATH,
  ControlRpcNotImplementedError,
  DINGTALK_IPC_CHANNELS,
  SLACK_IPC_CHANNELS,
  WECHAT_IPC_CHANNELS,
  type ControlRpcResponse,
  type DaemonHealthResult,
} from '@proma/shared'
import { LocalControlServer } from './local-control-server'

let activeServer: LocalControlServer | null = null

afterEach(async () => {
  if (activeServer) {
    await activeServer.stop()
    activeServer = null
  }
})

describe('@proma/daemon LocalControlServer', () => {
  test('缺失或错误 Token 时返回 401', async () => {
    activeServer = new LocalControlServer({
      transport: 'tcp-loopback',
      endpoint: '127.0.0.1',
      port: 0,
      token: 'secret-token-value',
      mode: 'headless',
    })
    const baseUrl = await activeServer.start()

    const noAuth = await fetch(`${baseUrl}${CONTROL_RPC_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'daemon.health' }),
    })
    expect(noAuth.status).toBe(401)

    const badAuth = await fetch(`${baseUrl}${CONTROL_RPC_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer wrong-token',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'daemon.health' }),
    })
    expect(badAuth.status).toBe(401)
  })

  test('支持内置 daemon.health、自定义 handler 与标准 JSON-RPC 错误码', async () => {
    activeServer = new LocalControlServer({
      transport: 'tcp-loopback',
      endpoint: '127.0.0.1',
      port: 0,
      token: 'valid-token-123',
      mode: 'headless',
    })
    activeServer.registerHandler<{ name: string }, { greeting: string }>('workspace.echo', (params) => ({
      greeting: `hello ${params.name}`,
    }))
    const baseUrl = await activeServer.start()
    const headers = {
      'content-type': 'application/json',
      authorization: 'Bearer valid-token-123',
    }

    const healthRes = await fetch(`${baseUrl}${CONTROL_RPC_PATH}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 'h1', method: 'daemon.health' }),
    })
    expect(healthRes.status).toBe(200)
    const healthJson = (await healthRes.json()) as ControlRpcResponse<DaemonHealthResult>
    expect('result' in healthJson && healthJson.result.ok).toBe(true)

    const echoRes = await fetch(`${baseUrl}${CONTROL_RPC_PATH}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'workspace.echo', params: { name: 'Proma' } }),
    })
    const echoJson = (await echoRes.json()) as ControlRpcResponse<{ greeting: string }>
    expect('result' in echoJson && echoJson.result.greeting).toBe('hello Proma')

    const missingRes = await fetch(`${baseUrl}${CONTROL_RPC_PATH}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'unknown.method' }),
    })
    const missingJson = (await missingRes.json()) as ControlRpcResponse
    expect('error' in missingJson && missingJson.error.code).toBe(CONTROL_RPC_ERROR_CODES.METHOD_NOT_FOUND)
  })

  test('处理器抛出 ControlRpcNotImplementedError 时返回 -32004，其余异常仍为 INTERNAL_ERROR', async () => {
    activeServer = new LocalControlServer({
      transport: 'tcp-loopback',
      endpoint: '127.0.0.1',
      port: 0,
      token: 'valid-token-123',
      mode: 'headless',
    })
    // 用自定义注册的中性方法名验证 -32004 映射（协议清单中已无内置未实现方法）。
    activeServer.registerHandler('test.notImplemented', () => {
      throw new ControlRpcNotImplementedError('test.notImplemented 未实现：仅用于验证错误码映射。')
    })
    activeServer.registerHandler('workspace.boom', () => {
      throw new Error('内部执行失败')
    })
    const baseUrl = await activeServer.start()

    const notImplementedRes = await activeServer.dispatchRpc({ jsonrpc: '2.0', id: 11, method: 'test.notImplemented' })
    expect('error' in notImplementedRes).toBe(true)
    if ('error' in notImplementedRes) {
      expect(notImplementedRes.error.code).toBe(CONTROL_RPC_ERROR_CODES.NOT_IMPLEMENTED)
      expect(notImplementedRes.error.code).toBe(-32004)
      expect(notImplementedRes.error.message).toContain('test.notImplemented 未实现')
    }

    // HTTP 传输路径保持同样映射
    const notImplementedHttpRes = await fetch(`${baseUrl}${CONTROL_RPC_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer valid-token-123',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'test.notImplemented' }),
    })
    const notImplementedJson = (await notImplementedHttpRes.json()) as ControlRpcResponse
    expect('error' in notImplementedJson && notImplementedJson.error.code).toBe(-32004)
    expect('error' in notImplementedJson && notImplementedJson.error.message).toContain('test.notImplemented 未实现')

    const boomRes = await activeServer.dispatchRpc({ jsonrpc: '2.0', id: 13, method: 'workspace.boom' })
    expect('error' in boomRes && boomRes.error.code).toBe(CONTROL_RPC_ERROR_CODES.INTERNAL_ERROR)
  })

  test('HostEventSink 广播的真实 IPC channel 会映射为协议 topic，未映射 channel 被丢弃', async () => {
    const eventSink = createInMemoryEventSink()
    activeServer = new LocalControlServer({
      transport: 'tcp-loopback',
      endpoint: '127.0.0.1',
      port: 0,
      token: 'event-map-token',
      mode: 'headless',
      eventSink,
    })
    await activeServer.start()

    eventSink.broadcast(CHANNEL_IPC_CHANNELS.CHANGED, { channelId: 'ch-1' })
    eventSink.broadcast(AUTOMATION_IPC_CHANNELS.CHANGED, { id: 'auto-1' })
    eventSink.broadcast(AGENT_IPC_CHANNELS.WORKSPACE_FILES_CHANGED, ['README.md'])
    eventSink.broadcast(AGENT_IPC_CHANNELS.CAPABILITIES_CHANGED)
    eventSink.broadcast(SLACK_IPC_CHANNELS.STATUS_CHANGED, { connected: true })
    eventSink.broadcast(DINGTALK_IPC_CHANNELS.STATUS_CHANGED, { connected: false })
    eventSink.broadcast(WECHAT_IPC_CHANNELS.STATUS_CHANGED, { connected: false })
    // 未映射的桌面私有 channel 不进入控制面事件流
    eventSink.broadcast('planning:changed', { id: 'plan-1' })
    // 已是协议 topic 的入参直通（兼容内部 publish 与既有测试）
    eventSink.broadcast('agent.stream', { sessionId: 's-1', delta: 'hi' })

    expect(activeServer.currentSeq).toBe(8)
    const events = activeServer.getEventsSince(0)
    expect(events.map((e) => e.topic)).toEqual([
      'channel.changed',
      'automation.changed',
      'workspace.files_changed',
      'workspace.capabilities_changed',
      'bridge.status_changed',
      'bridge.status_changed',
      'bridge.status_changed',
      'agent.stream',
    ])
    expect(events[0]?.payload).toEqual({ channelId: 'ch-1' })
    expect(events[4]?.payload).toEqual({ connected: true })
  })

  test('绑定 HostEventSink 后自动记录序号并支持按 lastSeq 补发', async () => {
    const eventSink = createInMemoryEventSink()
    activeServer = new LocalControlServer({
      transport: 'tcp-loopback',
      endpoint: '127.0.0.1',
      port: 0,
      token: 'event-token',
      mode: 'headless',
      eventSink,
    })
    await activeServer.start()

    eventSink.broadcast('channel.changed', { channelId: 'ch-1' })
    eventSink.broadcast('agent.stream', { sessionId: 's-1', delta: 'hi' })
    eventSink.broadcast('channel.changed', { channelId: 'ch-2' })

    expect(activeServer.currentSeq).toBe(3)
    const allMissed = activeServer.getEventsSince(1)
    expect(allMissed).toHaveLength(2)
    expect(allMissed[0]?.seq).toBe(2)

    const filteredMissed = activeServer.getEventsSince(0, ['channel.changed'])
    expect(filteredMissed).toHaveLength(2)
    expect(filteredMissed.map((e) => e.topic)).toEqual(['channel.changed', 'channel.changed'])
  })
})
