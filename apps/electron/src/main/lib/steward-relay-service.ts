/**
 * 管家中继服务。
 *
 * 目标：把用户在管家会话（或 IM）里说的话，转给某个项目里已有的活跃会话，
 * 完成后把结果带回来。它不是任务管理系统：没有验收、没有状态机，
 * 只有一条轻量的转发记录，用于异步回传与清理。
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import type {
  AgentSessionMeta,
  CreateStewardRelayInput,
  StewardRelay,
  StewardRelayStatus,
} from '@proma/shared'
import { getStewardDir, getStewardRelaysPath } from './config-paths'
import { readJsonFileSafe, writeJsonFileAtomic } from './safe-file'
import {
  createAgentSession,
  getAgentSessionMeta,
  listAgentSessions,
  readLastAssistantText,
} from './agent-session-manager'
import { getAgentWorkspace } from './agent-workspace-manager'
import { listActiveSessionIds } from './agent-active-session-registry'
import { runRegisteredHeadlessAgent } from './agent-headless-runner-registry'
import { getStewardConfig } from './steward-service'
import { isWorkspaceInScope } from './steward-policy'
import { notifyStewardRelaysChanged } from './steward-events'
import { getBridgeSessionOrigin } from './bridge-origin-registry'
import { sendBridgeText } from './bridge-outbound-registry'

const INDEX_VERSION = 1
const RELAY_TIMEOUT_MS = 2 * 60 * 60 * 1000
const MAX_RESULT_CHARS = 1_500
const MAX_PROMPT_CHARS = 12_000

interface StewardRelayIndex {
  version: number
  relays: StewardRelay[]
}

function readIndex(): StewardRelayIndex {
  const raw = readJsonFileSafe<Partial<StewardRelayIndex>>(getStewardRelaysPath())
  if (!raw || !Array.isArray(raw.relays)) return { version: INDEX_VERSION, relays: [] }
  return {
    version: INDEX_VERSION,
    relays: raw.relays.filter(isRelayRecord),
  }
}

function writeIndex(index: StewardRelayIndex): void {
  mkdirSync(getStewardDir(), { recursive: true })
  writeJsonFileAtomic(getStewardRelaysPath(), index)
  notifyStewardRelaysChanged()
}

function isRelayRecord(value: unknown): value is StewardRelay {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return typeof record.id === 'string'
    && typeof record.workspaceId === 'string'
    && typeof record.sessionId === 'string'
    && typeof record.message === 'string'
    && typeof record.status === 'string'
    && typeof record.origin === 'object'
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value
}

function latestAssistantText(sessionId: string): string | undefined {
  // 只读文件尾部：长会话里全量解析 JSONL 会让"任务已结束"到回传之间产生明显延迟。
  const text = readLastAssistantText(sessionId)?.trim()
  return text ? truncate(text, MAX_RESULT_CHARS) : undefined
}

/** 清理目标或来源会话已删除/归档的中继记录；在每次读写前惰性执行。 */
export function pruneStewardRelays(): number {
  const index = readIndex()
  const sessions = new Map(listAgentSessions().map((session) => [session.id, session]))
  const before = index.relays.length
  index.relays = index.relays.filter((relay) => {
    const target = sessions.get(relay.sessionId)
    if (!target || target.archived) return false
    // 来源会话不存在时保留记录：IM 来源可能没有对应的本地会话，
    // 只有明确归档的来源会话才需要清理。
    const origin = sessions.get(relay.origin.sessionId)
    return !origin || !origin.archived
  })
  const removed = before - index.relays.length
  if (removed > 0) writeIndex(index)
  return removed
}

function resolveTargetSession(
  workspaceId: string,
  sessionId: string | undefined,
  channelId: string,
  modelId?: string,
): { session: AgentSessionMeta; created: boolean } {
  if (sessionId) {
    const meta = getAgentSessionMeta(sessionId)
    if (!meta || meta.workspaceId !== workspaceId) throw new Error('目标会话不属于该项目')
    if (meta.archived) throw new Error('目标会话已归档')
    if (listActiveSessionIds().includes(meta.id)) throw new Error('目标会话正在运行，请稍后再试')
    return { session: meta, created: false }
  }

  const active = new Set(listActiveSessionIds())
  const candidates = listAgentSessions()
    .filter((session) => session.workspaceId === workspaceId)
    .filter((session) => !session.archived && !session.isDraft)
    .filter((session) => !session.sourceDelegationId && !session.sourceAutomationId)
    .filter((session) => !active.has(session.id))
    .sort((a, b) => b.updatedAt - a.updatedAt)

  const reusable = candidates[0]
  if (reusable) return { session: reusable, created: false }

  const workspace = getAgentWorkspace(workspaceId)
  const created = createAgentSession(
    `${workspace?.name ?? '项目'} · 管家转发`,
    channelId,
    workspaceId,
    modelId,
  )
  return { session: created, created: true }
}

