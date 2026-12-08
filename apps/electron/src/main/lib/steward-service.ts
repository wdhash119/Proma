/**
 * 管家服务。
 *
 * 职责边界：
 * - 配置与台账存放在 ~/.proma/steward/，独立于管家工作区目录；
 * - P0 只提供配置读写与跨项目只读摘要，不执行任何写项目 / 写会话操作；
 * - 消息正文必须由调用方显式请求，且只能按会话读取，避免"全知"式上下文膨胀。
 */

import { mkdirSync } from 'node:fs'
import type {
  AgentMessage,
  AgentSessionMeta,
  AgentWorkspace,
  SDKMessage,
  StewardConfig,
  StewardProjectSummary,
  StewardSessionSummary,
  StewardSessionSource,
  StewardUpdateConfigInput,
} from '@proma/shared'
import { getStewardConfigPath, getStewardDir } from './config-paths'
import { readJsonFileSafe, writeJsonFileAtomic } from './safe-file'
import {
  ensureStewardWorkspace,
  getAgentWorkspace,
  getStewardWorkspace,
  listAgentWorkspaces,
  listAgentWorkspacesWithProjectRootStatus,
} from './agent-workspace-manager'
import { getLocalProjectRootStatus } from './project-root-health'
import { extractSdkMessageText, listAgentSessions, readTailSdkMessages } from './agent-session-manager'
import { listActiveSessionIds } from './agent-active-session-registry'
import { isWorkspaceInScope, normalizeStewardConfig } from './steward-policy'
export { isWorkspaceInScope, normalizeStewardConfig } from './steward-policy'

const RECENT_WINDOW_MS = 7 * 86_400_000
const DEFAULT_SESSION_LIMIT = 20
const MAX_SESSION_LIMIT = 100
const DEFAULT_MESSAGE_LIMIT = 10
const MAX_MESSAGE_LIMIT = 50
const MAX_MESSAGE_CHARS = 1_200

export interface StewardProjectDetail {
  project: StewardProjectSummary
  /** 仅在显式指定 sessionId 时返回。 */
  messages?: Array<{
    sessionId: string
    sessionTitle: string
    items: Array<{
      id: string
      role: AgentMessage['role']
      createdAt: number
      content: string
      /** 正文是否按单条上限截断。 */
      truncated: boolean
      /** 截断前的原始字符数。 */
      originalChars: number
    }>
    /** 是否还有更早的消息被省略。 */
    truncated: boolean
    /** `truncated` 的显式别名，便于模型准确表述「消息被截断」。 */
    messagesTruncated: boolean
    /** 本次返回的消息条数。 */
    returnedMessages: number
    /** 返回的正文总字符数（截断后）。 */
    returnedChars: number
    /** 是否至少有一条正文被截断。 */
    contentTruncated: boolean
  }>
}

/** 读取管家配置；文件缺失或损坏时回落到默认配置，不静默启用。 */
export function getStewardConfig(): StewardConfig {
  const raw = readJsonFileSafe<Partial<StewardConfig>>(getStewardConfigPath())
  return normalizeStewardConfig(raw)
}

function writeStewardConfig(config: StewardConfig): StewardConfig {
  mkdirSync(getStewardDir(), { recursive: true })
  writeJsonFileAtomic(getStewardConfigPath(), config)
  return config
}

/** 启用管家：创建（或复用）管家工作区，并记录其工作区 ID。 */
export async function enableSteward(): Promise<{ config: StewardConfig; workspace: AgentWorkspace }> {
  const workspace = await ensureStewardWorkspace()
  const current = getStewardConfig()
  const next = writeStewardConfig({
    ...current,
    enabled: true,
    workspaceId: workspace.id,
    updatedAt: Date.now(),
  })
  console.log(`[智能会话] 已启用，工作区: ${workspace.name} (${workspace.id})`)
  return { config: next, workspace }
}

/** 停用管家：只关闭功能，保留工作区、记忆与台账。 */
export function disableSteward(): StewardConfig {
  const current = getStewardConfig()
  return writeStewardConfig({
    ...current,
    enabled: false,
    updatedAt: Date.now(),
  })
}

/** 更新管辖范围、验收策略与远程边界。 */
export function updateStewardConfig(input: StewardUpdateConfigInput): StewardConfig {
  const current = getStewardConfig()
  const next = normalizeStewardConfig({
    ...current,
    scope: input.scope ?? current.scope,
    workspaceIds: input.workspaceIds ?? current.workspaceIds,
    reviewPolicy: input.reviewPolicy ?? current.reviewPolicy,
    remote: {
      directMessageOnly: input.remote?.directMessageOnly ?? current.remote.directMessageOnly,
      allowedSenderIds: input.remote?.allowedSenderIds ?? current.remote.allowedSenderIds,
    },
    updatedAt: Date.now(),
  })
  return writeStewardConfig(next)
}

