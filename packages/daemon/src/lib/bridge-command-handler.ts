/**
 * 通用 Bridge 命令处理器
 *
 * 为微信、钉钉等平台提供统一的斜杠命令和 Agent 消息路由。
 * 各平台通过 BridgePlatformAdapter 接入，只需实现发送文本的方法。
 *
 * 飞书 Bridge 使用独立的卡片消息格式，暂不接入此模块。
 */

import type { AgentSessionMeta, AgentStreamPayload, AgentWorkspace } from '@proma/shared'
import { getMainWindow } from './main-window-store'
import { AGENT_IPC_CHANNELS } from '@proma/shared'
import { createAgentSession, listAgentSessions, getAgentSessionMeta } from './agent-session-manager'
import {
  listAgentWorkspacesByUpdatedAt,
  getAgentWorkspace,
  getProjectFilesPath,
  getWorkspaceCapabilities,
} from './agent-workspace-manager'
import { runAgentHeadless, agentEventBus, stopAgent, isAgentSessionActive } from './agent-service'
import { getSettings } from './settings-service'
import {
  type BridgeMessageSource,
  stewardRemoteDeniedReply,
  isStewardRemoteAllowed as checkStewardRemoteAllowed,
  isStewardTarget as checkIsStewardTarget,
  getStewardWorkspaceId,
  filterStewardWorkspaces,
  filterStewardSessions,
} from './bridge-steward-remote-guard'
import { runWithBridgeOrigin, normalizeBridgeRunOrigin } from './bridge-origin-registry'
import { buildAttachedFilesBlock, buildSessionFileTree, buildFileTree } from './bridge-attachment-utils'
import {
  listSwitchableChannels,
  getEnabledModels,
  resolveChannelByIndex,
  resolveModelByIndex,
  describeBindingModel,
} from './bridge-model-utils'
import type { BridgeChatBindingStore } from './bridge-binding-store'
import { filterExistingBridgeBindings } from './bridge-binding-store'
import { extractFinalAssistantText } from './bridge-agent-message-utils'
import { redactSensitiveLogText, redactSensitiveLogValue } from './bridge-log-redaction'

// ===== 接口定义 =====

/** 平台适配器 — 各 Bridge 只需实现此接口 */
interface BridgePlatformAdapter {
  /** 发送纯文本回复。meta 是平台专属的上下文数据（如微信的 contextToken） */
  sendText(chatId: string, text: string, meta?: unknown): Promise<void>
}

export type { BridgeMessageSource } from './bridge-steward-remote-guard'

/** /ls 每个项目最多展示的会话数；/switch 的序号与展示行一一对应。 */
const MAX_SESSIONS_PER_WORKSPACE = 5

/** 已保存到磁盘的附件引用，由各 Bridge 预处理后传入 handler */
export interface BridgeAttachment {
  /** 附件绝对路径 */
  absolutePath: string
  /** 在 <attached_files> 中显示的标签 */
  label: string
  /** 附件类型，用于未来扩展路由（当前仅信息） */
  kind: 'image' | 'file'
}

/** 命令处理器配置 */
interface BridgeCommandHandlerConfig {
  /** 平台名称，用于日志（如 '微信', '钉钉'） */
  platformName: string
  /** 平台标识；用于把转发结果发回来源聊天。 */
  platformId?: 'wechat' | 'feishu' | 'dingtalk' | 'slack'
  /** 平台连接 / bot 身份；同一平台多 bot 时用于精确选择回传 sender。 */
  connectionId?: string
  /** 平台适配器 */
  adapter: BridgePlatformAdapter
  /** 获取默认工作区 ID */
  getDefaultWorkspaceId?: () => string | undefined
  /** 工作区切换后的回调 */
  onWorkspaceSwitched?: (workspaceId: string) => void
  /** 可选持久化存储：用于跨应用重启恢复 chatId → sessionId 绑定 */
  bindingStore?: BridgeChatBindingStore
  /** 仅改变传给 Agent 的文本；会话中仍保存未经处理的原始消息。 */
  transformAgentInput?: (message: string) => string
}

/** 通用聊天绑定 */
export interface BridgeChatBinding {
  chatId: string
  sessionId: string
  workspaceId: string
  channelId: string
  modelId?: string
}

/** Agent 回复缓冲 */
interface SessionBuffer {
  text: string
  chatId: string
  contextData: unknown
  startedAt: number
}

// ===== 命令处理器实现 =====

export class BridgeCommandHandler {
  private readonly config: BridgeCommandHandlerConfig
  private readonly log: (msg: string) => void

  /** chatId → 聊天绑定 */
  private chatBindings = new Map<string, BridgeChatBinding>()
  /** sessionId → chatId（反向索引） */
  private sessionToChat = new Map<string, string>()
  /** sessionId → 回复缓冲 */
  private sessionBuffers = new Map<string, SessionBuffer>()
  /** EventBus 取消订阅 */
  private eventBusUnsubscribe: (() => void) | null = null

  constructor(config: BridgeCommandHandlerConfig) {
    this.config = config
    this.log = (msg: string) => console.log(`[${config.platformName} Bridge] ${redactSensitiveLogText(msg)}`)
    this.loadPersistedBindings()
  }

