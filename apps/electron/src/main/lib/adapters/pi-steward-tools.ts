/**
 * 管家工具与管家写操作。
 *
 * 仅在已启用的管家工作区（kind='steward'）注入，工具集合本身即权限边界。
 * 这里同时导出 IPC 复用的写操作与权限断言：渲染进程传来的请求必须走同一套
 * 「管家已启用 + 项目在管辖范围内 + 会话不在执行中」校验，不能各自实现一遍。
 */

import type { AgentToolResult } from '@earendil-works/pi-agent-core'
import type { AgentSessionMeta, AgentWorkspace } from '@proma/shared'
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
import { isAgentSessionBusy } from '../agent-active-session-registry'
import {
  createStewardRelay,
  getStewardRelay,
  listStewardRelays,
} from '../steward-relay-service'
import { getChannelById, listChannels } from '../channel-manager'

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
  return ctx.triggeredBy !== 'delegation' && isEnabledStewardWorkspace(ctx.workspaceId)
}

/**
 * 工作区是否属于「已启用」的管家。
 *
 * 只看 kind 不够：停用后旧会话仍然带着原来的 workspaceId，必须同时要求配置
 * 处于启用状态且指向同一个工作区，停用后所有管家工具立即失效。
 */
export function isEnabledStewardWorkspace(workspaceId: string | undefined): boolean {
  if (!workspaceId) return false
  const config = getStewardConfig()
  return config.enabled && config.workspaceId === workspaceId && isStewardWorkspaceId(workspaceId)
}

/** 解析管辖范围内的项目；不存在、管家停用或超出 scope 都直接拒绝。 */
export function resolveManagedWorkspace(workspaceId: string): AgentWorkspace {
  const config = getStewardConfig()
  if (!config.enabled) throw new Error('管家已停用，不能操作项目')
  const workspace = getAgentWorkspace(workspaceId)
  if (!workspace) throw new Error('项目不存在')
  if (!isWorkspaceInScope(workspace, config)) throw new Error('项目不在管家管辖范围内')
  return workspace
}

/** 执行中的会话不允许改名、移动或归档：写入前统一拦截。 */
export function assertSessionNotBusy(sessionId: string, action: string): void {
  if (isAgentSessionBusy(sessionId)) {
    throw new Error(`会话正在执行，不能${action}；请先停止该会话或等待执行完成`)
  }
}

/**
 * 校验 IPC 来源会话：必须是已启用管家工作区里的会话。
 *
 * 渲染进程只是不可信的调用方，originSessionId 需要主进程重新核对归属。
 */
export function assertStewardOriginSession(originSessionId: unknown): AgentSessionMeta {
  const sessionId = typeof originSessionId === 'string' ? originSessionId.trim() : ''
  if (!sessionId) throw new Error('缺少来源会话，管家操作必须由管家会话发起')
  const config = getStewardConfig()
  if (!config.enabled) throw new Error('管家已停用，管家操作不可用')
  if (!config.workspaceId || !isStewardWorkspaceId(config.workspaceId)) {
    throw new Error('管家工作区不存在，管家操作不可用')
  }
  const session = getAgentSessionMeta(sessionId)
  if (!session || session.workspaceId !== config.workspaceId) {
    throw new Error('来源会话不属于已启用的管家')
  }
  return session
}

/** 归档管辖范围内的项目；IPC 与工具共用同一套校验。 */
export function archiveManagedProject(workspaceId: string): AgentWorkspace {
  const workspace = resolveManagedWorkspace(workspaceId)
  return archiveAgentWorkspace(workspace.id)
}

/** 恢复管辖范围内的归档项目；IPC 与工具共用同一套校验。 */
export function restoreManagedProject(workspaceId: string): AgentWorkspace {
  const workspace = resolveManagedWorkspace(workspaceId)
  return restoreAgentWorkspace(workspace.id)
}

/** 移动会话；源项目与目标项目都必须仍在管辖范围内，且会话不在执行中。 */
export function moveManagedSession(
  sessionId: unknown,
  targetWorkspaceId: unknown,
): { session: AgentSessionMeta; target: AgentWorkspace } {
  const sourceId = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!sourceId) throw new Error('sessionId 不能为空')
  const session = getAgentSessionMeta(sourceId)
  if (!session) throw new Error('会话不存在')
  if (session.workspaceId) resolveManagedWorkspace(session.workspaceId)
  const targetId = typeof targetWorkspaceId === 'string' ? targetWorkspaceId.trim() : ''
  if (!targetId) throw new Error('targetWorkspaceId 不能为空')
  const target = resolveManagedWorkspace(targetId)
  if (target.archivedAt) throw new Error('目标项目已归档，不能接收会话')
  assertSessionNotBusy(sourceId, '移动会话')
  return { session: moveSessionToWorkspace(sourceId, target.id), target }
}

/** 归档或恢复会话；归档执行中的会话会破坏该会话的运行态，直接拒绝。 */
export function setManagedSessionArchived(sessionId: unknown, archived: boolean): AgentSessionMeta {
  const sourceId = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!sourceId) throw new Error('sessionId 不能为空')
  const session = getAgentSessionMeta(sourceId)
  if (!session) throw new Error('会话不存在')
  if (session.workspaceId) resolveManagedWorkspace(session.workspaceId)
  if (archived) assertSessionNotBusy(sourceId, '归档正在执行的会话')
  return updateAgentSessionMeta(sourceId, { archived })
}