/** 管家当前是否已启用且工作区仍然存在。 */
export function isStewardAvailable(): boolean {
  const config = getStewardConfig()
  return config.enabled && Boolean(getStewardWorkspace())
}

function resolveSessionSource(session: AgentSessionMeta): { source: StewardSessionSource; sourceId?: string } {
  if (session.sourceAutomationId) {
    return { source: 'automation', sourceId: session.sourceAutomationId }
  }
  if (session.sourceDelegationId) {
    return { source: 'delegation', sourceId: session.parentSessionId ?? session.rootSessionId }
  }
  return { source: 'user' }
}

function summarizeSession(meta: AgentSessionMeta, activeSessionIds: ReadonlySet<string>): StewardSessionSummary {
  const { source, sourceId } = resolveSessionSource(meta)
  return {
    id: meta.id,
    title: meta.title,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    archived: meta.archived === true,
    running: activeSessionIds.has(meta.id),
    source,
    sourceId,
  }
}

function clampLimit(value: number | undefined, fallback: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(Math.max(Math.trunc(value), 1), max)
}

function buildProjectSummary(
  workspace: AgentWorkspace,
  ownSessions: AgentSessionMeta[],
  activeSessionIds: ReadonlySet<string>,
  now: number,
  options: { includeSessions?: boolean; sessionLimit: number },
): StewardProjectSummary {
  const sorted = ownSessions.slice().sort((a, b) => b.updatedAt - a.updatedAt)
  const recentSessionCount = sorted.filter((session) => now - session.updatedAt <= RECENT_WINDOW_MS).length
  const runningSessionCount = sorted.filter((session) => activeSessionIds.has(session.id)).length
  const lastActivityAt = sorted.reduce<number | undefined>(
    (latest, session) => (latest === undefined || session.updatedAt > latest ? session.updatedAt : latest),
    undefined,
  )
  const summary: StewardProjectSummary = {
    id: workspace.id,
    name: workspace.name,
    slug: workspace.slug,
    kind: workspace.kind === 'steward' ? 'steward' : 'project',
    archived: Boolean(workspace.archivedAt),
    projectRootStatus: workspace.projectRootStatus,
    sessionCount: sorted.length,
    recentSessionCount,
    runningSessionCount,
    lastActivityAt,
  }
  if (options.includeSessions) {
    summary.sessions = sorted.slice(0, options.sessionLimit).map((session) => summarizeSession(session, activeSessionIds))
  }
  return summary
}

/**
 * 同步读取管辖项目的轻量目录（不扫描外部项目根磁盘状态），
 * 供每轮动态上下文 <steward_state> 零延迟注入。
 */
export function listStewardProjectDirectorySync(limit = 20): Array<{
  id: string
  name: string
  runningSessionCount: number
}> {
  const config = getStewardConfig()
  if (!config.enabled) return []

  const workspaces = listAgentWorkspaces()
    .filter((workspace) => !workspace.archivedAt && isWorkspaceInScope(workspace, config))
  const activeSessionIds = new Set(listActiveSessionIds())
  const runningByWorkspace = new Map<string, number>()
  for (const session of listAgentSessions()) {
    if (!session.workspaceId || !activeSessionIds.has(session.id)) continue
    runningByWorkspace.set(session.workspaceId, (runningByWorkspace.get(session.workspaceId) ?? 0) + 1)
  }

  return workspaces.slice(0, Math.max(1, limit)).map((workspace) => ({
    id: workspace.id,
    name: workspace.name,
    runningSessionCount: runningByWorkspace.get(workspace.id) ?? 0,
  }))
}

/**
 * 汇总管辖范围内的项目。
 *
 * 默认不读取会话正文；`includeSessions` 只返回会话元数据。
 */
