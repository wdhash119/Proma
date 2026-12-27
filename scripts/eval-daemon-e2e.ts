/**
 * M9 无头 Daemon 端到端验收与性能基线采集脚本。
 *
 * 验收矩阵（对应 step1-headless-daemon-plan.md §M9）：
 * 1. 拉起真实 `proma-daemon` 子进程（独立临时 configDir），采集冷启动耗时；
 * 2. 校验 `daemon-control.json` 发现字段（mode / 256-bit Token）与 `daemon.lock` PID 一致性；
 * 3. 校验互斥锁：存活时第二个实例无法获取 `daemon.lock`（DaemonLockConflictError）；
 * 4. 同进程拉起 `LocalControlServer` + `DaemonControlClient`，验证：
 *    - 401 鉴权拦截；
 *    - `daemon.health` / `daemon.info` JSON-RPC 2.0 往返；
 *    - 模拟权限审批 RPC（`agent.permission.respond`）；
 *    - WebSocket 实时事件推送与 `lastSeq` 断线重连补发；
 * 5. 验证 `proma-enc:v2:` 密钥加解密、篡改拒绝（旧 safeStorage 密文迁移指引）与直接加密互通；
 * 6. 采集并打印基线指标（子进程冷启动耗时、当前进程 RSS / HeapUsed）；
 * 7. 通过控制面 RPC `daemon.shutdown` 优雅停机，等待子进程自行退出后断言
 *    `daemon-control.json` 与 `daemon.lock` 均被清理（不依赖 POSIX 信号，兼容 Windows）；
 * 8. 额外拉起完整 Headless 入口（`apps/electron/src/headless/proma-daemon.ts`，独立临时 configDir），
 *    校验 `daemon.info.registeredMethods` 包含协议清单全部 59 个方法、业务只读 RPC 可用，并能优雅停机。
 *
 * 用法：
 *   bun run eval:daemon-e2e
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  DaemonLockConflictError,
  LocalControlServer,
  acquireDaemonLock,
  readDaemonDiscovery,
  readDaemonLock,
} from '@proma/daemon'
import { DaemonControlClient } from '@proma/daemon-client'
import {
  createInMemoryEventSink,
  createSecretCodec,
  createUnavailableSecretStore,
  encryptPromaEncV2,
  isPromaEncV2,
} from '@proma/host-platform'
import {
  CONTROL_RPC_METHODS,
  type ControlEventFrame,
  type DaemonHealthResult,
  type DaemonInfoResult,
} from '@proma/shared'

const REPO_ROOT = resolve(import.meta.dir, '..')
const DAEMON_ENTRY = join(REPO_ROOT, 'packages', 'daemon', 'src', 'bin', 'proma-daemon.ts')
const HEADLESS_DAEMON_ENTRY = join(REPO_ROOT, 'apps', 'electron', 'src', 'headless', 'proma-daemon.ts')

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`验收失败：${message}`)
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms))
}

const DAEMON_SHUTDOWN_TIMEOUT_MS = 5000

function hasChildExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

/** 等待子进程自行退出；超时返回 false（不会主动 kill） */
async function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (hasChildExited(child)) return true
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

/** 验收失败时的兜底清理，避免遗留孤儿 daemon 进程；不参与验收断言 */
async function forceTerminateChild(child: ChildProcess): Promise<void> {
  if (hasChildExited(child)) return
  try {
    // 注意：Windows 上 kill 是无条件终止进程，不会触发 daemon 自身清理逻辑，故仅作失败兜底
    child.kill('SIGTERM')
  } catch {
    // 子进程可能已退出
  }
  if (await waitForChildExit(child, 2000)) return
  try {
    child.kill('SIGKILL')
  } catch {
    // 忽略
  }
  await waitForChildExit(child, 1000)
}