  // ===== 公开 API =====

  /**
   * 处理收到的消息（自动区分命令 vs 普通消息）。
   *
   * `source` 由各 Bridge 传入平台侧发送者身份，用于管家远程访问的 fail-closed 判定；
   * 普通消息与所有命令都在入口统一校验，避免命令成为绕过通道。
   */
  async handleIncomingMessage(
    chatId: string,
    text: string,
    contextData?: unknown,
    attachments?: BridgeAttachment[],
    source?: BridgeMessageSource,
  ): Promise<void> {
    // 授权看「发送者身份」，拦截看「目标是否会落到管家」。
    // 两者必须分开：绑定在普通项目的白名单发送者仍然可以列出并切换到管家会话，
    // 否则一旦切到其它项目就再也回不到管家。
    const stewardAccessAllowed = this.isStewardRemoteAllowed(source)
    const stewardTargeted = this.isStewardTarget(chatId)
    if (stewardTargeted && !stewardAccessAllowed) {
      this.log(`拒绝非授权来源访问管家工作区: ${chatId.slice(0, 8)}...`)
      await this.send(chatId, stewardRemoteDeniedReply(source), contextData)
      return
    }

    if (text.trimStart().startsWith('/')) {
      // 命令消息不携带附件（附件由 Bridge 缓冲，等普通消息触发）
      await this.handleCommand(chatId, text, contextData, stewardAccessAllowed, source)
    } else {
      await this.handleUserMessage(chatId, text, contextData, attachments)
    }
  }

  /**
   * 获取或自动创建 chatId 对应的 binding
   * 用于 Bridge 在保存图片/文件前预先拿到 sessionId 和 workspaceId
   * 如果未配置 Agent 渠道，返回 null
   */
  ensureBinding(chatId: string): BridgeChatBinding | null {
    const existing = this.getValidBinding(chatId)
    if (existing) return existing

    const settings = getSettings()
    const channelId = settings.agentChannelId
    if (!channelId) return null

    const workspaceId = this.resolveValidWorkspaceId(settings.agentWorkspaceId)

    // 保持默认标题，让首条外部消息复用 Agent 编排器的统一自动命名流程。
    // 平台来源由 binding 保存，不能作为会话标题，否则会被视为用户已命名。
    const session = createAgentSession(
      undefined,
      channelId,
      workspaceId || undefined,
      undefined,
    )

    const binding: BridgeChatBinding = {
      chatId,
      sessionId: session.id,
      workspaceId,
      channelId,
      modelId: settings.agentModelId ?? undefined,
    }
    this.chatBindings.set(chatId, binding)
    this.sessionToChat.set(session.id, chatId)
    this.saveBindings()
    this.log(`为 ${chatId.slice(0, 8)}... 创建会话: ${session.id.slice(0, 8)}`)
    this.notifySessionCreated(session.id, session.title)
    return binding
  }

  /** 检查指定 chatId 的 session 是否正在运行 */
  isSessionActive(chatId: string): boolean {
    const binding = this.getValidBinding(chatId)
    if (!binding) return false
    return isAgentSessionActive(binding.sessionId)
  }

  /** 订阅 Agent EventBus（Bridge 连接建立后调用） */
  subscribe(): void {
    this.eventBusUnsubscribe?.()
    this.eventBusUnsubscribe = agentEventBus.on((sessionId, payload) => {
      this.handleAgentPayload(sessionId, payload)
    })
  }

  /** 取消订阅（Bridge 断开时调用） */
  unsubscribe(): void {
    this.eventBusUnsubscribe?.()
    this.eventBusUnsubscribe = null
    this.sessionBuffers.clear()
  }

  /** 获取聊天绑定；已失效的会话或工作区绑定会被同步清除。 */
  getBinding(chatId: string): BridgeChatBinding | undefined {
    return this.getValidBinding(chatId)
  }

  /** 列出当前所有有效的聊天绑定 */
  listBindings(): BridgeChatBinding[] {
    const valid: BridgeChatBinding[] = []
    for (const chatId of Array.from(this.chatBindings.keys())) {
      const binding = this.getValidBinding(chatId)
      if (binding) valid.push({ ...binding })
    }
    return valid
  }

  /** 按 Proma sessionId 反查绑定的聊天 */
  getBindingBySessionId(sessionId: string): BridgeChatBinding | undefined {
    const chatId = this.sessionToChat.get(sessionId)
    if (!chatId) return undefined
    return this.getValidBinding(chatId)
  }

