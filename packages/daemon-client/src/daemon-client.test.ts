import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalControlServer } from '@proma/daemon'
import { createInMemoryEventSink } from '@proma/host-platform'
import { CONTROL_RPC_ERROR_CODES, type ControlEventFrame, type DaemonHealthResult } from '@proma/shared'
import { DaemonControlClient, DaemonRpcError } from './index'

let server: LocalControlServer | null = null
let rawHttpServer: Server | null = null
const rawServerSockets = new Set<import('node:stream').Duplex>()
let client: DaemonControlClient | null = null
const tempDirs: string[] = []

afterEach(async () => {
  client?.close()
  client = null
  if (server) {
    await server.stop()
    server = null
  }
  for (const sock of rawServerSockets) {
    try {
      sock.destroy()
    } catch {
      // 忽略
    }
  }
  rawServerSockets.clear()
  if (rawHttpServer) {
    const closing = rawHttpServer
    rawHttpServer = null
    closing.closeAllConnections?.()
    await new Promise<void>((resolve) => closing.close(() => resolve()))
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('@proma/daemon-client end-to-end', () => {
  test('从 daemon-control.json 自动发现并完成类型安全 RPC 调用与错误透传', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'proma-client-test-'))
    tempDirs.push(dir)

    server = new LocalControlServer({
      transport: 'tcp-loopback',
      endpoint: '127.0.0.1',
      port: 0,
      token: 'client-test-token-256bit',
      mode: 'headless',
    })
    server.registerHandler<{ value: number }, { doubled: number }>('math.double', (p) => ({
      doubled: p.value * 2,
    }))
    const endpoint = await server.start()

    writeFileSync(
      join(dir, 'daemon-control.json'),
      JSON.stringify({
        version: 1,
        pid: process.pid,
        transport: 'tcp-loopback',
        endpoint,
        token: 'client-test-token-256bit',
        startedAt: Date.now(),
        mode: 'headless',
      }),
      'utf8',
    )

    client = DaemonControlClient.fromDiscovery(dir)
    const health = await client.rpc<DaemonHealthResult>('daemon.health')
    expect(health.ok).toBe(true)
    expect(health.mode).toBe('headless')

    const doubled = await client.rpc<{ doubled: number }, { value: number }>('math.double', { value: 21 })
    expect(doubled.doubled).toBe(42)

    await expect(client.rpc('no.such.method')).rejects.toThrow(DaemonRpcError)
    try {
      await client.rpc('no.such.method')
    } catch (err) {
      expect(err instanceof DaemonRpcError && err.code).toBe(CONTROL_RPC_ERROR_CODES.METHOD_NOT_FOUND)
    }
  })

  test('WS 事件订阅支持实时推送与 lastSeq 历史补发', async () => {
    const sink = createInMemoryEventSink()
    server = new LocalControlServer({
      transport: 'tcp-loopback',
      endpoint: '127.0.0.1',
      port: 0,
      token: 'ws-test-token',
      mode: 'headless',
      eventSink: sink,
    })
    const endpoint = await server.start()

    // 连接前先发 2 条事件
    sink.broadcast('channel.changed', { id: 'c1' })
    sink.broadcast('channel.changed', { id: 'c2' })

    client = new DaemonControlClient({
      transport: 'tcp-loopback',
      endpoint,
      token: 'ws-test-token',
    })

    const received: ControlEventFrame[] = []
    const info = await client.connectEvents({
      topics: ['channel.changed'],
      lastSeq: 1, // 仅补发 seq > 1 的 c2
      autoReconnect: false,
      onEvent: (ev) => received.push(ev),
    })

    expect(info.replayedCount).toBe(1)
    expect(received.map((e) => (e.payload as { id: string }).id)).toEqual(['c2'])

    // 连接后实时推送 c3
    sink.broadcast('channel.changed', { id: 'c3' })
    await new Promise((r) => setTimeout(r, 30))

    expect(received.map((e) => (e.payload as { id: string }).id)).toEqual(['c2', 'c3'])
    expect(client.currentLastSeq).toBe(3)
  })

  test('重复调用 connectEvents 会关闭旧连接且不会重复触发旧 onEvent 回调', async () => {
    const sink = createInMemoryEventSink()
    server = new LocalControlServer({
      transport: 'tcp-loopback',
      endpoint: '127.0.0.1',
      port: 0,
      token: 'ws-reconnect-token',
      mode: 'headless',
      eventSink: sink,
    })
    const endpoint = await server.start()

    client = new DaemonControlClient({
      transport: 'tcp-loopback',
      endpoint,
      token: 'ws-reconnect-token',
    })

    const firstEvents: ControlEventFrame[] = []
    const secondEvents: ControlEventFrame[] = []
    await client.connectEvents({ autoReconnect: false, onEvent: (ev) => firstEvents.push(ev) })
    await client.connectEvents({ autoReconnect: false, onEvent: (ev) => secondEvents.push(ev) })
    await new Promise((r) => setTimeout(r, 30))

    expect(server.activeWsClientCount).toBe(1)

    sink.broadcast('channel.changed', { id: 'only-second' })
    await new Promise((r) => setTimeout(r, 30))
    expect(firstEvents).toHaveLength(0)
    expect(secondEvents).toHaveLength(1)
  })

  test('WS 客户端支持握手 head 粘包、RFC 6455 分片帧重组、Ping 自动回 Pong，以及断连/超时拒绝', async () => {
    const makeServerFrame = (fin: boolean, opcode: number, payload: Buffer): Buffer => {
      const header = Buffer.allocUnsafe(2)
      header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f)
      header[1] = payload.length
      return Buffer.concat([header, payload])
    }

    let pongReceived = false
    let mode: 'fragment-and-ping' | 'disconnect-before-sub' | 'hang' = 'fragment-and-ping'

    rawHttpServer = createServer()
    rawHttpServer.on('upgrade', (req, socket) => {
      rawServerSockets.add(socket)
      socket.once('close', () => rawServerSockets.delete(socket))
      const key = req.headers['sec-websocket-key'] as string
      const accept = createHash('sha1')
        .update(`${key}258EAFA5-E914-47AA-95CA-C5AB0DC85B11`)
        .digest('base64')
      const responseHeader = Buffer.from(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${accept}`,
          '\r\n',
        ].join('\r\n'),
        'utf8',
      )

      if (mode === 'disconnect-before-sub') {
        socket.write(responseHeader)
        setTimeout(() => socket.destroy(), 15)
        return
      }
      if (mode === 'hang') {
        socket.write(responseHeader)
        return
      }

      // 监听客户端发回的 masked Pong 帧
      socket.on('data', (chunk: Buffer) => {
        for (let i = 0; i < chunk.length; i += 1) {
          if (chunk[i] === 0x8a) {
            pongReceived = true
          }
        }
      })

      // 随 101 响应合包发送 Ping + 分片的 subscribed 响应（测 head 立即解码 + Ping/Pong + 分片重组）
      const subscribedJson = JSON.stringify({
        type: 'subscribed',
        topics: ['*'],
        currentSeq: 5,
        replayedCount: 0,
      })
      const mid = Math.floor(subscribedJson.length / 2)
      const pingFrame = makeServerFrame(true, 0x09, Buffer.from('hi', 'utf8'))
      const frag1 = makeServerFrame(false, 0x01, Buffer.from(subscribedJson.slice(0, mid), 'utf8'))
      const frag2 = makeServerFrame(true, 0x00, Buffer.from(subscribedJson.slice(mid), 'utf8'))
      socket.write(Buffer.concat([responseHeader, pingFrame, frag1, frag2]))
    })

    await new Promise<void>((resolve) => rawHttpServer!.listen(0, '127.0.0.1', () => resolve()))
    const addr = rawHttpServer.address() as { port: number }
    const endpoint = `http://127.0.0.1:${addr.port}`

    client = new DaemonControlClient({
      transport: 'tcp-loopback',
      endpoint,
      token: 'mock-token',
      connectTimeoutMs: 200,
    })

    // 1. 合包 head + 分片重组 + 自动回 Pong
    const info = await client.connectEvents({ autoReconnect: false })
    expect(info.currentSeq).toBe(5)
    await new Promise((r) => setTimeout(r, 30))
    expect(pongReceived).toBe(true)

    // 2. 握手成功但在收到 subscribed 前断连，必须 reject 而不是永久挂起
    mode = 'disconnect-before-sub'
    await expect(client.connectEvents({ autoReconnect: false })).rejects.toThrow('断开连接')

    // 3. 握手后服务端静默不返回 subscribed，必须触发超时 reject
    mode = 'hang'
    await expect(client.connectEvents({ autoReconnect: false, connectTimeoutMs: 120 })).rejects.toThrow('超时')
  })
})
