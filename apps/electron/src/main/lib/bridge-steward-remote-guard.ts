/**
 * 管家远程访问守卫 — 跨平台共享入口。
 *
 * 钉钉/Slack/企业微信通过 BridgeCommandHandler 复用此守卫；
 * 飞书 Bridge 有独立命令路由，同样接入此守卫。
 *
 * 语义：fail-closed — 管家未启用、白名单为空、发送者无法识别时一律拒绝。
 */

import { getStewardConfig } from './steward-service'
import { getStewardWorkspace } from './agent-workspace-manager'

/**
 * 消息来源身份。
 *
 * 管家远程访问按此做 fail-closed 判定：字段缺失等价于「无法确认身份」，一律拒绝。
 */
export interface BridgeMessageSource {
  /** 平台侧发送者 ID（微信 from_user_id、钉钉 senderId）。 */
  senderId?: string
  /** 是否一对一私聊；群聊必须显式为 false。 */
  directMessage?: boolean
}

/** 智能会话拒绝非授权来源时使用的固定回复，不透露白名单、启用状态等内部信息。 */
export function stewardRemoteDeniedReply(source?: BridgeMessageSource): string {
  const base = '⛔ 智能会话不接受来自该来源的消息。'
  const senderId = source?.senderId?.trim()
  if (!senderId) return `${base}\n无法识别你的发送者 ID，远程指挥智能会话不可用。`
  return `${base}\n你的发送者 ID：${senderId}\n在侧栏「智能会话」菜单「智能会话远程设置」白名单中添加该 ID 后重试。`
}

/**
 * 管家远程访问放行判定（fail-closed）：
 * 管家必须已启用；限定私聊时群聊一律拒绝；白名单为空或发送者无法识别时拒绝；
 * 只有与白名单项完全相同（去首尾空白后逐字符相等）的发送者才放行。
 */
export function isStewardRemoteAllowed(source?: BridgeMessageSource): boolean {
  const config = getStewardConfig()
  if (!config.enabled) return false
  if (config.remote.directMessageOnly && source?.directMessage !== true) return false
  const senderId = source?.senderId?.trim() ?? ''
  if (!senderId) return false
  return config.remote.allowedSenderIds.some((allowedId) => allowedId.trim() === senderId)
}

/** 管家工作区 ID；管家未创建时返回 undefined。 */
export function getStewardWorkspaceId(): string | undefined {
  return getStewardWorkspace()?.id
}

/** 判断给定工作区是否为管家工作区。 */
export function isStewardWorkspace(workspaceId: string | undefined): boolean {
  const stewardWorkspaceId = getStewardWorkspaceId()
  return Boolean(workspaceId) && stewardWorkspaceId === workspaceId
}

/**
 * 该消息是否会落到管家工作区。
 *
 * 已有绑定优先（含历史遗留的管家绑定），其次平台显式默认配置。
 */
export function isStewardTarget(
  bindingWorkspaceId: string | undefined,
  defaultWorkspaceId?: string,
  settingsWorkspaceId?: string,
): boolean {
  if (!getStewardWorkspaceId()) return false
  const targetWorkspaceId = bindingWorkspaceId ?? defaultWorkspaceId ?? settingsWorkspaceId ?? ''
  return isStewardWorkspace(targetWorkspaceId)
}

/** 对 Bridge 可见的项目：未授权的来源看不到管家工作区。 */
export function filterStewardWorkspaces<T extends { id: string }>(
  workspaces: T[],
  stewardAccessAllowed: boolean,
): T[] {
  if (stewardAccessAllowed) return workspaces
  return workspaces.filter((w) => !isStewardWorkspace(w.id))
}

/** 对 Bridge 可见的会话：未授权来源看不到管家会话。 */
export function filterStewardSessions<T extends { workspaceId?: string }>(
  sessions: T[],
  stewardAccessAllowed: boolean,
): T[] {
  if (stewardAccessAllowed) return sessions
  return sessions.filter((s) => !isStewardWorkspace(s.workspaceId))
}