async function runSubprocessAndLockChecks(configDir: string): Promise<{ coldStartMs: number; pid: number }> {
  const startAt = performance.now()
  const stderrChunks: Buffer[] = []
  const stdoutChunks: Buffer[] = []
  const child = spawn(process.execPath, [DAEMON_ENTRY, '--config-dir', configDir], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
  child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk))

  try {
    let discovery = readDaemonDiscovery(configDir)
    for (let i = 0; i < 60 && !discovery; i += 1) {
      if (child.exitCode !== null) break
      await sleep(50)
      discovery = readDaemonDiscovery(configDir)
    }
    const coldStartMs = Math.round(performance.now() - startAt)
    if (discovery === null) {
      const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim()
      const stdoutText = Buffer.concat(stdoutChunks).toString('utf8').trim()
      throw new Error(
        `验收失败：proma-daemon 未写入 daemon-control.json（exitCode=${child.exitCode}）` +
          (stderrText ? `\n[stderr]\n${stderrText}` : '') +
          (stdoutText ? `\n[stdout]\n${stdoutText}` : ''),
      )
    }
    assert(discovery.token.length === 64, `Token 长度异常：期望 64，实际 ${discovery.token.length}`)
    assert(discovery.mode === 'headless', `发现文件 mode 异常：${discovery.mode}`)

    const lock = readDaemonLock(configDir)
    assert(lock !== null && lock.pid === discovery.pid, 'daemon.lock PID 与发现文件不一致')

    // 互斥锁校验：第二个实例必须抛 DaemonLockConflictError
    let conflictCaught = false
    try {
      acquireDaemonLock({ configDir, mode: 'electron' })
    } catch (err) {
      conflictCaught = err instanceof DaemonLockConflictError
    }
    assert(conflictCaught, '存活 Daemon 持锁时未能拦截第二个实例')

    // 优雅停机：走控制面 RPC `daemon.shutdown`，而非 POSIX 信号
    // （Windows 上 child.kill('SIGTERM') 是无条件终止，不会执行清理逻辑）。
    const client = DaemonControlClient.fromDiscoveryRecord(discovery)
    try {
      await client.rpc('daemon.shutdown')
    } finally {
      client.close()
    }

    const exitedGracefully = await waitForChildExit(child, DAEMON_SHUTDOWN_TIMEOUT_MS)
    assert(exitedGracefully, `daemon.shutdown 后子进程未在 ${DAEMON_SHUTDOWN_TIMEOUT_MS}ms 内退出`)
    assert(readDaemonDiscovery(configDir) === null, '优雅停机后 daemon-control.json 未被清理')
    assert(readDaemonLock(configDir) === null, '优雅停机后 daemon.lock 未被清理')

    return { coldStartMs, pid: discovery.pid }
  } finally {
    await forceTerminateChild(child)
  }
}

/**
 * 校验完整 Headless 入口（apps/electron）：
 * - 独立临时 configDir + 临时 HOME（不触碰真实 ~/.proma）；
 * - `daemon.info.registeredMethods` 包含协议清单全部 59 个方法（56 核心业务 + 3 内置）；
 * - 业务只读 RPC `workspace.list` 可正常返回（非空壳）；
 * - `daemon.shutdown` 后子进程自行退出，发现文件与锁被清理。
 */
async function runHeadlessEntryChecks(): Promise<void> {
  const rootDir = mkdtempSync(join(tmpdir(), 'proma-m9-headless-'))
  const configDir = join(rootDir, 'config')
  const fakeHome = join(rootDir, 'home')
  const childEnv: NodeJS.ProcessEnv = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome }
  delete childEnv.PROMA_CONFIG_DIR
  delete childEnv.PROMA_DEV

  const child = spawn(process.execPath, [HEADLESS_DAEMON_ENTRY, '--config-dir', configDir], {
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const stdoutChunks: Buffer[] = []
  const stderrChunks: Buffer[] = []
  child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
  child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk))

  try {
    let discovery = readDaemonDiscovery(configDir)
    for (let i = 0; i < 300 && !discovery; i += 1) {
      if (child.exitCode !== null) break
      await sleep(50)
      discovery = readDaemonDiscovery(configDir)
    }
    if (discovery === null) {
      throw new Error(
        `验收失败：Headless 入口未在 15s 内写入 daemon-control.json（exitCode=${child.exitCode}）` +
          (stderrChunks.length > 0 ? `\n[stderr]\n${Buffer.concat(stderrChunks).toString('utf8').trim()}` : '') +
          (stdoutChunks.length > 0 ? `\n[stdout]\n${Buffer.concat(stdoutChunks).toString('utf8').trim()}` : ''),
      )
    }
    assert(discovery.mode === 'headless', `Headless 入口发现文件 mode 异常：${discovery.mode}`)

    const client = DaemonControlClient.fromDiscoveryRecord(discovery)
    try {
      const info = await client.rpc<DaemonInfoResult>('daemon.info')
      const missingMethods = CONTROL_RPC_METHODS.filter((method) => !info.registeredMethods.includes(method))
      assert(
        missingMethods.length === 0,
        `Headless 入口缺少协议方法：${missingMethods.join(', ')}（已注册 ${info.registeredMethods.length} 个）`,
      )
      assert(
        info.registeredMethods.length === CONTROL_RPC_METHODS.length,
        `Headless 入口注册方法数异常：期望 ${CONTROL_RPC_METHODS.length}，实际 ${info.registeredMethods.length}`,
      )

      // 业务只读 RPC：确认不是仅注册空壳的热启动
      const workspaces = await client.rpc<unknown[]>('workspace.list')
      assert(Array.isArray(workspaces), 'Headless 入口 workspace.list 应返回数组')

      await client.rpc('daemon.shutdown')
    } finally {
      client.close()
    }

    const exitedGracefully = await waitForChildExit(child, DAEMON_SHUTDOWN_TIMEOUT_MS)
    assert(exitedGracefully, `Headless 入口 daemon.shutdown 后子进程未在 ${DAEMON_SHUTDOWN_TIMEOUT_MS}ms 内退出`)
    assert(readDaemonDiscovery(configDir) === null, 'Headless 入口停机后 daemon-control.json 未被清理')
    assert(readDaemonLock(configDir) === null, 'Headless 入口停机后 daemon.lock 未被清理')
  } finally {
    await forceTerminateChild(child)
    rmSync(rootDir, { recursive: true, force: true })
  }
}

