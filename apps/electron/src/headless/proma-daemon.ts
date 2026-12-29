#!/usr/bin/env bun
/**
 * Proma Headless Daemon 完整入口（WP-F）。
 *
 * 与 `packages/daemon/src/bin/proma-daemon.ts`（仅内置 3 个 `daemon.*` 方法的最小骨架）不同，
 * 本入口在纯 Bun 下启动完整的可无头运行后台服务，并通过 `registerCoreControlRpcHandlers`
 * 注册核心 7 域 56 个业务 RPC（连同内置 3 个 `daemon.*` 共 59 个协议方法）。
 *
 * 启动顺序（`onStart`，逐项隔离，失败只记录日志不阻断启动）：
 * 1. `LocalControlServer` + 核心 RPC 注册 → `server.start()`；
 *    传输/端点因回退变化（如 Windows Named Pipe → tcp-loopback）时经 `ctx.updateDiscovery` 回写；
 * 2. `startRuntimeInitialization({ skipNodeDetection: true })`（异步探测，不阻塞发现文件落盘）；
 * 3. `startWorkspaceWatcher()`（事件经 HostEventSink 广播，无需窗口）；
 * 4. `recoverPendingMemoryArchives()`（续跑崩溃遗留的记忆主题归档 journal）；
 * 5. IM Bridge 注册（飞书 / 钉钉 / Slack / 微信，与桌面端 `index.ts` 等价）
 *    → `startAllBridges()` + `startBridgeSelfHealing()`；
 * 6. `startScheduler()`（Automation 定时任务）；
 * 7. `startPlanningReminderScheduler()`（任务/日程提醒；无主窗口，不注入点击回调）。
 *
 * 停机顺序（`onStop`，逆序且逐项隔离）：计划提醒 → 定时任务 → Bridge 自愈 / 全部 Bridge →
 * 工作区监听 → 活跃 Agent / 终端 → 会话索引与协同看板落盘 → `LocalControlServer.stop()`；
 * 随后由 `startDaemonBootstrap` 清理发现文件与 `daemon.lock`。
 *
 * 用法：
 *   bun apps/electron/src/headless/proma-daemon.ts [--config-dir <path>]
 *   PROMA_CONFIG_DIR=/path/to/config bun apps/electron/src/headless/proma-daemon.ts
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { LocalControlServer } from '@proma/daemon'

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

/**
 * 收集当前模块可能所在的目录，兼容两种运行形态：
 * - 源码（Bun/ESM）：`apps/electron/src/headless`，`import.meta.dir` / `import.meta.url` 可用；
 * - esbuild CJS bundle（`dist/proma-daemon.cjs`，打包后在 `app.asar/dist`）：只有 `__dirname` 真实可用，
 *   `import.meta` 被 esbuild 置为空对象。
 */
function collectVersionBaseDirs(): string[] {
  const dirs: string[] = []

  // CJS bundle：`__dirname` 为 bundle 所在目录；ESM 环境下未定义，用 typeof 判断避免 ReferenceError。
  if (typeof __dirname === 'string' && __dirname.length > 0) {
    dirs.push(__dirname)
  }

  // Bun 源码运行：`import.meta.dir` 可用；CJS bundle 下为 undefined。
  const metaDir: unknown = import.meta.dir
  if (typeof metaDir === 'string' && metaDir.length > 0) {
    dirs.push(metaDir)
  }

  // ESM：由 `import.meta.url`（file:// URL）推导模块目录；非法或非 file 协议时忽略该来源。
  const metaUrl: unknown = import.meta.url
  if (typeof metaUrl === 'string' && metaUrl.startsWith('file:')) {
    try {
      dirs.push(dirname(fileURLToPath(metaUrl)))
    } catch {
      // 非法 file URL 只表示该来源不可用，继续使用其他候选目录
    }
  }

  return [...new Set(dirs)]
}

/**
 * 读取应用版本，失败时回退 0.0.0。
 *
 * 候选路径（按模块目录逐个尝试，`../package.json` 优先于 `../../package.json`）：
 * - 源码：`src/headless/../../package.json` → `apps/electron/package.json`；
 * - 打包后：`app.asar/dist/../package.json` → `app.asar/package.json`（electron-builder 写入的应用版本）。
 */
