/**
 * 钉钉 Bridge 管理器（多 Bot 版本）
 *
 * 管理多个 DingTalkBridge 实例的生命周期、状态汇总和聚合查询。
 * 替代原来的单例 `dingtalkBridge`。
 *
 * 生命周期循环（startAll / stopAll / getStates 等）来自 BridgeManagerBase；
 * 本文件只保留钉钉专属部分：startBot 的实例复用策略、绑定清理的文件读写与连接测试。
 */

import type {
  DingTalkBridgeState,
  DingTalkTestResult,
  DingTalkBotConfig,
} from '@proma/shared'
import { DingTalkBridge } from './dingtalk-bridge'
import { getDingTalkMultiBotConfig, getDingTalkBotById } from './dingtalk-config'
import { getDingTalkBotBindingsPath } from './config-paths'
import { isBindingForDeletedWorkspace, loadBridgeChatBindings, saveBridgeChatBindings } from './bridge-binding-store'
import { BridgeManagerBase } from './bridge-manager-base'

/**
 * 管理器可注入项（仅供测试）：替换 Bridge 实例工厂。
 *
 * 只开放 createBridge，其余 spec 一律用生产默认值：这样测试能塞假 Bridge 观察生命周期，
 * 却无法顺手改写启动条件、错误文案、状态 fallback 等平台语义——这些必须由真实 spec 锁定
 * （差异清单见 bridge-manager-base.ts 头部说明）。生产调用方不传该参数，单例构造与行为不变。
 */
export interface DingTalkBridgeManagerOverrides {
  createBridge?: (bot: DingTalkBotConfig) => DingTalkBridge
}

export class DingTalkBridgeManager extends BridgeManagerBase<DingTalkBotConfig, DingTalkBridge, DingTalkBridgeState> {
  constructor(overrides: DingTalkBridgeManagerOverrides = {}) {
    super({
      logPrefix: '[钉钉 BridgeManager]',
      logStartupSummary: true,
      listBots: () => getDingTalkMultiBotConfig().bots,
      getBotId: (bot) => bot.id,
      getBotName: (bot) => bot.name,
      isStartable: (bot) => bot.enabled && Boolean(bot.clientId) && Boolean(bot.clientSecret),
      isBotEnabled: (bot) => bot.enabled,
      findBot: (botId) => getDingTalkBotById(botId),
      notFoundMessage: (botId) => `Bot ${botId} 不存在`,
      disabledMessage: (bot) => `Bot "${bot.name}" 未启用`,
      createBridge: overrides.createBridge ?? ((bot) => new DingTalkBridge(bot)),
      startBridge: (bridge) => bridge.start(),
      stopBridge: (bridge) => bridge.stop(),
      disconnectedStatus: () => ({ status: 'disconnected' }),
      readBridgeStatus: (bridge) => bridge.getStatus(),
    })
  }

  // ===== 生命周期 =====

  /** 启动单个 Bot */
  async startBot(botId: string): Promise<void> {
    const botConfig = this.requireEnabledBot(botId)

    // 复用已有实例（保留 commandHandler 中的 chatBindings），仅重建连接
    const existing = this.bridges.get(botId)
    if (existing) {
      existing.stop()
      existing.updateConfig(botConfig)
      await existing.start()
      return
    }

    await this.createAndStartBot(botId, botConfig)
  }

  /** 重启单个 Bot（配置变更后调用，复用实例保留绑定）：钉钉的 startBot 本身就是复用版。 */
  override async restartBot(botId: string): Promise<void> {
    await this.startBot(botId)
  }

  // ===== 聚合查询 =====

  /**
   * 清理删除项目的聊天绑定，包括尚未启动的 Bot 的持久化绑定文件。
   * 活跃 Bot 由其 handler 负责同步内存与持久化；未启动 Bot 直接更新 JSON 文件。
   */
  removeBindingsForDeletedWorkspace(workspaceId: string, sessionIds: Iterable<string>): number {
    return this.removeBindingsForDeletedWorkspaceBase(workspaceId, sessionIds, {
      active: (bridge, workspaceId, deletedSessionIds) =>
        bridge.removeBindingsForDeletedWorkspace(workspaceId, deletedSessionIds),
      inactive: (bot, deletedSessionIds) => {
        const filePath = getDingTalkBotBindingsPath(bot.id)
        const bindings = loadBridgeChatBindings(filePath, `钉钉 Bridge/${bot.name}`)
        const retained = bindings.filter((binding) => !isBindingForDeletedWorkspace(binding, workspaceId, deletedSessionIds))
        if (retained.length === bindings.length) return 0

        saveBridgeChatBindings(filePath, retained, `钉钉 Bridge/${bot.name}`)
        return bindings.length - retained.length
      },
    })
  }

  // ===== 连接测试（静态，不影响运行中的 Bridge） =====

  async testConnection(clientId: string, clientSecret: string): Promise<DingTalkTestResult> {
    const tempConfig: DingTalkBotConfig = {
      id: 'test',
      name: 'test',
      enabled: true,
      clientId,
      clientSecret: '',
    }
    const tempBridge = new DingTalkBridge(tempConfig)
    return tempBridge.testConnection(clientId, clientSecret)
  }
}

export const dingtalkBridgeManager = new DingTalkBridgeManager()