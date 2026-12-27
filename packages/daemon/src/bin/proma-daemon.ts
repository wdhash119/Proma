#!/usr/bin/env bun
/**
 * `proma-daemon` 可执行入口（M6 / M7）。
 *
 * 用法：
 *   bun packages/daemon/src/bin/proma-daemon.ts [--config-dir <path>]
 */

import { startDaemonBootstrap } from '../daemon-bootstrap'
import { LocalControlServer } from '../local-control-server'

function parseConfigDirArg(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--config-dir' && argv[i + 1]) {
      return argv[i + 1]
    }
    if (argv[i]?.startsWith('--config-dir=')) {
      return argv[i]!.slice('--config-dir='.length)
    }
  }
  return undefined
}

async function main(): Promise<void> {
  const configDir = parseConfigDirArg(process.argv.slice(2))
  let controlServer: LocalControlServer | null = null

  const ctx = await startDaemonBootstrap({
    configDir,
    mode: 'headless',
    appVersion: '0.1.1',
    onStart: async (startedCtx) => {
      const server = new LocalControlServer({
        transport: startedCtx.discovery.transport,
        endpoint: startedCtx.discovery.endpoint,
        token: startedCtx.discovery.token,
        mode: startedCtx.mode,
        appVersion: startedCtx.platform.runtime.appVersion,
        startedAt: startedCtx.discovery.startedAt,
        eventSink: startedCtx.platform.events,
        onShutdownRequest: () => {
          void startedCtx.shutdown('rpc_shutdown')
        },
      })
      await server.start()
      controlServer = server
      // 若底层传输（如 Windows Named Pipe）自动回退到 tcp-loopback，同步更新最终 discovery
      // （统一经 ctx.updateDiscovery，由 bootstrap 负责原子落盘，入口不再自行写文件）
      if (
        server.currentTransport !== startedCtx.discovery.transport
        || server.currentEndpoint !== startedCtx.discovery.endpoint
      ) {
        startedCtx.updateDiscovery({
          transport: server.currentTransport,
          endpoint: server.currentEndpoint,
        })
      }
    },
    onStop: async () => {
      if (controlServer) {
        const active = controlServer
        controlServer = null
        await active.stop()
      }
    },
  })

  console.log(
    `[proma-daemon] 已启动（PID: ${ctx.discovery.pid}，模式: ${ctx.mode}，配置目录: ${ctx.configDir}，端点: ${ctx.discovery.endpoint}）`,
  )
}

main().catch((error) => {
  console.error('[proma-daemon] 启动失败:', error instanceof Error ? error.message : error)
  process.exit(1)
})
