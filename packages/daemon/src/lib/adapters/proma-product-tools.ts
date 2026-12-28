/**
 * Proma 产品工具与记忆工具（@proma/agent-kernel 原生定义）。
 *
 * 从旧 Pi adapter 中抽离：AskUserQuestion、Memory*、Present、Transcript*、
 * SubmitDreamProposal / SubmitProjectMapProposal、MemoryPropose / ConsumeMemoryCandidates
 * 与 CompactContext。权限由 Kernel ToolRuntime.canUseTool 统一处理。
 */
import { Type } from 'typebox'
import { defineKernelTool } from '@proma/agent-kernel'
import type { KernelToolDefinition, KernelToolResult } from '@proma/agent-kernel'
import {
  listMemoryHistory,
  listMemoryTargets,
  readMemoryDocument,
  updateMemory,
  type MemoryEntryOperation,
} from '../memory-service'
import { auditMemory } from '../memory-audit'
import { searchMemoryHybridAsync } from '../memory-local-embedding'
import { markMemoryCandidatesStatus, proposeMemoryCandidate } from '../memory-candidate-service'
import { getAgentSessionMeta } from '../agent-session-manager'
import {
  readWorkspaceTranscriptWindow,
  searchWorkspaceTranscripts,
} from '../transcript-search-service'
import {
  submitDreamProposal,
  type SubmitDreamProposalItemInput,
} from '../memory-dream-service'
import {
  submitProjectMapProposalFromTool,
  type SubmitProjectMapProposalMemoryItemInput,
} from '../project-map-proposal-service'
import { presentArtifacts } from '../session-artifact-service'
import { normalizePiToolResultDetails } from './pi-tool-result-json'

function createJsonToolResult(payload: unknown): KernelToolResult {
  const details = normalizePiToolResultDetails(payload)
  return {
    content: [{ type: 'text', text: JSON.stringify(details) }],
    details: details as unknown as KernelToolResult['details'],
  }
}

function createTerminatingJsonToolResult(payload: unknown): KernelToolResult {
  return { ...createJsonToolResult(payload), terminate: true }
}

export function buildCurrentSessionCompactionTool(options: { onRequest?: () => void } = {}): KernelToolDefinition {
  return defineKernelTool({
    name: 'CompactContext',
    label: '压缩当前会话上下文',
    description: 'Compact only the current Pi Agent session after this turn finishes. Before calling, persist a durable handoff or checkpoint to the session workbench or project files as appropriate. Proma will compact the current session, then automatically continue the original task from the compacted context.',
    promptSnippet: 'CompactContext: after persisting a durable handoff/checkpoint, compact the current session context. Proma will automatically continue the original task after compaction.',
    parameters: Type.Object({}),
    execute() {
      options.onRequest?.()
      return createTerminatingJsonToolResult({
        status: 'scheduled',
        message: '将在当前 Agent 回合安全结束后压缩当前会话上下文，并自动从已持久化的交接状态继续原始任务。',
      })
    },
  })
}

