/**
 * 测试用最小 Node IPC 运行时子进程。
 *
 * 使用与 `agent-runtime.ts` / `terminal-runtime.ts` 相同的
 * `bootstrapRuntimeEndpoint()` + `createNodeIpcMessagePort()` 路径：
 * - 忽略 launcher 预发的 bootstrap 握手消息（非业务消息类型）；
 * - 主动上报 `ready`，并回显 `ping` 消息以验证双向通信。
 */

import { bootstrapRuntimeEndpoint, createNodeIpcMessagePort } from './runtime-endpoint-bootstrap'

const bootstrap = bootstrapRuntimeEndpoint()
if (!bootstrap || bootstrap.transport !== 'node-ipc') {
  console.error('[RuntimeIpcFixture] node-ipc transport is unavailable')
  process.exit(1)
}

const port = createNodeIpcMessagePort(bootstrap)

port.on('message', (event) => {
  const message = event.data as { type?: unknown; value?: unknown } | null
  if (!message || typeof message !== 'object') return
  if (message.type === 'ping') {
    port.postMessage({
      type: 'pong',
      value: message.value,
      pid: process.pid,
      env: {
        PROMA_RUNTIME_SERVICE_NAME: process.env.PROMA_RUNTIME_SERVICE_NAME,
        PROMA_RUNTIME_BOOTSTRAP_TYPE: process.env.PROMA_RUNTIME_BOOTSTRAP_TYPE,
        PROMA_RUNTIME_PROTOCOL_VERSION: process.env.PROMA_RUNTIME_PROTOCOL_VERSION,
        PROMA_TEST_MARKER: process.env.PROMA_TEST_MARKER,
      },
    })
    return
  }
  if (message.type === 'shutdown') {
    port.postMessage({ type: 'bye', pid: process.pid })
    port.close()
    process.exit(0)
  }
  // 其他消息（含 launcher 的初始 bootstrap 握手）直接忽略，不应影响业务通信
})

port.start()
port.postMessage({ type: 'ready', pid: process.pid })
