/**
 * 双传输隔离进程引导适配器（M4）。
 *
 * 允许 `agent-runtime.ts` 与 `terminal-runtime.ts` 在以下两种宿主下无感知启动：
 * 1. Electron `utilityProcess`：存在 `process.parentPort`（沿用现有 MessagePort 握手）；
 * 2. Node / Bun `child_process.fork` IPC：存在 `process.send`（直接包装为同一接口）。
 */

export interface RuntimeBootstrapPort {
  readonly transport: 'electron-utility-process' | 'node-ipc'
  postMessage(message: unknown): void
  onMessage(listener: (data: unknown) => void): () => void
}

/** 与 Electron MessagePort 记号兼容的最小端口接口，供 utility 入口直接 attach。 */
export interface RuntimeMessagePortLike {
  on(event: 'message', listener: (event: { data: unknown }) => void): void
  postMessage(message: unknown): void
  start(): void
  close(): void
}

interface ElectronParentPortLike {
  on(event: 'message', listener: (event: { data: unknown; ports?: unknown[] }) => void): void
  off?(event: 'message', listener: (event: { data: unknown; ports?: unknown[] }) => void): void
  postMessage(message: unknown): void
}

/**
 * 探测当前子进程传输通道并返回统一收发端口。
 * 若两者皆不存在（例如直接在主线程误运行），返回 null。
 */
export function bootstrapRuntimeEndpoint(): RuntimeBootstrapPort | null {
  const proc = process as NodeJS.Process & { parentPort?: ElectronParentPortLike }

  if (proc.parentPort) {
    const parentPort = proc.parentPort
    return {
      transport: 'electron-utility-process',
      postMessage(message: unknown): void {
        parentPort.postMessage(message)
      },
      onMessage(listener: (data: unknown) => void): () => void {
        const handler = (event: { data: unknown }): void => {
          listener(event.data)
        }
        parentPort.on('message', handler)
        return () => {
          parentPort.off?.('message', handler)
        }
      },
    }
  }

  if (typeof process.send === 'function') {
    const sendFn = process.send.bind(process)
    return {
      transport: 'node-ipc',
      postMessage(message: unknown): void {
        sendFn(message as Parameters<NonNullable<NodeJS.Process['send']>>[0])
      },
      onMessage(listener: (data: unknown) => void): () => void {
        const handler = (data: unknown): void => {
          listener(data)
        }
        process.on('message', handler)
        return () => {
          process.off('message', handler)
        }
      },
    }
  }

  return null
}

/**
 * 将 Node/Bun IPC bootstrap 端口包装成与 Electron MessagePort 同形的接口。
 * 仅用于 `transport === 'node-ipc'` 分支；Electron 分支继续使用 parentPort 传递的真实 MessagePort。
 */
export function createNodeIpcMessagePort(bootstrap: RuntimeBootstrapPort): RuntimeMessagePortLike {
  const listeners = new Set<(event: { data: unknown }) => void>()
  let unsubscribe: (() => void) | undefined
  const ensureSubscribed = (): void => {
    if (unsubscribe) return
    unsubscribe = bootstrap.onMessage((data) => {
      const event = { data }
      for (const listener of Array.from(listeners)) listener(event)
    })
  }
  return {
    on(event: 'message', listener: (event: { data: unknown }) => void): void {
      if (event !== 'message') return
      listeners.add(listener)
      ensureSubscribed()
    },
    postMessage(message: unknown): void {
      bootstrap.postMessage(message)
    },
    start(): void {
      // Node IPC 通道在监听 message 后即已激活，无需显式 start
    },
    close(): void {
      listeners.clear()
      unsubscribe?.()
      unsubscribe = undefined
    },
  }
}