export async function listStewardProjectSummaries(options: {
  includeSessions?: boolean
  sessionLimit?: number
  includeArchived?: boolean
} = {}): Promise<StewardProjectSummary[]> {
  const config = getStewardConfig()
  if (!config.enabled) return []

  const workspaces = await listAgentWorkspacesWithProjectRootStatus()
  const sessions = listAgentSessions()
  const activeSessionIds = new Set(listActiveSessionIds())
  const now = Date.now()
  const sessionLimit = clampLimit(options.sessionLimit, DEFAULT_SESSION_LIMIT, MAX_SESSION_LIMIT)

  const sessionsByWorkspace = new Map<string, AgentSessionMeta[]>()
  for (const session of sessions) {
    if (!session.workspaceId) continue
    const list = sessionsByWorkspace.get(session.workspaceId)
    if (list) list.push(session)
    else sessionsByWorkspace.set(session.workspaceId, [session])
  }

  return workspaces
    .filter((workspace) => isWorkspaceInScope(workspace, config))
    .filter((workspace) => options.includeArchived === true || !workspace.archivedAt)
    .map((workspace) => buildProjectSummary(
      workspace,
      sessionsByWorkspace.get(workspace.id) ?? [],
      activeSessionIds,
      now,
      { includeSessions: options.includeSessions, sessionLimit },
    ))
}

/**
 * 读取单个项目详情。
 *
 * 只有显式传入 sessionId 时才读取该会话的消息正文；正文会按字符上限截断。
 * 未授权（不在 scope）、不存在或指向智能会话自身时返回 null。
 */
export async function getStewardProjectDetail(
  workspaceId: string,
  options: {
    includeSessions?: boolean
    sessionLimit?: number
    sessionId?: string
    messageLimit?: number
  } = {},
): Promise<StewardProjectDetail | null> {
  const config = getStewardConfig()
  if (!config.enabled) return null

  // 直接按单个工作区读取，避免全量扫描所有项目根与全量会话列表。
  const rawWorkspace = getAgentWorkspace(workspaceId)
  if (!rawWorkspace || !isWorkspaceInScope(rawWorkspace, config)) return null

  const projectRootStatus = await getLocalProjectRootStatus(rawWorkspace.projectRootPath)
  const workspace = projectRootStatus ? { ...rawWorkspace, projectRootStatus } : rawWorkspace
  const allSessions = listAgentSessions()
  const ownSessions = allSessions.filter((session) => session.workspaceId === workspaceId)
  const activeSessionIds = new Set(listActiveSessionIds())
  const sessionLimit = clampLimit(options.sessionLimit, DEFAULT_SESSION_LIMIT, MAX_SESSION_LIMIT)
  const project = buildProjectSummary(workspace, ownSessions, activeSessionIds, Date.now(), {
    includeSessions: options.includeSessions !== false,
    sessionLimit,
  })

  if (!options.sessionId) return { project }

  const session = ownSessions.find((item) => item.id === options.sessionId)
  if (!session) {
    throw new Error(`会话不属于该项目: ${options.sessionId}`)
  }

  const messageLimit = clampLimit(options.messageLimit, DEFAULT_MESSAGE_LIMIT, MAX_MESSAGE_LIMIT)
  // 持久化的是 SDK 行（type / message.content / _createdAt），不是扁平 AgentMessage。
  // 从 JSONL 尾部倒读，避免长会话先全量读入再 slice；只提取 assistant/user 文本正文，
  // tool_result、result 等噪声不占预算。
  const page = readTailSdkMessages(session.id, { limit: messageLimit + 1 })
  const parsed = page.messages.map((message: SDKMessage) => {
    const record = message as Record<string, unknown>
    const role: AgentMessage['role'] = record.type === 'assistant' ? 'assistant' : 'user'
    const full = extractSdkMessageText(message).trim()
    const truncated = full.length > MAX_MESSAGE_CHARS
    return {
      id: typeof record.uuid === 'string' ? record.uuid : '',
      role,
      createdAt: typeof record._createdAt === 'number' ? record._createdAt : 0,
      content: truncated ? `${full.slice(0, MAX_MESSAGE_CHARS)}…` : full,
      truncated,
      originalChars: full.length,
    }
  })
  const truncatedByHistory = page.truncated || parsed.length > messageLimit
  const items = parsed.slice(-messageLimit)

  return {
    project,
    messages: [{
      sessionId: session.id,
      sessionTitle: session.title,
      items,
      truncated: truncatedByHistory,
      messagesTruncated: truncatedByHistory,
      returnedMessages: items.length,
      returnedChars: items.reduce((sum, item) => sum + item.content.length, 0),
      contentTruncated: items.some((item) => item.truncated),
    }],
  }
}

/** 供工具层判断：当前工作区是否是管家。 */
export function isStewardWorkspaceId(workspaceId: string | undefined): boolean {
  if (!workspaceId) return false
  return getStewardWorkspace()?.id === workspaceId
}