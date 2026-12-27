/**
 * Headless Daemon 完整入口端到端测试（WP-F）。
 *
 * 通过真实子进程启动 `apps/electron/src/headless/proma-daemon.ts`（纯 Bun、无 Electron）：
 * - `daemon.info.registeredMethods` 必须与协议清单 `CONTROL_RPC_METHODS` 完全一致（59 个：
 *   56 个核心业务 RPC + 3 个内置 daemon.*）；
 * - `daemon.info.appVersion` 必须等于 `apps/electron/package.json` 的 version（不能是解析失败的 0.0.0）；
 * - 业务 RPC 实测：只读 `workspace.list` / `session.list`，写读回路
 *   `workspace.create` → `workspace.get` → `workspace.list`；
 * - `--config-dir` 参数与 `PROMA_CONFIG_DIR` 环境变量两种方式都把数据根切到独立临时目录
 *   （不触碰真实 ~/.proma，也不受 PROMA_DEV 影响）；
 * - `daemon.shutdown` 后子进程自行退出，并清理 `daemon-control.json` 与 `daemon.lock`。
 *
 * 为什么用子进程：入口会配置全局 HostPlatform 并启动文件监听、调度器等多个进程级单例；
 * 子进程既隔离这些状态，也保证不依赖 bun test preload 的 electron mock（真实无 Electron 环境）。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { readDaemonDiscovery, readDaemonLock, type DaemonControlDiscovery } from '@proma/daemon'
import { DaemonControlClient } from '@proma/daemon-client'
import { CONTROL_RPC_METHODS, type DaemonInfoResult } from '@proma/shared'

const REPO_ROOT = resolve(import.meta.dir, '../../../..')
const HEADLESS_ENTRY = resolve(import.meta.dir, 'proma-daemon.ts')
const EXPECTED_METHOD_COUNT = 59
/** `apps/electron/package.json` 的版本，Headless Daemon 上报的 appVersion 应与之一致（不能是 0.0.0）。 */
const EXPECTED_APP_VERSION = ((): string => {
  const parsed = JSON.parse(readFileSync(resolve(import.meta.dir, '../../package.json'), 'utf8')) as { version?: unknown }
  if (typeof parsed.version !== 'string' || parsed.version.trim().length === 0) {
    throw new Error('apps/electron/package.json 缺少 version 字段')
  }
  return parsed.version.trim()
})()

const START_TIMEOUT_MS = 30000
const SHUTDOWN_TIMEOUT_MS = 10000
const POLL_INTERVAL_MS = 50

const trackedDirs: string[] = []
const spawnedChildren: ChildProcess[] = []

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  trackedDirs.push(dir)
  return dir
}

/** 构造子进程环境：清掉可能干扰入口的 PROMA_* 变量，并把 HOME 指向临时目录。 */
function buildChildEnv(fakeHome: string, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value
  }
  delete env.PROMA_CONFIG_DIR
  delete env.PROMA_DEV
  env.HOME = fakeHome
  env.USERPROFILE = fakeHome
  return { ...env, ...extra }
}

interface SpawnedDaemon {
  readonly child: ChildProcess
  /** 子进程 stdout/stderr 合并日志，用于启动失败时的诊断。 */
  logs(): string
}

function spawnHeadlessDaemon(args: string[], env: Record<string, string>): SpawnedDaemon {
  let output = ''
  const child = spawn(process.execPath, [HEADLESS_ENTRY, ...args], {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  child.stdout?.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8')
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8')
  })
  spawnedChildren.push(child)
  return { child, logs: () => output }
}

async function waitForDiscovery(configDir: string, daemon: SpawnedDaemon): Promise<DaemonControlDiscovery> {
  const deadline = Date.now() + START_TIMEOUT_MS
  while (Date.now() < deadline) {
    const discovery = readDaemonDiscovery(configDir)
    if (discovery) return discovery
    if (daemon.child.exitCode !== null || daemon.child.signalCode !== null) break
    await sleep(POLL_INTERVAL_MS)
  }
  throw new Error(
    `Headless Daemon 未在 ${START_TIMEOUT_MS}ms 内写入 daemon-control.json（exitCode=${String(daemon.child.exitCode)}）\n${daemon.logs()}`,
  )
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true
  return await new Promise<boolean>((resolveExit) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit)
      resolveExit(false)
    }, timeoutMs)
    const onExit = (): void => {
      clearTimeout(timer)
      resolveExit(true)
    }
    child.once('exit', onExit)
  })
}

async function shutdownDaemon(
  configDir: string,
  discovery: DaemonControlDiscovery,
  daemon: SpawnedDaemon,
): Promise<void> {
  const client = DaemonControlClient.fromDiscoveryRecord(discovery)
  try {
    await client.rpc('daemon.shutdown')
  } finally {
    client.close()
  }
  const exited = await waitForExit(daemon.child, SHUTDOWN_TIMEOUT_MS)
  expect(exited).toBe(true)
  expect(readDaemonDiscovery(configDir)).toBeNull()
  expect(readDaemonLock(configDir)).toBeNull()
}

