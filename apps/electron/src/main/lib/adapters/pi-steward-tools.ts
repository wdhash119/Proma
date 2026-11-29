/**
 * 管家只读工具。
 *
 * 仅在管家工作区（kind='steward'）注入。P0 不提供任何写项目或写会话能力：
 * 工具集合本身即权限边界，普通项目与会话看不到这些工具。
 */

import type { AgentToolResult } from '@earendil-works/pi-agent-core'
import { Type } from 'typebox'
import {
  getStewardConfig,
  getStewardProjectDetail,
  isStewardWorkspaceId,
  listStewardProjectSummaries,
} from '../steward-service'
import {
  archiveAgentWorkspace,
  getAgentWorkspace,
  restoreAgentWorkspace,
} from '../agent-workspace-manager'
import {
  getAgentSessionMeta,
  moveSessionToWorkspace,
  updateAgentSessionMeta,
} from '../agent-session-manager'
import { isWorkspaceInScope } from '../steward-policy'
import { notifyStewardProjectsChanged } from '../steward-events'
import {
  createStewardRelay,
  getStewardRelay,
  listStewardRelays,
} from '../steward-relay-service'

interface StewardToolsContext {
  sessionId?: string
  workspaceId?: string
  /** 转发时默认使用的渠道与模型；沿用管家会话。 */
  channelId?: string
  modelId?: string
  /** 委派子会话继承父会话工作区，但不得继承跨项目管理权。 */
  triggeredBy?: 'user' | 'automation' | 'delegation' | 'external'
}

/** 只约束实际用到的 defineTool；与 Pi SDK 的泛型签名保持结构兼容。 */
interface ToolSdk {
  defineTool: (definition: never) => unknown
}

function jsonToolResult(payload: unknown): AgentToolResult<unknown> {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    details: payload,
  } as AgentToolResult<unknown>
}

function canUseStewardTools(ctx: StewardToolsContext): boolean {
  return ctx.triggeredBy !== 'delegation' && isStewardWorkspaceId(ctx.workspaceId)
}

function resolveManagedWorkspace(workspaceId: string) {
  const workspace = getAgentWorkspace(workspaceId)
  if (!workspace) throw new Error('项目不存在')
  const config = getStewardConfig()
  if (!isWorkspaceInScope(workspace, config)) throw new Error('项目不在管家管辖范围内')
  return workspace
}

function assertSteward(ctx: StewardToolsContext): void {
  if (ctx.triggeredBy === 'delegation') {
    throw new Error('委派子会话不能使用管家工具')
  }
  if (!isStewardWorkspaceId(ctx.workspaceId)) {
    throw new Error('该工具只在管家工作区可用')
  }
}

