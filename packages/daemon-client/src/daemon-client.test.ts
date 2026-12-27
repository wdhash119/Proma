import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalControlServer } from '@proma/daemon'
import { createInMemoryEventSink } from '@proma/host-platform'
import { CONTROL_RPC_ERROR_CODES, type ControlEventFrame, type DaemonHealthResult } from '@proma/shared'
import { DaemonControlClient, DaemonRpcError } from './index'

let server: LocalControlServer | null = null
let client: DaemonControlClient | null = null
const tempDirs: string[] = []

afterEach(async () => {
  client?.close()
  client = null
  if (server) {
    await server.stop()
    server = null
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
})