  /** 将指定 chatId 绑定到已有 Proma 会话，并持久化 */
  bindChatToSession(chatId: string, sessionId: string): BridgeChatBinding {
    const meta = getAgentSessionMeta(sessionId)
    if (!meta) {
      throw new Error(`目标会话不存在: ${sessionId}`)
    }
    const existing = this.chatBindings.get(chatId)
    if (existing && existing.sessionId !== sessionId) {
      if (this.sessionToChat.get(existing.sessionId) === chatId) {
        this.sessionToChat.delete(existing.sessionId)
      }
    }
    // 保持 chatId <-> sessionId 一对一：绑定当前聊天时清理该会话原有的其它聊天绑定，
    // 避免 listBindings 与 sessionToChat 路由指向不一致。
    for (const [otherChatId, otherBinding] of [...this.chatBindings.entries()]) {
      if (otherChatId !== chatId && otherBinding.sessionId === meta.id) {
        this.chatBindings.delete(otherChatId)
        if (this.sessionToChat.get(meta.id) === otherChatId) {
          this.sessionToChat.delete(meta.id)
        }
      }
    }
    const settings = getSettings()
    const binding: BridgeChatBinding = {
      chatId,
      sessionId: meta.id,
      workspaceId: meta.workspaceId ?? existing?.workspaceId ?? this.resolveValidWorkspaceId(),
      channelId: meta.channelId ?? existing?.channelId ?? settings.agentChannelId ?? '',
      modelId: meta.modelId ?? existing?.modelId ?? settings.agentModelId ?? undefined,
    }
    this.chatBindings.set(chatId, binding)
    this.sessionToChat.set(meta.id, chatId)
    this.saveBindings()
    this.log(`已通过外部控制将聊天 ${chatId.slice(0, 8)}... 绑定至会话 ${meta.id.slice(0, 8)}`)
    return { ...binding }
  }

  /**
   * 在删除工作区前清理所有指向该工作区或其即将删除会话的绑定。
   * 返回实际删除的绑定数，调用方无需分别处理内存和持久化存储。
   */
  removeBindingsForDeletedWorkspace(workspaceId: string, affectedSessionIds: Iterable<string>): number {
    const sessionIds = new Set(affectedSessionIds)
    let removedCount = 0

    for (const [chatId, binding] of this.chatBindings) {
      if (binding.workspaceId !== workspaceId && !sessionIds.has(binding.sessionId)) continue
      this.removeBinding(chatId, binding)
      removedCount += 1
    }

    if (removedCount > 0) this.saveBindings()
    return removedCount
  }

  /** 清理所有状态 */
  clear(): void {
    this.chatBindings.clear()
    this.sessionToChat.clear()
    this.sessionBuffers.clear()
    this.saveBindings()
  }

  private loadPersistedBindings(): void {
    const bindings = this.config.bindingStore?.load()
    if (!bindings || bindings.length === 0) return

    const existingBindings = filterExistingBridgeBindings(bindings, (sessionId) => Boolean(getAgentSessionMeta(sessionId)))
      .filter((binding) => this.isBindingValid(binding))
    for (const binding of existingBindings) {
      this.chatBindings.set(binding.chatId, binding)
      this.sessionToChat.set(binding.sessionId, binding.chatId)
    }

    if (existingBindings.length !== bindings.length) {
      this.config.bindingStore?.save(existingBindings)
    }
    if (existingBindings.length > 0) {
      this.log(`已恢复 ${existingBindings.length} 个聊天绑定`)
    }
  }

  private saveBindings(): void {
    this.config.bindingStore?.save(Array.from(this.chatBindings.values()))
  }

  /** 显式配置优先；自动兜底永远排除管家工作区，避免 IM 消息静默进入管家。 */
  private resolveValidWorkspaceId(fallbackWorkspaceId?: string): string {
    const requestedWorkspaceId = this.config.getDefaultWorkspaceId?.() ?? fallbackWorkspaceId ?? ''
    if (requestedWorkspaceId && getAgentWorkspace(requestedWorkspaceId)) return requestedWorkspaceId
    return this.listBridgeWorkspaces()[0]?.id ?? ''
  }

  /**
   * 该聊天的消息是否会落到管家工作区。
   *
   * 已有绑定优先（含历史遗留的管家绑定），其次平台显式默认配置；两者都不含
   * 按更新时间自动挑选的兜底工作区，因为那边已排除管家。
   */
  private isStewardTarget(chatId: string): boolean {
    const binding = this.getValidBinding(chatId)
    return checkIsStewardTarget(
      binding?.workspaceId,
      this.config.getDefaultWorkspaceId?.(),
      getSettings().agentWorkspaceId,
    )
  }

  private isStewardRemoteAllowed(source?: BridgeMessageSource): boolean {
    return checkStewardRemoteAllowed(source)
  }

  /** 对 Bridge 可见的项目：未授权的来源看不到管家工作区。 */
  private listBridgeWorkspaces(allowSteward = false): AgentWorkspace[] {
    return filterStewardWorkspaces(listAgentWorkspacesByUpdatedAt(), allowSteward)
  }

  /** 对 Bridge 可见的会话：草稿与已归档不展示（与侧栏一致）；未授权来源看不到管家会话。 */
  private listBridgeSessions(allowSteward = false): AgentSessionMeta[] {
    return filterStewardSessions(
      listAgentSessions().filter((session) => !session.isDraft && !session.archived),
      allowSteward,
    )
  }

