import { join } from 'node:path'
import { createRequire } from 'node:module'
/** 仅类型引用 electron（编译后完全擦除），保持包内零静态 electron 依赖。 */
type MessagePortMain = import('electron').MessagePortMain
type UtilityProcess = import('electron').UtilityProcess
import {
  tryGetHostPlatform,
  type RuntimeProcessLauncher,
  type SpawnedRuntimeProcess,
} from '@proma/host-platform'
import { startUtilityProcessWithRetry } from './utility-process-startup'
import type {
  TerminalCreateInput,
  TerminalExitEvent,
  TerminalInput,
  TerminalOutputAck,
  TerminalOutputEvent,
  TerminalResizeInput,
  TerminalState,
} from '@proma/shared'

type RuntimePort = Pick<MessagePortMain, 'close' | 'postMessage' | 'start'> & {
  on(event: 'message', listener: (event: { data: unknown }) => void): void
}

type PendingCreate = {
  promise: Promise<TerminalState>
  resolve: (state: TerminalState) => void
  reject: (reason: Error) => void
}

type RuntimeTerminalCreateInput = TerminalCreateInput & {
  strictCwd?: boolean
}

type RuntimeMessage =
  | { type: 'terminal.ready'; pid: number }
  | { type: 'terminal.created'; state: TerminalState }
  | { type: 'terminal.output'; event: TerminalOutputEvent }
  | { type: 'terminal.exit'; event: TerminalExitEvent }
  | { type: 'terminal.error'; terminalId: string; message: string }

const STARTUP_TIMEOUT_MS = 10_000

type ElectronRuntimeApis = Pick<typeof import('electron'), 'utilityProcess' | 'MessageChannelMain'>

let cachedElectronRuntimeApis: ElectronRuntimeApis | undefined

/**
 * 懒惰获取 Electron utilityProcess / MessageChannelMain。
 * 仅在未走 HostPlatform.launcher 的 Electron 启动分支内调用；Headless 路径不会触碰 electron。
 */
function getElectronRuntimeApis(): ElectronRuntimeApis {
  if (!cachedElectronRuntimeApis) {
    const runtimeRequire = createRequire(typeof __filename === 'string' ? __filename : import.meta.url)
    const electron = runtimeRequire('electron') as Partial<typeof import('electron')>
    if (!electron?.utilityProcess || !electron?.MessageChannelMain) {
      throw new Error('当前环境不可用 Electron utilityProcess；无头模式请通过 HostPlatform.launcher 启动运行时')
    }
    cachedElectronRuntimeApis = {
      utilityProcess: electron.utilityProcess,
      MessageChannelMain: electron.MessageChannelMain,
    }
  }
  return cachedElectronRuntimeApis
}

/** 将 SpawnedRuntimeProcess 的端点适配为既有 RuntimePort 形态 */
function adaptSpawnedEndpointToRuntimePort(spawned: SpawnedRuntimeProcess): RuntimePort {
  const unsubs: Array<() => void> = []
  return {
    postMessage(message: unknown): void {
      spawned.endpoint.postMessage(message)
    },
    on(event: 'message', listener: (event: { data: unknown }) => void): void {
      if (event === 'message') {
        unsubs.push(spawned.endpoint.onMessage((data) => listener({ data })))
      }
    },
    start(): void {
      // node IPC 无需显式 start
    },
    close(): void {
      while (unsubs.length > 0) unsubs.pop()?.()
      spawned.endpoint.close()
    },
  }
}

/**
 * 一个隔离运行时进程管理全部本地 PTY：与 Agent runtime 隔离，又不会为每个 Tab
 * 创建一个 Node 进程。Renderer 始终经由此 client 接收已批处理的输出。
 */
class TerminalRuntimeClient {
  private launcher: RuntimeProcessLauncher | undefined
  private runtimeProcess: UtilityProcess | undefined
  private spawnedRuntime: SpawnedRuntimeProcess | undefined
  private port: RuntimePort | undefined
  private starting: Promise<void> | undefined
  private generation = 0
  private readonly pendingCreates = new Map<string, PendingCreate>()
  private readonly outputListeners = new Set<(event: TerminalOutputEvent) => void>()
  private readonly exitListeners = new Set<(event: TerminalExitEvent) => void>()

