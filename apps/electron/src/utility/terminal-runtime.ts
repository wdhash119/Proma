import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { spawn, type IPty } from 'node-pty'
import {
  isTerminalProfile,
  type TerminalCreateInput,
  type TerminalExitEvent,
  type TerminalInput,
  type TerminalOutputAck,
  type TerminalOutputEvent,
  type TerminalResizeInput,
  type TerminalState,
} from '@proma/shared'
import { resolveTerminalShell } from './terminal-shell-resolver'
import { resolveSshTerminalCommand } from './terminal-ssh-resolver'
import { bootstrapRuntimeEndpoint, createNodeIpcMessagePort } from './runtime-endpoint-bootstrap'

type MessagePortLike = {
  on(event: 'message', listener: (event: { data: unknown }) => void): void
  postMessage(message: unknown): void
  start(): void
  close(): void
}

type ParentPortLike = {
  on(event: 'message', listener: (event: { data: unknown; ports?: MessagePortLike[] }) => void): void
  start?: () => void
}

type RuntimeTerminalCreateInput = TerminalCreateInput & {
  strictCwd?: boolean
}

type RuntimeRequest =
  | { type: 'terminal.create'; input: RuntimeTerminalCreateInput }
  | { type: 'terminal.input'; input: TerminalInput }
  | { type: 'terminal.resize'; input: TerminalResizeInput }
  | { type: 'terminal.kill'; terminalId: string }
  | { type: 'terminal.ack-output'; input: TerminalOutputAck }
  | { type: 'terminal.shutdown' }

type InFlightOutput = {
  sequence: number
  data: string
}

type ManagedTerminal = {
  pty: IPty
  state: TerminalState
  output: string
  droppedOutputChars: number
  nextSequence: number
  inFlight: InFlightOutput | undefined
  inFlightTimer: ReturnType<typeof setTimeout> | undefined
  flushTimer: ReturnType<typeof setTimeout> | undefined
  exitEvent: TerminalExitEvent | undefined
}

const MAX_PENDING_OUTPUT_CHARS = 1_000_000
const OUTPUT_FLUSH_DELAY_MS = 16
const IN_FLIGHT_ACK_TIMEOUT_MS = 250
const terminals = new Map<string, ManagedTerminal>()
const parentPort = (process as typeof process & { parentPort?: ParentPortLike }).parentPort
const bootstrap = bootstrapRuntimeEndpoint()
let runtimePort: MessagePortLike | undefined

function attachRuntimePort(port: MessagePortLike): void {
  runtimePort?.close()
  runtimePort = port
  port.on('message', (message) => handleRequest(message.data))
  port.start()
  port.postMessage({ type: 'terminal.ready', pid: process.pid })
}

if (bootstrap?.transport === 'electron-utility-process') {
  if (!parentPort) {
    console.error('[TerminalRuntime] Electron parentPort is unavailable')
    process.exit(1)
  }
  parentPort.on('message', (event) => {
    const value = event?.data as Record<string, unknown> | undefined
    const transfer = value?.data && typeof value.data === 'object' ? value.data as Record<string, unknown> : value
    if (!transfer || transfer.type !== 'proma-terminal-runtime-port') return
    const port = event.ports?.[0] ?? value?.port as MessagePortLike | undefined
    if (!port) {
      console.error('[TerminalRuntime] invalid MessagePort bootstrap message')
      process.exit(1)
    }
    attachRuntimePort(port)
  })
  parentPort.start?.()
} else if (bootstrap?.transport === 'node-ipc') {
  // Node/Bun IPC：直接 attach 合成端口并发 terminal.ready；
  // launcher 预发的 bootstrap 握手消息不是 terminal.* 请求，会被 isRuntimeRequest 忽略。
  attachRuntimePort(createNodeIpcMessagePort(bootstrap))
} else {
  console.error('[TerminalRuntime] runtime transport is unavailable')
  process.exit(1)
}