  /**
   * /ls 与 /switch 共用的展示顺序：按项目分组、每组最多 5 条、未分配项目殿后。
   * 序号就是数组下标 + 1，保证用户看到的编号一定能切换，不会指向被截断隐藏的会话。
   */
  private listDisplaySessions(stewardAccessAllowed: boolean): AgentSessionMeta[] {
    const sessions = this.listBridgeSessions(stewardAccessAllowed)
    const workspaces = this.listBridgeWorkspaces(stewardAccessAllowed)
    const rows: AgentSessionMeta[] = []
    for (const workspace of workspaces) {
      rows.push(...sessions
        .filter((session) => session.workspaceId === workspace.id)
        .slice(0, MAX_SESSIONS_PER_WORKSPACE))
    }
    const workspaceIds = new Set(workspaces.map((workspace) => workspace.id))
    rows.push(...sessions
      .filter((session) => !session.workspaceId || !workspaceIds.has(session.workspaceId))
      .slice(0, MAX_SESSIONS_PER_WORKSPACE))
    return rows
  }

  private isBindingValid(binding: BridgeChatBinding): boolean {
    const session = getAgentSessionMeta(binding.sessionId)
    if (!session) return false

    const sessionWorkspaceId = session.workspaceId ?? ''
    if (sessionWorkspaceId !== binding.workspaceId) return false
    return !binding.workspaceId || Boolean(getAgentWorkspace(binding.workspaceId))
  }

  private removeBinding(chatId: string, binding: BridgeChatBinding): void {
    this.chatBindings.delete(chatId)
    if (this.sessionToChat.get(binding.sessionId) === chatId) {
      this.sessionToChat.delete(binding.sessionId)
    }
    this.sessionBuffers.delete(binding.sessionId)
  }

  private getValidBinding(chatId: string): BridgeChatBinding | undefined {
    const binding = this.chatBindings.get(chatId)
    if (!binding) return undefined
    if (this.isBindingValid(binding)) return binding

    this.removeBinding(chatId, binding)
    this.saveBindings()
    this.log(`移除已失效绑定: ${chatId.slice(0, 8)}...`)
    return undefined
  }

  // ===== 命令路由 =====

  private async handleCommand(
    chatId: string,
    text: string,
    contextData?: unknown,
    stewardAccessAllowed = false,
    source?: BridgeMessageSource,
  ): Promise<void> {
    const [command, ...args] = text.split(/\s+/)
    const arg = args.join(' ').trim()

    switch (command?.toLowerCase()) {
      case '/help':
      case '/h':
        await this.sendHelp(chatId, contextData)
        break

      case '/new':
      case '/n':
        await this.createNewSession(chatId, arg || undefined, contextData)
        break

      case '/list':
      case '/ls':
        await this.handleListCommand(chatId, contextData, stewardAccessAllowed, source)
        break

      case '/stop':
      case '/s':
        await this.handleStopCommand(chatId, contextData)
        break

      case '/switch':
      case '/sw':
        if (!arg) {
          await this.send(chatId, '用法: /switch <序号>（先用 /list 查看）', contextData)
          return
        }
        await this.handleSwitchCommand(chatId, arg, contextData, stewardAccessAllowed)
        break

      case '/workspace':
      case '/ws':
        await this.handleWorkspaceCommand(chatId, arg || undefined, contextData, stewardAccessAllowed)
        break

      case '/now':
        await this.handleNowCommand(chatId, contextData)
        break

      case '/model':
      case '/m':
        await this.handleModelCommand(chatId, arg, contextData)
        break

      default:
        await this.send(chatId, `未知命令: ${command}。输入 /help 查看帮助。`, contextData)
    }
  }

  // ===== 命令实现 =====

  private async sendHelp(chatId: string, contextData?: unknown): Promise<void> {
    const lines = [
      '📋 可用命令（斜杠后为简写）:',
      '',
      '/help (/h) — 显示此帮助',
      '/new (/n) [标题] — 创建新 Agent 会话',
      '/list (/ls) — 列出所有会话',
      '/switch (/sw) <序号> — 切换到指定会话',
      '/stop (/s) — 停止当前 Agent',
      '/workspace (/ws) [名称] — 查看或切换工作区',
      '/model (/m) [渠道 [模型]] — 查看或切换渠道/模型',
      '/now — 查看当前状态',
    ]
    await this.send(chatId, lines.join('\n'), contextData)
  }

  private async createNewSession(chatId: string, title?: string, contextData?: unknown): Promise<void> {
    const settings = getSettings()
    const channelId = settings.agentChannelId
    if (!channelId) {
      await this.send(chatId, '请先在 Proma 设置中选择 Agent 渠道。', contextData)
      return
    }

    // 确定工作区；若设置仍指向已删除项目，回退到现存项目而不是创建孤儿会话。
    const workspaceId = this.resolveValidWorkspaceId(settings.agentWorkspaceId)

    const session = createAgentSession(
      title || '新会话',
      channelId,
      workspaceId || undefined,
      undefined
    )

    // 清理旧绑定
    const oldBinding = this.chatBindings.get(chatId)
    if (oldBinding) {
      this.sessionToChat.delete(oldBinding.sessionId)
    }

    const binding: BridgeChatBinding = {
      chatId,
      sessionId: session.id,
      workspaceId,
      channelId,
      modelId: settings.agentModelId ?? undefined,
    }
    this.chatBindings.set(chatId, binding)
    this.sessionToChat.set(session.id, chatId)
    this.saveBindings()

    // 通知渲染进程刷新会话列表
    this.notifySessionCreated(session.id, session.title)

    await this.send(chatId, `✅ 已创建 Agent 会话: ${session.title} (${session.id.slice(0, 8)})`, contextData)
  }

