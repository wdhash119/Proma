import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import {
  createNodeRuntimeProcessLauncher,
  type SpawnedRuntimeProcess,
} from '@proma/host-platform'

const FIXTURE_ENTRY = join(import.meta.dir, 'runtime-ipc-fixture.ts')
const TERMINAL_RUNTIME_ENTRY = join(import.meta.dir, 'terminal-runtime.ts')

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null
}

/** 订阅端点消息直到断言命中或超时，命中后自动取消订阅。 */
function waitForMessage(
  spawned: SpawnedRuntimeProcess,
  predicate: (message: JsonRecord) => boolean,
  timeoutMs = 10_000,
): Promise<JsonRecord> {
  return new Promise<JsonRecord>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      unsubscribe()
      reject(new Error(`等待运行时消息超时（${timeoutMs}ms）`))
    }, timeoutMs)
    const unsubscribe = spawned.endpoint.onMessage((data) => {
      if (settled || !isRecord(data) || !predicate(data)) return
      settled = true
      clearTimeout(timer)
      unsubscribe()
      resolve(data)
    })
  })
}

describe('Node 运行时进程双传输（WP-B）', () => {
  test('Given Node launcher 拉起 .ts fixture When 完成 bootstrap 与消息往返 Then 双向 IPC 正常', async () => {
    const launcher = createNodeRuntimeProcessLauncher()
    const spawned = await launcher.launch({
      entryPath: FIXTURE_ENTRY,
      serviceName: 'Proma Runtime Test',
      bootstrapType: 'proma-agent-runtime-port',
      protocolVersion: 2,
      env: { PROMA_TEST_MARKER: 'ipc-ok' },
    })
    try {
      expect(spawned.pid).not.toBeNull()
      const ready = await waitForMessage(spawned, (message) => message.type === 'ready')
      expect(ready.pid).toBe(spawned.pid)

      spawned.endpoint.postMessage({ type: 'ping', value: 42 })
      const pong = await waitForMessage(spawned, (message) => message.type === 'pong')
      expect(pong.value).toBe(42)
      expect(pong.pid).toBe(spawned.pid)
      expect(pong.env).toEqual({
        PROMA_RUNTIME_SERVICE_NAME: 'Proma Runtime Test',
        PROMA_RUNTIME_BOOTSTRAP_TYPE: 'proma-agent-runtime-port',
        PROMA_RUNTIME_PROTOCOL_VERSION: '2',
        PROMA_TEST_MARKER: 'ipc-ok',
      })

      spawned.endpoint.postMessage({ type: 'shutdown' })
      const bye = await waitForMessage(spawned, (message) => message.type === 'bye')
      expect(bye.pid).toBe(spawned.pid)
    } finally {
      spawned.endpoint.close()
      spawned.kill()
    }
  }, 15_000)

  test('Given Node launcher 启动真实 terminal-runtime When 等待握手 Then 返回 terminal.ready 并可关闭', async () => {
    const launcher = createNodeRuntimeProcessLauncher()
    const spawned = await launcher.launch({
      entryPath: TERMINAL_RUNTIME_ENTRY,
      serviceName: 'Proma Terminal Runtime',
      bootstrapType: 'proma-terminal-runtime-port',
    })
    try {
      expect(spawned.pid).not.toBeNull()
      const ready = await waitForMessage(spawned, (message) => message.type === 'terminal.ready')
      expect(ready.pid).toBe(spawned.pid)

      spawned.endpoint.postMessage({ type: 'terminal.shutdown' })
      const stopped = await waitForMessage(spawned, (message) => message.type === 'terminal.stopped')
      expect(stopped.type).toBe('terminal.stopped')
    } finally {
      spawned.endpoint.close()
      spawned.kill()
    }
  }, 15_000)
})