function handleRequest(raw: unknown): void {
  if (!isRuntimeRequest(raw)) return
  switch (raw.type) {
    case 'terminal.create':
      createTerminal(raw.input)
      return
    case 'terminal.input':
      terminals.get(raw.input.terminalId)?.pty.write(raw.input.data)
      return
    case 'terminal.resize': {
      const terminal = terminals.get(raw.input.terminalId)
      if (!terminal) return
      const cols = normalizeDimension(raw.input.cols)
      const rows = normalizeDimension(raw.input.rows)
      if (terminal.state.cols === cols && terminal.state.rows === rows) return
      terminal.pty.resize(cols, rows)
      terminal.state.cols = cols
      terminal.state.rows = rows
      return
    }
    case 'terminal.kill':
      destroyTerminal(raw.terminalId)
      return
    case 'terminal.ack-output':
      acknowledgeOutput(raw.input)
      return
    case 'terminal.shutdown':
      for (const terminalId of terminals.keys()) destroyTerminal(terminalId)
      runtimePort?.postMessage({ type: 'terminal.stopped' })
      return
  }
}

function createTerminal(input: RuntimeTerminalCreateInput): void {
  const existing = terminals.get(input.terminalId)
  if (existing) {
    runtimePort?.postMessage({ type: 'terminal.created', state: existing.state })
    return
  }
  const profile = isTerminalProfile(input.profile) ? input.profile : 'default'
  try {
    const cols = normalizeDimension(input.cols)
    const rows = normalizeDimension(input.rows)
    const sshLaunch = input.sshTarget
      ? resolveSshTerminalCommand(input.sshTarget, input.sshRemoteCwd)
      : null
    const localShell = sshLaunch ? null : resolveTerminalShell(profile)
    const spawnFile = sshLaunch ? sshLaunch.file : localShell!.file
    const spawnArgs = sshLaunch ? sshLaunch.args : localShell!.args
    // SSH 终端在本地仅需一个必然存在的工作目录（homedir），远端目录由 ssh 命令自行 cd
    const spawnCwd = sshLaunch ? homedir() : getSafeCwd(input.cwd, input.strictCwd === true)
    const pty = spawn(spawnFile, spawnArgs, {
      name: 'xterm-256color',
      cols,
      rows,
      cwd: spawnCwd,
      env: { ...process.env, TERM: 'xterm-256color' },
    })
    const state: TerminalState = {
      terminalId: input.terminalId,
      title: sshLaunch ? sshLaunch.title : localShell!.title,
      cwd: sshLaunch ? sshLaunch.remoteCwd : spawnCwd,
      profile,
      pid: pty.pid,
      cols,
      rows,
    }
    const managed: ManagedTerminal = {
      pty,
      state,
      output: '',
      droppedOutputChars: 0,
      nextSequence: 1,
      inFlight: undefined,
      inFlightTimer: undefined,
      flushTimer: undefined,
      exitEvent: undefined,
    }
    terminals.set(input.terminalId, managed)
    runtimePort?.postMessage({ type: 'terminal.created', state })
    pty.onData((data) => enqueueOutput(input.terminalId, data))
    pty.onExit(({ exitCode, signal }) => {
      const event: TerminalExitEvent = { terminalId: input.terminalId, exitCode, ...(signal === undefined ? {} : { signal }) }
      const terminal = terminals.get(input.terminalId)
      if (!terminal) {
        runtimePort?.postMessage({ type: 'terminal.exit', event })
        return
      }
      terminal.exitEvent = event
      flushOutput(input.terminalId)
      emitExitWhenDrained(input.terminalId)
    })
  } catch (error) {
    runtimePort?.postMessage({
      type: 'terminal.error',
      terminalId: input.terminalId,
      message: error instanceof Error ? error.message : String(error),
    })
  }
}

function enqueueOutput(terminalId: string, data: string): void {
  const terminal = terminals.get(terminalId)
  if (!terminal) return
  const remaining = MAX_PENDING_OUTPUT_CHARS - terminal.output.length
  if (remaining <= 0) {
    terminal.droppedOutputChars += data.length
    return
  }
  if (data.length > remaining) terminal.droppedOutputChars += data.length - remaining
  terminal.output += data.length > remaining ? data.slice(0, remaining) : data
  if (!terminal.flushTimer) {
    terminal.flushTimer = setTimeout(() => flushOutput(terminalId), OUTPUT_FLUSH_DELAY_MS)
  }
}

