/**
 * Bridge Manager 公共骨架。
 *
 * 飞书 / 钉钉 / Slack 三个 Bridge Manager 各自维护一个 botId → Bridge 实例 Map，
 * 生命周期循环几乎同构：startAll 逐 Bot 启动并隔离单个失败、stopAll 全量停止、
 * getStates 汇总状态并附加 Bot 身份、removeBindingsForDeletedWorkspace 按
 * 「活跃 Bridge + 未启动 Bot 持久化文件」聚合计数。本文件收拢这些公共部分；
 * 平台差异（startBot 的实例复用策略、连接测试、Session 镜像、绑定列表等）
 * 留在各自平台文件里，避免把平台专有概念塞进公共层。
 *
 * 用法：平台 manager 继承 BridgeManagerBase，用 spec 注入全部平台差异。
 * 公开方法签名、getStates 返回结构与日志前缀必须与抽取前一致，
 * 由 bridge-manager-base.test.ts 的行为基线锁定。
 */

import { redactSensitiveLogValue } from './bridge-log-redaction'

/** 单个 Bot 的聚合状态 = 平台 Bridge 状态 + 身份字段（renderer 直接消费）。 */
export type BridgeBotState<TStatus> = TStatus & {
  botId: string
  botName: string
}

/** 公共骨架规格：平台差异全部从这里注入。 */
export interface BridgeManagerSpec<TBot, TBridge, TStatus> {
  /** 完整日志前缀（含方括号），如 `[飞书 BridgeManager]`。用户靠它排障，不能变。 */
  logPrefix: string
  /** startAll 结束时是否打印「已启动 x/y 个 Bot」汇总（飞书/钉钉会打；Slack 历史上不打）。 */
  logStartupSummary: boolean
  /** 全部已配置 Bot（按展示顺序）。 */
  listBots(): TBot[]
  getBotId(bot: TBot): string
  getBotName(bot: TBot): string
  /** Bot 是否满足自动启动条件（启用且凭据齐全）。 */
  isStartable(bot: TBot): boolean
  /** Bot 是否启用（startBot 前置校验用）。 */
  isBotEnabled(bot: TBot): boolean
  /** 按 id 查单个 Bot 配置；undefined 表示不存在。 */
  findBot(botId: string): TBot | undefined
  /** Bot 不存在时的错误文案（钉钉/飞书：`Bot x 不存在`；Slack：`Slack Bot x 不存在`）。 */
  notFoundMessage(botId: string): string
  /** Bot 未启用时的错误文案（如 `Bot "名字" 未启用`）。 */
  disabledMessage(bot: TBot): string
  /** 创建新的 Bridge 实例。 */
  createBridge(bot: TBot): TBridge
  /** 启动单个 Bridge。 */
  startBridge(bridge: TBridge): Promise<void>
  /** 停止单个 Bridge（Slack 的 stop 返回 Promise，飞书/钉钉同步）。 */
  stopBridge(bridge: TBridge): void | Promise<void>
  /** 未启动 Bot 的聚合状态（getStates fallback）；字段集合各平台不同，不能统一。 */
  disconnectedStatus(): TStatus
  /** 读取 Bridge 当前状态。 */
  readBridgeStatus(bridge: TBridge): TStatus
}

export abstract class BridgeManagerBase<TBot, TBridge, TStatus> {
  private readonly spec: BridgeManagerSpec<TBot, TBridge, TStatus>

  /** botId → Bridge 实例；子类平台专属方法仍直接遍历它。 */
  protected readonly bridges = new Map<string, TBridge>()

  constructor(spec: BridgeManagerSpec<TBot, TBridge, TStatus>) {
    this.spec = spec
  }

  // ===== 生命周期 =====

  /** 启动单个 Bot；复用实例还是丢弃重建由各平台决定，留在平台文件。 */
  abstract startBot(botId: string): Promise<void>

  /** 启动所有满足条件的 Bot；单个 Bot 失败只记日志，不中断其余。 */
  async startAll(): Promise<void> {
    const startableBots = this.spec.listBots().filter((bot) => this.spec.isStartable(bot))

    for (const bot of startableBots) {
      try {
        await this.startBot(this.spec.getBotId(bot))
      } catch (error) {
        console.error(`${this.spec.logPrefix} Bot "${this.spec.getBotName(bot)}" 启动失败:`, redactSensitiveLogValue(error))
      }
    }

    // 注意：失败实例在 start 前已入 map（见 createAndStartBot），分子按 map 计数——与抽取前一致。
    if (this.spec.logStartupSummary && startableBots.length > 0) {
      console.log(`${this.spec.logPrefix} 已启动 ${this.bridges.size}/${startableBots.length} 个 Bot`)
    }
  }