  /** 可选注入自定义 RuntimeProcessLauncher（供 Headless Daemon 或测试使用） */
  setRuntimeProcessLauncher(launcher: RuntimeProcessLauncher | undefined): void {
    this.launcher = launcher
  }

  onOutput(listener: (event: TerminalOutputEvent) => void): () => void {
    this.outputListeners.add(listener)
    return () => this.outputListeners.delete(listener)
  }

  onExit(listener: (event: TerminalExitEvent) => void): () => void {
    this.exitListeners.add(listener)
    return () => this.exitListeners.delete(listener)
  }

  async create(input: TerminalCreateInput, options: { strictCwd?: boolean } = {}): Promise<TerminalState> {
    await this.start()
    const pending = this.pendingCreates.get(input.terminalId)
    if (pending) return pending.promise

    let resolveCreate!: (state: TerminalState) => void
    let rejectCreate!: (reason: Error) => void
    const promise = new Promise<TerminalState>((resolve, reject) => {
      resolveCreate = resolve
      rejectCreate = reject
    })
    this.pendingCreates.set(input.terminalId, { promise, resolve: resolveCreate, reject: rejectCreate })
    const runtimeInput: RuntimeTerminalCreateInput = options.strictCwd
      ? { ...input, strictCwd: true }
      : input
    this.port?.postMessage({ type: 'terminal.create', input: runtimeInput })
    return promise
  }

  async input(input: TerminalInput): Promise<void> {
    await this.start()
    this.port?.postMessage({ type: 'terminal.input', input })
  }

  async resize(input: TerminalResizeInput): Promise<void> {
    await this.start()
    this.port?.postMessage({ type: 'terminal.resize', input })
  }

  acknowledgeOutput(input: TerminalOutputAck): void {
    this.port?.postMessage({ type: 'terminal.ack-output', input })
  }

  kill(terminalId: string): void {
    this.port?.postMessage({ type: 'terminal.kill', terminalId })
  }

  async stop(): Promise<void> {
    this.generation++
    const port = this.port
    const runtimeProcess = this.runtimeProcess
    const spawnedRuntime = this.spawnedRuntime
    this.port = undefined
    if (port) {
      port.postMessage({ type: 'terminal.shutdown' })
      port.close()
    }
    try { runtimeProcess?.kill() } catch { /* utility process may already be exiting */ }
    try { spawnedRuntime?.kill() } catch { /* runtime process may already be exiting */ }
    this.runtimeProcess = undefined
    this.spawnedRuntime = undefined
    this.starting = undefined
    this.rejectPendingCreates(new Error('终端运行时已停止'))
  }

  private async start(): Promise<void> {
    if (this.port) return
    if (this.starting) return this.starting

    const starting = this.startRuntime(++this.generation)
    this.starting = starting
    try {
      await starting
    } finally {
      if (this.starting === starting) this.starting = undefined
    }
  }