async function finalizeRelay(relayId: string, error?: string): Promise<void> {
  const index = readIndex()
  const relay = index.relays.find((item) => item.id === relayId)
  if (!relay || relay.status !== 'running') return

  const now = Date.now()
  if (error) {
    relay.status = 'failed'
    relay.error = truncate(error, 500)
  } else {
    relay.status = 'completed'
    relay.resultSummary = latestAssistantText(relay.sessionId) ?? '执行结束，但没有可展示的文本回复。'
  }
  relay.updatedAt = now
  relay.completedAt = now
  writeIndex(index)

  if (relay.status !== 'completed' || !relay.resultSummary) return

  const origin = getBridgeSessionOrigin(relay.origin.sessionId)
  if (origin) {
    const text = `【管家转发完成】${relay.sessionTitle}\n\n${relay.resultSummary}`
    try {
      await sendBridgeText(origin.platform, origin.chatId, text, { contextToken: origin.contextToken })
    } catch (sendError) {
      console.warn('[管家] 转发结果回传 IM 失败:', sendError)
    }
  }
}

function startRelayRun(relay: StewardRelay, channelId: string, modelId?: string): void {
  const timeout = setTimeout(() => {
    void finalizeRelay(relay.id, '执行超时')
  }, RELAY_TIMEOUT_MS)
  timeout.unref?.()

  void runRegisteredHeadlessAgent({
    sessionId: relay.sessionId,
    userMessage: truncate(relay.message, MAX_PROMPT_CHARS),
    channelId,
    modelId,
    workspaceId: relay.workspaceId,
    permissionModeOverride: 'bypassPermissions',
    triggeredBy: 'automation',
  }, {
    source: 'steward',
    onError: (message) => {
      clearTimeout(timeout)
      void finalizeRelay(relay.id, message)
    },
    onComplete: () => {
      clearTimeout(timeout)
      void finalizeRelay(relay.id)
    },
    onTitleUpdated: () => { /* 不改写目标会话标题 */ },
  }).catch((runError) => {
    clearTimeout(timeout)
    void finalizeRelay(relay.id, runError instanceof Error ? runError.message : String(runError))
  })
}

/**
 * 创建中继并立即返回。
 *
 * 目标会话优先复用该项目最近活跃的普通会话；没有则新建。
 * 执行是异步的，结果通过 relays.json 与来源 IM 回传。
 */
export function createStewardRelay(input: CreateStewardRelayInput): StewardRelay {
  const config = getStewardConfig()
  if (!config.enabled) throw new Error('管家未启用')

  const message = input.message.trim()
  if (!message) throw new Error('message 不能为空')

  const workspace = getAgentWorkspace(input.workspaceId)
  if (!workspace || !isWorkspaceInScope(workspace, config)) {
    throw new Error('目标项目不存在，或不在管家管辖范围内')
  }
  if (workspace.archivedAt) throw new Error('目标项目已归档')

  pruneStewardRelays()

  const target = resolveTargetSession(input.workspaceId, input.sessionId, input.channelId, input.modelId)
  const origin = getBridgeSessionOrigin(input.originSessionId)
  const now = Date.now()
  const relay: StewardRelay = {
    id: randomUUID(),
    workspaceId: workspace.id,
    sessionId: target.session.id,
    sessionTitle: target.session.title,
    origin: {
      sessionId: input.originSessionId,
      platform: origin?.platform,
      chatId: origin?.chatId,
    },
    message,
    status: 'running',
    createdAt: now,
    updatedAt: now,
  }

  const index = readIndex()
  index.relays.push(relay)
  writeIndex(index)

  startRelayRun(relay, input.channelId, input.modelId)
  return relay
}

export function getStewardRelay(relayId: string): StewardRelay | undefined {
  pruneStewardRelays()
  return readIndex().relays.find((relay) => relay.id === relayId)
}

/** 列出中继记录；默认只返回最近 50 条。 */
export function listStewardRelays(filter: {
  status?: StewardRelayStatus
  workspaceId?: string
  limit?: number
} = {}): StewardRelay[] {
  pruneStewardRelays()
  let relays = readIndex().relays
  if (filter.status) relays = relays.filter((relay) => relay.status === filter.status)
  if (filter.workspaceId) relays = relays.filter((relay) => relay.workspaceId === filter.workspaceId)
  return relays
    .slice()
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, filter.limit ?? 50)
}