async function runControlPlaneChecks(): Promise<void> {
  const sink = createInMemoryEventSink()
  const token = randomBytes(32).toString('hex')
  const server = new LocalControlServer({
    transport: 'tcp-loopback',
    endpoint: '127.0.0.1',
    port: 0,
    token,
    mode: 'headless',
    appVersion: '0.1.0-m9',
    eventSink: sink,
  })

  const approvals: string[] = []
  server.registerHandler<{ requestId: string; approved: boolean }, { accepted: boolean }>(
    'agent.permission.respond',
    (params) => {
      approvals.push(`${params.requestId}:${params.approved}`)
      return { accepted: true }
    },
  )

  const endpoint = await server.start()
  const client = new DaemonControlClient({
    transport: 'tcp-loopback',
    endpoint,
    token,
  })

  try {
    // 1. 鉴权失败校验
    const badRes = await fetch(`${endpoint}/control/v1/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'daemon.health' }),
    })
    assert(badRes.status === 401, `错误 Token 应返回 401，实际 ${badRes.status}`)

    // 2. daemon.health / daemon.info
    const health = await client.rpc<DaemonHealthResult>('daemon.health')
    assert(health.ok === true && health.mode === 'headless', 'daemon.health 返回异常')
    const info = await client.rpc<DaemonInfoResult>('daemon.info')
    assert(info.registeredMethods.includes('agent.permission.respond'), '未注册自定义审批 RPC')

    // 3. 权限审批闭环
    const permRes = await client.rpc<{ accepted: boolean }, { requestId: string; approved: boolean }>(
      'agent.permission.respond',
      { requestId: 'req-42', approved: true },
    )
    assert(permRes.accepted && approvals[0] === 'req-42:true', '权限审批 RPC 闭环异常')

    // 4. WS 实时推送 + lastSeq 补发
    sink.broadcast('agent.stream', { seqTag: 'before-1' })
    sink.broadcast('agent.stream', { seqTag: 'before-2' })

    const received: ControlEventFrame[] = []
    const subInfo = await client.connectEvents({
      topics: ['agent.stream'],
      lastSeq: 1,
      autoReconnect: false,
      onEvent: (ev) => received.push(ev),
    })
    assert(subInfo.replayedCount === 1, `期望补发 1 条事件，实际 ${subInfo.replayedCount}`)

    sink.broadcast('agent.stream', { seqTag: 'live-3' })
    await sleep(40)
    const tags = received.map((e) => (e.payload as { seqTag: string }).seqTag)
    assert(
      tags.length === 2 && tags[0] === 'before-2' && tags[1] === 'live-3',
      `WS 事件顺序异常: ${JSON.stringify(tags)}`,
    )
  } finally {
    client.close()
    await server.stop()
  }
}

function runSecretChecks(): void {
  const key = randomBytes(32)
  const codec = createSecretCodec({
    legacyStore: createUnavailableSecretStore(),
    masterKeyProvider: {
      getKey: () => key,
      getOrCreateKey: () => key,
    },
    preferV2Write: true,
  })

  const cipher = codec.encode('sk-m9-test-secret')
  assert(isPromaEncV2(cipher), '新写入密文应带 proma-enc:v2: 前缀')
  assert(codec.decode(cipher) === 'sk-m9-test-secret', 'proma-enc:v2: 解密结果不匹配')

  let caughtHint = false
  try {
    codec.decode(Buffer.from('legacy-safe-storage-bytes').toString('base64'))
  } catch (err) {
    caughtHint = err instanceof Error && err.message.includes('请启动一次桌面版 Proma 自动迁移')
  }
  assert(caughtHint, '无头模式遇到旧 safeStorage 密文应抛出迁移指引错误')

  // 确认直接使用 encryptPromaEncV2 也能被同一个 codec 解开
  const direct = encryptPromaEncV2('direct-value', key)
  assert(codec.decode(direct) === 'direct-value', 'direct encryptPromaEncV2 互通失败')
}

async function main(): Promise<void> {
  const tempDir = mkdtempSync(join(tmpdir(), 'proma-m9-e2e-'))
  try {
    const { coldStartMs, pid } = await runSubprocessAndLockChecks(tempDir)
    await runHeadlessEntryChecks()
    await runControlPlaneChecks()
    runSecretChecks()

    const mem = process.memoryUsage()
    const rssMb = (mem.rss / 1024 / 1024).toFixed(1)
    const heapMb = (mem.heapUsed / 1024 / 1024).toFixed(1)

    console.log('\n=== Proma M9 无头 Daemon E2E 验收通过 ===')
    console.log(`  子进程 PID:         ${pid}`)
    console.log(`  冷启动耗时:         ${coldStartMs} ms`)
    console.log(`  当前进程 RSS 基线:  ${rssMb} MB`)
    console.log(`  当前进程 Heap 基线: ${heapMb} MB`)
    console.log('  校验项:             daemon.lock 互斥 / 发现文件 / 优雅停机清理 / 401 鉴权 / JSON-RPC / WS 补发 / proma-enc:v2 / Headless 入口 59 方法\n')
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
