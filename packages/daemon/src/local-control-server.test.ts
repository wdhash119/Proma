import { afterEach, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { createConnection } from 'node:net'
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

  test('WS 服务端能解析随 HTTP Upgrade 合包发送的 head 帧及 RFC 6455 分片文本帧', async () => {
    const eventSink = createInMemoryEventSink()
    activeServer = new LocalControlServer({
      transport: 'tcp-loopback',
      endpoint: '127.0.0.1',
      port: 0,
      token: 'ws-head-frag-token',
      mode: 'headless',
      eventSink,
      getBackgroundReady: () => true,
    })
    const baseUrl = await activeServer.start()
    const port = Number(new URL(baseUrl).port)

    const maskFrame = (fin: boolean, opcode: number, payload: Buffer): Buffer => {
      const mask = randomBytes(4)
      const header = Buffer.allocUnsafe(2 + 4)
      header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f)
      header[1] = 0x80 | payload.length
      mask.copy(header, 2)
      const masked = Buffer.allocUnsafe(payload.length)
      for (let i = 0; i < payload.length; i += 1) {
        masked[i] = payload[i]! ^ mask[i % 4]!
      }
      return Buffer.concat([header, masked])
    }

    // 把分片的 subscribe 帧（FIN=0 + opcode=0x00 FIN=1）与 HTTP Upgrade 合在同一次 TCP write 中发出
    const subJson = JSON.stringify({ type: 'subscribe', topics: ['channel.changed'], lastSeq: 0 })
    const half = Math.floor(subJson.length / 2)
    const frag1 = maskFrame(false, 0x01, Buffer.from(subJson.slice(0, half), 'utf8'))
    const frag2 = maskFrame(true, 0x00, Buffer.from(subJson.slice(half), 'utf8'))
    const upgradeReq = Buffer.from(
      [
        'GET /control/v1/events HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Version: 13',
        `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
        'Authorization: Bearer ws-head-frag-token',
        '\r\n',
      ].join('\r\n'),
      'utf8',
    )

    const receivedPayload = await new Promise<string>((resolveResult, rejectResult) => {
      const socket = createConnection({ host: '127.0.0.1', port })
      let buf = Buffer.alloc(0)
      const timer = setTimeout(() => {
        socket.destroy()
        rejectResult(new Error('等待服务端 subscribed 响应超时'))
      }, 3000)

      socket.once('connect', () => {
        socket.write(Buffer.concat([upgradeReq, frag1, frag2]))
      })
      socket.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk])
        const headerEnd = buf.indexOf('\r\n\r\n')
        if (headerEnd === -1) return
        const wsPart = buf.subarray(headerEnd + 4)
        if (wsPart.length < 2) return
        const len = wsPart[1]! & 0x7f
        if (wsPart.length < 2 + len) return
        clearTimeout(timer)
        socket.destroy()
        resolveResult(wsPart.subarray(2, 2 + len).toString('utf8'))
      })
      socket.once('error', (err) => {
        clearTimeout(timer)
        rejectResult(err)
      })
    })

    const msg = JSON.parse(receivedPayload) as { type: string; topics: string[] }
    expect(msg.type).toBe('subscribed')
    expect(msg.topics).toEqual(['channel.changed'])

    // 同时确认 daemon.health 暴露了 backgroundReady
    const health = await activeServer.dispatchRpc({ jsonrpc: '2.0', id: 99, method: 'daemon.health' })
    expect('result' in health && (health.result as DaemonHealthResult).backgroundReady).toBe(true)
  })
})