export function buildStewardTools(sdk: ToolSdk, ctx: StewardToolsContext): unknown[] {
  if (!canUseStewardTools(ctx)) return []

  const defineTool = sdk.defineTool as (definition: unknown) => unknown

  return [
    defineTool({
      name: 'steward_list_projects',
      label: '列出管辖项目',
      description: '列出管家管辖范围内的项目及其会话统计。默认只返回项目与会话元数据，不读取消息正文。需要查看某个项目的会话明细时用 steward_get_project。',
      parameters: Type.Object({
        includeSessions: Type.Optional(Type.Boolean({ description: '是否返回每个项目的会话列表；默认 false。' })),
        sessionLimit: Type.Optional(Type.Number({ minimum: 1, maximum: 100, description: '每个项目最多返回的会话数，默认 20。' })),
        includeArchived: Type.Optional(Type.Boolean({ description: '是否包含已归档项目；默认 false。' })),
      }),
      async execute(_toolCallId: string, params: unknown) {
        assertSteward(ctx)
        const input = (params ?? {}) as Record<string, unknown>
        const projects = await listStewardProjectSummaries({
          includeSessions: input.includeSessions === true,
          sessionLimit: typeof input.sessionLimit === 'number' ? input.sessionLimit : undefined,
          includeArchived: input.includeArchived === true,
        })
        return jsonToolResult({
          count: projects.length,
          projects,
        })
      },
    }),

    defineTool({
      name: 'steward_get_project',
      label: '读取项目详情',
      description: '读取管辖范围内单个项目的详情与会话列表。只有显式传入 sessionId 时才读取该会话的最近消息正文，正文会按长度截断。',
      parameters: Type.Object({
        workspaceId: Type.String({ minLength: 1, description: '项目 ID；先用 steward_list_projects 查询。' }),
        includeSessions: Type.Optional(Type.Boolean({ description: '是否返回会话列表；默认 true。' })),
        sessionLimit: Type.Optional(Type.Number({ minimum: 1, maximum: 100, description: '最多返回的会话数，默认 20。' })),
        sessionId: Type.Optional(Type.String({ minLength: 1, description: '可选：读取该会话的最近消息。会话必须属于该项目。' })),
        messageLimit: Type.Optional(Type.Number({ minimum: 1, maximum: 50, description: '读取的消息条数，默认 10。' })),
      }),
      async execute(_toolCallId: string, params: unknown) {
        assertSteward(ctx)
        const input = params as Record<string, unknown>
        const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId.trim() : ''
        if (!workspaceId) throw new Error('workspaceId 不能为空')
        const detail = await getStewardProjectDetail(workspaceId, {
          includeSessions: input.includeSessions !== false,
          sessionLimit: typeof input.sessionLimit === 'number' ? input.sessionLimit : undefined,
          sessionId: typeof input.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : undefined,
          messageLimit: typeof input.messageLimit === 'number' ? input.messageLimit : undefined,
        })
        if (!detail) throw new Error('项目不存在，或不在管家管辖范围内')
        return jsonToolResult(detail)
      },
    }),

    defineTool({
      name: 'steward_archive_project',
      label: '归档项目',
      description: '归档管辖范围内的项目：只从主列表隐藏，保留目录、会话、记忆与技能。归档前必须先向用户确认项目名称与影响。默认项目与管家不能归档。',
      parameters: Type.Object({
        workspaceId: Type.String({ minLength: 1, description: '要归档的项目 ID；先用 steward_list_projects 查询。' }),
      }),
      async execute(_toolCallId: string, params: unknown) {
        assertSteward(ctx)
        const input = params as Record<string, unknown>
        const workspace = resolveManagedWorkspace(String(input.workspaceId ?? ''))
        const archived = archiveAgentWorkspace(workspace.id)
        notifyStewardProjectsChanged()
        return jsonToolResult({
          project: { id: archived.id, name: archived.name, archivedAt: archived.archivedAt },
          note: '项目已归档，目录与会话保留；可用 steward_restore_project 恢复。',
        })
      },
    }),

    defineTool({
      name: 'steward_restore_project',
      label: '恢复项目',
      description: '恢复已归档的项目，使其重新出现在项目列表。',
      parameters: Type.Object({
        workspaceId: Type.String({ minLength: 1 }),
      }),
      async execute(_toolCallId: string, params: unknown) {
        assertSteward(ctx)
        const input = params as Record<string, unknown>
        const workspace = resolveManagedWorkspace(String(input.workspaceId ?? ''))
        const restored = restoreAgentWorkspace(workspace.id)
        notifyStewardProjectsChanged()
        return jsonToolResult({ project: { id: restored.id, name: restored.name, archivedAt: restored.archivedAt ?? null } })
      },
    }),

    defineTool({
      name: 'steward_move_session',
      label: '移动会话',
      description: '把会话移动到管辖范围内的另一个项目。源项目与目标项目都必须在管辖范围内；目标项目不能是已归档项目。',
      parameters: Type.Object({
        sessionId: Type.String({ minLength: 1 }),
        targetWorkspaceId: Type.String({ minLength: 1 }),
      }),
      async execute(_toolCallId: string, params: unknown) {
        assertSteward(ctx)
        const input = params as Record<string, unknown>
        const sessionId = String(input.sessionId ?? '')
        const session = getAgentSessionMeta(sessionId)
        if (!session) throw new Error('会话不存在')
        if (session.workspaceId) resolveManagedWorkspace(session.workspaceId)
        const target = resolveManagedWorkspace(String(input.targetWorkspaceId ?? ''))
        if (target.archivedAt) throw new Error('目标项目已归档，不能接收会话')
        const moved = moveSessionToWorkspace(sessionId, target.id)
        notifyStewardProjectsChanged()
        return jsonToolResult({ session: { id: moved.id, title: moved.title, workspaceId: moved.workspaceId }, target: { id: target.id, name: target.name } })
      },
    }),

    defineTool({
      name: 'steward_archive_session',
      label: '归档会话',
      description: '归档或恢复单个会话。归档会话是用户可逆操作，不会删除消息与工作目录。',
      parameters: Type.Object({
        sessionId: Type.String({ minLength: 1 }),
        archived: Type.Optional(Type.Boolean({ description: 'true=归档（默认）；false=恢复。' })),
      }),
      async execute(_toolCallId: string, params: unknown) {
        assertSteward(ctx)
        const input = params as Record<string, unknown>
        const sessionId = String(input.sessionId ?? '')
        const session = getAgentSessionMeta(sessionId)
        if (!session) throw new Error('会话不存在')
        if (session.workspaceId) resolveManagedWorkspace(session.workspaceId)
        const updated = updateAgentSessionMeta(sessionId, { archived: input.archived !== false })
        notifyStewardProjectsChanged()
        return jsonToolResult({ session: { id: updated.id, title: updated.title, archived: updated.archived === true } })
      },
    }),

    defineTool({
      name: 'steward_route',
      label: '转发消息',
      description: '把用户消息转发到指定项目里最近活跃的普通会话；没有可用会话时新建。立即返回 relayId，执行是异步的。用于用户不想自己切换项目/会话的场景。调用前必须确认目标项目；只有用户明确指定会话时才传 sessionId。',
      parameters: Type.Object({
        message: Type.String({ minLength: 1, description: '要转发的完整消息；保留用户原意，不要自行扩写任务范围。' }),
        workspaceId: Type.String({ minLength: 1, description: '目标项目 ID；先用 steward_list_projects 查询。' }),
        sessionId: Type.Optional(Type.String({ description: '可选：明确指定目标会话；省略时复用该项目最近活跃会话。' })),
      }),
      async execute(_toolCallId: string, params: unknown) {
        assertSteward(ctx)
        if (!ctx.channelId) throw new Error('当前会话缺少渠道 ID，无法转发')
        const input = params as Record<string, unknown>
        const relay = createStewardRelay({
          workspaceId: String(input.workspaceId ?? ''),
          message: String(input.message ?? ''),
          sessionId: typeof input.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : undefined,
          originSessionId: ctx.sessionId ?? '',
          channelId: ctx.channelId,
          modelId: ctx.modelId,
        })
        return jsonToolResult({
          relay,
          note: `已转发到「${relay.sessionTitle}」，执行完成后结果会记录在中继里；不要声称任务已经完成。`,
        })
      },
    }),

    defineTool({
      name: 'steward_list_relays',
      label: '列出转发',
      description: '查询最近的转发记录与结果。用户问“刚才那个任务怎么样了”时使用。',
      parameters: Type.Object({
        status: Type.Optional(Type.Union([
          Type.Literal('running'),
          Type.Literal('completed'),
          Type.Literal('failed'),
          Type.Literal('cancelled'),
        ])),
        workspaceId: Type.Optional(Type.String({ minLength: 1 })),
        limit: Type.Optional(Type.Number({ minimum: 1, maximum: 50 })),
      }),
      async execute(_toolCallId: string, params: unknown) {
        assertSteward(ctx)
        const input = (params ?? {}) as Record<string, unknown>
        const relays = listStewardRelays({
          status: typeof input.status === 'string' ? input.status as never : undefined,
          workspaceId: typeof input.workspaceId === 'string' ? input.workspaceId : undefined,
          limit: typeof input.limit === 'number' ? input.limit : undefined,
        })
        return jsonToolResult({ count: relays.length, relays })
      },
    }),

    defineTool({
      name: 'steward_get_relay',
      label: '读取转发',
      description: '读取单条转发记录的状态与结果摘要；完整对话仍应回到目标会话查看。',
      parameters: Type.Object({
        relayId: Type.String({ minLength: 1 }),
      }),
      async execute(_toolCallId: string, params: unknown) {
        assertSteward(ctx)
        const input = params as Record<string, unknown>
        const relay = getStewardRelay(String(input.relayId ?? ''))
        if (!relay) throw new Error('转发记录不存在')
        return jsonToolResult(relay)
      },
    }),

    defineTool({
      name: 'steward_status',
      label: '读取管家状态',
      description: '读取管家当前配置：是否启用、管辖范围、验收策略与远程边界。用于确认自己能看什么、不能看什么。',
      parameters: Type.Object({}),
      async execute() {
        assertSteward(ctx)
        const config = getStewardConfig()
        return jsonToolResult({
          enabled: config.enabled,
          scope: config.scope,
          managedWorkspaceIds: config.scope === 'selected' ? config.workspaceIds : 'all',
          reviewPolicy: config.reviewPolicy,
          remote: {
            directMessageOnly: config.remote.directMessageOnly,
            allowedSenderCount: config.remote.allowedSenderIds.length,
          },
          note: config.scope === 'selected' && config.workspaceIds.length === 0
            ? '当前为 selected 但没有配置任何项目，管家看不到任何项目内容。'
            : undefined,
        })
      },
    }),
  ]
}