function flushOutput(terminalId: string): void {
  const terminal = terminals.get(terminalId)
  if (!terminal) return
  if (terminal.flushTimer) clearTimeout(terminal.flushTimer)
  terminal.flushTimer = undefined
  if (terminal.inFlight) return
  if (!terminal.output && terminal.droppedOutputChars === 0) return
  const lossMarker = terminal.droppedOutputChars > 0
    ? `\r\n\x1b[33m[Proma：终端输出过快，已丢弃 ${terminal.droppedOutputChars} 个字符]\x1b[0m\r\n`
    : ''
  const data = terminal.output + lossMarker
  terminal.output = ''
  terminal.droppedOutputChars = 0
  const sequence = terminal.nextSequence
  terminal.nextSequence += 1
  terminal.inFlight = { sequence, data }
  if (terminal.inFlightTimer) clearTimeout(terminal.inFlightTimer)
  terminal.inFlightTimer = setTimeout(() => {
    const active = terminals.get(terminalId)
    if (!active?.inFlight || active.inFlight.sequence !== sequence) return
    // 前端切换 Tab/重载或渲染中断未及时回 ACK 时超时解除背压，防止输出彻底卡死。
    active.inFlight = undefined
    active.inFlightTimer = undefined
    flushOutput(terminalId)
    emitExitWhenDrained(terminalId)
  }, IN_FLIGHT_ACK_TIMEOUT_MS)
  const event: TerminalOutputEvent = { terminalId, sequence, data }
  runtimePort?.postMessage({ type: 'terminal.output', event })
}

function acknowledgeOutput(input: TerminalOutputAck): void {
  const terminal = terminals.get(input.terminalId)
  if (!terminal?.inFlight || input.sequence < terminal.inFlight.sequence) return
  if (terminal.inFlightTimer) clearTimeout(terminal.inFlightTimer)
  terminal.inFlightTimer = undefined
  terminal.inFlight = undefined
  flushOutput(input.terminalId)
  emitExitWhenDrained(input.terminalId)
}

function emitExitWhenDrained(terminalId: string): void {
  const terminal = terminals.get(terminalId)
  if (!terminal?.exitEvent || terminal.inFlight || terminal.output || terminal.droppedOutputChars > 0) return
  if (terminal.flushTimer) clearTimeout(terminal.flushTimer)
  if (terminal.inFlightTimer) clearTimeout(terminal.inFlightTimer)
  terminal.flushTimer = undefined
  terminal.inFlightTimer = undefined
  terminals.delete(terminalId)
  runtimePort?.postMessage({ type: 'terminal.exit', event: terminal.exitEvent })
}

function destroyTerminal(terminalId: string): void {
  const terminal = terminals.get(terminalId)
  if (!terminal) return
  flushOutput(terminalId)
  if (terminal.flushTimer) clearTimeout(terminal.flushTimer)
  if (terminal.inFlightTimer) clearTimeout(terminal.inFlightTimer)
  terminal.flushTimer = undefined
  terminal.inFlightTimer = undefined
  terminals.delete(terminalId)
  try {
    terminal.pty.kill()
  } catch {
    // 进程已退出时 node-pty 可能抛错；终端生命周期在此收束即可。
  }
}

function getSafeCwd(cwd: string | undefined, strict: boolean): string {
  if (isDirectory(cwd)) return cwd
  if (strict) throw new Error('终端工作目录不存在或不是目录')
  return homedir()
}

function isDirectory(path: string | undefined): path is string {
  if (!path || !existsSync(path)) return false
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function normalizeDimension(value: number): number {
  return Number.isFinite(value) ? Math.max(1, Math.floor(value)) : 1
}

function isRuntimeRequest(value: unknown): value is RuntimeRequest {
  if (!value || typeof value !== 'object') return false
  const request = value as { type?: unknown }
  return request.type === 'terminal.create' || request.type === 'terminal.input' || request.type === 'terminal.resize' || request.type === 'terminal.kill' || request.type === 'terminal.ack-output' || request.type === 'terminal.shutdown'
}
