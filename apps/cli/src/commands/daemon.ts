/**
 * `proma daemon <start|stop|status>` — 管理本机 Proma 后台控制面 / Headless Daemon。
 *
 * 通过 `@proma/daemon-client` 自动发现 `<configDir>/daemon-control.json`，
 * 无论后台运行的是 Electron 桌面端还是独立 Headless Daemon，走同一套控制面协议。
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { DaemonControlClient, discoverDaemonControl } from '@proma/daemon-client'
import type { DaemonHealthResult, DaemonInfoResult } from '@proma/shared'
import { EXIT_ERROR, EXIT_OK, UsageError, errorLine, info } from '../output'
import { resolveConfigDir } from '../paths'
import { register } from '../registry'

function resolveDaemonEntryPath(): string {
  // 优先完整业务版 Headless 入口（59 个核心 RPC + 后台服务），找不到再回退通用最小 daemon 入口。
  // 前两组在 monorepo 内相对于 apps/cli/src/commands/daemon.ts 定位，后两组基于当前工作目录兜底。
  const relativeCandidates = [
    '../../../../apps/electron/src/headless/proma-daemon.ts',
    '../../../../packages/daemon/src/bin/proma-daemon.ts',
  ]
  const cwdCandidates = [
    'apps/electron/src/headless/proma-daemon.ts',
    'packages/daemon/src/bin/proma-daemon.ts',
  ]
  const candidates = [
    ...relativeCandidates.map((rel) => resolve(import.meta.dir, rel)),
    ...cwdCandidates.map((rel) => resolve(process.cwd(), rel)),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  // 兜底保持历史行为：返回通用 daemon 入口，由调用方报「未找到入口文件」。
  return candidates[candidates.length - 1] ?? 'packages/daemon/src/bin/proma-daemon.ts'
}

/** 启动后等待发现文件就绪的最长时间与轮询间隔（完整 Headless 入口需加载业务模块，留足余量） */
const DAEMON_START_TIMEOUT_MS = 10000
const DAEMON_START_POLL_MS = 100

function isBunExecutable(execPath: string): boolean {
  const name = basename(execPath).toLowerCase()
  return name === 'bun' || name === 'bun.exe'
}

/**
 * 解析启动 daemon 入口（`.ts`）所需的 Bun 运行时：
 * - `PROMA_BUN_PATH` 显式覆盖；
 * - 当前进程本身就是 bun（`bun apps/cli/src/index.ts`）时复用 `process.execPath`；
 * - 否则尝试 PATH 上的 `bun`（编译后的 `proma` 二进制无法直接执行 `.ts` 入口）。
 */
function resolveBunRuntime(): string {
  const override = process.env.PROMA_BUN_PATH?.trim()
  if (override) return override
  if (isBunExecutable(process.execPath)) return process.execPath
  return 'bun'
}

interface DaemonChildExit {
  code: number | null
  signal: string | null
}

async function queryRunningDaemon(configDir: string): Promise<{
  discovery: NonNullable<ReturnType<typeof discoverDaemonControl>>
  health: DaemonHealthResult
  detail: DaemonInfoResult
} | null> {
  const discovery = discoverDaemonControl(configDir)
  if (!discovery) return null
  const client = DaemonControlClient.fromDiscoveryRecord(discovery)
  try {
    const [health, detail] = await Promise.all([
      client.rpc<DaemonHealthResult>('daemon.health'),
      client.rpc<DaemonInfoResult>('daemon.info'),
    ])
    return { discovery, health, detail }
  } catch {
    return null
  } finally {
    client.close()
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolveTimer) => setTimeout(resolveTimer, ms))
}