  private async handleListCommand(
    chatId: string,
    contextData?: unknown,
    stewardAccessAllowed = false,
    source?: BridgeMessageSource,
  ): Promise<void> {
    const rows = this.listDisplaySessions(stewardAccessAllowed)
    const workspaces = this.listBridgeWorkspaces(stewardAccessAllowed)
    const binding = this.chatBindings.get(chatId)

    if (rows.length === 0) {
      await this.send(chatId, '暂无会话。发送消息将自动创建，或使用 /new 创建。', contextData)
      return
    }

    const nameById = new Map(workspaces.map((workspace) => [workspace.id, workspace.name]))
    const lines: string[] = ['📋 会话列表:']
    let lastGroup: string | null = null
    rows.forEach((session, index) => {
      const groupName = (session.workspaceId && nameById.get(session.workspaceId)) || '未分配项目'
      if (groupName !== lastGroup) {
        lines.push('')
        lines.push(`【${groupName}】`)
        lastGroup = groupName
      }
      const marker = binding?.sessionId === session.id ? ' ← 当前' : ''
      lines.push(`  ${index + 1}. ${session.title} (${session.id.slice(0, 8)})${marker}`)
    })

    lines.push('')
    lines.push(`每个项目最多显示 ${MAX_SESSIONS_PER_WORKSPACE} 条最近会话；使用 /switch <序号> 切换会话`)

    // 未授权来源看不到智能会话内容：直接告知自己的发送者 ID 与授权入口，避免无从配置。
    if (!stewardAccessAllowed && getStewardWorkspaceId()) {
      const senderId = source?.senderId?.trim()
      lines.push('')
      lines.push(senderId
        ? `🔒 智能会话内容已隐藏：你的发送者 ID ${senderId} 不在白名单。在侧栏「智能会话」菜单「智能会话远程设置」中添加后可见。`
        : '🔒 智能会话内容已隐藏：无法识别你的发送者 ID，远程指挥智能会话不可用。')
    }

    await this.send(chatId, lines.join('\n'), contextData)
  }

  private async handleStopCommand(chatId: string, contextData?: unknown): Promise<void> {
    const binding = this.chatBindings.get(chatId)
    if (!binding) {
      await this.send(chatId, '当前没有绑定的会话。', contextData)
      return
    }
    stopAgent(binding.sessionId)
    await this.send(chatId, '✅ 已停止 Agent', contextData)
  }

  private async handleSwitchCommand(
    chatId: string,
    arg: string,
    contextData?: unknown,
    stewardAccessAllowed = false,
  ): Promise<void> {
    const sessions = this.listBridgeSessions(stewardAccessAllowed)
    const displayRows = this.listDisplaySessions(stewardAccessAllowed)
    const settings = getSettings()

    // 序号与 /ls 展示行一一对应；纯数字绝不回退 ID 前缀匹配，避免越界序号误中 UUID 巧合前缀。
    // 非数字参数仍可按 ID 前缀匹配任何可见会话（含被截断隐藏的）。
    const isNumeric = /^\d+$/.test(arg)
    const index = Number(arg)
    const match = isNumeric
      ? (index >= 1 && index <= displayRows.length ? displayRows[index - 1] : undefined)
      : sessions.find((s) => s.id.startsWith(arg))

    if (!match) {
      await this.send(chatId, `未找到会话。使用 /list 查看可用会话。`, contextData)
      return
    }

    // 清理旧绑定
    const oldBinding = this.chatBindings.get(chatId)
    if (oldBinding) {
      this.sessionToChat.delete(oldBinding.sessionId)
    }

    const binding: BridgeChatBinding = {
      chatId,
      sessionId: match.id,
      workspaceId: match.workspaceId ?? this.config.getDefaultWorkspaceId?.() ?? settings.agentWorkspaceId ?? '',
      ...this.resolveSwitchChannelModel(match, settings),
    }
    this.chatBindings.set(chatId, binding)
    this.sessionToChat.set(match.id, chatId)
    this.saveBindings()

    await this.send(chatId, `✅ 已切换到会话: ${match.title} (${match.id.slice(0, 8)})`, contextData)
  }

  /**
   * /switch 必须保留目标会话自己的渠道与模型。
   *
   * 旧实现无条件使用全局 settings.agentModelId，切到别的渠道会话后会把全局模型
   * 带到不兼容的渠道里。这里优先沿用会话值；会话缺模型时只在同一渠道内解析：
   * 全局模型在该渠道可用则沿用，否则取该渠道首个启用模型。只有会话连渠道都没有时
   * 才回退全局设置。
   */
  private resolveSwitchChannelModel(
    session: Pick<AgentSessionMeta, 'channelId' | 'modelId'>,
    settings: ReturnType<typeof getSettings>,
  ): { channelId: string; modelId?: string } {
    const channelId = session.channelId ?? settings.agentChannelId ?? ''
    if (!channelId) return { channelId, modelId: settings.agentModelId ?? undefined }
    if (session.modelId) return { channelId, modelId: session.modelId }

    const channel = listSwitchableChannels().find((item) => item.id === channelId)
    if (!channel) return { channelId, modelId: settings.agentModelId ?? undefined }
    const enabledModels = getEnabledModels(channel)
    const kept = settings.agentModelId
      ? enabledModels.find((model) => model.id === settings.agentModelId)
      : undefined
    return { channelId, modelId: (kept ?? enabledModels[0])?.id }
  }