  private async startRuntime(generation: number): Promise<void> {
    const entryPath = join(__dirname, 'terminal-runtime.cjs')
    const isCurrentStartup = () => generation === this.generation
    const hostPlatform = tryGetHostPlatform()
    const activeLauncher = this.launcher ?? (hostPlatform?.runtime.kind === 'headless' ? hostPlatform.launcher : undefined)
    if (activeLauncher) {
      const spawned = await activeLauncher.launch({
        entryPath,
        serviceName: 'Proma Terminal Runtime',
        bootstrapType: 'proma-terminal-runtime-port',
      })
      if (!isCurrentStartup()) {
        try { spawned.kill() } catch { /* runtime process may already be exiting */ }
        throw new Error('终端运行时启动已取消')
      }
      this.spawnedRuntime = spawned
      await new Promise<void>((resolve, reject) => {
        const port = adaptSpawnedEndpointToRuntimePort(spawned)
        const isCurrentRuntime = () =>
          generation === this.generation
          && this.spawnedRuntime === spawned
          && this.port === port
        const fail = (error: Error): void => {
          clearTimeout(timeout)
          if (isCurrentRuntime()) {
            port.close()
            if (this.port === port) this.port = undefined
            try { spawned.kill() } catch { /* runtime process may already be exiting */ }
            if (this.spawnedRuntime === spawned) this.spawnedRuntime = undefined
            this.rejectPendingCreates(error)
          }
          reject(error)
        }
        const timeout = setTimeout(() => {
          if (!isCurrentRuntime()) return
          fail(new Error('终端运行时启动超时'))
        }, STARTUP_TIMEOUT_MS)
        this.port = port
        port.on('message', ({ data }) => {
          if (!isCurrentRuntime()) return
          const message = data as RuntimeMessage
          if (message?.type === 'terminal.ready') {
            clearTimeout(timeout)
            resolve()
          }
          this.handleMessage(message)
        })
        spawned.onExit((code) => fail(new Error(`终端运行时已退出（${code ?? -1}）`)))
      })
      return
    }
    const { utilityProcess, MessageChannelMain } = getElectronRuntimeApis()
    const runtimeProcess = await startUtilityProcessWithRetry(
      () => utilityProcess.fork(entryPath, [], { serviceName: 'Proma Terminal Runtime' }),
      { shouldContinue: isCurrentStartup },
    )
    if (!isCurrentStartup()) {
      try { runtimeProcess.kill() } catch { /* utility process may already be exiting */ }
      throw new Error('终端运行时启动已取消')
    }
    this.runtimeProcess = runtimeProcess

    await new Promise<void>((resolve, reject) => {
      const channel = new MessageChannelMain()
      const port = channel.port2 as unknown as RuntimePort
      const isCurrentRuntime = () =>
        generation === this.generation
        && this.runtimeProcess === runtimeProcess
        && this.port === port
      const fail = (error: Error): void => {
        clearTimeout(timeout)
        if (isCurrentRuntime()) this.handleRuntimeFailure(error, runtimeProcess, port)
        reject(error)
      }
      const timeout = setTimeout(() => {
        if (!isCurrentRuntime()) return
        fail(new Error('终端运行时启动超时'))
      }, STARTUP_TIMEOUT_MS)
      const ready = (): void => {
        clearTimeout(timeout)
        resolve()
      }
      this.port = port
      port.on('message', ({ data }) => {
        if (!isCurrentRuntime()) return
        const message = data as RuntimeMessage
        if (message?.type === 'terminal.ready') ready()
        this.handleMessage(message)
      })
      port.start()
      runtimeProcess.on('error', (type) => fail(new Error(`终端运行时错误：${type}`)))
      const processEvents = runtimeProcess as unknown as { on(event: 'exit', listener: (code: number) => void): void }
      processEvents.on('exit', (code) => fail(new Error(`终端运行时已退出（${code}）`)))
      runtimeProcess.postMessage({ type: 'proma-terminal-runtime-port' }, [channel.port1])
    })
  }

  private handleMessage(message: RuntimeMessage): void {
    if (message.type === 'terminal.created') {
      const pending = this.pendingCreates.get(message.state.terminalId)
      this.pendingCreates.delete(message.state.terminalId)
      pending?.resolve(message.state)
    } else if (message.type === 'terminal.error') {
      const pending = this.pendingCreates.get(message.terminalId)
      this.pendingCreates.delete(message.terminalId)
      pending?.reject(new Error(message.message))
    } else if (message.type === 'terminal.output') {
      for (const listener of this.outputListeners) listener(message.event)
    } else if (message.type === 'terminal.exit') {
      for (const listener of this.exitListeners) listener(message.event)
    }
  }

  private handleRuntimeFailure(
    error: Error,
    runtimeProcess: UtilityProcess | undefined = this.runtimeProcess,
    port: RuntimePort | undefined = this.port,
  ): void {
    port?.close()
    if (this.port === port) this.port = undefined
    try { runtimeProcess?.kill() } catch { /* utility process may already be exiting */ }
    if (this.runtimeProcess === runtimeProcess) this.runtimeProcess = undefined
    this.rejectPendingCreates(error)
  }

  private rejectPendingCreates(error: Error): void {
    for (const pending of this.pendingCreates.values()) pending.reject(error)
    this.pendingCreates.clear()
  }
}

export const terminalRuntimeClient = new TerminalRuntimeClient()
