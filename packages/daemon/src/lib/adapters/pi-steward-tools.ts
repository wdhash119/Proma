/**
 * 管家工具与管家写操作。
 *
 * 仅在已启用的管家工作区（kind='steward'）注入，工具集合本身即权限边界。
 * 这里同时导出 IPC 复用的写操作与权限断言：渲染进程传来的请求必须走同一套
 * 「管家已启用 + 项目在管辖范围内 + 会话不在执行中」校验，不能各自实现一遍。
 */

import { defineKernelTool } from '@proma/agent-kernel'
import type { KernelToolDefinition, KernelToolResult } from '@proma/agent-kernel'
import type { AgentSessionMeta, AgentWorkspace, StewardRelayDto } from '@proma/shared'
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
  answerStewardRelayQuestion,
  cancelStewardRelay,
  createStewardRelay,
  getActiveStewardRelayForWorkerSession,
  getStewardRelayDto,
  listStewardRelayDtos,
  reportFromStewardWorker,
  steerStewardRelay,
  toStewardRelayDto,
} from '../steward-relay-service'
import { serializePiToolResultPayload } from './pi-tool-result-json'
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

/** 工具结果正文上限；超过时返回明确的截断标记，而不是让完整 payload 灌爆上下文。 */
const MAX_TOOL_RESULT_CHARS = 24_000
/** 列表投影分字段上限，避免长错误/多段字段绕开摘要上限。 */
const MAX_LIST_RELAY_SUMMARY_CHARS = 400
const MAX_LIST_RELAY_ERROR_CHARS = 300
const MAX_LIST_RELAY_NOTE_CHARS = 200
const MAX_LIST_RELAY_TITLE_CHARS = 120
const MAX_LIST_RELAY_SUBTYPE_CHARS = 80

function capListText(value: string | undefined, max: number): string | undefined {
  if (!value || value.length <= max) return value
  return `${value.slice(0, max)}…`
}

/**
 * 列表专用紧凑投影：summary / error / delivery.lastError / note / sessionTitle 分别限长。
 * originalChars 与 truncated 仍保持准确；完整结果通过 steward_get_relay 获取。
 */
function compactRelayForList(dto: StewardRelayDto): StewardRelayDto {
  const summary = capListText(dto.result?.summary, MAX_LIST_RELAY_SUMMARY_CHARS)
  const error = capListText(dto.result?.error, MAX_LIST_RELAY_ERROR_CHARS)
  const resultSubtype = capListText(dto.result?.resultSubtype, MAX_LIST_RELAY_SUBTYPE_CHARS)
  const result = dto.result
    ? {
        ...dto.result,
        summary,
        error,
        resultSubtype,
        truncated: dto.result.truncated
          || summary !== dto.result.summary
          || error !== dto.result.error
          || resultSubtype !== dto.result.resultSubtype,
      }
    : undefined
  const lastError = capListText(dto.delivery.lastError, MAX_LIST_RELAY_ERROR_CHARS)
  const delivery = lastError === dto.delivery.lastError
    ? dto.delivery
    : { ...dto.delivery, lastError }
  const title = capListText(dto.sessionTitle, MAX_LIST_RELAY_TITLE_CHARS) ?? dto.sessionTitle
  const fieldsTruncated = summary !== dto.result?.summary
    || error !== dto.result?.error
    || resultSubtype !== dto.result?.resultSubtype
    || lastError !== dto.delivery.lastError
    || title !== dto.sessionTitle
    || (dto.note?.length ?? 0) > MAX_LIST_RELAY_NOTE_CHARS
  const noteBase = (dto.note ?? '').slice(0, 120)
  return {
    ...dto,
    sessionTitle: title,
    result,
    delivery,
    note: capListText(
      fieldsTruncated
        ? `${noteBase} 列表字段已省略，完整结果请用 steward_get_relay 查看。`.trim()
        : dto.note,
      MAX_LIST_RELAY_NOTE_CHARS,
    ),
  }
}

function jsonToolResult(payload: unknown): KernelToolResult {
  const serialized = serializePiToolResultPayload(payload)
  const text = serialized.text.length > MAX_TOOL_RESULT_CHARS
    ? JSON.stringify({
        truncated: true,
        originalChars: serialized.text.length,
        note: `工具结果超过 ${MAX_TOOL_RESULT_CHARS} 字符，已截断；请缩小查询范围后重试。`,
      })
    : serialized.text
  return {
    content: [{ type: 'text', text }],
    details: text === serialized.text
      ? serialized.details
      : { truncated: true, originalChars: serialized.text.length },
  } as KernelToolResult
}