afterEach(async () => {
  while (spawnedChildren.length > 0) {
    const child = spawnedChildren.pop()
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL')
      } catch {
        // 子进程可能已退出
      }
      await waitForExit(child, 2000)
    }
  }
  while (trackedDirs.length > 0) {
    const dir = trackedDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('Headless Daemon 完整入口', () => {
  test('Given --config-dir 独立临时目录 When 启动 Then 注册全部 59 个协议方法且业务只读/写读 RPC 可用', async () => {
    const configDir = makeTempDir('proma-headless-arg-')
    const fakeHome = makeTempDir('proma-headless-arg-home-')
    const daemon = spawnHeadlessDaemon(['--config-dir', configDir], buildChildEnv(fakeHome))

    const discovery = await waitForDiscovery(configDir, daemon)
    expect(discovery.mode).toBe('headless')

    const client = DaemonControlClient.fromDiscoveryRecord(discovery)
    try {
      // 1. 协议方法清单：与共享协议定义完全一致（56 核心业务 + 3 内置 daemon.*）
      const info = await client.rpc<DaemonInfoResult>('daemon.info')
      expect(info.mode).toBe('headless')
      // appVersion 必须来自 apps/electron/package.json，而不是解析失败后的 0.0.0 回退值
      expect(info.appVersion).toBe(EXPECTED_APP_VERSION)
      expect(info.appVersion).not.toBe('0.0.0')
      expect(info.registeredMethods).toHaveLength(EXPECTED_METHOD_COUNT)
      expect(CONTROL_RPC_METHODS).toHaveLength(EXPECTED_METHOD_COUNT)
      expect([...info.registeredMethods].sort()).toEqual([...CONTROL_RPC_METHODS].sort())
      for (const method of ['daemon.health', 'daemon.info', 'daemon.shutdown', 'workspace.list', 'session.list', 'memory.overview']) {
        expect(info.registeredMethods).toContain(method)
      }

      // 2. 只读业务 RPC 不是空壳
      const workspacesBefore = await client.rpc<unknown[]>('workspace.list')
      expect(Array.isArray(workspacesBefore)).toBe(true)
      expect(workspacesBefore).toHaveLength(0)
      const sessionsBefore = await client.rpc<unknown[]>('session.list')
      expect(Array.isArray(sessionsBefore)).toBe(true)
      expect(sessionsBefore).toHaveLength(0)

      // 3. 写读回路：创建 → 读取 → 列表
      const created = await client.rpc<{ id: string; name: string; slug: string }>(
        'workspace.create',
        { name: 'headless-e2e-workspace' },
      )
      expect(typeof created.id).toBe('string')
      expect(created.name).toBe('headless-e2e-workspace')

      const fetched = await client.rpc<{ id: string; name: string } | null>('workspace.get', { id: created.id })
      expect(fetched?.id).toBe(created.id)
      expect(fetched?.name).toBe('headless-e2e-workspace')

      const workspacesAfter = await client.rpc<Array<{ id: string }>>('workspace.list')
      expect(workspacesAfter.some((item) => item.id === created.id)).toBe(true)

      // 4. 数据根隔离：工作区落在显式 configDir 下，真实默认根（临时 fakeHome/.proma）未被创建
      //    （不调用 workspace.delete：业务规则要求至少保留一个项目，临时目录由 afterEach 清理）
      expect(existsSync(join(configDir, 'agent-workspaces', created.slug))).toBe(true)
      expect(existsSync(join(fakeHome, '.proma'))).toBe(false)
    } finally {
      client.close()
    }

    await shutdownDaemon(configDir, discovery, daemon)
  }, 60000)

  test('Given 仅设置 PROMA_CONFIG_DIR When 启动 Then 数据根与发现文件都落在该目录且 59 个方法可用', async () => {
    const configDir = makeTempDir('proma-headless-env-')
    const fakeHome = makeTempDir('proma-headless-env-home-')
    const daemon = spawnHeadlessDaemon([], buildChildEnv(fakeHome, { PROMA_CONFIG_DIR: configDir }))

    const discovery = await waitForDiscovery(configDir, daemon)
    expect(discovery.mode).toBe('headless')

    const client = DaemonControlClient.fromDiscoveryRecord(discovery)
    try {
      const info = await client.rpc<DaemonInfoResult>('daemon.info')
      expect(info.appVersion).toBe(EXPECTED_APP_VERSION)
      expect(info.registeredMethods).toHaveLength(EXPECTED_METHOD_COUNT)
      const sessions = await client.rpc<unknown[]>('session.list')
      expect(Array.isArray(sessions)).toBe(true)
    } finally {
      client.close()
    }

    await shutdownDaemon(configDir, discovery, daemon)
  }, 60000)
})