  /** 停止所有 Bot（飞书/钉钉）：逐个停止、单个失败记日志、结束必打汇总。Slack 覆写为异步并发版。 */
  stopAll(): void {
    for (const [botId, bridge] of this.bridges) {
      try {
        this.spec.stopBridge(bridge)
      } catch (error) {
        console.error(`${this.spec.logPrefix} Bot ${botId} 停止失败:`, redactSensitiveLogValue(error))
      }
    }
    this.bridges.clear()
    console.log(`${this.spec.logPrefix} 所有 Bot 已停止`)
  }

  /** 异步并发 stopAll（Slack）：先清空 map 再并行停止；不做逐 bridge 容错。 */
  protected stopAllConcurrent(): Promise<void> {
    const bridges = [...this.bridges.values()]
    this.bridges.clear()
    return Promise.all(bridges.map((bridge) => Promise.resolve(this.spec.stopBridge(bridge)))).then(() => undefined)
  }

  /** 停止单个 Bot（飞书/钉钉：先停再从 map 移除）。Slack 覆写为先删后停的异步版。 */
  stopBot(botId: string): void {
    const bridge = this.bridges.get(botId)
    if (bridge) {
      this.spec.stopBridge(bridge)
      this.bridges.delete(botId)
    }
  }

  /** 重启单个 Bot：先停再起。飞书用默认实现；钉钉（复用版 startBot 即可）与 Slack（await 异步 stopBot）覆写。 */
  async restartBot(botId: string): Promise<void> {
    // stopBot 在基类签名声明为同步 void，但 Slack 子类覆写为异步实现；
    // 显式 Promise.resolve 包裹后 await，两种形态都能等到真正停完再启动。
    await Promise.resolve(this.stopBot(botId))
    await this.startBot(botId)
  }

  // ===== 启动辅助（子类 startBot 共用） =====

  /** 查 Bot 配置并校验启用；不存在/未启用按 spec 文案抛错。 */
  protected requireEnabledBot(botId: string): TBot {
    const bot = this.spec.findBot(botId)
    if (!bot) throw new Error(this.spec.notFoundMessage(botId))
    if (!this.spec.isBotEnabled(bot)) throw new Error(this.spec.disabledMessage(bot))
    return bot
  }

  /** 创建 Bridge、入 map 并启动。失败实例会留在 map 中（与抽取前一致）。 */
  protected async createAndStartBot(botId: string, bot: TBot): Promise<TBridge> {
    const bridge = this.spec.createBridge(bot)
    this.bridges.set(botId, bridge)
    await this.spec.startBridge(bridge)
    return bridge
  }

  // ===== 状态查询 =====

  /** 获取所有 Bot 的 Bridge 状态；每次返回新对象（副本语义，与抽取前一致）。 */
  getStates(): { bots: Record<string, BridgeBotState<TStatus>> } {
    const bots: Record<string, BridgeBotState<TStatus>> = {}

    for (const bot of this.spec.listBots()) {
      const botId = this.spec.getBotId(bot)
      const bridge = this.bridges.get(botId)
      const status: TStatus = bridge
        ? this.spec.readBridgeStatus(bridge)
        : this.spec.disconnectedStatus()

      bots[botId] = { ...status, botId, botName: this.spec.getBotName(bot) } as BridgeBotState<TStatus>
    }

    return { bots }
  }

  /** 获取单个 Bot 的 Bridge 实例。 */
  getBridge(botId: string): TBridge | undefined {
    return this.bridges.get(botId)
  }

  /** 获取所有活跃 Bridge 实例。 */
  getAllBridges(): Map<string, TBridge> {
    return this.bridges
  }

  // ===== 绑定清理 =====

  /**
   * removeBindingsForDeletedWorkspace 的公共循环：先聚合活跃 Bridge 的清理计数，
   * 再逐个处理未启动 Bot 的持久化文件。子类公开方法保留各自签名后调用本方法。
   */
  protected removeBindingsForDeletedWorkspaceBase(
    workspaceId: string,
    sessionIds: Iterable<string>,
    cleanups: {
      /** 清理活跃 Bridge 的绑定，返回该 Bot 移除条数。 */
      active: (bridge: TBridge, workspaceId: string, deletedSessionIds: Set<string>) => number
      /** 清理未启动 Bot 的持久化绑定文件，返回该 Bot 移除条数。 */
      inactive: (bot: TBot, deletedSessionIds: Set<string>) => number
    },
  ): number {
    const deletedSessionIds = new Set(sessionIds)
    let removedCount = 0

    for (const bridge of this.bridges.values()) {
      removedCount += cleanups.active(bridge, workspaceId, deletedSessionIds)
    }

    for (const bot of this.spec.listBots()) {
      if (this.bridges.has(this.spec.getBotId(bot))) continue
      removedCount += cleanups.inactive(bot, deletedSessionIds)
    }

    return removedCount
  }
}