export function buildPromaProductToolDefinitions(
  workspaceSlug: string | undefined,
  sessionId: string,
  options?: { isDelegation?: boolean },
): KernelToolDefinition[] {
  const isDelegation = options?.isDelegation === true
  const definitions = [
    defineKernelTool({
      name: 'AskUserQuestion',
      label: '询问用户',
      description: '当需要用户选择、补充信息或确认偏好时调用，Proma 会展示可交互问答横幅。',
      promptSnippet: '向用户提出结构化问题并等待回答。',
      parameters: Type.Object({
        questions: Type.Array(Type.Object({
          question: Type.String({ description: '要询问用户的问题。' }),
          header: Type.Optional(Type.String({ description: '简短标题。' })),
          multiSelect: Type.Optional(Type.Boolean({ description: '是否允许多选。' })),
          options: Type.Optional(Type.Array(Type.Object({
            label: Type.String({ description: '选项标签。' }),
            description: Type.Optional(Type.String({ description: '选项说明。' })),
            preview: Type.Optional(Type.String({ description: '可选预览内容。' })),
          }))),
        })),
        answers: Type.Optional(Type.Record(Type.String(), Type.String())),
      }),
      async execute(params) {
        const input = params as Record<string, unknown>
        return createJsonToolResult({ answers: input.answers ?? {} })
      },
    }),
    defineKernelTool({
      name: 'MemorySearch',
      label: '检索记忆',
      description: '跨全局画像与项目记忆检索，返回来源、行号、命中片段与得分：保留原有逐行词法匹配（中文 2-gram、英文/版本号/路径按完整 token 与子段匹配，按命中权重与查询覆盖率排序），并在派生索引可用时融合 Markdown 小节 FTS5 检索、局部图扩散重排与 1-hop 双向链接提示；默认不做同义词与语义联想，仅当本工作区显式开启本地/局域网 Embedding 语义路时追加向量相似召回；全部项目范围的检索仍仅走词法。若结果中出现 matchRole="bridge" 且附带 bridgedTargets，表示该小节是通过跨主题二跳桥接物化的关键上下文，请结合两端主题原文核对而非忽略。用于写入前确认已有事实，避免重复记账；结果只是检索候选，冲突事实必须读取原文核对，不能只按分数裁决。',
      promptSnippet: '跨全局画像与项目记忆检索已有事实（词法逐行 + 小节 FTS5 + 局部图扩散与二跳桥接；默认无语义联想，仅工作区可选开启本地 Embedding 语义路）。',
      parameters: Type.Object({
        query: Type.String({ description: '检索文本；中文按 2-gram 分词，英文短语、版本号与路径按完整 token 及子段匹配，重复词不会加权。' }),
        limit: Type.Optional(Type.Number({ description: '最多返回条数，默认 20。' })),
      }),
      async execute(params) {
        const input = params as Record<string, unknown>
        const query = typeof input.query === 'string' ? input.query : ''
        const limit = typeof input.limit === 'number' ? input.limit : undefined
        const hits = await searchMemoryHybridAsync(query, workspaceSlug, limit)
        const bridges = hits
          .filter((hit) => hit.matchRole === 'bridge')
          .map((hit) => ({
            target: hit.target,
            line: hit.line,
            bridgedTargets: hit.bridgedTargets ?? [],
          }))
        return createJsonToolResult(bridges.length > 0 ? { hits, bridges } : { hits })
      },
    }),
    defineKernelTool({
      name: 'MemoryInspect',
      label: '读取记忆',
      description: '读取全局画像或某个项目记忆文件的正文与 revision。写入前必须先读取，写入时把 revision 原样带回。',
      promptSnippet: '读取记忆目标正文与 revision。',
      parameters: Type.Object({
        target: Type.Optional(Type.String({ description: 'global-profile、MEMORY.md 或 memory/ 下的主题文件名；省略时列出全部目标。' })),
      }),
      async execute(params) {
        const input = params as Record<string, unknown>
        const target = typeof input.target === 'string' ? input.target.trim() : ''
        if (!target) return createJsonToolResult({ targets: listMemoryTargets(workspaceSlug) })
        return createJsonToolResult(readMemoryDocument(target, workspaceSlug))
      },
    }),
    ...(isDelegation ? [] : [defineKernelTool({
      name: 'MemoryUpdate',
      label: '更新记忆',
      description: '带 revision 校验写入记忆。优先用 operations 增删改单条 "- " 事实或按二级/三级标题块级增改小节（upsert-section / remove-section），只有整篇重排时才传 content，content 与 operations 只能二选一。单条最长 1000 UTF-16 码元；重复 add 幂等跳过，其他写入不得制造完全重复条目。项目 user-profile.md 与 user_profile.md 仅供迁移读取，不能写入。update 省略 source/occurredAt 时保留原值；正文与元数据均无变化时幂等，不刷新记录时间。',
      promptSnippet: '带版本校验地单条增删改记忆或块级更新小节。',
      parameters: Type.Object({
        target: Type.String({ description: 'global-profile、MEMORY.md 或 memory/ 下的主题文件名。' }),
        revision: Type.String({ description: '最近一次 MemoryInspect 返回的 revision。' }),
        summary: Type.String({ description: '一句话说明这次改写做了什么，写入历史快照。' }),
        content: Type.Optional(Type.String({ description: '整篇新正文；仅在不适合单条操作时使用。其中的 "- " 条目同样受 1000 码元上限与完全重复校验。' })),
        operations: Type.Optional(Type.Array(Type.Object({
          op: Type.Union([
            Type.Literal('add'),
            Type.Literal('update'),
            Type.Literal('remove'),
            Type.Literal('upsert-section'),
            Type.Literal('remove-section'),
          ]),
          entry: Type.Optional(Type.String({ description: 'add / update 的新条目，必须以 "- " 开头、为单行且不超过 1000 UTF-16 码元。' })),
          match: Type.Optional(Type.String({ description: 'update / remove 的匹配文本，按整行匹配且必须唯一。' })),
          after: Type.Optional(Type.String({ description: 'add 时插入到该条目之后。' })),
          heading: Type.Optional(Type.String({ description: 'upsert-section / remove-section 的二级或三级标题（如 "### 经验：..."）。' })),
          body: Type.Optional(Type.String({ description: 'upsert-section 的多行小节正文。' })),
          source: Type.Optional(Type.String({ description: '可选溯源说明（session id、文件路径等），单行且不含〔〕｜。它只是调用方注记，不代表服务已验证内容；与 entry 自带后缀冲突时会被拒绝。' })),
          occurredAt: Type.Optional(Type.String({ description: '可选发生时间：YYYY-MM-DD，或带时区的 ISO 8601（会被规范成 UTC）。日期必须真实存在；不带时区的时间会被拒绝。记录时间由服务在实际写入时自动生成，entry 里的旧记录时间不会被直接采用。' })),
        }))),
      }),
      async execute(params) {
        const input = params as Record<string, unknown>
        const operations = Array.isArray(input.operations)
          ? input.operations as MemoryEntryOperation[]
          : undefined
        return createJsonToolResult(updateMemory({
          target: String(input.target ?? ''),
          revision: String(input.revision ?? ''),
          summary: String(input.summary ?? ''),
          ...(typeof input.content === 'string' ? { content: input.content } : {}),
          ...(operations ? { operations } : {}),
        }, workspaceSlug))
      },
    })]),
    defineKernelTool({
      name: 'MemoryHistory',
      label: '记忆历史',
      description: '列出某个记忆目标的历史版本，最新在前；用于说明改动影响或找回被覆盖的内容。',
      promptSnippet: '列出记忆历史版本。',
      parameters: Type.Object({
        target: Type.String({ description: '记忆目标名。' }),
        limit: Type.Optional(Type.Number({ description: '最多返回条数，默认 10。' })),
      }),
      async execute(params) {
        const input = params as Record<string, unknown>
        const limit = typeof input.limit === 'number' ? input.limit : 10
        return createJsonToolResult({ revisions: listMemoryHistory(String(input.target ?? ''), workspaceSlug, limit) })
      },
    }),
    defineKernelTool({
      name: 'MemoryAudit',
      label: '记忆审计',
      description: '只读启发式审计当前工作区记忆，按 exact-duplicate、near-duplicate、possible-conflict、unindexed-theme、dangling-route、broken-wikilink、orphan-theme 七类列出候选（含重复小节标题）。候选基于字面相似度与索引/链接结构，不是语义结论，也不判断哪条正确、哪条更新，不自动合并或删除：每条命中都必须读取原文人工确认，删除、合并或改写仍要按正常记忆流程逐步确认。审计过程不修改任何文件、不产生历史快照。',
      promptSnippet: '只读审计记忆重复、路由与主题互链候选。',
      parameters: Type.Object({
        limit: Type.Optional(Type.Number({ description: '每类发现最多返回条数，默认 20，范围 1–50。' })),
      }),
      async execute(params) {
        const input = params as Record<string, unknown>
        const limit = typeof input.limit === 'number' ? input.limit : undefined
        return createJsonToolResult({ report: auditMemory(workspaceSlug, limit) })
      },
    }),
    defineKernelTool({
      name: 'Present',
      label: '交付文件',
      description: '把真正交付给用户的成品文件登记到会话顶部。只登记最终交付物（文档、表格、幻灯片、报告、图片、打包产物），不要登记源码、配置或临时脚本。',
      promptSnippet: '登记最终交付物，供用户在会话顶部直接打开。',
      parameters: Type.Object({
        files: Type.Array(Type.Object({
          path: Type.String({ description: '交付物的绝对路径。' }),
          description: Type.Optional(Type.String({ description: '一句话说明这个文件是什么。' })),
        })),
      }),
      async execute(params) {
        const input = params as Record<string, unknown>
        const files = Array.isArray(input.files)
          ? input.files
              .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
              .map((item) => ({
                path: String(item.path ?? ''),
                ...(typeof item.description === 'string' ? { description: item.description } : {}),
              }))
          : []
        if (!workspaceSlug) {
          throw new Error('当前会话没有工作区，无法登记交付物')
        }
        const artifacts = presentArtifacts(workspaceSlug, sessionId, files)
        return createJsonToolResult({ artifacts })
      },
    }),
  ]
  return definitions as KernelToolDefinition[]
}