function resolveAppVersion(): string {
  try {
    for (const baseDir of collectVersionBaseDirs()) {
      for (const relativePath of ['../package.json', '../../package.json']) {
        try {
          const packageJsonPath = resolve(baseDir, relativePath)
          if (!existsSync(packageJsonPath)) continue
          const parsed = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as { version?: unknown }
          if (typeof parsed.version === 'string' && parsed.version.trim().length > 0) {
            return parsed.version.trim()
          }
        } catch {
          // 单个候选文件读取/解析失败时继续尝试下一个候选
        }
      }
    }
  } catch {
    // 兜底：任何未预期的异常都不影响 daemon 启动
  }
  return '0.0.0'
}

/** 启动步骤隔离：单项失败只记录日志，不阻断后续启动步骤（对应桌面端 index.ts 的 safeRun/safeAwait）。 */
async function runStartupStep(name: string, step: () => Promise<void> | void): Promise<void> {
  try {
    await step()
  } catch (error) {
    console.error(`[proma-daemon] 启动步骤 ${name} 失败（已隔离）:`, error)
  }
}

/** 停机步骤隔离：单项失败只记录日志，保证后续清理步骤与发现文件/锁释放仍能执行。 */
async function runShutdownStep(name: string, step: () => Promise<void> | void): Promise<void> {
  try {
    await step()
  } catch (error) {
    console.error(`[proma-daemon] 停机步骤 ${name} 失败（已隔离）:`, error)
  }
}

let bridgesRegistered = false

/**
 * 注册可无头运行的 IM Bridge，与桌面端 `apps/electron/src/main/index.ts` 的
 * `registerBridge()` 调用等价（飞书 / 钉钉 / Slack / 微信）。
 *
 * 仅注册一次；`startAllBridges()` 只启动配置完整的 Bridge，未配置时保持空转。
 */
async function registerHeadlessBridges(): Promise<void> {
  if (bridgesRegistered) return

  const [
    { registerBridge },
    { feishuBridgeManager },
    { getFeishuMultiBotConfig },
    { dingtalkBridgeManager },
    { getDingTalkMultiBotConfig },
    { slackBridgeManager },
    { getSlackConfig },
    { wechatBridge },
    { getWeChatConfig },
    { redactSensitiveLogValue },
  ] = await Promise.all([
    import('@proma/daemon/lib/bridge-registry'),
    import('@proma/daemon/lib/feishu-bridge-manager'),
    import('@proma/daemon/lib/feishu-config'),
    import('@proma/daemon/lib/dingtalk-bridge-manager'),
    import('@proma/daemon/lib/dingtalk-config'),
    import('@proma/daemon/lib/slack-bridge-manager'),
    import('@proma/daemon/lib/slack-config'),
    import('@proma/daemon/lib/wechat-bridge'),
    import('@proma/daemon/lib/wechat-config'),
    import('@proma/daemon/lib/bridge-log-redaction'),
  ])

  registerBridge({
    name: '飞书 BridgeManager',
    shouldAutoStart: () => {
      const config = getFeishuMultiBotConfig()
      return config.bots.some((b) => b.enabled && b.appId && b.appSecret)
    },
    needsRecovery: () => {
      const config = getFeishuMultiBotConfig()
      const states = feishuBridgeManager.getStates()
      return config.bots.some((bot) => (
        bot.enabled
        && !!bot.appId
        && !!bot.appSecret
        && states.bots[bot.id]?.status === 'error'
      ))
    },
    start: () => feishuBridgeManager.startAll(),
    stop: () => feishuBridgeManager.stopAll(),
    recover: async () => {
      const config = getFeishuMultiBotConfig()
      let failedCount = 0
      for (const bot of config.bots) {
        if (!bot.enabled || !bot.appId || !bot.appSecret) continue
        try {
          await feishuBridgeManager.restartBot(bot.id)
        } catch (error) {
          failedCount++
          console.error(`[飞书 BridgeManager] Bot "${bot.name}" 自愈恢复失败:`, error)
        }
      }
      if (failedCount > 0) {
        throw new Error(`${failedCount} 个飞书 Bot 自愈恢复失败`)
      }
    },
  })

  registerBridge({
    name: '钉钉 BridgeManager',
    shouldAutoStart: () => {
      const config = getDingTalkMultiBotConfig()
      return config.bots.some((b) => b.enabled && b.clientId && b.clientSecret)
    },
    needsRecovery: () => {
      const config = getDingTalkMultiBotConfig()
      const states = dingtalkBridgeManager.getStates()
      return config.bots.some((bot) => (
        bot.enabled
        && !!bot.clientId
        && !!bot.clientSecret
        && states.bots[bot.id]?.status === 'error'
      ))
    },
    start: () => dingtalkBridgeManager.startAll(),
    stop: () => dingtalkBridgeManager.stopAll(),
    recover: async () => {
      const config = getDingTalkMultiBotConfig()
      let failedCount = 0
      for (const bot of config.bots) {
        if (!bot.enabled || !bot.clientId || !bot.clientSecret) continue
        try {
          await dingtalkBridgeManager.restartBot(bot.id)
        } catch (error) {
          failedCount++
          console.error(`[钉钉 BridgeManager] Bot "${bot.name}" 自愈恢复失败:`, error)
        }
      }
      if (failedCount > 0) {
        throw new Error(`${failedCount} 个钉钉 Bot 自愈恢复失败`)
      }
    },
  })

  registerBridge({
    name: 'Slack BridgeManager',
    shouldAutoStart: () => {
      const config = getSlackConfig()
      return config.bots.some((bot) => bot.enabled && bot.botToken && bot.appToken)
    },
    needsRecovery: () => {
      const config = getSlackConfig()
      const states = slackBridgeManager.getStates()
      return config.bots.some((bot) => (
        bot.enabled
        && !!bot.botToken
        && !!bot.appToken
        && states.bots[bot.id]?.status === 'error'
      ))
    },
    start: () => slackBridgeManager.startAll(),
    stop: () => slackBridgeManager.stopAll(),
    recover: async () => {
      const config = getSlackConfig()
      let failedCount = 0
      for (const bot of config.bots) {
        if (!bot.enabled || !bot.botToken || !bot.appToken) continue
        try {
          await slackBridgeManager.restartBot(bot.id)
        } catch (error) {
          failedCount++
          console.error(`[Slack BridgeManager] Bot "${bot.name}" 自愈恢复失败:`, redactSensitiveLogValue(error))
        }
      }
      if (failedCount > 0) {
        throw new Error(`${failedCount} 个 Slack Bot 自愈恢复失败`)
      }
    },
  })

  registerBridge({
    name: '微信 Bridge',
    shouldAutoStart: () => {
      const config = getWeChatConfig()
      return !!(config.enabled && config.credentials)
    },
    needsRecovery: () => wechatBridge.getStatus().status === 'error',
    start: () => wechatBridge.start(),
    stop: () => wechatBridge.stop(),
  })

  bridgesRegistered = true
}

