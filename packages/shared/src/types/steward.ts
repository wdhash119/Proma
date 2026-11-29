/**
 * 管家（Steward）类型定义。
 *
 * 管家是建立在普通项目之上的编排角色：它的工作区 kind 固定为 steward，
 * 通过 steward_* 工具跨项目观察、指派与验收，不接管项目内的日常会话。
 */

import type { AgentSessionMeta, AgentWorkspace, LocalProjectRootStatus } from './agent'

/** 管辖范围：all=全部项目；selected=仅 workspaceIds 中的项目。 */
export type StewardScope = 'all' | 'selected'

/** 验收权威：manual=必须人工确认；auto_low_risk=仅低风险变更自动通过。 */
export type StewardReviewPolicy = 'manual' | 'auto_low_risk'

export interface StewardRemoteConfig {
  /** 是否只接受私聊；群聊默认拒绝。 */
  directMessageOnly: boolean
  /** 允许指挥管家的外部发送者 ID；空集合表示拒绝所有外部消息。 */
  allowedSenderIds: string[]
}

export interface StewardConfig {
  version: 1
  enabled: boolean
  /** 管家工作区 ID；启用后写入。 */
  workspaceId?: string
  scope: StewardScope
  workspaceIds: string[]
  reviewPolicy: StewardReviewPolicy
  remote: StewardRemoteConfig
  createdAt: number
  updatedAt: number
}

/** 创建管家时的默认配置；scope 已确认为全部项目。 */
export const DEFAULT_STEWARD_CONFIG: Omit<StewardConfig, 'createdAt' | 'updatedAt'> = {
  version: 1,
  enabled: false,
  scope: 'all',
  workspaceIds: [],
  reviewPolicy: 'manual',
  remote: {
    directMessageOnly: true,
    allowedSenderIds: [],
  },
}

/** 会话来源分类；仅用于管家侧展示与过滤。 */
export type StewardSessionSource = 'user' | 'automation' | 'delegation'

export interface StewardSessionSummary {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  archived: boolean
  /** 主进程当前是否仍在执行该会话。 */
  running: boolean
  source: StewardSessionSource
  /** 来源实体 ID（automation / 委派父会话），用户会话为空。 */
  sourceId?: string
}

export interface StewardProjectSummary {
  id: string
  name: string
  slug: string
  kind: 'project' | 'steward'
  /** 是否已归档；归档项目默认不出现在项目列表。 */
  archived: boolean
  projectRootStatus?: LocalProjectRootStatus
  sessionCount: number
  /** 近 7 天有更新的会话数。 */
  recentSessionCount: number
  runningSessionCount: number
  lastActivityAt?: number
  /** 仅在显式请求会话列表时返回。 */
  sessions?: StewardSessionSummary[]
}

export interface StewardEnableResult {
  config: StewardConfig
  workspace: AgentWorkspace
  session: AgentSessionMeta
}

export interface StewardUpdateConfigInput {
  scope?: StewardScope
  workspaceIds?: string[]
  reviewPolicy?: StewardReviewPolicy
  remote?: Partial<StewardRemoteConfig>
}

export const STEWARD_IPC_CHANNELS = {
  /** 读取管家配置；未启用时返回默认配置。 */
  GET_CONFIG: 'steward:get-config',
  /** 启用管家：创建管家工作区与首个会话。 */
  ENABLE: 'steward:enable',
  /** 停用管家：只关闭功能，不删除工作区与台账。 */
  DISABLE: 'steward:disable',
  /** 更新管辖范围、验收策略与远程边界。 */
  UPDATE_CONFIG: 'steward:update-config',
  /** 配置或工作区发生变化，通知渲染进程刷新。 */
  CHANGED: 'steward:changed',
} as const
export const STEWARD_PROJECT_IPC_CHANNELS = {
  ARCHIVE: 'steward:archive-project',
  RESTORE: 'steward:restore-project',
  MOVE_SESSION: 'steward:move-session',
  ARCHIVE_SESSION: 'steward:archive-session',
  CHANGED: 'steward:projects-changed',
} as const

// ===== 会话中继（Relay） =====

export type StewardRelayStatus = 'running' | 'completed' | 'failed' | 'cancelled'

export type StewardRelayPlatform = 'wechat' | 'feishu' | 'dingtalk' | 'slack'

/**
 * 中继来源快照。
 *
 * 记录创建时固化，之后回传只读快照，不再查询运行时来源注册表：
 * 同一会话可能被不同聊天复用，事后读取会把结果发错聊天。
 */
export interface StewardRelayOrigin {
  /** 发起转发的管家会话。 */
  sessionId: string
  /** 来源 IM；桌面会话为空。 */
  platform?: StewardRelayPlatform
  chatId?: string
  /** 平台回复上下文（如微信 iLink contextToken）；随快照一起固化。 */
  contextToken?: string
}

export interface StewardRelay {
  id: string
  /** 目标项目与会话。 */
  workspaceId: string
  sessionId: string
  sessionTitle: string
  origin: StewardRelayOrigin
  /** 用户原始消息。 */
  message: string
  /** 本轮执行渠道；创建时固化，继承管家会话渠道。 */
  channelId?: string
  /** 本轮执行模型；创建时固化。默认继承管家会话模型，可被 steward_route 的 modelId 覆盖。 */
  modelId?: string
  status: StewardRelayStatus
  /** 本轮执行开始时间；用于只认本轮新产生的 assistant 文本。 */
  startedAt?: number
  /** 执行所属的进程实例标识；重启后据此识别遗留的 running。 */
  runOwnerId?: string
  /** 目标会话本轮最终 assistant 回复的摘要。 */
  resultSummary?: string
  /** 失败或取消原因。 */
  error?: string
  /** 回传来源聊天失败的可见原因；成功回传时为空。 */
  deliveryError?: string
  createdAt: number
  updatedAt: number
  completedAt?: number
}

export interface CreateStewardRelayInput {
  workspaceId: string
  message: string
  /** 指定目标会话；省略时复用该项目最近活跃会话。 */
  sessionId?: string
  originSessionId: string
  channelId: string
  modelId?: string
}

export const STEWARD_RELAY_IPC_CHANNELS = {
  LIST: 'steward:list-relays',
  GET: 'steward:get-relay',
  CHANGED: 'steward:relays-changed',
} as const