function assertSteward(ctx: StewardToolsContext): void {
  if (ctx.triggeredBy === 'delegation') {
    throw new Error('委派子会话不能使用管家工具')
  }
  if (!isStewardWorkspaceId(ctx.workspaceId)) {
    throw new Error('该工具只在管家工作区可用')
  }
  if (!isEnabledStewardWorkspace(ctx.workspaceId)) {
    throw new Error('管家已停用，管家工具不再可用')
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
        const archived = archiveManagedProject(String(input.workspaceId ?? ''))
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
        const restored = restoreManagedProject(String(input.workspaceId ?? ''))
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
        const { session: moved, target } = moveManagedSession(input.sessionId, input.targetWorkspaceId)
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
        const updated = setManagedSessionArchived(input.sessionId, input.archived !== false)
        notifyStewardProjectsChanged()
        return jsonToolResult({ session: { id: updated.id, title: updated.title, archived: updated.archived === true } })
      },
    }),

    defineTool({
      name: 'steward_list_channels',
      label: '列出渠道',
      description: '列出已启用的供应渠道及其启用模型目录（不含密钥）。用户明确指定渠道/模型时，先用它把名称解析为 channelId/modelId，并确认模型在目标渠道可用。',
      parameters: Type.Object({}),
      async execute() {
        assertSteward(ctx)
        // 只投影执行所需的公开目录字段；apiKey / baseUrl / 额度凭据绝不进入管家上下文。
        const channels = listChannels()
          .filter((channel) => channel.enabled)
          .map((channel) => ({
            id: channel.id,
            name: channel.name,
            provider: channel.provider,
            models: channel.models
              .filter((model) => model.enabled)
              .map((model) => ({ id: model.id, name: model.name })),
          }))
        return jsonToolResult({ count: channels.length, channels })
      },
    }),

    defineTool({
      name: 'steward_route',
      label: '转发消息',
      description: '把用户消息转发到指定项目里最近活跃的普通会话；没有可用会话时新建。立即返回 relayId，执行是异步的。用于用户不想自己切换项目/会话的场景。调用前必须确认目标项目；只有用户明确指定会话时才传 sessionId。用户明确指定渠道/模型时传 channelId/modelId（先用 steward_list_channels 解析名称并确认模型在目标渠道可用）；都省略时继承管家会话的渠道与模型。',
      parameters: Type.Object({
        message: Type.String({ minLength: 1, description: '要转发的完整消息；保留用户原意，不要自行扩写任务范围。' }),
        workspaceId: Type.String({ minLength: 1, description: '目标项目 ID；先用 steward_list_projects 查询。' }),
        sessionId: Type.Optional(Type.String({ description: '可选：明确指定目标会话；省略时复用该项目最近活跃会话。' })),
        channelId: Type.Optional(Type.String({ minLength: 1, description: '可选：本次执行使用的渠道 ID；先用 steward_list_channels 查询。省略时沿用管家会话渠道。只有用户明确指定渠道时才传。' })),
        modelId: Type.Optional(Type.String({ minLength: 1, description: '可选：本次执行使用的模型 ID，须在目标渠道可用；省略时继承管家会话模型（仅换渠道时沿用当前模型或取目标渠道首个启用模型）。只有用户明确指定模型时才传。' })),
      }),
      async execute(_toolCallId: string, params: unknown) {
        assertSteward(ctx)
        const input = params as Record<string, unknown>
        const requestedChannelId = typeof input.channelId === 'string' && input.channelId.trim() ? input.channelId.trim() : undefined
        const requestedModelId = typeof input.modelId === 'string' && input.modelId.trim() ? input.modelId.trim() : undefined
        const effectiveChannelId = requestedChannelId ?? ctx.channelId
        if (!effectiveChannelId) throw new Error('当前会话缺少渠道 ID，无法转发')

        // 渠道/模型解析：显式指定优先；都未指定时维持继承管家会话的既有行为。
        let channelId = effectiveChannelId
        let modelId = requestedModelId ?? ctx.modelId
        if (requestedChannelId) {
          const channel = getChannelById(requestedChannelId)
          if (!channel || !channel.enabled) throw new Error(`渠道不存在或未启用: ${requestedChannelId}`)
          channelId = channel.id
          if (!requestedModelId) {
            // 只换渠道未指定模型：当前模型在目标渠道可用则沿用，否则取首个启用模型（与 UI 换渠道惯例一致）。
            const enabledModels = channel.models.filter((model) => model.enabled)
            const kept = ctx.modelId ? enabledModels.find((model) => model.id === ctx.modelId) : undefined
            const resolved = kept ?? enabledModels[0]
            if (!resolved) throw new Error(`渠道「${channel.name}」没有可用模型`)
            modelId = resolved.id
          }
        }

        const relay = createStewardRelay({
          workspaceId: String(input.workspaceId ?? ''),
          message: String(input.message ?? ''),
          sessionId: typeof input.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : undefined,
          originSessionId: ctx.sessionId ?? '',
          channelId,
          modelId,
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