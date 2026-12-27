/** tools 测试夹具：临时工作区与可控假子进程。 */
import { EventEmitter } from 'node:events'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import {
  LocalWorkspaceBackend,
  type LocalChildProcessLike,
  type LocalSpawn,
  type LocalSpawnOptions,
  type LocalWorkspaceBackendOptions,
} from './local-backend.ts'

export interface TempWorkspace {
  dir: string
  cleanup: () => Promise<void>
}

export async function createTempWorkspace(prefix = 'agent-kernel-test-'): Promise<TempWorkspace> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), prefix))
  return {
    dir,
    cleanup: async () => {
      await fs.rm(dir, { recursive: true, force: true })
    },
  }
}

export class FakeShellChild extends EventEmitter implements LocalChildProcessLike {
  readonly stdout = new EventEmitter()
  readonly stderr = new EventEmitter()
  readonly killedSignals: Array<NodeJS.Signals | number | undefined> = []
  autoCloseOnKill: boolean
  closeCode: number | null

  constructor(options: { autoCloseOnKill?: boolean; closeCode?: number | null } = {}) {
    super()
    this.autoCloseOnKill = options.autoCloseOnKill ?? true
    this.closeCode = options.closeCode ?? null
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(signal)
    if (this.autoCloseOnKill) {
      queueMicrotask(() => this.emit('close', this.closeCode))
    }
    return true
  }

  writeStdout(text: string | Buffer): void {
    this.stdout.emit('data', Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf-8'))
  }

  writeStderr(text: string | Buffer): void {
    this.stderr.emit('data', Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf-8'))
  }

  close(code: number | null = 0): void {
    this.emit('close', code)
  }
}

export interface SpawnCall {
  command: string
  args: string[]
  options: LocalSpawnOptions
  child: FakeShellChild
}

export interface FakeShellBackendHandle {
  backend: LocalWorkspaceBackend
  calls: SpawnCall[]
  children: FakeShellChild[]
}

/** 基于假 spawn 的 LocalWorkspaceBackend（用于确定性测试超时/取消/截断/参数注入）。 */
export function createFakeShellBackend(
  options: LocalWorkspaceBackendOptions & {
    childFactory?: (call: { command: string; args: readonly string[] }) => FakeShellChild
  } = {},
): FakeShellBackendHandle {
  const calls: SpawnCall[] = []
  const children: FakeShellChild[] = []
  const spawnFn: LocalSpawn = (command, args, spawnOptions) => {
    const child = options.childFactory?.({ command, args })
      ?? new FakeShellChild({ autoCloseOnKill: true })
    children.push(child)
    calls.push({ command, args: [...args], options: spawnOptions, child })
    return child
  }
  const backend = new LocalWorkspaceBackend({
    ...options,
    spawn: spawnFn,
    spawnSync: options.spawnSync ?? (() => ({ status: 1 })),
  })
  return { backend, calls, children }
}