register({
  name: 'daemon',
  summary: '管理本机 Proma 后台控制面 / Headless Daemon（start | stop | status）',
  usage: 'daemon <start|stop|status> [--json] [--config-dir DIR] [--dev]',
  async run({ args, pathOpts, json }) {
    const action = args.positionals[0] ?? 'status'
    const configDir = resolveConfigDir(pathOpts)

    if (action === 'status') {
      const running = await queryRunningDaemon(configDir)
      if (!running) {
        if (json) {
          console.log(JSON.stringify({ running: false, configDir }, null, 2))
        } else {
          info(`Proma 后台服务未运行（配置目录: ${configDir}）`)
        }
        return EXIT_OK
      }
      const payload = {
        running: true,
        configDir,
        mode: running.discovery.mode,
        pid: running.health.pid,
        transport: running.discovery.transport,
        endpoint: running.discovery.endpoint,
        uptimeMs: running.health.uptimeMs,
        protocolVersion: running.health.protocolVersion,
        activeWsClients: running.detail.activeWsClients,
        currentSeq: running.health.currentSeq,
      }
      if (json) {
        console.log(JSON.stringify(payload, null, 2))
      } else {
        const modeLabel = payload.mode === 'electron' ? 'Electron 桌面端（内嵌控制面）' : 'Headless Daemon'
        info(`Proma 后台服务运行中：${modeLabel}`)
        info(`  PID:        ${payload.pid}`)
        info(`  端点:       ${payload.transport} (${payload.endpoint})`)
        info(`  运行时长:   ${Math.round(payload.uptimeMs / 1000)}s`)
        info(`  协议版本:   v${payload.protocolVersion}`)
        info(`  WS 客户端:  ${payload.activeWsClients}`)
      }
      return EXIT_OK
    }

    if (action === 'stop') {
      const discovery = discoverDaemonControl(configDir)
      if (!discovery) {
        if (json) {
          console.log(JSON.stringify({ stopped: false, reason: 'not_running', configDir }, null, 2))
        } else {
          info(`未检测到运行中的 Proma 后台服务（配置目录: ${configDir}）`)
        }
        return EXIT_OK
      }

      const client = DaemonControlClient.fromDiscoveryRecord(discovery)
      try {
        await client.rpc('daemon.shutdown')
        if (json) {
          console.log(JSON.stringify({ stopped: true, pid: discovery.pid, mode: discovery.mode }, null, 2))
        } else {
          info(`已向 Proma ${discovery.mode === 'electron' ? '桌面端' : 'Headless Daemon'}（PID: ${discovery.pid}）发送停机请求`)
        }
        return EXIT_OK
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        if (json) {
          console.log(JSON.stringify({ stopped: false, error: message }, null, 2))
        } else {
          info(`发送停机请求失败: ${message}`)
        }
        return EXIT_ERROR
      } finally {
        client.close()
      }
    }

    if (action === 'start') {
      const existing = await queryRunningDaemon(configDir)
      if (existing) {
        if (json) {
          console.log(
            JSON.stringify(
              {
                started: false,
                alreadyRunning: true,
                pid: existing.health.pid,
                mode: existing.discovery.mode,
                endpoint: existing.discovery.endpoint,
              },
              null,
              2,
            ),
          )
        } else {
          info(
            `Proma 后台服务已在运行（模式: ${existing.discovery.mode}，PID: ${existing.health.pid}，端点: ${existing.discovery.endpoint}）`,
          )
        }
        return EXIT_OK
      }

      const entryPath = resolveDaemonEntryPath()
      if (!existsSync(entryPath)) {
        throw new Error(`未找到 proma-daemon 入口文件: ${entryPath}`)
      }

      // 上一次异常退出可能遗留失效的发现文件，用作「本次启动是否已写入新发现」的基准
      const staleDiscovery = discoverDaemonControl(configDir)
      const isFreshDiscovery = (
        candidate: NonNullable<ReturnType<typeof discoverDaemonControl>> | null,
      ): candidate is NonNullable<ReturnType<typeof discoverDaemonControl>> =>
        candidate !== null
        && (staleDiscovery === null
          || candidate.token !== staleDiscovery.token
          || candidate.pid !== staleDiscovery.pid)

      const runtime = resolveBunRuntime()
      const child = spawn(runtime, [entryPath, '--config-dir', configDir], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      })

      // 启动阶段保持对子进程的引用，以便可靠接收 error / exit 事件；
      // 发现文件就绪后再 unref 让 daemon 脱离当前 CLI 进程生命周期。
      const childState: { spawnError: Error | null; exit: DaemonChildExit | null } = {
        spawnError: null,
        exit: null,
      }
      child.once('error', (err) => {
        childState.spawnError = err
      })
      child.once('exit', (code, signal) => {
        childState.exit = { code, signal }
      })

      let discovered = discoverDaemonControl(configDir)
      for (
        let i = 0;
        i < Math.ceil(DAEMON_START_TIMEOUT_MS / DAEMON_START_POLL_MS) && !isFreshDiscovery(discovered);
        i += 1
      ) {
        if (childState.spawnError || childState.exit) break
        await sleep(DAEMON_START_POLL_MS)
        discovered = discoverDaemonControl(configDir)
      }

      if (!isFreshDiscovery(discovered)) {
        let reason: string
        if (childState.spawnError) {
          reason = `无法启动 Bun 运行时（${runtime}）: ${childState.spawnError.message}`
        } else if (childState.exit) {
          reason = `daemon 子进程在写入发现文件前退出（exitCode=${String(childState.exit.code)}）`
        } else {
          reason = `等待 daemon-control.json 超时（${DAEMON_START_TIMEOUT_MS}ms）`
          try {
            child.kill()
          } catch {
            // 子进程可能已自行退出
          }
        }
        if (json) {
          console.log(JSON.stringify({ started: false, reason, runtime, configDir }, null, 2))
        } else {
          errorLine(`Proma Headless Daemon 启动失败: ${reason}`)
        }
        return EXIT_ERROR
      }

      child.unref()

      if (json) {
        console.log(
          JSON.stringify(
            {
              started: true,
              pid: discovered.pid,
              transport: discovered.transport,
              endpoint: discovered.endpoint,
              configDir,
            },
            null,
            2,
          ),
        )
      } else {
        info(`Proma Headless Daemon 已启动（PID: ${discovered.pid}，端点: ${discovered.endpoint}）`)
      }
      return EXIT_OK
    }

    throw new UsageError(`未知子命令: ${action}（支持: start | stop | status）`)
  },
})