/**
 * Memory v2 P1-a 扩展工具：
 * - TranscriptSearch / TranscriptRead：仅在工作区显式开启 transcriptSearchEnabled 或 Dreaming 模式下注入；
 * - SubmitDreamProposal：仅在 memoryDreamMode 下注入，用于产出结构化待审整理提案。
 */
export function buildMemoryV2ToolDefinitions(
  workspaceSlug: string | undefined,
  sessionId: string,
  options: {
    transcriptSearchEnabled: boolean
    memoryDreamMode: boolean
    projectMapProposalMode: boolean
    isDelegation: boolean
  },
): KernelToolDefinition[] {
  if (!workspaceSlug) return []
  const definitions: KernelToolDefinition[] = []

  if (options.projectMapProposalMode) {
    definitions.push(
      defineKernelTool({
        name: 'SubmitProjectMapProposal',
        label: '提交项目地图提案',
        description: '将项目根 AGENTS.md 的只读起草、瘦身下沉、复查或迁移提案提交至待审队列。严禁在 afterContent 中写入本机绝对路径或 <!-- proma:... --> 注释块。',
        promptSnippet: '提交待审项目根 AGENTS.md Diff 提案（含可选瘦身下沉记忆项）。',
        parameters: Type.Object({
          afterContent: Type.String({ description: '拟写入项目根 AGENTS.md 的完整 Markdown 正文（不含本机绝对路径与 <!-- proma:... --> 注释块）。' }),
          summary: Type.String({ description: '简洁中文说明：核验依据、变更内容或冲突取舍。' }),
          memoryItems: Type.Optional(Type.Array(Type.Object({
            kind: Type.Union([
              Type.Literal('correct'),
              Type.Literal('add'),
              Type.Literal('merge'),
              Type.Literal('archive'),
              Type.Literal('index_sync'),
            ]),
            target: Type.String({ description: '目标记忆文件名（如 MEMORY.md 或主题文件名）。' }),
            baseRevision: Type.String({ description: 'MemoryInspect 返回的 64 位 sha256；新建主题填 e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855。' }),
            rationale: Type.String({ description: '下沉到项目记忆的原因说明。' }),
            operations: Type.Optional(Type.Array(Type.Object({
              op: Type.Union([
                Type.Literal('add'),
                Type.Literal('update'),
                Type.Literal('remove'),
                Type.Literal('upsert-section'),
                Type.Literal('remove-section'),
              ]),
              entry: Type.Optional(Type.String()),
              match: Type.Optional(Type.String()),
              after: Type.Optional(Type.String()),
              heading: Type.Optional(Type.String()),
              body: Type.Optional(Type.String()),
              source: Type.Optional(Type.String()),
              occurredAt: Type.Optional(Type.String()),
            }))),
            content: Type.Optional(Type.String()),
          }))),
        }),
        async execute(params) {
          const input = params as Record<string, unknown>
          const proposal = submitProjectMapProposalFromTool(sessionId, {
            afterContent: String(input.afterContent ?? ''),
            summary: String(input.summary ?? ''),
            ...(Array.isArray(input.memoryItems)
              ? { memoryItems: input.memoryItems as SubmitProjectMapProposalMemoryItemInput[] }
              : {}),
          })
          return createJsonToolResult({
            proposalId: proposal.id,
            memoryItemCount: proposal.memoryItems?.length ?? 0,
          })
        },
      }),
    )
    return definitions as KernelToolDefinition[]
  }

  if (options.transcriptSearchEnabled || options.memoryDreamMode) {
    definitions.push(
      defineKernelTool({
        name: 'TranscriptSearch',
        label: '检索历史会话',
        description: '在当前工作区的历史主会话中按关键词只读检索正文片段，返回带稳定 messageId 的命中列表（自动排除 Dreaming 内部会话与委派子会话，并剥离 base64 图片与超长输出）。',
        promptSnippet: '只读检索当前工作区历史会话片段，返回稳定 messageId。',
        parameters: Type.Object({
          query: Type.String({ description: '检索关键词或短语。' }),
          limit: Type.Optional(Type.Number({ description: '最多返回条数，默认 10，上限 30。' })),
          since: Type.Optional(Type.String({ description: '可选起始时间（ISO 8601 或时间戳）。' })),
          until: Type.Optional(Type.String({ description: '可选结束时间（ISO 8601 或时间戳）。' })),
        }),
        async execute(params) {
          const input = params as Record<string, unknown>
          const hits = await searchWorkspaceTranscripts({
            workspaceSlug,
            query: String(input.query ?? ''),
            limit: typeof input.limit === 'number' ? input.limit : undefined,
            since: typeof input.since === 'string' ? input.since : undefined,
            until: typeof input.until === 'string' ? input.until : undefined,
            excludeSessionId: sessionId,
          })
          return createJsonToolResult({ hits })
        },
      }),
      defineKernelTool({
        name: 'TranscriptRead',
        label: '读取会话上下文',
        description: '按稳定 messageId 只读获取当前工作区指定历史会话的局部上下文窗口（仅限当前工作区主会话，拒绝跨工作区或 Dreaming 内部会话）。',
        promptSnippet: '按稳定 messageId 读取历史会话前后上下文窗口。',
        parameters: Type.Object({
          sessionId: Type.String({ description: 'TranscriptSearch 返回的目标会话 ID。' }),
          aroundMessageId: Type.String({ description: 'TranscriptSearch 返回的稳定 messageId。' }),
          radius: Type.Optional(Type.Number({ description: '前后各取几条消息，默认 3，上限 8。' })),
        }),
        async execute(params) {
          const input = params as Record<string, unknown>
          const result = readWorkspaceTranscriptWindow({
            workspaceSlug,
            sessionId: String(input.sessionId ?? ''),
            aroundMessageId: String(input.aroundMessageId ?? ''),
            radius: typeof input.radius === 'number' ? input.radius : undefined,
          })
          return createJsonToolResult(result)
        },
      }),
    )
  }

  if (options.memoryDreamMode) {
    definitions.push(
      defineKernelTool({
        name: 'SubmitDreamProposal',
        label: '提交记忆整理提案',
        description: '将离线记忆整理（Dreaming）的结构化待审提案写入 .dreams/ 供用户审阅批准。每条提案项必须附带从 MemoryInspect 读取的 64 位 baseRevision、rationale 与稳定 messageId 证据。',
        promptSnippet: '提交结构化待审记忆整理提案。',
        parameters: Type.Object({
          summary: Type.String({ description: '本次记忆整理的整体摘要。' }),
          sourceSessionIds: Type.Optional(Type.Array(Type.String({ description: '参考的历史会话 ID 列表。' }))),
          items: Type.Array(Type.Object({
            kind: Type.Union([
              Type.Literal('correct'),
              Type.Literal('add'),
              Type.Literal('merge'),
              Type.Literal('archive'),
              Type.Literal('index_sync'),
            ]),
            target: Type.String({ description: '目标记忆名（如 MEMORY.md 或主题文件名）。' }),
            baseRevision: Type.String({ description: 'MemoryInspect 返回的 64 位 revision。' }),
            rationale: Type.String({ description: '修改理由。' }),
            confidence: Type.Optional(Type.Union([Type.Literal('high'), Type.Literal('medium')])),
            evidence: Type.Optional(Type.Array(Type.Object({
              sessionId: Type.String(),
              messageId: Type.String(),
              quote: Type.String(),
            }))),
            operations: Type.Optional(Type.Array(Type.Object({
              op: Type.Union([
                Type.Literal('add'),
                Type.Literal('update'),
                Type.Literal('remove'),
                Type.Literal('upsert-section'),
                Type.Literal('remove-section'),
              ]),
              entry: Type.Optional(Type.String()),
              match: Type.Optional(Type.String()),
              after: Type.Optional(Type.String()),
              heading: Type.Optional(Type.String()),
              body: Type.Optional(Type.String()),
              source: Type.Optional(Type.String()),
              occurredAt: Type.Optional(Type.String()),
            }))),
            content: Type.Optional(Type.String()),
            indexRevision: Type.Optional(Type.String()),
            indexContent: Type.Optional(Type.String()),
          })),
        }),
        async execute(params) {
          const input = params as Record<string, unknown>
          const proposal = submitDreamProposal(workspaceSlug, {
            summary: String(input.summary ?? ''),
            sourceSessionIds: Array.isArray(input.sourceSessionIds)
              ? input.sourceSessionIds.filter((id): id is string => typeof id === 'string')
              : [],
            items: (Array.isArray(input.items) ? input.items : []) as SubmitDreamProposalItemInput[],
            sessionId,
          })
          return createJsonToolResult({ proposalId: proposal.id, itemCount: proposal.items.length })
        },
      }),
    )
  }

  // P2 单写者协议：委派子会话通过 MemoryPropose 提交持久化候选记忆；主会话通过 ConsumeMemoryCandidates 标记已消费
  if (options.isDelegation && !options.memoryDreamMode) {
    definitions.push(
      defineKernelTool({
        name: 'MemoryPropose',
        label: '提交候选记忆',
        description: '委派子会话专用的持久化候选记忆提交工具（遵循单写者协议，不直接改写工作区记忆文件）。把高价值经验、决策或避坑点写入 memory/.candidates/<parentSessionId>.jsonl，供主控去重核实后统一落盘。',
        promptSnippet: '向主控提交持久化候选记忆（不直接改写记忆文件）。',
        parameters: Type.Object({
          target: Type.Optional(Type.String({ description: '建议写入的目标记忆文件（如 lessons.md、collaboration.md）。' })),
          rule: Type.String({ description: '提炼后的可执行规则或关键事实（<= 800 字符）。' }),
          evidence: Type.String({ description: '支撑该规则的来源证据（文件路径、命令结果或对话依据，<= 800 字符）。' }),
          pitfall: Type.Optional(Type.String({ description: '可选避坑说明或触发边界（<= 600 字符）。' })),
        }),
        async execute(params) {
          const input = params as Record<string, unknown>
          const meta = getAgentSessionMeta(sessionId)
          const parentSessionId = meta?.parentSessionId?.trim() || sessionId
          const record = proposeMemoryCandidate({
            workspaceSlug,
            parentSessionId,
            childSessionId: sessionId,
            ...(meta?.sourceDelegationId ? { delegationId: meta.sourceDelegationId } : {}),
            ...(typeof input.target === 'string' && input.target.trim() ? { target: input.target.trim() } : {}),
            rule: String(input.rule ?? ''),
            evidence: String(input.evidence ?? ''),
            ...(typeof input.pitfall === 'string' && input.pitfall.trim() ? { pitfall: input.pitfall.trim() } : {}),
          })
          return createJsonToolResult({
            candidateId: record.candidateId,
            parentSessionId: record.parentSessionId,
            status: record.status,
          })
        },
      }),
    )
  } else if (!options.isDelegation && !options.memoryDreamMode) {
    definitions.push(
      defineKernelTool({
        name: 'ConsumeMemoryCandidates',
        label: '标记候选记忆已吸收',
        description: '主控在审核完子 Agent 提交的待吸收候选记忆（并用 MemoryUpdate 落盘或决定忽略）后，将对应 candidateId 标记为 consumed 或 dismissed，避免后续重复提醒。',
        promptSnippet: '标记子 Agent 提交的候选记忆为已消费或忽略。',
        parameters: Type.Object({
          candidateIds: Type.Array(Type.String({ description: '要标记的 candidateId 列表。' })),
          status: Type.Optional(Type.Union([Type.Literal('consumed'), Type.Literal('dismissed')])),
        }),
        async execute(params) {
          const input = params as Record<string, unknown>
          const candidateIds = Array.isArray(input.candidateIds)
            ? input.candidateIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
            : []
          const status = input.status === 'dismissed' ? 'dismissed' : 'consumed'
          return createJsonToolResult(
            markMemoryCandidatesStatus(workspaceSlug, sessionId, candidateIds, status),
          )
        },
      }),
    )
  }

  return definitions as KernelToolDefinition[]
}