  private async handleWorkspaceCommand(
    chatId: string,
    arg?: string,
    contextData?: unknown,
    stewardAccessAllowed = false,
  ): Promise<void> {
    const workspaces = this.listBridgeWorkspaces(stewardAccessAllowed)
    const binding = this.chatBindings.get(chatId)
    const currentWorkspaceId = binding?.workspaceId

    // 无参数 → 列出
    if (!arg) {
      if (workspaces.length === 0) {
        await this.send(chatId, '暂无项目。', contextData)
        return
      }
      const lines = ['📋 项目列表:']
      workspaces.forEach((w, i) => {
        const marker = w.id === currentWorkspaceId ? ' ← 当前' : ''
        lines.push(`  ${i + 1}. ${w.name}${marker}`)
      })
      lines.push('')
      lines.push('使用 /workspace <序号或名称> 切换项目')
      await this.send(chatId, lines.join('\n'), contextData)
      return
    }

    // 支持序号和名称匹配
    const index = Number(arg)
    const match = Number.isInteger(index) && index >= 1 && index <= workspaces.length
      ? workspaces[index - 1]
      : workspaces.find(
          (w) => w.name.toLowerCase() === arg.toLowerCase() || w.slug === arg.toLowerCase(),
        )

    if (!match) {
      const available = workspaces.map((w, i) => `${i + 1}. ${w.name}`).join(', ')
      await this.send(chatId, `未找到项目 "${arg}"。可用: ${available}`, contextData)
      return
    }

    // 清理旧绑定（切换工作区后需要新建会话）
    if (binding) {
      this.sessionToChat.delete(binding.sessionId)
      this.chatBindings.delete(chatId)
      this.saveBindings()
    }

    // 通知平台持久化
    this.config.onWorkspaceSwitched?.(match.id)

    // 列出该工作区下最近会话；编号与 /ls、/switch 共用同一套展示行。
    const displayRows = this.listDisplaySessions(stewardAccessAllowed)
    const recentSessions = displayRows
      .filter((s) => s.workspaceId === match.id)
      .slice(0, 5)

    const lines = [`✅ 已切换到项目: ${match.name}`]
    if (recentSessions.length > 0) {
      lines.push('')
      lines.push('最近会话:')
      recentSessions.forEach((s) => {
        const displayIdx = displayRows.indexOf(s) + 1
        lines.push(`  ${displayIdx}. ${s.title} (${s.id.slice(0, 8)})`)
      })
      lines.push('')
      lines.push('使用 /switch <序号> 切换，或发送消息自动创建新会话')
    } else {
      lines.push('该项目暂无会话，发送消息将自动创建。')
    }

    await this.send(chatId, lines.join('\n'), contextData)
  }

  private async handleNowCommand(chatId: string, contextData?: unknown): Promise<void> {
    const binding = this.chatBindings.get(chatId)
    const lines: string[] = ['📊 当前状态:']

    // 会话信息
    if (binding) {
      const session = getAgentSessionMeta(binding.sessionId)
      lines.push(`会话: ${session?.title ?? '未知'} (${binding.sessionId.slice(0, 8)})`)
      // 与发送路径同序解析：binding > 应用设置
      const nowSettings = getSettings()
      const effChannelId = binding.channelId || nowSettings.agentChannelId
      const effModelId = binding.modelId ?? nowSettings.agentModelId
      const modelInfo = describeBindingModel(effChannelId, effModelId)
      lines.push(`模型: ${modelInfo.channelName} / ${modelInfo.modelName}${modelInfo.valid ? '' : '（已失效）'}`)
    } else {
      lines.push('会话: 未绑定（发送消息将自动创建）')
    }

    // 工作区信息
    const workspaceId = binding?.workspaceId
    const workspace = workspaceId ? getAgentWorkspace(workspaceId) : undefined
    if (workspace) {
      lines.push(`项目: ${workspace.name} (${workspace.slug})`)

      // MCP Servers
      const capabilities = getWorkspaceCapabilities(workspace.slug)
      if (capabilities.mcpServers.length > 0) {
        lines.push('')
        lines.push('MCP Servers:')
        for (const mcp of capabilities.mcpServers) {
          const status = mcp.enabled !== false ? '✅' : '⏸️'
          lines.push(`  ${status} ${mcp.name}`)
        }
      }

      // Skills
      if (capabilities.skills.length > 0) {
        lines.push('')
        lines.push('Skills:')
        for (const skill of capabilities.skills) {
          const status = skill.enabled !== false ? '✅' : '⏸️'
          lines.push(`  ${status} ${skill.name}`)
        }
      }

      // 项目根目录文件（递归，体现文件夹-文件层级）
      try {
        const projectRoot = getProjectFilesPath(workspace.slug)
        const treeLines = buildFileTree(projectRoot)
        if (treeLines.length > 0) {
          lines.push('')
          lines.push(`项目文件（项目根目录: ${projectRoot}）:`)
          for (const l of treeLines) {
            lines.push(`  ${l}`)
          }
        }
      } catch {
        // 忽略
      }

      // 会话文件（体现文件夹-文件层级）
      if (binding) {
        try {
          const treeLines = buildSessionFileTree(workspace.slug, binding.sessionId)
          if (treeLines.length > 0) {
            lines.push('')
            lines.push('会话文件:')
            for (const l of treeLines) {
              lines.push(`  ${l}`)
            }
          }
        } catch {
          // 忽略
        }
      }
    } else {
      lines.push('项目: 未设置')
    }

    await this.send(chatId, lines.join('\n'), contextData)
  }