/** 自动化与委派子会话都不得使用管家工具；注入层与执行层双重 fail-closed。 */
function isPrivilegedStewardBlocked(ctx: StewardToolsContext): boolean {
  return ctx.triggeredBy === 'delegation' || ctx.triggeredBy === 'automation'
}

function hasOriginSessionId(ctx: StewardToolsContext): boolean {
  return typeof ctx.sessionId === 'string' && ctx.sessionId.trim().length > 0
}

function canUseStewardTools(ctx: StewardToolsContext): boolean {
  return hasOriginSessionId(ctx)
    && !isPrivilegedStewardBlocked(ctx)
    && isEnabledStewardWorkspace(ctx.workspaceId)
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

/** 解析管辖范围内的项目；不存在、智能会话停用或超出 scope 都直接拒绝。 */
function resolveManagedWorkspace(workspaceId: string): AgentWorkspace {
  const config = getStewardConfig()
  if (!config.enabled) throw new Error('智能会话已停用，不能操作项目')
  const workspace = getAgentWorkspace(workspaceId)
  if (!workspace) throw new Error('项目不存在')
  if (!isWorkspaceInScope(workspace, config)) throw new Error('项目不在智能会话管辖范围内')
  return workspace
}

/** 执行中的会话不允许改名、移动或归档：写入前统一拦截。 */
function assertSessionNotBusy(sessionId: string, action: string): void {
  if (isAgentSessionBusy(sessionId)) {
    throw new Error(`会话正在执行，不能${action}；请先停止该会话或等待执行完成`)
  }
}

/**
 * 校验 IPC 来源会话：必须是已启用智能会话工作区里的会话。
 *
 * 渲染进程只是不可信的调用方，originSessionId 需要主进程重新核对归属。
 */
export function assertStewardOriginSession(originSessionId: unknown): AgentSessionMeta {
  const sessionId = typeof originSessionId === 'string' ? originSessionId.trim() : ''
  if (!sessionId) throw new Error('缺少来源会话，智能会话操作必须由智能会话发起')
  const config = getStewardConfig()
  if (!config.enabled) throw new Error('智能会话已停用，智能会话操作不可用')
  if (!config.workspaceId || !isStewardWorkspaceId(config.workspaceId)) {
    throw new Error('智能会话工作区不存在，智能会话操作不可用')
  }
  const session = getAgentSessionMeta(sessionId)
  if (!session || session.workspaceId !== config.workspaceId) {
    throw new Error('来源会话不属于已启用的智能会话')
  }
  return session
}

/** 归档管辖范围内的项目；IPC 与工具共用同一套校验。 */
function archiveManagedProject(workspaceId: string): AgentWorkspace {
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
  // 无工作区的散落会话同样不在管辖范围内，不能借“没有 workspaceId”绕过 scope。
  if (!session.workspaceId) throw new Error('会话未归属任何项目，智能会话不能操作')
  resolveManagedWorkspace(session.workspaceId)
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
  if (!session.workspaceId) throw new Error('会话未归属任何项目，智能会话不能操作')
  resolveManagedWorkspace(session.workspaceId)
  if (archived) assertSessionNotBusy(sourceId, '归档正在执行的会话')
  return updateAgentSessionMeta(sourceId, { archived })
}

function assertSteward(ctx: StewardToolsContext): void {
  if (!hasOriginSessionId(ctx)) {
    throw new Error('智能会话工具缺少来源会话，拒绝执行')
  }
  if (ctx.triggeredBy === 'delegation') {
    throw new Error('委派子会话不能使用智能会话工具')
  }
  if (ctx.triggeredBy === 'automation') {
    throw new Error('自动任务不能使用智能会话工具')
  }
  if (!isStewardWorkspaceId(ctx.workspaceId)) {
    throw new Error('该工具只在智能会话工作区可用')
  }
  if (!isEnabledStewardWorkspace(ctx.workspaceId)) {
    throw new Error('智能会话已停用，智能会话工具不再可用')
  }
}

export function buildStewardTools(ctx: StewardToolsContext): KernelToolDefinition[] {
  if (!canUseStewardTools(ctx)) return []

  return [
    defineKernelTool({
      name: 'steward_list_projects',
      label: '列出管辖项目',
      description: '列出智能会话管辖范围内的项目及其会话统计。默认只返回项目与会话元数据，不读取消息正文。需要查看某个项目的会话明细时用 steward_get_project。',
      parameters: Type.Object({
        includeSessions: Type.Optional(Type.Boolean({ description: '是否返回每个项目的会话列表；默认 false。' })),
        sessionLimit: Type.Optional(Type.Number({ minimum: 1, maximum: 100, description: '每个项目最多返回的会话数，默认 20。' })),
        includeArchived: Type.Optional(Type.Boolean({ description: '是否包含已归档项目；默认 false。' })),
      }),
      async execute(params) {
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

    defineKernelTool({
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
      async execute(params) {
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
        if (!detail) throw new Error('项目不存在，或不在智能会话管辖范围内')
        return jsonToolResult(detail)
      },
    }),

    defineKernelTool({
      name: 'steward_archive_project',
      label: '归档项目',
      description: '归档管辖范围内的项目：只从主列表隐藏，保留目录、会话、记忆与技能。归档前必须先向用户确认项目名称与影响。默认项目与智能会话不能归档。',
      parameters: Type.Object({
        workspaceId: Type.String({ minLength: 1, description: '要归档的项目 ID；先用 steward_list_projects 查询。' }),
      }),
      async execute(params) {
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

    defineKernelTool({
      name: 'steward_restore_project',
      label: '恢复项目',
      description: '恢复已归档的项目，使其重新出现在项目列表。',
      parameters: Type.Object({
        workspaceId: Type.String({ minLength: 1 }),
      }),
      async execute(params) {
        assertSteward(ctx)
        const input = params as Record<string, unknown>
        const restored = restoreManagedProject(String(input.workspaceId ?? ''))
        notifyStewardProjectsChanged()
        return jsonToolResult({ project: { id: restored.id, name: restored.name, archivedAt: restored.archivedAt ?? null } })
      },
    }),

    defineKernelTool({
      name: 'steward_move_session',
      label: '移动会话',
      description: '把会话移动到管辖范围内的另一个项目。源项目与目标项目都必须在管辖范围内；目标项目不能是已归档项目。',
      parameters: Type.Object({
        sessionId: Type.String({ minLength: 1 }),
        targetWorkspaceId: Type.String({ minLength: 1 }),
      }),
      async execute(params) {
        assertSteward(ctx)
        const input = params as Record<string, unknown>
        const { session: moved, target } = moveManagedSession(input.sessionId, input.targetWorkspaceId)
        notifyStewardProjectsChanged()
        return jsonToolResult({ session: { id: moved.id, title: moved.title, workspaceId: moved.workspaceId }, target: { id: target.id, name: target.name } })
      },
    }),

    defineKernelTool({
      name: 'steward_archive_session',
      label: '归档会话',
      description: '归档或恢复单个会话。归档会话是用户可逆操作，不会删除消息与工作目录。',
      parameters: Type.Object({
        sessionId: Type.String({ minLength: 1 }),
        archived: Type.Optional(Type.Boolean({ description: 'true=归档（默认）；false=恢复。' })),
      }),
      async execute(params) {
        assertSteward(ctx)
        const input = params as Record<string, unknown>
        const updated = setManagedSessionArchived(input.sessionId, input.archived !== false)
        notifyStewardProjectsChanged()
        return jsonToolResult({ session: { id: updated.id, title: updated.title, archived: updated.archived === true } })
      },
    }),

    defineKernelTool({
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

    defineKernelTool({
      name: 'steward_route',
      label: '转发消息',
      description: '把用户消息转发到目标项目的独立执行会话（Worker）；没有可用会话时新建并绑定 assignmentId。立即返回 relay 摘要，执行是异步的。显式续派同一任务时传 assignmentId；省略且 sessionMode="auto" 时按当前智能会话与目标项目的历史推断；需要在同一项目并行开展无关新任务或避免污染旧上下文时传 sessionMode="new"。普通项目会话不会被复用。用户明确指定渠道/模型时传 channelId/modelId（先用 steward_list_channels 解析名称并确认模型在目标渠道可用）；都省略时继承当前智能会话的渠道与模型。',
      parameters: Type.Object({
        message: Type.String({ minLength: 1, description: '要转发的完整消息；保留用户原意，不要自行扩写任务范围。超过执行上限会明确报错，不会静默截断。' }),
        workspaceId: Type.String({ minLength: 1, description: '目标项目 ID；先用 steward_list_projects 或动态上下文查询。' }),
        assignmentId: Type.Optional(Type.String({ description: '可选：续派已有的转发执行会话；来自此前 steward_route/steward_get_relay 返回的 assignmentId。与 sessionMode="new" 互斥。' })),
        sessionMode: Type.Optional(Type.Union([
          Type.Literal('auto'),
          Type.Literal('new'),
        ], { description: '可选：auto=默认按历史推断续派；new=在目标项目新建独立并行 Worker 会话（避免与已有任务串上下文，支持同项目并发）。' })),
        channelId: Type.Optional(Type.String({ minLength: 1, description: '可选：本次执行使用的渠道 ID；先用 steward_list_channels 查询。省略时沿用当前智能会话渠道。只有用户明确指定渠道时才传。' })),
        modelId: Type.Optional(Type.String({ minLength: 1, description: '可选：本次执行使用的模型 ID，必须在最终渠道的启用模型中；省略时继承当前智能会话模型，若不可用则取目标渠道首个启用模型。只有用户明确指定模型时才传。' })),
      }),
      async execute(params, context) {
        const toolCallId = context.toolCallId
        assertSteward(ctx)
        const input = params as Record<string, unknown>
        if (typeof input.sessionId === 'string' && input.sessionId.trim()) {
          throw new Error('steward_route 不再接受 sessionId；续派请使用 assignmentId')
        }
        const requestedChannelId = typeof input.channelId === 'string' && input.channelId.trim() ? input.channelId.trim() : undefined
        const requestedModelId = typeof input.modelId === 'string' && input.modelId.trim() ? input.modelId.trim() : undefined
        const assignmentId = typeof input.assignmentId === 'string' && input.assignmentId.trim() ? input.assignmentId.trim() : undefined
        const sessionMode = input.sessionMode === 'new' ? 'new' : 'auto'

        const effectiveChannelId = requestedChannelId ?? ctx.channelId
        if (!effectiveChannelId) throw new Error('当前会话缺少渠道 ID，无法转发')
        // 显式渠道必须存在且启用；继承渠道也要可解析，不能只校验显式分支。
        const channel = getChannelById(effectiveChannelId)
        if (!channel || !channel.enabled) {
          throw new Error(requestedChannelId
            ? `渠道不存在或未启用: ${requestedChannelId}`
            : `当前会话渠道不存在或未启用: ${effectiveChannelId}`)
        }

        const enabledModels = channel.models.filter((model) => model.enabled)
        let modelId: string | undefined
        if (requestedModelId) {
          // 显式模型必须属于最终生效渠道。
          if (!enabledModels.some((model) => model.id === requestedModelId)) {
            throw new Error(`模型「${requestedModelId}」不在渠道「${channel.name}」的启用模型中`)
          }
          modelId = requestedModelId
        } else {
          // 省略模型：继承当前模型；目标渠道不可用时取首个启用模型；都没有则报错。
          const inherited = ctx.modelId && enabledModels.find((model) => model.id === ctx.modelId)
          const resolved = inherited ?? enabledModels[0]
          if (!resolved) throw new Error(`渠道「${channel.name}」没有可用模型`)
          modelId = resolved.id
        }

        const relay = createStewardRelay({
          workspaceId: String(input.workspaceId ?? ''),
          message: String(input.message ?? ''),
          assignmentId,
          sessionMode,
          originSessionId: ctx.sessionId ?? '',
          channelId: channel.id,
          modelId,
          toolCallId: toolCallId || undefined,
        })
        const dto = toStewardRelayDto(relay)
        return jsonToolResult({
          relay: dto,
          note: dto.status === 'running'
            ? `已转发到「${dto.sessionTitle}」（assignmentId=${dto.assignmentId}），执行完成后结果会记录在中继里；不要声称任务已经完成。`
            : `相同工具调用已存在 relay（assignmentId=${dto.assignmentId}），未重复启动。`,
        })
      },
    }),

    defineKernelTool({
      name: 'steward_cancel_relay',
      label: '取消转发',
      description: '中止一条正在运行的转发任务并释放目标会话与并发名额。适用于用户要求停止、任务方向跑偏或 Worker 长时间停滞（stalled）时。',
      parameters: Type.Object({
        relayId: Type.String({ minLength: 1, description: '要取消的转发 ID；可从 steward_list_relays 或动态上下文获取。' }),
        reason: Type.Optional(Type.String({ description: '可选：取消原因，写入记录便于追踪。' })),
      }),
      async execute(params) {
        assertSteward(ctx)
        const input = params as Record<string, unknown>
        const { relay, alreadySettled } = cancelStewardRelay(
          String(input.relayId ?? ''),
          ctx.sessionId ?? '',
          typeof input.reason === 'string' ? input.reason : undefined,
        )
        const dto = toStewardRelayDto(relay)
        return jsonToolResult({
          relay: dto,
          alreadySettled,
          note: alreadySettled
            ? `该转发已处于终态（${dto.status}），无需再次取消。`
            : `已停止「${dto.sessionTitle}」并标记为已取消。`,
        })
      },
    }),

    defineKernelTool({
      name: 'steward_steer_relay',
      label: '实时纠偏派出会话',
      description: '向正在运行的派出项目会话实时注入指令（默认立即中断当前步骤并转向），也可用于回复其提问。目标已空闲时不会重启会话，请改用 steward_route(assignmentId) 续派。',
      parameters: Type.Object({
        relayId: Type.Optional(Type.String({ minLength: 1, description: '可选：目标转发 ID；来自 steward_route / steward_list_relays / 动态上下文。' })),
        assignmentId: Type.Optional(Type.String({ minLength: 1, description: '可选：目标任务的 assignmentId；与 relayId 至少提供一个。' })),
        message: Type.String({ minLength: 1, description: '要注入的指令或回复内容。' }),
        interrupt: Type.Optional(Type.Boolean({ description: '是否立即中断当前步骤并转向；默认 true。传 false 则在当前步骤完成后平滑生效。' })),
      }),
      async execute(params) {
        assertSteward(ctx)
        const input = params as Record<string, unknown>
        const relay = await steerStewardRelay({
          relayId: typeof input.relayId === 'string' ? input.relayId : undefined,
          assignmentId: typeof input.assignmentId === 'string' ? input.assignmentId : undefined,
          originSessionId: ctx.sessionId ?? '',
          message: String(input.message ?? ''),
          interrupt: typeof input.interrupt === 'boolean' ? input.interrupt : undefined,
        })
        return jsonToolResult({
          relay,
          note: '指令已注入运行中的派出会话；无需复述其后续正文，等待其回报或完成后按需汇总。',
        })
      },
    }),

    defineKernelTool({
      name: 'steward_answer_relay',
      label: '代答派出会话提问',
      description: '代为回答运行中派出项目会话冒泡上来的 AskUserQuestion 阻塞请求；blockedEventId 可从动态上下文或 steward_get_relay 获取。',
      parameters: Type.Object({
        blockedEventId: Type.String({ minLength: 1, description: '阻塞提问 ID（blockedEventId）。' }),
        answers: Type.Record(Type.String(), Type.String(), { description: '问题或选项标签到答案文本的映射，结构与 AskUserQuestion answers 一致。' }),
      }),
      async execute(params) {
        assertSteward(ctx)
        const input = params as Record<string, unknown>
        const rawAnswers = input.answers
        const answers: Record<string, string> = {}
        if (rawAnswers && typeof rawAnswers === 'object' && !Array.isArray(rawAnswers)) {
          for (const [key, value] of Object.entries(rawAnswers as Record<string, unknown>)) {
            if (typeof value === 'string') answers[key] = value
          }
        }
        const result = answerStewardRelayQuestion(
          String(input.blockedEventId ?? ''),
          ctx.sessionId ?? '',
          answers,
        )
        return jsonToolResult({
          ...result,
          note: '已回答阻塞提问，派出会话会继续执行；如有后续回报会以异步事件通知。',
        })
      },
    }),

    defineKernelTool({
      name: 'steward_list_relays',
      label: '列出转发',
      description: '查询最近的转发记录与紧凑结果摘要（单条摘要可能被截断）。用户问“刚才那个任务怎么样了”时使用；需要完整结果时再用 steward_get_relay。',
      parameters: Type.Object({
        status: Type.Optional(Type.Union([
          Type.Literal('running'),
          Type.Literal('completed'),
          Type.Literal('failed'),
          Type.Literal('cancelled'),
        ])),
        workspaceId: Type.Optional(Type.String({ minLength: 1 })),
        limit: Type.Optional(Type.Number({ minimum: 1, maximum: 50, description: '返回条数，默认 20。' })),
      }),
      async execute(params) {
        assertSteward(ctx)
        const input = (params ?? {}) as Record<string, unknown>
        const matched = listStewardRelayDtos({
          status: typeof input.status === 'string' ? input.status as never : undefined,
          workspaceId: typeof input.workspaceId === 'string' ? input.workspaceId : undefined,
          originSessionId: ctx.sessionId,
          limit: typeof input.limit === 'number' ? input.limit : 20,
        })
        // 分字段限长后仍按实际序列化预算动态少取，保证任何合法 limit 都不会变成
        // generic truncation；matchedCount/truncated 明确告知被省略了多少。
        const budget = MAX_TOOL_RESULT_CHARS - 512
        const relays: StewardRelayDto[] = []
        const buildPayload = (items: StewardRelayDto[]) => {
          const truncated = items.length < matched.length
          return {
            count: items.length,
            matchedCount: matched.length,
            truncated,
            relays: items,
            ...(truncated
              ? { note: `结果较多，仅返回前 ${items.length}/${matched.length} 条；可缩小筛选或查看转发记录界面。` }
              : {}),
          }
        }
        let firstItemOverBudget = false
        for (const relay of matched) {
          const compact = compactRelayForList(relay)
          const candidate = [...relays, compact]
          // 与 jsonToolResult 使用同一序列化器：它会补齐 undefined 字段，长度必须一致。
          if (serializePiToolResultPayload(buildPayload(candidate)).text.length > budget) {
            if (relays.length === 0) firstItemOverBudget = true
            break
          }
          relays.push(compact)
        }
        const payload = buildPayload(relays)
        if (firstItemOverBudget) {
          payload.note = '单条记录投影后仍超过工具结果上限，未返回列表；请缩小筛选或使用 steward_get_relay 按 ID 查看。'
        }
        return jsonToolResult(payload)
      },
    }),

    defineKernelTool({
      name: 'steward_get_relay',
      label: '读取转发',
      description: '读取单条转发记录的状态与结果摘要；完整对话仍应回到目标会话查看。',
      parameters: Type.Object({
        relayId: Type.String({ minLength: 1 }),
      }),
      async execute(params) {
        assertSteward(ctx)
        const input = params as Record<string, unknown>
        const relay = getStewardRelayDto(String(input.relayId ?? ''), ctx.sessionId)
        if (!relay) throw new Error('转发记录不存在')
        return jsonToolResult(relay)
      },
    }),

    defineKernelTool({
      name: 'steward_status',
      label: '读取智能会话状态',
      description: '读取智能会话当前配置：是否启用、管辖范围、验收策略与远程边界。用于确认自己能看什么、不能看什么。',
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
            ? '当前为 selected 但没有配置任何项目，智能会话看不到任何项目内容。'
            : undefined,
        })
      },
    }),
  ]
}

/**
 * 派出项目会话主动回报工具。
 *
 * 仅当当前会话处于运行中的 Steward relay 时注入；且只暴露 steward_report 一个工具，
 * 绝不暴露任何跨项目管理（steward_*）工具。
 */
export function buildStewardWorkerReportTools(ctx: { sessionId?: string }): KernelToolDefinition[] {
  const sessionId = ctx.sessionId?.trim()
  if (!sessionId) return []
  if (!getActiveStewardRelayForWorkerSession(sessionId)) return []
  return [
    defineKernelTool({
      name: 'steward_report',
      label: '向智能会话回报',
      description: '向来源智能会话回报进展、重要发现或提出需要确认的问题。最终回复会自动展示在智能会话群聊中；finding 与 question 会立即提醒智能会话。',
      parameters: Type.Object({
        kind: Type.Union([
          Type.Literal('progress'),
          Type.Literal('finding'),
          Type.Literal('question'),
        ], { description: '回报类型：progress=进展 / finding=重要发现 / question=需要确认的提问。' }),
        message: Type.String({ minLength: 1, description: '要回报的简洁内容。' }),
      }),
      async execute(params) {
        const input = params as Record<string, unknown>
        const kindRaw = input.kind
        if (kindRaw !== 'progress' && kindRaw !== 'finding' && kindRaw !== 'question') {
          throw new Error('kind 必须是 progress / finding / question')
        }
        const result = reportFromStewardWorker(sessionId, kindRaw, String(input.message ?? ''))
        return jsonToolResult({
          ...result,
          note: kindRaw === 'question'
            ? '提问已上报给智能会话；请等待回复或继续可独立推进的工作。'
            : '已向智能会话回报。',
        })
      },
    }),
  ]
}