/**
 * 启动可无头运行的后台服务（每项独立 try/catch 隔离，失败记录日志不阻断）。
 * 支持通过 `isShuttingDown` 协同取消：若停机已开始则跳过后续步骤，防止停机竞态。
 */
async function startHeadlessBackgroundServices(isShuttingDown: () => boolean): Promise<void> {
  if (isShuttingDown()) return

  // 1. 运行时探测（Shell 环境 + Bun/Git；Node 探测与桌面端一致地跳过）。
  //    与桌面端一样不 await：外部命令耗时不应延迟发现文件落盘，消费者经 getRuntimeReady() 等待同一 Promise。
  await runStartupStep('startRuntimeInitialization', async () => {
    const { startRuntimeInitialization } = await import('@proma/daemon/lib/runtime-init')
    void startRuntimeInitialization({ skipNodeDetection: true }).catch((error: unknown) => {
      console.error('[proma-daemon] 运行时探测失败（已隔离）:', error)
    })
  })
  if (isShuttingDown()) return

  // 2. 工作区文件监听：headless 不传窗口参数（事件统一经 HostEventSink 广播给控制面事件流）。
  await runStartupStep('startWorkspaceWatcher', async () => {
    const { startWorkspaceWatcher } = await import('@proma/daemon/lib/workspace-watcher')
    startWorkspaceWatcher()
  })
  if (isShuttingDown()) return

  // 3. 续跑崩溃遗留的记忆主题归档 journal，避免索引仍引用已移动的正文。
  await runStartupStep('recoverPendingMemoryArchives', async () => {
    const { recoverPendingMemoryArchives } = await import('@proma/daemon/lib/memory-service')
    const result = recoverPendingMemoryArchives()
    if (result.recovered.length > 0) {
      console.log(`[proma-daemon] 续跑记忆归档 journal：${result.recovered.join('、')}`)
    }
    if (result.skipped.length > 0) {
      console.warn(`[proma-daemon] 仍有未处理的记忆归档 journal：${result.skipped.join('、')}`)
    }
  })
  if (isShuttingDown()) return

  // 4. IM Bridge：登记（飞书/钉钉/Slack/微信）→ 启动已配置的 Bridge → 自愈守护。
  await runStartupStep('registerBridges', registerHeadlessBridges)
  if (isShuttingDown()) return
  await runStartupStep('startAllBridges', async () => {
    const { startAllBridges } = await import('@proma/daemon/lib/bridge-registry')
    await startAllBridges()
  })
  if (isShuttingDown()) return
  await runStartupStep('startBridgeSelfHealing', async () => {
    const { startBridgeSelfHealing } = await import('@proma/daemon/lib/bridge-registry')
    startBridgeSelfHealing()
  })
  if (isShuttingDown()) return

  // 5. Automation 定时任务调度器（恢复持久化的 active 任务）。
  await runStartupStep('startScheduler', async () => {
    const { startScheduler } = await import('@proma/daemon/lib/automation-scheduler')
    startScheduler()
  })
  if (isShuttingDown()) return

  // 6. 任务/日程提醒调度器：headless 无主窗口，不注入 onNotificationClick，通知经 HostPlatform.notifications 发送。
  await runStartupStep('startPlanningReminderScheduler', async () => {
    const { startPlanningReminderScheduler } = await import('@proma/daemon/lib/planning-reminder-scheduler')
    startPlanningReminderScheduler()
  })
}