  /**
   * /model 命令：罗列渠道 / 罗列模型 / 切换模型（per-chat）
   * - /model            列出可用渠道
   * - /model <渠道序号>  列出该渠道下的模型
   * - /model <渠道> <模型> 切换到该渠道的该模型
   */
  private async handleModelCommand(chatId: string, arg: string, contextData?: unknown): Promise<void> {
    const channels = listSwitchableChannels()
    if (channels.length === 0) {
      await this.send(
        chatId,
        '暂无可用渠道。请先在 Proma 设置中配置并启用渠道（需填入 API Key 且至少启用一个模型）。',
        contextData,
      )
      return
    }

    const parts = arg.split(/\s+/).filter(Boolean)

    // /model — 列出渠道
    if (parts.length === 0) {
      const binding = this.chatBindings.get(chatId)
      const lines = ['📡 可用渠道:']
      channels.forEach((c, i) => {
        const marker = binding?.channelId === c.id ? ' ← 当前' : ''
        lines.push(`  ${i + 1}. ${c.name}（${getEnabledModels(c).length} 个模型）${marker}`)
      })
      lines.push('')
      lines.push('使用 /model <渠道序号> 查看模型')
      await this.send(chatId, lines.join('\n'), contextData)
      return
    }

    // 解析渠道
    const channelIdx = Number(parts[0])
    const channel = resolveChannelByIndex(channelIdx)
    if (!channel) {
      await this.send(chatId, `未找到渠道 "${parts[0]}"。使用 /model 查看可用渠道。`, contextData)
      return
    }

    const models = getEnabledModels(channel)

    // /model <渠道> — 列出该渠道模型
    if (parts.length === 1) {
      const binding = this.chatBindings.get(chatId)
      const lines = [`🤖 ${channel.name} 的可用模型:`]
      models.forEach((m, i) => {
        const isCurrent = binding?.channelId === channel.id && binding?.modelId === m.id
        lines.push(`  ${i + 1}. ${m.name}${isCurrent ? ' ← 当前' : ''}`)
      })
      lines.push('')
      lines.push(`使用 /model ${channelIdx} <模型序号> 切换`)
      await this.send(chatId, lines.join('\n'), contextData)
      return
    }

    // /model <渠道> <模型> — 切换
    const modelIdx = Number(parts[1])
    const model = resolveModelByIndex(channel, modelIdx)
    if (!model) {
      await this.send(
        chatId,
        `未找到模型 "${parts[1]}"。使用 /model ${channelIdx} 查看该渠道的模型。`,
        contextData,
      )
      return
    }

    // 切换需要一个 binding 承载；没有则自动创建
    let binding = this.chatBindings.get(chatId)
    if (!binding) {
      binding = this.ensureBinding(chatId) ?? undefined
      if (!binding) {
        await this.send(chatId, '请先发送一条消息创建会话，或在 Proma 设置中选择 Agent 渠道。', contextData)
        return
      }
    }

    binding.channelId = channel.id
    binding.modelId = model.id
    this.saveBindings()

    await this.send(
      chatId,
      `✅ 已切换模型: ${channel.name} / ${model.name}\n（注：重启应用后会恢复默认渠道设置）`,
      contextData,
    )
  }

  // ===== Agent 消息路由 =====

