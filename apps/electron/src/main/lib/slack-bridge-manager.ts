import { WebClient } from '@slack/web-api'
import type { SlackBotConfig, SlackBridgeState, SlackTestResult } from '@proma/shared'
import { SlackBridge } from './slack-bridge'
import { getSlackBotById, getSlackConfig } from './slack-config'
import { redactSensitiveLogText } from './bridge-log-redaction'
import { BridgeManagerBase } from './bridge-manager-base'

/**
 * 管理器可注入项（仅供测试）：替换 Bridge 实例工厂；其余 spec 用生产默认值，
 * 保证 Slack 专属差异（双 token 校验、异步并发 stopAll、不打启动汇总、状态 fallback 字段集）
 * 不被测试改写。生产调用方不传该参数。
 */
export interface SlackBridgeManagerOverrides {
  createBridge?: (bot: SlackBotConfig) => SlackBridge
}

/**
 * Slack Bridge 管理器。
 *
 * 生命周期循环来自 BridgeManagerBase；Slack 的三处差异保留在本文件：
 * - stopAll / stopBot / restartBot 是异步版（stop 返回 Promise，先删后停）；
 * - startBot 额外校验 Bot Token / App Token；
 * - startAll 不打「已启动 x/y」汇总（spec.logStartupSummary = false）。
 */
export class SlackBridgeManager extends BridgeManagerBase<SlackBotConfig, SlackBridge, SlackBridgeState> {
  constructor(overrides: SlackBridgeManagerOverrides = {}) {
    super({
      logPrefix: '[Slack BridgeManager]',
      logStartupSummary: false,
      listBots: () => getSlackConfig().bots,
      getBotId: (bot) => bot.id,
      getBotName: (bot) => bot.name,
      isStartable: (bot) => bot.enabled && Boolean(bot.botToken) && Boolean(bot.appToken),
      isBotEnabled: (bot) => bot.enabled,
      findBot: (botId) => getSlackBotById(botId),
      notFoundMessage: (botId) => `Slack Bot ${botId} 不存在`,
      disabledMessage: (bot) => `Slack Bot "${bot.name}" 未启用`,
      createBridge: overrides.createBridge ?? ((bot) => new SlackBridge(bot)),
      startBridge: (bridge) => bridge.start(),
      stopBridge: (bridge) => bridge.stop(),
      disconnectedStatus: () => ({ status: 'disconnected', activeBindings: 0, queuedRuns: 0 }),
      readBridgeStatus: (bridge) => bridge.getStatus(),
    })
  }

  /** 停止所有 Bot：清空 map 后并行停止（与飞书/钉钉的同步逐个停止不同）。 */
  override stopAll(): Promise<void> {
    return this.stopAllConcurrent()
  }

  async startBot(botId: string): Promise<void> {
    const config = this.requireEnabledBot(botId)
    if (!config.botToken || !config.appToken) throw new Error('请先保存 Slack Bot Token 和 App Token')

    const existing = this.bridges.get(botId)
    if (existing) {
      await existing.stop()
      existing.updateConfig(config)
      await existing.start()
      return
    }

    await this.createAndStartBot(botId, config)
  }

  /** 停止单个 Bot：先移出 map 再异步停止，避免与并发 startBot 竞争。 */
  override stopBot(botId: string): Promise<void> {
    const bridge = this.bridges.get(botId)
    if (!bridge) return Promise.resolve()
    this.bridges.delete(botId)
    return bridge.stop()
  }

  override async restartBot(botId: string): Promise<void> {
    await this.stopBot(botId)
    await this.startBot(botId)
  }

  hasRecoverableError(): boolean {
    return Object.values(this.getStates().bots).some((state) => state.status === 'error')
  }

  /** Uses only a supplied bot token; it does not modify live Socket Mode connections. */
  async testConnection(botToken: string): Promise<SlackTestResult> {
    if (!botToken.trim()) return { success: false, message: '请先输入 Bot Token (xoxb-...)' }
    try {
      const client = new WebClient(botToken.trim())
      const auth = await client.auth.test()
      return {
        success: true,
        message: `已验证 Slack workspace：${auth.team ?? auth.team_id ?? '未知 workspace'}`,
        teamName: typeof auth.team === 'string' ? auth.team : undefined,
        botUserId: typeof auth.user_id === 'string' ? auth.user_id : undefined,
      }
    } catch (error) {
      return {
        success: false,
        message: `连接失败：${redactSensitiveLogText(error instanceof Error ? error.message : String(error))}`,
      }
    }
  }

  updateConfig(bot: SlackBotConfig): void {
    this.bridges.get(bot.id)?.updateConfig(bot)
  }
}

export const slackBridgeManager = new SlackBridgeManager()