/** 逆序停止后台服务（每项独立 try/catch 隔离）。 */
async function stopHeadlessBackgroundServices(): Promise<void> {
  // 周期任务优先停止，避免停机过程中再次触发 Automation / 提醒。
  await runShutdownStep('stopPlanningReminderScheduler', async () => {
    const { stopPlanningReminderScheduler } = await import('@proma/daemon/lib/planning-reminder-scheduler')
    stopPlanningReminderScheduler()
  })
  await runShutdownStep('stopScheduler', async () => {
    const { stopScheduler } = await import('@proma/daemon/lib/automation-scheduler')
    stopScheduler()
  })

  // 先停自愈守护（含定时健康检查与恢复定时器），再停各 Bridge 连接。
  await runShutdownStep('stopBridgeSelfHealing', async () => {
    const { stopBridgeSelfHealing } = await import('@proma/daemon/lib/bridge-registry')
    stopBridgeSelfHealing()
  })
  await runShutdownStep('stopAllBridges', async () => {
    const { stopAllBridges } = await import('@proma/daemon/lib/bridge-registry')
    stopAllBridges()
  })

  await runShutdownStep('stopWorkspaceWatcher', async () => {
    const { stopWorkspaceWatcher } = await import('@proma/daemon/lib/workspace-watcher')
    stopWorkspaceWatcher()
  })

  // 中止仍在运行的 Agent 子进程与终端运行时，避免 daemon 退出后遗留孤儿进程。
  await runShutdownStep('stopAllAgents', async () => {
    const { stopAllAgents } = await import('@proma/daemon/lib/agent-service')
    stopAllAgents()
  })
  await runShutdownStep('stopAllTerminals', async () => {
    const { stopAllTerminals } = await import('@proma/daemon/lib/terminal-service')
    await stopAllTerminals()
  })

  // 退出前同步落盘合批中的会话索引与协同看板，避免丢失最近的元数据变更。
  await runShutdownStep('flushAgentSessionIndexSync', async () => {
    const { flushAgentSessionIndexSync } = await import('@proma/daemon/lib/agent-session-manager')
    flushAgentSessionIndexSync()
  })
  await runShutdownStep('flushCollaborationBoardPersistenceSync', async () => {
    const { flushCollaborationBoardPersistenceSync } = await import('@proma/daemon/lib/agent-collaboration-board')
    flushCollaborationBoardPersistenceSync()
  })
}