  private async handleUserMessage(
    chatId: string,
    text: string,
    contextData?: unknown,
    attachments?: BridgeAttachment[],
  ): Promise<void> {
    const settings = getSettings()
    const channelId = settings.agentChannelId
    if (!channelId) {
      await this.send(chatId, '请先在 Proma 设置中选择 Agent 渠道。', contextData)
      return
    }

    let binding = this.ensureBinding(chatId)
    if (!binding) {
      await this.send(chatId, '请先在 Proma 设置中选择 Agent 渠道。', contextData)
      return
    }

    // 并发保护：如果该会话的 Agent 仍在运行，直接拒绝，不要触碰 buffer
    if (isAgentSessionActive(binding.sessionId)) {
      await this.send(chatId, '❌ 上一条消息仍在处理中，请稍候再试', contextData)
      return
    }

    // 即时确认：[workspace_name]->[session_title]: ⏳ Agent 处理中...
    const workspace = binding.workspaceId ? getAgentWorkspace(binding.workspaceId) : undefined
    const session = getAgentSessionMeta(binding.sessionId)
    const wsName = workspace?.name ?? '默认'
    const chatName = session?.title ?? '新会话'
    await this.send(chatId, `${wsName} → ${chatName}: ⏳ Agent 处理中...`, contextData)

    // 发送确认消息期间项目可能刚被删除。再次 ensure 后才允许进入无头 Agent，
    // 确保不会把失效 session/workspace 传给 runAgentHeadless。
    binding = this.ensureBinding(chatId)
    if (!binding) {
      await this.send(chatId, '当前项目已不可用，请在 Proma 中重新选择项目后再试。', contextData)
      return
    }

    // 初始化回复缓冲
    this.sessionBuffers.set(binding.sessionId, {
      text: '',
      chatId,
      contextData,
      startedAt: Date.now(),
    })

    // 渠道/模型解析：binding（per-chat 用户在 IM 里切过的）优先，其次全局设置
    const latestSettings = getSettings()
    const latestChannelId = binding.channelId || latestSettings.agentChannelId || ''
    const modelId = binding.modelId ?? latestSettings.agentModelId

    // 如果有附件，拼接 <attached_files> 块到用户消息前
    const fileReferences = attachments?.length
      ? buildAttachedFilesBlock(attachments.map(a => ({ label: a.label, path: a.absolutePath })))
      : ''
    const effectiveText = text.trim() || (attachments?.length ? '请查看上面附加的文件。' : '')
    // 会话中保留原始外部文本；平台可仅对 Agent 输入追加来源标记，避免污染用户可见消息。
    const rawUserMessage = fileReferences + effectiveText
    const userMessage = this.config.transformAgentInput?.(rawUserMessage) ?? rawUserMessage

    const input = {
      sessionId: binding.sessionId,
      userMessage,
      rawUserMessage,
      channelId: latestChannelId,
      modelId,
      workspaceId: binding.workspaceId,
      permissionModeOverride: 'bypassPermissions' as const,
    }

    // 来源快照只绑定本次 run 的异步作用域：桌面运行没有 IM origin，
    // 后续同会话的桌面/其他聊天运行也不会继承这里的历史来源。
    const runOrigin = this.config.platformId
      ? normalizeBridgeRunOrigin({
          platform: this.config.platformId,
          chatId,
          connectionId: this.config.connectionId,
          contextData,
        })
      : undefined

    runWithBridgeOrigin(runOrigin, () => runAgentHeadless(input, {
      onError: (error) => {
        this.log(`Agent 错误: ${redactSensitiveLogText(error)}`)
        this.send(chatId, `❌ Agent 错误: ${redactSensitiveLogText(error)}`, contextData).catch((sendError) => console.error(`[${this.config.platformName} Bridge] 发送错误消息失败:`, redactSensitiveLogValue(sendError)))
        this.sessionBuffers.delete(binding!.sessionId)
      },
      onComplete: () => {
        // complete 由 EventBus listener 处理
      },
      onTitleUpdated: () => {},
    })).catch((error) => {
      this.log(`Agent 运行异常: ${redactSensitiveLogText(String(error))}`)
    })
  }

  // ===== EventBus 事件处理 =====

  private handleAgentPayload(sessionId: string, payload: AgentStreamPayload): void {
    const buffer = this.sessionBuffers.get(sessionId)
    if (!buffer) return

    if (payload.kind === 'sdk_message') {
      const msg = payload.message

      // 从 assistant 终态消息中提取文本。Pi 的 _partial 预览帧携带累计全文，
      // 如果进入 buffer，会在钉钉/微信最终回复里形成多段重复内容。
      if (msg.type === 'assistant') {
        buffer.text += extractFinalAssistantText(msg)
      }

      // result → 会话完成
      if (msg.type === 'result') {
        this.handleSessionComplete(sessionId)
      }
    }
  }

  private handleSessionComplete(sessionId: string): void {
    const buffer = this.sessionBuffers.get(sessionId)
    if (!buffer) return

    const duration = ((Date.now() - buffer.startedAt) / 1000).toFixed(1)
    const replyText = buffer.text.trim() || '✅ Agent 已完成（无文本输出）'

    this.log(`Agent 回复 (${duration}s): ${replyText.slice(0, 100)}${replyText.length > 100 ? '...' : ''}`)
    this.send(buffer.chatId, replyText, buffer.contextData).catch((sendError) => console.error(`[${this.config.platformName} Bridge] 发送回复失败:`, redactSensitiveLogValue(sendError)))
    this.sessionBuffers.delete(sessionId)
  }

  // ===== 工具方法 =====

  private async send(chatId: string, text: string, contextData?: unknown): Promise<void> {
    await this.config.adapter.sendText(chatId, text, contextData)
  }

  private notifySessionCreated(sessionId: string, title: string): void {
    const win = getMainWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send(AGENT_IPC_CHANNELS.TITLE_UPDATED, { sessionId, title })
    }
  }
}