async function main(): Promise<void> {
  const explicitConfigDir = parseConfigDirArg(process.argv.slice(2)) ?? process.env.PROMA_CONFIG_DIR?.trim()
  if (explicitConfigDir) {
    // 在加载任何业务模块之前固定进程环境变量，使 config-paths 与 daemon 发现/锁解析到同一目录
    // （`resolveConfigDir()` 的显式覆盖优先级高于 data-root 指针与默认 ~/.proma）。
    process.env.PROMA_CONFIG_DIR = resolve(explicitConfigDir)
  }

  // 动态导入：确保 PROMA_CONFIG_DIR 就位后才加载业务模块，避免其模块初始化阶段读到旧目录。
  const daemon = await import('@proma/daemon')
  const { resolveConfigDir } = await import('@proma/daemon/lib/config-paths')

  // 未显式指定时沿用 config-paths 的解析结果（PROMA_CONFIG_DIR / data-root 指针 / 默认根），
  // 保证发现文件、daemon.lock 与业务服务使用同一个数据根。
  const configDir = resolveConfigDir()

  let controlServer: LocalControlServer | null = null
  let shuttingDown = false
  let backgroundReady = false
  let backgroundInitPromise: Promise<void> | null = null

  const ctx = await daemon.startDaemonBootstrap({
    configDir,
    mode: 'headless',
    appVersion: resolveAppVersion(),
    onStart: async (startedCtx) => {
      const { registerCoreControlRpcHandlers } = await import('../main/platform/control-rpc-handlers')
      const server = new daemon.LocalControlServer({
        transport: startedCtx.discovery.transport,
        endpoint: startedCtx.discovery.endpoint,
        token: startedCtx.discovery.token,
        mode: startedCtx.mode,
        appVersion: startedCtx.platform.runtime.appVersion,
        startedAt: startedCtx.discovery.startedAt,
        eventSink: startedCtx.platform.events,
        getBackgroundReady: () => backgroundReady,
        onShutdownRequest: () => {
          void startedCtx.shutdown('rpc_shutdown')
        },
      })
      // 先挂引用：即使 start() 失败，bootstrap 触发 onStop 时也能关闭已创建的实例。
      controlServer = server

      // 核心 7 域 56 个业务 RPC（内置 daemon.health / daemon.info / daemon.shutdown 共 59 个协议方法）。
      const registeredMethods = registerCoreControlRpcHandlers(server)
      await server.start()

      // 若底层传输（如 Windows Named Pipe）自动回退到 tcp-loopback，同步更新最终 discovery
      // （统一经 ctx.updateDiscovery，由 bootstrap 负责原子落盘）。
      if (
        server.currentTransport !== startedCtx.discovery.transport
        || server.currentEndpoint !== startedCtx.discovery.endpoint
      ) {
        startedCtx.updateDiscovery({
          transport: server.currentTransport,
          endpoint: server.currentEndpoint,
        })
      }
      console.log(
        `[proma-daemon] 控制面已启动（${server.currentTransport}: ${server.currentEndpoint}，核心 RPC ${registeredMethods.length} 个）`,
      )

      // LocalControlServer 监听就绪后立即返回让 bootstrap 写入 daemon-control.json，
      // 后台服务改为异步初始化并在 daemon.health.backgroundReady 中暴露就绪度，
      // 避免动态模块加载 / 配置解密 / 后台初始化拖慢 CLI 启动握手导致超时。
      backgroundInitPromise = startHeadlessBackgroundServices(() => shuttingDown)
        .then(() => {
          if (!shuttingDown) {
            backgroundReady = true
          }
        })
        .catch((error: unknown) => {
          console.error('[proma-daemon] 后台服务异步初始化异常（已隔离）:', error)
        })
    },
    onStop: async () => {
      shuttingDown = true
      backgroundReady = false
      // 若后台服务仍在异步初始化中，短暂等待当前步骤收尾，避免停机后才拉起新定时器/监听。
      if (backgroundInitPromise) {
        await Promise.race([
          backgroundInitPromise,
          new Promise<void>((resolveWait) => {
            const timer = setTimeout(resolveWait, 2_000)
            timer.unref?.()
          }),
        ])
      }
      await stopHeadlessBackgroundServices()
      const activeServer = controlServer
      controlServer = null
      if (activeServer) {
        await runShutdownStep('controlServer.stop', () => activeServer.stop())
      }
      // 发现文件与 daemon.lock 由 startDaemonBootstrap 在 onStop 返回后的 finally 中清理。
    },
  })

  console.log(
    `[proma-daemon] 已启动（PID: ${ctx.discovery.pid}，模式: ${ctx.mode}，配置目录: ${ctx.configDir}，端点: ${ctx.discovery.endpoint}）`,
  )
}

main().catch((error: unknown) => {
  console.error('[proma-daemon] 启动失败:', error instanceof Error ? error.message : error)
  process.exit(1)
})
