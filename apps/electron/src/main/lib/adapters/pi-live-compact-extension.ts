/**
 * Live Compact 的 Proma 胶层：Pi inline extension factory。
 *
 * 上游对应文件是 pi-live-compact 的 `extensions/live-compact.ts`（309 行、10 处 any）。
 * 本文件是**逐语义重写**而不是复制：宿主契约全部走 `@earendil-works/pi-coding-agent`
 * 的导出类型，算法层全部走 `@proma/live-compact` 的声明，本文件零 `any`。
 *
 * 与上游的语义对应关系（逐段）：
 * 1. 工厂注册：`spine_recall` 工具在工厂主体注册（上游同位置——注册必须发生在扩展加载期，
 *    否则首轮工具清单里没有它），`session_start` / `turn_end` / 工具调用三处只负责把原文存档
 *    实例绑到会话 sidecar（Proma 适配器，见 `live-compact-recall-store.ts` 与 PORTING #48）。
 * 2. `turn_end` 压力判定：`ctx.getContextUsage().tokens` 低于触发线直接返回；
 *    拿不到 usage 时 fail-closed 直接返回（Proma 偏向官方压缩，见 turn_end 注释）。
 * 3. 冷却：`latestOfficialCompaction` → 身份 tracker（同一压缩 id 让过一刀，首见只建基线）
 *    + 可选时间窗（`inCooldownWindow`）。
 * 4. engine 判定：`ctx.model.provider/baseUrl` + `ctx.modelRegistry.getAll()` 兜底查
 *    provider/baseUrl，最后回落 `fallbackProviderURL`，交给算法层 `resolveEngine`
 *    （含 SPINE_ENGINE 覆盖与 Strata/本地地址识别）。
 * 5. drain（收尾模式，上游 1.1.16 #80 起两条触发路径）：云端按“观测到的最大单轮增长”
 *    预测下一轮是否越过保留轮收尾目标，或直接到紧急线；本地只在总量达到紧急线且高于
 *    收尾目标时进入（本地没有增量预测状态，只看当前总量，避免小窗口会话每轮都跑多趟）。
 * 6. 选段与草案：`selectNewestChunk` → 头部保留、卡片落到工具结果、其余置 null 省略；
 *    卡片追加 `recallHint`，本刀全部原文先原子提交进存档（写失败/冲突/容量超限则不出草案）；
 *    卡片比原段还大时放弃这一刀。
 * 7. 多趟：drain 在同一轮 turn_end 里连续切，直到压后总量落在 `keepRoundTokens`（0.17 起
 *    只是 drain 收尾目标，不再限制最新 `KEEP_ROUNDS` 轮的保留），最多 `MAX_PASSES` 趟。
 * 8. 卡片用量行（上游 1.1.18 #89，`SPINE_CARD_USAGE=1` opt-in，默认关）：普通卡在全部既有门
 *    通过之后追加一行静态用量快照；指针卡不加，且不得绕过 `cardTokens >= chunk.tokens` 的次序。
 *
 * 借鉴 MerkyorLynn/pi-live-compact 0.1.4（独立实现线，非本文件上游 DSH 版本）的四项护栏：
 * 截断/中止轮不切、usage 未知 fail-closed、图片块保留、决策事件日志（live-compact-events）。
 *
 * Proma 化的四处（都在参数/开关层，不动算法语义）：
 * - 阈值全部来自 `LiveCompactThresholds`（按模型窗口比例或用户设定的绝对值），不再读散落的 env 常量；
 * - 开关由 `isEnabled()` 每轮动态读取（上游 SPINE_STAND_DOWN 的等价物：关闭即不切）；
 * - 当前轮/投影末尾护栏由 `protectCurrentTurn` 门控（缺省开；关时回到上游纯算法行为）；
 * - `ctx.ui.notify` 在 utility 进程没有真正的 UI 落点（FINDINGS §5.7），改为
 *   `onCut` 结构化回调，由主进程/日志侧消费；同时**不**把总量交给算法的内部紧急线，
 *   避免算法里硬编码的 48000 抢先触发切段、压过 Proma 的 0.75W 紧急线（见 turn_end 注释）。
 *
 * 输出触顶恢复（PORTING #47，Proma 专属）：`stopReason === 'length'` 原先直接早退，交给 Pi 的
 * overflow / recoverable-length 路径。Pi 只处理「输出没打满就被截断」的两种形态；真正打满模型
 * 原始 maxTokens 的情形没有任何宿主恢复，整轮以半句话结束。这里补上这一分支持续：注入一条
 * `custom_message` 并 `continue: true`，让 Pi 在同一个 agent run 内再发一次请求。
 * 详见 `handleOutputLengthStop` 的触发矩阵与互斥注释。
 */

import { randomUUID } from 'node:crypto'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type {
  ContextEditEntryDraft,
  CustomMessageEntryDraft,
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
  ProjectedSessionEntry,
  ToolDefinition,
  TurnEndEvent,
} from '@earendil-works/pi-coding-agent'
import type { AssistantMessage, ImageContent } from '@earendil-works/pi-ai'
import type { LiveCompactSessionState } from '@proma/shared'
import type { LiveCompactStrategy } from '../../../types'
import { Type } from 'typebox'
import type {
  CallInfo,
  Engine,
  EngineResolution,
  ProviderListing,
  RecallItem,
  SpanEntry,
} from '@proma/live-compact'
import { groupsOf, isToolFailure, MARK, resolveModelConservatism, textOf, visibleTodoUpdates, type FoldChange } from '@proma/live-compact'
import type { LiveCompactAlgorithm } from './live-compact-algorithm-loader'
import type { LiveCompactThresholds } from './live-compact-thresholds'
import { estimateLiveCompactTokens } from './live-compact-token-estimator'
import {
  estimateProjectedEntryTokens,
  IMAGE_RELEASE_NOTE_PREFIX,
  isObservationMaskedText,
  planObservationMaskingBatch,
} from './live-compact-observation-masking'
import {
  LiveCompactRecallStore,
  recallFailureEventReason,
  recallStoreResult,
} from './live-compact-recall-store'
import {
  computeRateMultipliers,
  LiveCompactEconomics,
  resolveModelPriceRates,
} from './live-compact-economics'
import { extractIngressRef, tryIngressOffload } from './live-compact-ingress'
import { PenroFoldRuntime } from './live-compact-penro-fold'
import {
  buildSelfInjectedDetails,
  classifyCustomMessage,
  IMITATION_GUARD_CUSTOM_TYPE,
  isCustomProjectedEntry,
  OUTPUT_RECOVERY_CUSTOM_TYPE,
  OUTPUT_RECOVERY_FINAL_CUSTOM_TYPE,
  OUTPUT_RECOVERY_FINAL_INSTRUCTION,
  OUTPUT_RECOVERY_INSTRUCTION,
  SPINE_IMITATION_CORRECTION,
} from './live-compact-boundary'
import { appendLiveCompactEvent } from '../live-compact-events'

/** 上游胶层的两道本地护栏：切点右侧保留尾巴的上限，以及单次 turn_end 的最大趟数。 */
const MAX_TAIL_TOKENS = 2200
const MAX_PASSES = 8

/** 默认冷缓存窗口（5 分钟）：匹配 Anthropic ephemeral 短 TTL；闲置超此时长再请求本就会重建缓存。 */
const DEFAULT_COLD_CACHE_TTL_MS = 5 * 60 * 1000

/** `spine_cards` 模式下单张卡片最多合并保留的近期图片数，防止几十轮旧截图永久拖垮上下文。 */
const MAX_SPINE_MERGED_IMAGES = 4

/** 大参数工具入参（如 Write/Edit）计入 `spine_cards` 估算的字符门槛（避开测试用的小元数据对象）。 */
const SPINE_LARGE_TOOL_ARG_CHARS = 256

/**
 * 每刀至少节省的估算 token（小阈值合成测试基线；生产窗口会由 `resolveMinSavedTokens` 动态抬升）。
 */
const MIN_SAVED_TOKENS = 200

/**
 * 普通切割落到工具结果上时，同一条 assistant 消息（头部）的其余并行结果改写成这段 stub。
 *
 * 头部不再被替换（避免卡片继承 assistant 角色、被模型当成自己的输出模仿），因此它带的所有
 * 工具调用都必须在 span 内保留配对结果；并行的兄弟结果不能整条省略，只能换成这段占位文本，
 * 原文照常进 recall 存档，模型需要时用 spine_recall 取回。
 */
const SPINE_SIBLING_STUB = '[Spine 压缩] 同轮工具结果原文已并入本轮 Spine 卡片；需要原文时用 spine_recall 按卡片「原文存档」ref 取回。'

/** 模仿拦截后保留在消息里的正文（丢弃模型伪造的卡片文本，保留 thinking 块）。 */
const SPINE_INTERCEPTED_STUB = '[系统拦截] 上一条回复模仿了 Spine 压缩卡片格式，不是有效回复，已被替换。任务完成状态以真实工具结果为准。'

/**
 * 本段其它含图结果的图片并入卡片时的说明行。
 *
 * 借鉴 MerkyorLynn/pi-live-compact 0.1.4：上游替换只带文本，截图/图表会跟着结果一起消失，
 * 模型只能重跑工具。这里把它们的 image 块并到卡片下方，但**条目照旧置空**——
 * 后续轮次的调用方 assistant 已被置空，保留结果会产生孤儿 tool_result。
 */
export const SPINE_IMAGES_MERGED_NOTE = '[Spine 压缩] 本段其它工具结果的图片保留在卡片下方；文本原文用 spine_recall 按卡片「原文存档」ref 取回。'

/** 模仿拦截的强制继续上限：超过后只保留拦截后的正文，不再要求模型继续。 */
const MAX_IMITATION_RETRIES = 2

/**
 * 一次 agent run 内允许的输出恢复注入次数上限。
 *
 * 与 `imitationRetries` 同位置管理：`agent_start`（新的一轮用户回合）重置，因此上限只约束
 * 「同一个 run 内连续触顶」，不会跨用户回合累积。第二次恢复之后仍触顶时只记上限事件，不再
 * `continue`，避免把一次故障变成一个无限自动续写的循环。
 */
const MAX_OUTPUT_RECOVERIES = 2

/** `maintenance` 事件的 operation 口径：一个 turn_end 维护动作一个 id。 */
const LIVE_COMPACT_OPERATION = 'live_compact'

/** 判定事件的字段：只允许水位数字、原因等短字符串，禁止工具正文。 */
type LiveCompactEventFields = Record<string, string | number | boolean | undefined>

/** 一次切段的记录，供主进程日志/未来的 UI 提示消费（v1 只做结构化日志）。 */
interface LiveCompactCutSpanRecord {
  /** 承载卡片的条目 id（该段第一条被替换的条目）。 */
  cardEntryId: string
  /** 被这一段一并省略（replacement 置 null）的条目 id（含图条目也在其中：图片已并入卡片）。 */
  omittedEntryIds: string[]
  /** 原段 token 估算。 */
  spanTokens: number
  /** 卡片 token 估算。 */
  cardTokens: number
  /** 本段节省的 token（spanTokens - 保留量；保留量含头部、卡片与全部 stub）。 */
  savedTokens: number
  /** 写进 sidecar 的工具原文 ref（spine_recall 的参数）。 */
  recallRefs: string[]
  /** 是否是指针卡（只留调用与退出码）。 */
  pointerOnly: boolean
  /** 该段第一条条目所属轮次（会话内 user 消息计数，未知时为 null）。 */
  turn: number | null
  /** 普通切割时保留不动的 assistant 头部条目 id（指针卡与头部本身是结果时没有）。 */
  anchorEntryId?: string
  /** 被替换成 stub 的并行兄弟工具结果 id（配对保留，原文仍可从 sidecar 取回）。 */
  stubbedEntryIds?: string[]
  /** 从被省略条目并入卡片的 image 块数量（条目本体已置空，不算省略之外的保留）。 */
  mergedImageCount?: number
}

/** 一次 turn_end 或冷缓存预压缩的完整切段记录。 */
export interface LiveCompactCutRecord {
  sessionId: string
  /** 算法判定的引擎：local / cloud。 */
  engine: string
  /** engine 判定来源（provider / address / env / unknown），便于归因。 */
  engineSource: string
  /** 切段前的上下文占用（优先取 usage.tokens，预压缩为估算值）。 */
  hostTokens: number
  /** 按本次切段模拟后的占用估算。 */
  simulatedTokens: number
  /** 本次总共节省的 token。 */
  savedTokens: number
  /** 本次是否走 drain（收尾模式；本地达紧急线也会进入）。 */
  drain: boolean
  spans: LiveCompactCutSpanRecord[]
  /** 记录时间（毫秒时间戳）。 */
  at: number
  /** 本次生效的压缩策略。 */
  strategy?: LiveCompactStrategy
  /** 本次触发前缓存是否判定为冷缓存。 */
  cacheCold?: boolean
  /** 最近观测到的 provider cacheRead token（便于评估缓存命中与 ROI）。 */
  cacheReadTokens?: number
  /** 本次改动波及（被破坏）的后缀总 token。 */
  invalidatedSuffixTokens?: number
  /** 是否来自冷缓存请求前预压缩（而非 turn_end）。 */
  preRequest?: boolean
  /** 是否来自轮中步骤间小切（PORTING #64）。 */
  midTurn?: boolean
}

/** 冷缓存请求前预压缩需要的最小 Session 接口（便于测试与适配器接入）。 */
export interface LiveCompactColdSession {
  sessionManager: {
    getSessionFile(): string | undefined
    buildSessionProjection(): { entries: ProjectedSessionEntry[]; messages: AgentMessage[] }
    buildSessionContext(): { messages: AgentMessage[] }
    appendContextEdit(targetId: string, replacement: ContextEditEntryDraft['replacement']): unknown
  }
  agent: {
    state: { messages: AgentMessage[] }
  }
  model?: ExtensionContext['model']
  modelRegistry?: ExtensionContext['modelRegistry']
  _refreshFinalizedContext?: () => void
}

/** 暴露给 PiAgentAdapter 的运行时控制句柄。 */
export interface LiveCompactRuntimeController {
  runColdCachePreCompaction(session: LiveCompactColdSession): Promise<boolean>
}

/** 一次 turn_end 维护动作的累积计数（目前只有实际完成的刀数）。 */
interface MaintenanceCounters {
  cuts: number
}

/**
 * turn_end 处理器拆包后的返回值。
 *
 * `entries` 与 `continue` 与 Pi 的 `TurnEndEventResult` 同形；`result` 只用于维护事件的终态口径，
 * 不再交给宿主。
 */
interface TurnEndHandled {
  entries: (ContextEditEntryDraft | CustomMessageEntryDraft)[]
  continue?: boolean
  result: 'completed' | 'recovered'
}

export interface LiveCompactExtensionOptions {
  /**
   * 动态开关：每次 turn_end 现读。
   * 全局开关关闭时 P2b 不加载本工厂；会话级开关关闭时这里返回 false，本轮零行为。
   */
  isEnabled: () => boolean
  /** Proma 会话 id，仅用于切段记录。 */
  sessionId: string
  /** 已解析的算法表面（bundled 或同步覆盖层，见 live-compact-algorithm-loader）。 */
  algorithm: LiveCompactAlgorithm
  /**
   * 原文存档适配器（PORTING #48）：缺省新建一个。测试注入同一实例即可验证
   * 写失败/容量满/只读降级等路径，生产不需要传。
   */
  recallStore?: LiveCompactRecallStore
  /** 按模型窗口换算好的阈值（见 live-compact-thresholds）。 */
  thresholds: LiveCompactThresholds
  /**
   * 当前轮保护开关；缺省 true。
   *
   * - true：`turn_end` 携带的末条消息与工具结果（刚结束的当前轮）以及投影尾部都不被切，
   *   命中时记一条事件（`skip` + `reason: protected_span`，历史日志里的 `skip_protected_span` 同语义）；
   * - false：完全跳过这两道护栏，恢复上游“当前轮也可被切”的行为，也不再打该事件。
   */
  protectCurrentTurn?: boolean
  /** 切段结构化记录回调；不传时切段仍然发生，只是没有记录出口。 */
  onCut?: (record: LiveCompactCutRecord) => void
  /** 时间源，测试注入；默认 Date.now。 */
  now?: () => number
  /**
   * 文本 token 估算器；缺省为胶层 CJK 校准估算器（PORTING #46）。
   * 仅供测试注入异常返回值以验证卡片估算 fail-closed 门，生产调用方不要传。
   */
  estimateTokens?: (text: string) => number
  /**
   * 决策事件文件（本地 JSONL）的绝对路径；缺省时只打 console 日志。
   *
   * 借鉴 MerkyorLynn/pi-live-compact 0.1.4 的 telemetry：utility 进程日志难追溯，
   * 把 cut/skip 判定额外落成一行 JSONL（只记判定与数字，不记工具正文）。
   */
  eventsPath?: string
  /** 轮中小切开关（PORTING #64；缺省 true，对应设置项 liveCompact.midTurn）。 */
  midTurn?: boolean
  /** 入站大工具结果预归档开关（L0 层，灰度缺省 false；SPINE_INGRESS_OFFLOAD=0 急停）。 */
  ingressOffload?: boolean
  /** 费率感知 Cache ROI 与定价悬崖门控（L1 层，缺省 true；SPINE_ECONOMICS_GATE=0 急停）。 */
  economicsGate?: boolean
  /** 压缩策略；单测缺省 `'spine_cards'`，生产入口按配置透传（缺省 `'observation_masking'`）。 */
  strategy?: LiveCompactStrategy
  /** Penro 预设（PORTING #69；缺省 `'latest'`，origin 档位强制 `'paper-v1'`）。 */
  penroPreset?: 'latest' | 'paper-v1' | 'experimental'
  /** 折叠/压缩保守度覆盖（缺省 `'auto'`）。 */
  foldConservatism?: 'auto' | 'light' | number
  /** 阶段折叠（P2，缺省 false；origin 档位强制关）。需 Penro 策略核与 append-only guard 配套。 */
  stageFold?: boolean
  /** 追加只读路由保护：auto（默认，检测签名推理/Responses 路由）/ on / off；仅约束阶段折叠。 */
  appendOnlyGuard?: 'auto' | 'on' | 'off'
  /** 模型上下文窗口大小（缺省按 `thresholds.bigGateTokens / 0.9` 推算）。 */
  contextWindow?: number
  /** 冷缓存 TTL（毫秒），默认 5 分钟。 */
  coldCacheTtlMs?: number
  /** 从主进程恢复的会话跨进程状态。 */
  resumeState?: LiveCompactSessionState
  /** 会话跨进程状态变更回调（落盘回主进程）。 */
  onStateChange?: (state: LiveCompactSessionState) => void
  /** 工厂实例化时回调运行时控制器（用于请求前冷缓存预压缩）。 */
  onReady?: (controller: LiveCompactRuntimeController) => void
}

/**
 * 一次投影的算法视图：交给算法的条目表，加上「切割不得跨越」的边界条目 id。
 *
 * `untrustedBoundaryIds` 只收录被保守折算成 user 的未知 custom 条目。真实 user 条目仍由算法层
 * 自己的 user 边界逻辑处理（span 收敛、轮次保留、不可信证据标记），这里不重复登记，
 * 以免改变既有切割形态。
 */
interface SpanProjection {
  entries: SpanEntry[]
  untrustedBoundaryIds: Set<string>
}

/** 把会话条目投影翻译成算法层的 SpanEntry（上游 toSpanEntries 的 typed 版本）。 */
function toSpanEntries(
  projected: ProjectedSessionEntry[],
  algorithm: LiveCompactAlgorithm,
  estimateTokens: (text: string) => number,
): SpanProjection {
  const entries: SpanEntry[] = []
  const untrustedBoundaryIds = new Set<string>()
  const callIndex = new Map<string, CallInfo>()
  let turn: number | null = null

  for (const item of projected) {
    const messages = item.messages
    const first = messages[0]
    if (!first) continue
    const firstRecord = asRecord(first)
    const originalRole = typeof firstRecord?.role === 'string' ? firstRecord.role : 'custom'
    // custom 消息边界（PORTING #45）：真实 user 已是硬边界；custom 只有在严格匹配本扩展
    // 生产者规格时才保留算法 role `custom`（可跨越），其余全部折算成 `user`，
    // 让 select.ts 现有的 `untrustedNotice`（role 判定）与 user 边界逻辑生效。
    // 无法判定时同样按硬边界。
    const untrustedCustom = originalRole !== 'user' && isCustomProjectedEntry(item)
      && classifyCustomMessage(item) !== 'self'
    const role = untrustedCustom ? 'user' : originalRole
    // turn 计数跟着折算后的 role 走：边界之后的条目属于新的一轮，卡片上的「第 N 轮」
    // 与「边界之后」保持同一个口径，不会出现“声称是边界、轮次却跨过去”的错位。
    if (role === 'user') turn = (turn ?? 0) + 1
    if (untrustedCustom) untrustedBoundaryIds.add(item.sourceEntry.id)

    const toolCalls: string[] = []
    const calls: CallInfo[] = []
    // 与上游一致：工具调用只扫首条消息的内容块（投影里通常一对一，
    // 多条消息的文本仍然全部计入 text）。
    for (const call of readToolCalls(first)) {
      toolCalls.push(call.id)
      // 上游 1.1.23：把整条调用投影到条目上（含 todo_write 的清单），供轮中待办保护
      // 在本面配对调用与结果；arguments 为对象直取，JSON 字符串形态尝试解析，失败保持
      // undefined（选段按保守的未完成清单处理）。
      let todos: unknown
      if (call.name === 'todo_write') {
        let parsed: unknown = call.arguments
        if (typeof parsed === 'string') {
          try {
            parsed = JSON.parse(parsed)
          } catch {
            parsed = undefined
          }
        }
        if (parsed && typeof parsed === 'object') {
          todos = (parsed as Record<string, unknown>).todos
        }
      }
      // 上游 1.1.22：复用 toolCallId 时后到调用覆盖索引并记录自己的 seq；
      // 先前已 push 的结果条目仍持有旧的 CallInfo 对象，各自配到自己的调用。
      const info: CallInfo = {
        id: call.id,
        name: call.name,
        command: algorithm.callCommand(call.name, call.arguments),
        filePath: algorithm.callFilePath(call.arguments),
        seq: entries.length,
        ...(todos !== undefined ? { todos } : {}),
      }
      callIndex.set(call.id, info)
      calls.push(info)
    }

    const text = messages.map((message) => messageText(message)).join('\n')
    const baseTokens = estimateTokens(text)
    let extraTokens = 0
    for (const message of messages) {
      for (const block of contentBlocks(message)) {
        const view = asRecord(block)
        if (!view || view.type !== 'toolCall') continue
        if (view.arguments !== undefined && view.arguments !== null) {
          const serialized = typeof view.arguments === 'string'
            ? view.arguments
            : (() => {
                try {
                  return JSON.stringify(view.arguments)
                } catch {
                  return ''
                }
              })()
          if (serialized.length >= SPINE_LARGE_TOOL_ARG_CHARS) {
            extraTokens += estimateTokens(serialized)
          }
        }
      }
    }
    const toolResultFor = role === 'toolResult' && typeof firstRecord?.toolCallId === 'string'
      ? firstRecord.toolCallId
      : null
    entries.push({
      id: item.sourceEntry.id,
      role,
      text,
      tokens: baseTokens + extraTokens,
      toolCalls,
      toolResultFor,
      isError: role === 'toolResult' && firstRecord?.isError === true,
      turn,
      call: toolResultFor ? callIndex.get(toolResultFor) ?? null : null,
      ...(calls.length > 0 ? { calls } : {}),
      backgroundStart: toolResultFor ? Boolean(algorithm.backgroundJobId(text)) : false,
      seq: entries.length,
    })
  }
  return { entries, untrustedBoundaryIds }
}

/**
 * AgentMessage 的窄化视图。
 *
 * Pi 的 `AgentMessage` 除 LLM 消息外还允许宿主声明合并进来的自定义消息，
 * 所以不能直接按 `UserMessage | AssistantMessage` 访问字段；这里用 `unknown` 收窄，
 * 既不写 `any`，也不假定自定义消息不出现。
 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

/** 取消息的内容块（字符串内容与自定义消息一律返回空数组）。 */
function contentBlocks(message: unknown): unknown[] {
  const content = asRecord(message)?.content
  return Array.isArray(content) ? content : []
}

/** 只保留 text 块（think 块与图片不参与算法层的文本估算）。 */
function messageText(message: unknown): string {
  const content = asRecord(message)?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    const record = asRecord(block)
    if (record?.type === 'text' && typeof record.text === 'string') parts.push(record.text)
  }
  return parts.join('\n')
}

/**
 * 取条目里的 image 块（toolResult 消息的 content 数组，按原顺序）。
 *
 * 只有工具结果会带图片；content 是字符串、或消息不是 toolResult 时返回空数组。
 */
function imageBlocksOf(item: ProjectedSessionEntry | undefined): ImageContent[] {
  const images: ImageContent[] = []
  for (const message of item?.messages ?? []) {
    const record = asRecord(message)
    if (record?.role !== 'toolResult') continue
    for (const block of contentBlocks(message)) {
      const view = asRecord(block)
      if (view?.type !== 'image') continue
      if (typeof view.data !== 'string' || typeof view.mimeType !== 'string') continue
      images.push({ type: 'image', data: view.data, mimeType: view.mimeType })
    }
  }
  return images
}

/** 用「说明文本 + 原图片块」拼替换内容；条目没有图片时就是纯文本，与原来完全一致。 */
function withImageBlocks(
  text: string,
  item: ProjectedSessionEntry | undefined,
  appendImages: ImageContent[] = [],
): Array<{ type: 'text'; text: string } | ImageContent> {
  return [{ type: 'text', text }, ...imageBlocksOf(item), ...appendImages]
}

interface ToolCallView {
  id: string
  name: string
  /** 原始 arguments，交给算法层的 callCommand / callFilePath 解析。 */
  arguments: unknown
}

/** 扫出消息里的工具调用块（`toolCall` + string id）。 */
function readToolCalls(message: unknown): ToolCallView[] {
  const calls: ToolCallView[] = []
  for (const block of contentBlocks(message)) {
    const record = asRecord(block)
    if (record?.type !== 'toolCall' || typeof record.id !== 'string') continue
    calls.push({
      id: record.id,
      name: typeof record.name === 'string' ? record.name : '',
      arguments: record.arguments,
    })
  }
  return calls
}

/** 有限数字判定：挡掉 null / undefined / 非数字与 NaN、Infinity。 */
function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * 是否有排队中的用户输入（两种来源都查）。
 *
 * - `ctx.hasPendingMessages()`：宿主维护的排队状态（主判据）；
 * - `event.context.pendingMessages`：本次 turn_end 预览上下文里的同一份排队消息。
 *
 * 两者任一命中就不注入恢复：用户刚插话时应当由 Pi 带着这条输入继续，而不是被系统指令抢走。
 * `pendingMessages` 里可能混入其他扩展排队的 `custom_message`（`role: 'custom'`），它们不是用户
 * 输入，不能当“用户刚插话”处理，所以只认 `role === 'user'` 的条目。
 * `ctx.hasPendingMessages()` 查询抛错时按“有输入”保守处理。
 */
function hasPendingUserInput(event: TurnEndEvent, ctx: ExtensionContext): boolean {
  if (Array.isArray(event.context.pendingMessages)) {
    const userPending = event.context.pendingMessages.some((message) => asRecord(message)?.role === 'user')
    if (userPending) return true
  }
  try {
    return ctx.hasPendingMessages()
  } catch {
    return true
  }
}

/**
 * 按 assistant 消息的 `provider` / `model` 双匹配解析模型的原始输出上限。
 *
 * 口径与 Pi `AgentSession._modelForMessage` 一致：provider + id 都相等才算同模型，
 * `sameModel === false` 时 Pi 自己也是直接放弃（不做 overflow / recoverable-length 恢复）。
 * 因此这里遇到“当前模型存在但与消息不匹配”（例如运行中切了模型，而这条截断消息来自旧模型）
 * 直接返回 null 记 `model_unknown`，**不再**扫目录——否则会拿另一个模型的 maxTokens 判“打满”，
 * 把一次普通的短截断当成触顶，插到宿主已经放弃的消息上。
 *
 * 目录（`ctx.modelRegistry.getAll()`）兜底只在 `ctx.model` 缺失，或当前模型就是同 provider/id
 * 但自身未带上限时使用：同 provider/id 已匹配，不会把另一个模型的上限误用过来。
 * 虚拟模型到物理模型的映射不在胶层处理：解析不到就保守让位。
 */
function resolveMessageMaxTokens(ctx: ExtensionContext, message: AssistantMessage): number | null {
  const provider = message.provider
  const modelId = message.model
  if (typeof provider !== 'string' || provider.length === 0) return null
  if (typeof modelId !== 'string' || modelId.length === 0) return null

  const current = ctx.model
  if (current && (current.provider !== provider || current.id !== modelId)) {
    // sameModel 不成立：与 Pi `_modelForMessage` 返回 undefined 的语义对齐，直接放弃。
    return null
  }
  if (current && isFiniteNumber(current.maxTokens) && current.maxTokens > 0) return current.maxTokens
  try {
    for (const listed of ctx.modelRegistry.getAll()) {
      if (listed.provider !== provider || listed.id !== modelId) continue
      if (isFiniteNumber(listed.maxTokens) && listed.maxTokens > 0) return listed.maxTokens
    }
  } catch {
    return null
  }
  return null
}

/**
 * 消息是否只有 thinking 块（没有 text、没有 toolCall，也没有图片）。
 *
 * 空内容也算：模型吐出一整段思考后一个字正文都没给就触顶，正是收敛指令要打中的形态。
 */
function isThinkingOnly(message: unknown): boolean {
  const blocks = contentBlocks(message)
  if (blocks.length === 0) return true
  return blocks.every((block) => asRecord(block)?.type === 'thinking')
}

/**
 * 投影条目是否本扩展注入的输出恢复消息（首段或收敛段）。
 *
 * 两种 kind 都必须认：否则第二次注入之后，下一次 turn_end 再找 marker 时会因为 `customType`
 * 不同而找不到，"期间无新输入"的判定永远退化成保守跳过。新增 kind 时必须同步 `MAX_OUTPUT_RECOVERIES`
 * 旁的 marker 集合。
 */
function isOutputRecoveryEntry(item: ProjectedSessionEntry): boolean {
  if (classifyCustomMessage(item) !== 'self') return false
  const customType = asRecord(item.sourceEntry)?.customType
  return customType === OUTPUT_RECOVERY_CUSTOM_TYPE || customType === OUTPUT_RECOVERY_FINAL_CUSTOM_TYPE
}

/**
 * 第二次恢复前必须成立的前提：首次恢复之后没有任何新的用户输入或工具结果。
 *
 * 判定依据（三条都是宿主机读：不靠胶层自己记账，所以重启/重载后仍然成立）：
 * - `event.toolResults`：本轮执行过的工具结果集合，非空说明模型已经拿到真实进展；
 * - `event.context.contextEntries` 投影：自最后一条自家 output-recovery 注入之后，
 *   只允许出现 assistant 条目；出现 user / toolResult / 其它 custom 就说明期间有新输入；
 * - 投影里找不到注入标记（例如宿主已重写投影）：无法证明“期间无新输入”，保守跳过。
 *
 * 返回 `null` 表示前提成立；否则返回可记录的短原因（只进日志，不进正文）。
 */
function inputSinceRecoveryReason(event: TurnEndEvent): string | null {
  if (event.toolResults.length > 0) return 'tool_results'
  const projected = event.context.contextEntries
  let markerIndex = -1
  for (let index = projected.length - 1; index >= 0; index -= 1) {
    const item = projected[index]
    if (!item) continue
    if (!isOutputRecoveryEntry(item)) continue
    markerIndex = index
    break
  }
  if (markerIndex < 0) return 'marker_missing'
  for (let index = markerIndex + 1; index < projected.length; index += 1) {
    const item = projected[index]
    if (!item) continue
    if (asRecord(item.messages[0])?.role === 'assistant') continue
    return 'user_input'
  }
  return null
}

/**
 * 一次选段尝试：候选区间已还原成 `work` 的绝对下标。
 *
 * `pointerOnly` 不变，`after` 代表终止下标之后的条目 token（换窗口时按窗口内重算）。
 */
type ChunkSelection = NonNullable<ReturnType<LiveCompactAlgorithm['selectNewestChunk']>>

/**
 * 最多允许跳过的冲突边界条数，同时也是首次尝试之后的最大重试次数：
 * 一次`turn_end`里最多调用算法 `1 + MAX_BOUNDARY_SKIPS` 次（首次 + 最多 16 次右移重选）。
 */
const MAX_BOUNDARY_SKIPS = 16

/**
 * 窗口左侧已有历史的两个基数（PORTING #59 / #60）。
 *
 * 二者口径不同、不能互相替代：`prefixBase` 是左侧**全部** token 的和（卡片用量与最小节省
 * 用），`leftUncompactedBase` 只算左侧最新 checkpoint 之后、非 checkpoint 的 token（单调
 * 地板用）。
 */
interface WindowLeftBases {
  prefixBase: number
  leftUncompactedBase: number
}

interface BoundaryAwareSelectionOptions {
  work: SpanEntry[]
  /** 被保守折算成 user 的未知 custom 条目 id：任何候选 span 都不得覆盖它们。 */
  untrustedBoundaryIds: ReadonlySet<string>
  /**
   * 在给定窗口上调用算法选段（与上游相同的 opts + 窗口左侧基数）。
   *
   * 算法层只能看到窗口：不给 `prefixBase`，窗口首条起点的 `prefix` 会被算成 0（drain 1%
   * 门与卡片用量判断被放宽）；不给 `leftUncompactedBase`，单调地板会以为左侧没有未压缩
   * 历史（#60）。
   */
  select: (window: SpanEntry[], leftBases: WindowLeftBases) => ChunkSelection | null
  /** 每跳过一次冲突边界记一次：冲突候选的头部与它横穿的那条边界。 */
  onConflict: (boundary: SpanEntry, conflictHead: SpanEntry) => void
  /** 算法层的 checkpoint 判定（卡片与官方压缩摘要），用于左侧未压缩量分类。 */
  isCheckpoint: (entry: SpanEntry) => boolean
}

/**
 * 选出一个不横穿未信任 custom 边界的候选；冲突时在边界右侧窗口重选。
 *
 * 为什么需要重选：算法层把每一条 `role=user` 条目都当硬边界，但它的部分路径（指针卡的
 * 「调用→结果」配对范围、长读轮的 `finishedToolRounds` 分组）仍可能让候选 span 横穿边界；
 * 若直接放弃整趟，边界**右侧**本来合法的旧段会被白白饿掉。这里只右移候选窗口，
 * 不改变 `work` 本身，也不改算法：
 *
 * - 窗口从「冲突边界 + 1」开始，返回的 start/end 加回窗口偏移；
 * - 每次冲突后 `windowStart` 至少 +1（新窗口从冲突边界之后开始），最多 `MAX_BOUNDARY_SKIPS` 次，
 *   右移不会回退，因此不会死循环；
 * - 窗口截断会让算法看不到左侧条目，因此按右侧条目重算 `after`（只影响胶层的尾长守卫，
 *   让它在重选时同样按真实右侧尾巴判断），`keptTokens` 仍是算法给的卡片保留量；
 * - 同样因为截断，窗口内的 `prefix` 只是局部值。这里把 `work.slice(0, windowStart)` 的
 *   token 和作为 `prefixBase` 交给算法（PORTING #59），算法内部的 drain 1% 门与返回的
 *   `Chunk.prefix` 因此都是全量口径，不需要在返回后补丁式改写 prefix；
 * - 单调地板看的是「左侧未压缩普通历史」，与 prefix 口径不同：只算左侧最新 checkpoint
 *   之后、非 checkpoint 的 tokens（`leftUncompactedBase`，PORTING #60）。两者一起传，缺一
 *   就会在右移窗口里要么放宽 1% 门、要么让 #54 失效。
 */
function selectChunkAwayFromBoundaries(options: BoundaryAwareSelectionOptions): ChunkSelection | null {
  const { work, untrustedBoundaryIds, select, onConflict, isCheckpoint } = options
  let windowStart = 0
  for (let attempt = 0; attempt <= MAX_BOUNDARY_SKIPS; attempt += 1) {
    const chunk = select(
      windowStart === 0 ? work : work.slice(windowStart),
      measureWindowLeftBases(work, windowStart, isCheckpoint),
    )
    if (!chunk) return null
    // 算法返回的是相对窗口的下标；加回偏移就是 `work` 的绝对下标。
    const start = windowStart + chunk.start
    const end = windowStart + chunk.end
    const span = work.slice(start, end + 1)
    const head = span[0]
    if (!head) return null
    const boundaryIndex = span.findIndex((entry) => untrustedBoundaryIds.has(entry.id))
    if (boundaryIndex < 0) {
      if (windowStart === 0) return chunk
      return {
        ...chunk,
        start,
        end,
        after: work.slice(end + 1).reduce((sum, entry) => sum + entry.tokens, 0),
      }
    }
    const boundary = span[boundaryIndex]
    if (!boundary) return null
    onConflict(boundary, head)
    // 新窗口从冲突边界之后开始：`start + boundaryIndex + 1` 严格大于上一轮的 `windowStart`。
    windowStart = start + boundaryIndex + 1
    if (windowStart >= work.length) return null
  }
  return null
}

/**
 * engine 判定（上游 engineFor 的 typed 版本）。
 *
 * provider 名与 baseUrl 优先取当前模型的；baseUrl 缺失时用 modelRegistry 里的目录兜底，
 * 其中模型级 URL 优先于 provider 级 URL（上游 1.1.6 / issue #45）。
 * 任何一步失败都不能让 turn 失败：整段包在 try 里，异常时交给 fallbackProviderURL。
 */
function resolveEngineForContext(
  ctx: ExtensionContext,
  algorithm: LiveCompactAlgorithm,
): EngineResolution {
  let provider = ''
  let baseURL = ''
  try {
    const model = ctx.model
    if (model) {
      provider = typeof model.provider === 'string' ? model.provider : ''
      baseURL = typeof model.baseUrl === 'string' ? model.baseUrl : ''
    }
    if (!baseURL && provider) {
      const byProvider = new Map<string, ProviderListing>()
      for (const listed of ctx.modelRegistry.getAll()) {
        const name = typeof listed.provider === 'string' ? listed.provider : ''
        if (!name) continue
        let row = byProvider.get(name)
        if (!row) {
          row = { provider: name, id: name, baseURL: '', models: [] }
          byProvider.set(name, row)
        }
        const url = typeof listed.baseUrl === 'string' ? listed.baseUrl : ''
        if (!row.baseURL && url) row.baseURL = url
        if (listed.id && url) row.models?.push({ id: listed.id, baseURL: url })
      }
      const modelId = model && typeof model.id === 'string' ? model.id : ''
      baseURL = algorithm.lookupProviderURL(provider, [...byProvider.values()], modelId)
    }
  } catch {
    // 判定失败只影响走哪条选择策略，绝不能让正常回合失败；落到 fallback。
  }
  if (!baseURL) baseURL = algorithm.fallbackProviderURL(provider)
  return algorithm.resolveEngine({ provider, baseURL, env: process.env })
}

/**
 * 统计 `work` 在 `windowStart` 左侧的两个历史基数（PORTING #59 / #60）。
 *
 * - `prefixBase`：左侧全部 token（含 user 与 checkpoint），用于卡片用量与最小节省判断；
 * - `leftUncompactedBase`：只算**左侧最新 checkpoint 之后**、非 checkpoint 的 token；与算法
 *   `first` 一致地跳过数组首条的 system 条目。更早的历史已被那张卡覆盖，不再算未压缩。
 *
 * checkpoint 判定复用算法层的 `isCheckpointEntry`（卡片 + 官方压缩摘要），胶层不复制规则。
 */
function measureWindowLeftBases(
  work: SpanEntry[],
  windowStart: number,
  isCheckpoint: (entry: SpanEntry) => boolean,
): WindowLeftBases {
  let prefixBase = 0
  for (let i = 0; i < windowStart; i += 1) prefixBase += work[i]?.tokens ?? 0
  if (windowStart <= 0) return { prefixBase, leftUncompactedBase: 0 }
  // 与算法 `first` 同口径：只有数组首条是 system 时才把它排除在未压缩量之外。
  let start = work[0]?.role === 'system' ? 1 : 0
  for (let i = windowStart - 1; i >= start; i -= 1) {
    const entry = work[i]
    if (entry && isCheckpoint(entry)) {
      start = i + 1
      break
    }
  }
  let leftUncompactedBase = 0
  for (let i = start; i < windowStart; i += 1) {
    const entry = work[i]
    if (entry && !isCheckpoint(entry)) leftUncompactedBase += entry.tokens
  }
  return { prefixBase, leftUncompactedBase }
}

/** 读取会话文件路径，供 RecallStore 绑定 sidecar。 */
function readSessionFile(ctx: ExtensionContext): string | undefined {
  try {
    return ctx.sessionManager.getSessionFile()
  } catch {
    // 拿不到会话文件时存档退化为内存态，不影响切段正确性。
    return undefined
  }
}

function appendOnlyGuardReason(
  mode: 'auto' | 'on' | 'off',
  model: { id?: string; api?: string } | undefined,
  messages: readonly unknown[],
): string | undefined {
  if (mode === 'off') return undefined
  if (mode === 'on') return 'forced'
  const protectedMessage = (message: unknown): boolean => {
    const record = asRecord(message)
    if (record?.role !== 'assistant' || !Array.isArray(record.content)) return false
    return record.content.some((block) => {
      const view = asRecord(block)
      if (!view) return false
      if (view.type === 'redacted_thinking') return true
      if (view.type !== 'reasoning' && view.type !== 'thinking') return false
      return [view.signature, view.thinkingSignature, view.encrypted_content, view.encryptedContent]
        .some((value) => typeof value === 'string' && value.trim().length > 0)
    })
  }
  if (messages.some(protectedMessage)) return 'protected-replay'
  const name = String(model?.id ?? '').split('/').at(-1) ?? ''
  const match = /^gpt-(\d+)(?:\.(\d+))?/i.exec(name)
  if (/^(?:o3|o4)\b/i.test(name) || (match && (Number(match[1]) > 6 || (Number(match[1]) === 6 && Number(match[2] ?? 0) >= 2)))) {
    if (/(?:^|-)(?:openai-)?responses$/i.test(model?.api ?? '')) return 'responses'
  }
  return undefined
}

/**
 * 创建 Pi inline extension。
 *
 * 返回形状与仓库既有工厂一致（`(pi: ExtensionAPI) => void`），可直接放进
 * `DefaultResourceLoader({ extensionFactories })`。
 */
export function createLiveCompactExtension(
  options: LiveCompactExtensionOptions,
): (pi: ExtensionAPI) => void {
  const algorithm = options.algorithm
  const thresholds = options.thresholds
  const now = options.now ?? (() => Date.now())
  // 本地绑定：选段/模拟都不在工厂主体里，闭包级引用能避免每处都写 algorithm.。
  const cardMark = MARK
  // 估算统一走胶层校准（PORTING #46）：上游 estimateTokens 只认 U+4E00..U+9FFF，
  // 假名/谚文算成 1/4 token，日文长读会漏掉 CHUNK_MIN 长读轮。
  const estimate = options.estimateTokens ?? ((text: string): number => estimateLiveCompactTokens(text))

  // 判定事件的唯一出口：console 保留现有 `[live-compact] {json}` 前缀（日志 grep 依赖它），
  // eventsPath 存在时再落一行 JSONL。日志失败绝不外抛（见 live-compact-events）。
  const emit = (event: string, fields: LiveCompactEventFields = {}): void => {
    const record = { event, sessionId: options.sessionId, ...fields }
    console.log('[live-compact] ' + JSON.stringify(record))
    if (!options.eventsPath) return
    appendLiveCompactEvent(options.eventsPath, {
      at: new Date(now()).toISOString(),
      ...record,
    })
  }

  const strategy: LiveCompactStrategy = options.strategy ?? 'spine_cards'
  const contextWindow = Math.max(
    1,
    Math.round(options.contextWindow ?? (thresholds.bigGateTokens > 0 ? thresholds.bigGateTokens / 0.9 : 200_000)),
  )
  const coldCacheTtlMs = Math.max(0, options.coldCacheTtlMs ?? DEFAULT_COLD_CACHE_TTL_MS)
  const isHysteresisMode = thresholds.keepRoundTokens <= thresholds.minPressureTokens

  /**
   * 上游 1.1.18（#89）的卡片用量行，PORTING #58。
   *
   * `SPINE_CARD_USAGE=1` 才启用（缺省关，与上游宿主层 opt-in 一致）。用量行只能让卡片变大，
   * 所以插入后必须再算一次尺寸：
   * - `usageTokens >= chunk.tokens`：卡片不再小于原段，放弃用量行、保留原卡；
   * - drain 且左侧有非零前缀时，节省不足 1% 同样放弃（与算法层 cardSavesEnough 同口径）。
   * 两个条件都只回退到原卡，不改变既有 `card_not_smaller` 拒绝次序，也不跳过后续门。
   */
  const applyCardUsageLine = (input: {
    cardText: string
    cardTokens: number
    chunk: Pick<ChunkSelection, 'tokens' | 'prefix'>
    drain: boolean
    simulatedTotal: number
    pointerOnly: boolean
  }): { cardText: string; cardTokens: number } => {
    const unchanged = { cardText: input.cardText, cardTokens: input.cardTokens }
    if (process.env.SPINE_CARD_USAGE !== '1') return unchanged
    // 指针卡只留调用与退出码，没有卡片正文可挂用量行（上游同样跳过 pointerOnly）。
    if (input.pointerOnly) return unchanged
    // 用量口径与上游一致：本趟模拟总量 - 段 + 卡后卡片 tokens。模拟量从不低于本刀的真实跨度。
    const usedTokens = Math.max(0, input.simulatedTotal - input.chunk.tokens + input.cardTokens)
    const withUsage = algorithm.insertCardUsageLine(input.cardText, { usedTokens, contextWindow })
    if (withUsage === input.cardText) return unchanged
    const usageTokens = estimate(withUsage)
    // 上游 1.1.22 #89：用量行的额外估算无效时保留已通过检查的原卡。
    if (!Number.isFinite(usageTokens) || usageTokens <= 0) return unchanged
    const drainsUnderOnePercent = input.drain
      && input.chunk.prefix > 0
      && input.chunk.tokens - usageTokens < Math.ceil(input.chunk.tokens * 0.01)
    if (usageTokens >= input.chunk.tokens || drainsUnderOnePercent) return unchanged
    return { cardText: withUsage, cardTokens: usageTokens }
  }

  return (pi: ExtensionAPI) => {
    // 每会话的增量状态：从主进程恢复并在变更时回传，解决每次 user query 重建 utility 进程失忆问题（Bug #4）。
    const resumeState = options.resumeState
    let turnBase: number | null = typeof resumeState?.lastHostTokens === 'number' ? resumeState.lastHostTokens : null
    let maxTurnGrowth = typeof resumeState?.maxTurnGrowth === 'number' ? resumeState.maxTurnGrowth : 0
    let lastLlmActivityAt: number | undefined = typeof resumeState?.lastLlmActivityAt === 'number'
      ? resumeState.lastLlmActivityAt
      : undefined
    let lastCacheReadTokens: number | undefined = typeof resumeState?.lastCacheReadTokens === 'number'
      ? resumeState.lastCacheReadTokens
      : undefined
    let lastHostTokens: number | undefined = typeof resumeState?.lastHostTokens === 'number'
      ? resumeState.lastHostTokens
      : undefined
    let lastOfficialCompactionId: string | undefined = resumeState?.lastOfficialCompactionId
    let lastOfficialCompactionAt: number | undefined = resumeState?.lastOfficialCompactionAt
    let lastCompactedFrontierEntryId: string | undefined = resumeState?.lastCompactedFrontierEntryId
    let lastCompactedFrontierToolCallId: string | undefined = resumeState?.lastCompactedFrontierToolCallId
    let hasActiveRecallHistory = resumeState?.hasActiveRecallHistory === true
    const economics = new LiveCompactEconomics(resumeState?.economics)
    let economicsDirty = resumeState?.economics !== undefined
    let recallStepCounter = typeof resumeState?.recallStep === 'number'
      && Number.isFinite(resumeState.recallStep) && resumeState.recallStep >= 0
      ? Math.floor(resumeState.recallStep)
      : 0
    const pendingIngressRefs = new Map<string, number>()
    // 跨进程恢复待结算入站项：utility 重启后仍能满窗结算负样本、按实测距离更新 τ。
    if (resumeState?.pendingIngress && typeof resumeState.pendingIngress === 'object') {
      for (const [ref, step] of Object.entries(resumeState.pendingIngress).slice(0, 256)) {
        if (ref.startsWith('ingress:') && typeof step === 'number' && Number.isFinite(step) && step >= 0) {
          pendingIngressRefs.set(ref, Math.floor(step))
        }
      }
    }
    // 记录每个被掩码条目落刀时的步数，供 spine_recall 命中时按实测距离更新 τ（不跨进程持久化）。
    const maskedEntrySteps = new Map<string, number>()
    let observedLlmTurns = lastLlmActivityAt !== undefined ? 1 : 0
    // 轮中小切预算（PORTING #64）：每次 agent run 内有效，终轮 turn_end / agent_start /
    // session_start 重置。step 与 turnIndex + 1 同口径。
    let midBudget: {
      nextStep: number
      charges: Array<{ step: number; rewrite: number }>
      after: number | null
    } | null = null

    const compactionTracker = algorithm.createOfficialCompactionTracker()
    // 跨进程恢复官方压缩基线：若此前已运行过会话，用已落盘的 lastOfficialCompactionId 预热 tracker，
    // 确保上一轮末尾刚产出的官方压缩在新进程首轮能正确让行一刀，而非误判成历史基线。
    if (lastOfficialCompactionId) {
      compactionTracker.observe({
        id: lastOfficialCompactionId,
        time: lastOfficialCompactionAt ?? 0,
      })
    } else if (lastLlmActivityAt !== undefined) {
      compactionTracker.observe(null)
    }

    let penroFold: PenroFoldRuntime | undefined
    let lastEmittedStateJson = ''
    const emitStateChange = (): void => {
      if (!options.onStateChange) return
      const penroState = penroFold?.snapshot()
      const snapshot: LiveCompactSessionState = {
        ...(lastOfficialCompactionId !== undefined ? { lastOfficialCompactionId } : {}),
        ...(lastOfficialCompactionAt !== undefined ? { lastOfficialCompactionAt } : {}),
        ...(lastLlmActivityAt !== undefined ? { lastLlmActivityAt } : {}),
        ...(lastCacheReadTokens !== undefined ? { lastCacheReadTokens } : {}),
        ...(lastHostTokens !== undefined ? { lastHostTokens } : {}),
        ...(maxTurnGrowth > 0 ? { maxTurnGrowth } : {}),
        ...(lastCompactedFrontierEntryId !== undefined ? { lastCompactedFrontierEntryId } : {}),
        ...(lastCompactedFrontierToolCallId !== undefined ? { lastCompactedFrontierToolCallId } : {}),
        ...(hasActiveRecallHistory ? { hasActiveRecallHistory: true } : {}),
        ...(recallStepCounter > 0 ? { recallStep: recallStepCounter } : {}),
        ...(pendingIngressRefs.size > 0 ? { pendingIngress: Object.fromEntries(pendingIngressRefs) } : {}),
        ...(economicsDirty ? { economics: economics.toState() } : {}),
        ...(penroState ? { penro: penroState } : {}),
      }
      const json = JSON.stringify(snapshot)
      if (json === lastEmittedStateJson) return
      lastEmittedStateJson = json
      options.onStateChange(snapshot)
    }

    // 模仿拦截的强制继续计数：agent_start（新的一轮用户回合）重置。
    let imitationRetries = 0
    // 输出触顶恢复计数：与 imitationRetries 同位置重置，只约束同一个 agent run。
    let outputRecoveries = 0

    // 被切工具原文存档：sidecar 落在会话文件同目录（`<sessionFile>.spine.jsonl`）。
    const store = options.recallStore ?? new LiveCompactRecallStore()
    // Penro 阶段折叠控制器（P2，PORTING #70）：仅 stageFold 开启时产生有效行为。
    penroFold = new PenroFoldRuntime(
      {
        stageFold: options.stageFold === true,
        penroPreset: options.penroPreset ?? 'latest',
        foldConservatism: options.foldConservatism ?? 'auto',
        contextWindow,
      },
      store,
      emit,
      resumeState?.penro,
    )
    const bindStoreForFile = (sessionFile: string | undefined): void => {
      try {
        store.bind(sessionFile)
        if (store.size > 0) hasActiveRecallHistory = true
      } catch {
        // 存档绑定失败不能影响 turn。
      }
    }
    const bindStore = (ctx: ExtensionContext): void => {
      bindStoreForFile(readSessionFile(ctx))
    }
    // 折叠保护集合：当前轮受保护条目 + 当前面上全部 todo_write 更新条目（open 清单及其替换项）。
    const foldProtectedIds = (
      projected: ProjectedSessionEntry[],
      extra?: ReadonlySet<string>,
    ): Set<string> => {
      const set = new Set<string>(extra ?? [])
      try {
        const entries = toSpanEntries(projected, algorithm, estimate).entries
        for (const update of visibleTodoUpdates(entries)) {
          const id = entries[update.index]?.id
          if (id) set.add(id)
        }
      } catch {
        // 估算失败时至少保留调用方传入的保护条目；本轮折叠校验仍会 fail-closed 拒绝无效范围。
      }
      return set
    }

    pi.on('session_start', (_event, ctx) => {
      midBudget = null
      bindStore(ctx)
    })

    pi.on('agent_start', () => {
      imitationRetries = 0
      outputRecoveries = 0
      midBudget = null
      penroFold?.onUserTurn()
      // 跨用户回合将历史最大单轮增长按半衰减，防止早期某次超大读取永久扭曲后续预测。
      if (maxTurnGrowth > 0) maxTurnGrowth = Math.round(maxTurnGrowth * 0.5)
    })

    // ---- P1-C：Anthropic 次级 cache_control 断点，锁住已压缩边界前的前缀缓存 ----
    pi.on('before_provider_request', (event, ctx) => {
      if (ctx.model?.api !== 'anthropic-messages') return undefined
      if (!lastCompactedFrontierToolCallId && !hasActiveRecallHistory) return undefined
      const payload = asRecord(event.payload)
      if (!payload) return undefined
      const messages = payload.messages
      if (!Array.isArray(messages) || messages.length < 4) return undefined
      return injectAnthropicFrontierCacheBreakpoint(
        payload,
        lastCompactedFrontierToolCallId,
        cardMark,
      )
    })

    // ---- 阶段折叠（P2，PORTING #70）：请求前评估 Penro 经济门槛并注入临时 notice ----
    pi.on('context', (event, ctx) => {
      if (!options.isEnabled() || !penroFold?.enabled) return undefined
      try {
        bindStore(ctx)
        const projected = ctx.sessionManager.buildSessionProjection().entries
        if (projected.length === 0) return undefined
        const guardMode = options.appendOnlyGuard ?? 'auto'
        const projectedMessages = projected.flatMap((entry) => entry.messages)
        const guardReason = appendOnlyGuardReason(guardMode, ctx.model, [...projectedMessages, ...(event.messages ?? [])])
        if (guardReason) {
          penroFold.invalidateGrant()
          emitStateChange()
          emit('skip', { reason: 'append_only_guard', detail: guardReason })
          return undefined
        }
        const usage = ctx.getContextUsage()
        const latest = typeof usage?.tokens === 'number' && Number.isFinite(usage.tokens)
          ? usage.tokens
          : projected.reduce((sum, entry) => sum + entry.messages.reduce((s, m) => s + estimate(textOf((m as unknown as { content?: unknown }).content)), 0), 0)
        const notice = penroFold.prepareNotice(projected, latest, ctx.model, ctx.model?.id)
        emitStateChange()
        if (!notice) return undefined
        const messages = event.messages ?? []
        return {
          messages: [
            ...messages,
            { role: 'user', content: [{ type: 'text' as const, text: notice }], timestamp: Date.now() } as AgentMessage,
          ],
        }
      } catch (error) {
        penroFold.invalidateGrant()
        emit('skip', { reason: 'fold_notice_failed', error: error instanceof Error ? error.name : typeof error })
        return undefined
      }
    })

    pi.on('tool_result', (event, ctx) => {
      // 结算满 τ 窗口仍未被 spine_recall 命中的入站预归档项（负样本回灌经济核 Beta 先验）。
      let settledAny = false
      const settleWindow = Math.max(4, Math.round(economics.getTau()))
      for (const [ref, stepAdded] of pendingIngressRefs) {
        if (recallStepCounter - stepAdded >= settleWindow) {
          pendingIngressRefs.delete(ref)
          economics.observeOffload(false)
          settledAny = true
        }
      }
      if (settledAny) {
        economicsDirty = true
        emitStateChange()
      }

      if (!options.isEnabled() || options.ingressOffload !== true || process.env.SPINE_INGRESS_OFFLOAD === '0') {
        return undefined
      }
      bindStore(ctx)
      const idleMs = lastLlmActivityAt !== undefined ? Math.max(0, now() - lastLlmActivityAt) : 0
      const isCacheCold = lastLlmActivityAt !== undefined && idleMs >= coldCacheTtlMs
      const res = tryIngressOffload({
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: event.input,
        content: event.content,
        isError: event.isError,
        enabled: true,
        isCacheCold,
        latestTokens: lastHostTokens ?? 0,
        modelId: ctx.model?.id,
        modelCost: ctx.model?.cost,
        sidecarPath: store.sidecarPath,
        economics,
        store,
        estimateTokens: estimate,
      })
      if (!res.offloaded) return undefined
      hasActiveRecallHistory = true
      pendingIngressRefs.set(res.ref, recallStepCounter)
      economicsDirty = true
      emitStateChange()
      emit('ingress_offload', {
        toolName: event.toolName,
        ref: res.ref,
        originalTokens: res.originalTokens,
        previewTokens: res.previewTokens,
        savedTokens: res.savedTokens,
        thresholdTokens: res.thresholdTokens,
        qOffload: Number(res.qOffload.toFixed(4)),
        cacheCold: isCacheCold,
      })
      return { content: res.content }
    })

    // ---- spine_recall：把被卡片切掉的工具原文按卡片上的 ref 取回 ----
    // 注册在工厂主体（扩展加载期）：首轮的工具清单必须已经包含它，
    // 否则模型看到卡片上的 spine_recall 指针却无工具可调，只能重读源文件。
    const recallParameters = Type.Object({
      ref: Type.String({ description: "The entry id (or ingress:<toolCallId>) printed on the Spine card / ingress preview" }),
      toFile: Type.Optional(
        Type.Boolean({ description: 'Write the original to a file and return its path instead of returning it inline' }),
      ),
      offset: Type.Optional(
        Type.Number({ description: 'Optional 1-based start line for paged recall (default 1); with query it is the 1-based position in the filtered list (use the offset from the continuation hint)' }),
      ),
      limit: Type.Optional(
        Type.Number({ description: 'Optional max lines to return per page (default 160)' }),
      ),
      query: Type.Optional(
        Type.String({ description: 'Optional literal substring filter; returns matching lines with 1-line context' }),
      ),
      column: Type.Optional(
        Type.Number({ description: 'Optional 1-based start column for the first returned line; use nextColumn from the continuation hint to read the rest of an over-long line' }),
      ),
      action: Type.Optional(Type.Union([Type.Literal('read'), Type.Literal('find'), Type.Literal('fold')], {
        description: 'Action: read (default) retrieves archived output by ref; find searches completed context groups; fold folds completed stages ONLY when a <live_compact_notice> is present',
      })),
      queries: Type.Optional(Type.Array(Type.String(), {
        description: 'For action=find: 1-8 literal queries to search in completed context groups',
      })),
      changes: Type.Optional(Type.Array(Type.Object({
        start_id: Type.String({ description: 'First group ID from the live_compact_notice' }),
        end_id: Type.Optional(Type.String({ description: 'Optional last group ID; defaults to start_id' })),
        text: Type.Union([Type.String({ description: 'Summary replacing the completed stages' }), Type.Null({ description: 'Delete the completed stages without a summary' })], {
          description: 'Replacement summary text, or null to delete',
        }),
        correction: Type.Optional(Type.Boolean({ description: 'Experimental only: append a factual correction to one summary without rewriting it' })),
        override: Type.Optional(Type.Boolean({ description: 'Experimental only: rewrite one summary in place even without net saving' })),
      }), {
        description: 'For action=fold: ordered changes, 1-8 items',
      })),
    })
    const recallTool: ToolDefinition<typeof recallParameters, { found: boolean; reason?: string }> = {
      name: 'spine_recall',
      label: 'Spine Recall',
      description:
        '取回被 Spine 卡片、入站预归档或阶段折叠替换的工具原文存档，支持按行分页（offset/limit）、字面量过滤（query）与超长行按列续读（column）；ref 支持 fold:<uuid>#L12-L20 行段与 fold:index 索引。需要确切原文时，用卡片/预览给出的 ref 调用本工具，不要重新读取源文件。action=find 可在已完成上下文组中查找；仅当出现 <live_compact_notice> 时，单独调用 action=fold 折叠已完成阶段（changes 用 notice 列出的 ID 与摘要文本）。',
      promptSnippet: 'spine_recall: get back archived tool output by ref (supports offset/limit/query)',
      promptGuidelines: [
        'When a Spine extract card or ingress preview cut tool output you still need, call spine_recall with the ref (optionally with offset/limit/query) instead of re-reading the source file.',
      ],
      parameters: recallParameters,
      async execute(_toolCallId, params, _signal, _onUpdate, toolCtx: ExtensionToolContext) {
        bindStore(toolCtx)
        const action = params.action ?? 'read'
        if (action === 'find') {
          try {
            const projected = toolCtx.sessionManager.buildSessionProjection().entries
            const items = projected
              .filter((entry) => entry.messages.length === 1 && entry.sourceEntry.id)
              .map((entry) => ({ sourceId: entry.sourceEntry.id, message: entry.messages[0] as unknown as { role?: string; content?: unknown } }))
            const queries = params.queries ?? (typeof params.query === 'string' && params.query.length > 0 ? [params.query] : [])
            if (!Array.isArray(queries) || queries.length === 0 || queries.length > 8
              || queries.some((q) => typeof q !== 'string' || q.trim().length === 0 || q.length > 512)) {
              return { content: [{ type: 'text', text: 'find 需要 1–8 个非空字面量查询（queries）。' }], details: { found: false, reason: 'invalid_query' } }
            }
            const groups = groupsOf(items)
            const latestUser = groups.map((g) => g.kind).lastIndexOf('user')
            const matches: Array<{ id: string; tokens: number; cue: string }> = []
            for (const [index, group] of groups.entries()) {
              if (!group.complete || index >= latestUser) continue
              if (matches.length >= 20) break
              const text = group.messages.map((m) => textOf(m.content)).join('\n')
              const at = queries.map((q) => text.indexOf(q)).find((pos) => pos >= 0)
              if (at !== undefined) {
                matches.push({ id: group.id, tokens: group.tokens, cue: text.slice(Math.max(0, at - 35), Math.max(0, at - 35) + 160) })
              }
            }
            return {
              content: [{ type: 'text', text: JSON.stringify({ matches, ...(matches.length >= 20 ? { hint: '20 matches reached. Narrow the query or specify a target and line range.' } : {}) }) }],
              details: { found: matches.length > 0 },
            }
          } catch (error) {
            return { content: [{ type: 'text', text: 'find 失败: ' + (error instanceof Error ? error.message : String(error)) }], details: { found: false, reason: 'find_failed' } }
          }
        }
        if (action === 'fold') {
          try {
            if (!penroFold?.enabled || options.stageFold !== true) throw Error('Stage fold disabled')
            if (!options.isEnabled()) throw Error('Live Compact disabled')
            const projected = toolCtx.sessionManager.buildSessionProjection().entries
            const guardReason = appendOnlyGuardReason(options.appendOnlyGuard ?? 'auto', toolCtx.model, projected.flatMap((entry) => entry.messages))
            if (guardReason) throw Error('Append-only reasoning guard: ' + guardReason)
            if (!Array.isArray(params.changes)) throw Error('Expected 1–8 changes')
            const changes: FoldChange[] = params.changes.map((change) => {
              if (!change || typeof change !== 'object') throw Error('Invalid change')
              const record = change as { start_id?: unknown; end_id?: unknown; text?: unknown; correction?: unknown; override?: unknown }
              if (typeof record.start_id !== 'string' || record.start_id.length === 0) throw Error('Invalid change start_id')
              if (record.end_id !== undefined && typeof record.end_id !== 'string') throw Error('Invalid change end_id')
              if (record.text !== null && typeof record.text !== 'string') throw Error('Invalid change text')
              if (record.correction !== undefined && typeof record.correction !== 'boolean') throw Error('Invalid change correction')
              if (record.override !== undefined && typeof record.override !== 'boolean') throw Error('Invalid change override')
              return {
                start_id: record.start_id,
                ...(typeof record.end_id === 'string' ? { end_id: record.end_id } : {}),
                text: record.text as string | null,
                ...(record.correction === true ? { correction: true } : {}),
                ...(record.override === true ? { override: true } : {}),
              }
            })
            const result = penroFold.queueFold(_toolCallId, changes, projected, { protectedEntryIds: foldProtectedIds(projected) })
            emitStateChange()
            return {
              content: [{ type: 'text', text: JSON.stringify({ queued: result.queued, targets: result.targets }) }],
              details: { found: true },
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            emit('skip', { reason: 'fold_rejected', detail: message.slice(0, 120) })
            return { content: [{ type: 'text', text: 'Fold rejected: ' + message }], details: { found: false, reason: 'fold_rejected' } }
          }
        }
        // Proma 替代（PORTING #48）：保留 {text, found} 契约，另给机器可判 reason
        // （missing / corrupt / conflict / unreadable / write_failed）。取回失败一律走
        // 文本答复，不抛错：工具层异常会让整个 turn 失败。
        // 折叠目录行段语法：fold:<uuid>#L12-L20（或 #L12）映射到现有 offset/limit 分页。
        let readRef = params.ref
        let readOffset = params.offset
        let readLimit = params.limit
        const fragment = /^(.+)#L(\d+)(?:-L?(\d+))?$/.exec(readRef)
        if (fragment) {
          const start = Number(fragment[2])
          const end = Number(fragment[3] ?? fragment[2])
          if (Number.isSafeInteger(start) && start >= 1 && Number.isSafeInteger(end) && end >= start) {
            readRef = fragment[1] ?? readRef
            if (readOffset === undefined) readOffset = start
            if (readLimit === undefined) readLimit = end - start + 1
          }
        }
        if (readRef === 'fold:index') {
          const folds = store.list(1000).filter((item) => item.id.startsWith('fold:') && !item.id.endsWith(':catalog'))
          const lines = folds.map((item) => `- ${item.id} [${item.label}] → ${item.id}:catalog`)
          return {
            content: [{ type: 'text', text: `阶段折叠索引（共 ${lines.length} 个）：\n${lines.join('\n') || '（暂无阶段折叠）'}` }],
            details: { found: lines.length > 0 },
          }
        }
        const result = recallStoreResult(store, readRef, {
          toFile: params.toFile === true,
          offset: readOffset,
          limit: readLimit,
          query: params.query,
          column: params.column,
        })
        if (result.found) {
          const hitRef = result.resolvedRef ?? params.ref
          if (hitRef.startsWith('ingress:')) {
            const stepAdded = pendingIngressRefs.get(hitRef)
            if (stepAdded !== undefined) {
              // 窗口内命中：正样本 + 按实测复用距离更新 τ（不是 archive-miss boost）。
              pendingIngressRefs.delete(hitRef)
              economics.observeOffload(true)
              economics.observeReuse(Math.max(1, recallStepCounter - stepAdded), false)
            } else {
              // 迟回读（满窗结算后才读，或进程重启后 pending 丢失）：按归档未命中 boost τ。
              economics.observeReuse(0, true)
            }
          } else {
            const maskStep = maskedEntrySteps.get(hitRef)
            if (maskStep !== undefined) {
              economics.observeReuse(Math.max(1, recallStepCounter - maskStep), false)
            }
          }
          economicsDirty = true
          emitStateChange()
        }
        return {
          content: [{ type: 'text', text: result.text }],
          details: result.reason
            ? { found: result.found, reason: result.reason }
            : { found: result.found },
        }
      }
    }
    pi.registerTool(recallTool)

    /** 截断轮的统一日志出口：事件名与 reason 保持旧口径（`skip` / `length_stop`），细分原因放 `detail`。 */
    const skipOutputLength = (detail: string, fields: LiveCompactEventFields = {}): undefined => {
      emit('skip', { reason: 'length_stop', detail, ...fields })
      return undefined
    }

    /**
     * 输出触顶恢复：两段式续接。
     *
     * ## 与 Pi 原生恢复的互斥
     *
     * Pi（`pi-ai/dist/utils/overflow.js`）自己只有两条截断恢复路径：
     * 1. `isRecoverableLength`：`stopReason === 'length'` 且 `usage.output < 模型原始 maxTokens`，
     *    agent-session 做一次有界压缩重试；
     * 2. `isContextOverflow`：`length` + `usage.output === 0` + 输入已到窗口 99%，走压缩重试。
     * 两条都要求 `usage.output < maxTokens`。本函数只在 `usage.output >= maxTokens` 时注入，
     * 与两者严格互补，不可能与宿主恢复同时作用于同一条消息。
     * 工具调用截断由 `pi-agent-core` 的 `failToolCallsFromTruncatedMessage` 处理，并因此让
     * agent loop 自然再走一轮；我们遇到 toolCall 块就不再注入，避免重复续轮。
     * Pi 的原生恢复在 `_checkCompaction`（agent run 结束后）才评估，而我们 `continue: true` 会让
     * run 继续，原消息被新消息接管，也不会两边都反应。
     *
     * ## 触发矩阵（全部满足才注入）
     *
     * - `outcome === 'completed'`（由调用方已保证）；`stopReason === 'length'`（同上）；
     * - 未 abort：`ctx.signal?.aborted` 为假；
     * - 消息不含 `toolCall` 块（否则交给 Pi 自然续轮）；
     * - 无排队输入：`ctx.hasPendingMessages()` 为假且 `event.context.pendingMessages` 为空；
     * - 用量可读：`usage.output` 是有限数；
     * - 模型可解析：按 assistant 的 `provider`/`model` 双匹配在 `ctx.model` 或
     *   `ctx.modelRegistry.getAll()` 里找到有限正数 `maxTokens`（与 Pi `_modelForMessage` 同口径）；
     * - 真正打满：`usage.output >= maxTokens`。
     *
     * 不满足时一律保持原行为（不返回草案，让位 Pi 原生恢复），并按 `detail` 细分原因。
     * 每次 agent run 最多注入 2 次（`MAX_OUTPUT_RECOVERIES`），达上限只记
     * `output_recovery_cap`，不再 `continue`。
     */
    const handleOutputLengthStop = (
      event: TurnEndEvent,
      ctx: ExtensionContext,
    ): TurnEndHandled | undefined => {
      const message = event.message
      if (message.role !== 'assistant') return skipOutputLength('not_assistant')
      // 中止轮里的 length 只是被 abort 截下来的，不是模型的真实收尾。
      if (ctx.signal?.aborted) return skipOutputLength('aborted')
      if (readToolCalls(message).length > 0) return skipOutputLength('tool_calls')
      if (hasPendingUserInput(event, ctx)) return skipOutputLength('pending_input')

      const outputTokens = asRecord(message.usage)?.output
      if (typeof outputTokens !== 'number' || !Number.isFinite(outputTokens)) {
        return skipOutputLength('usage_unknown')
      }
      // output === 0 是 Pi 的上下文溢出分支（input 已到 99% 窗口），必须让位。
      if (outputTokens <= 0) {
        return skipOutputLength('output_zero_overflow', { outputTokens })
      }
      const maxTokens = resolveMessageMaxTokens(ctx, message)
      if (maxTokens === null) return skipOutputLength('model_unknown', { outputTokens })
      // 输出没打满就被截断：Pi 的 recoverableLength 会做一次有界压缩重试。
      if (outputTokens < maxTokens) {
        return skipOutputLength('output_below_max', { outputTokens, maxTokens })
      }

      const attempt = outputRecoveries
      if (attempt >= MAX_OUTPUT_RECOVERIES) {
        emit('output_recovery_cap', { attempt, outputTokens, maxTokens })
        return skipOutputLength('recovery_cap', { attempt, outputTokens, maxTokens })
      }
      // 第二次恢复只针对“已经恢复过、还是只输出思考”的形态；只要出现正文或工具调用，
      // 说明模型已经在正常推进，再注入只会抢走它的下一步。
      if (attempt > 0 && !isThinkingOnly(message)) {
        return skipOutputLength('recovery_final_shape', { attempt, outputTokens, maxTokens })
      }
      if (attempt > 0) {
        const interrupted = inputSinceRecoveryReason(event)
        if (interrupted !== null) {
          return skipOutputLength('recovery_final_interrupted', { attempt, interrupted })
        }
      }

      const kind = attempt === 0 ? 'output-recovery' : 'output-recovery-final'
      const recovery: CustomMessageEntryDraft = {
        type: 'custom_message',
        customType: kind === 'output-recovery' ? OUTPUT_RECOVERY_CUSTOM_TYPE : OUTPUT_RECOVERY_FINAL_CUSTOM_TYPE,
        content: kind === 'output-recovery' ? OUTPUT_RECOVERY_INSTRUCTION : OUTPUT_RECOVERY_FINAL_INSTRUCTION,
        display: false,
        // 版本化 details：下一轮的边界分类器靠它把这条注入认成“自家”（可跨），
        // 否则同正文的第三方注入会被当成系统指令跨越用户边界。
        details: buildSelfInjectedDetails(kind),
      }
      outputRecoveries += 1
      // `output_recovery` 记录的是「注入请求」，不是「已送达」：草案还要过宿主的边界门
      // （`_commitBoundaryDrafts` 与 `_buildBoundaryContext` 的 canContinue 校验），被拒时只有
      // Pi 侧的扩展错误通道有痕迹，本事件依然已写入。排障时以 maintenance/terminal 的 result
      // 与随后 turn_end 的输出形态交叉核对，不要把这行当成“模型已看到恢复指令”。
      emit('output_recovery', { attempt: attempt + 1, outputTokens, maxTokens, kind })
      // 恢复注入的这趟不切割（与模仿拦截同语义）：压力留到下一次 turn_end。
      // `continue: true` 让 Pi 在同一个 agent run 内再发一次请求；末条 assistant 后追加
      // custom_message 会在 `_buildBoundaryContext` 里投影成末条 user，canContinue 为真。
      return { entries: [recovery], continue: true, result: 'recovered' }
    }

    // ---- turn_end：压力判定 → 冷却 → engine → 选段 → 草案 ----
    pi.on('turn_end', (event: TurnEndEvent, ctx: ExtensionContext) => {
      // 开关关闭时本轮零行为：连维护事件也不落，保持“关掉即完全回到宿主”的语义。
      if (!options.isEnabled()) return undefined
      // 维护事件对（PORTING #47）：每个 turn_end 一个 operationId，必有 started/terminal 配对。
      // terminal 的 result 口径：completed（出了草案或拦截）/ recovered（输出恢复注入）/
      // skipped（本轮零草案）/ failed（处理器抛错，已被兜住）。
      const operationId = randomUUID()
      const counters: MaintenanceCounters = { cuts: 0 }
      emit('maintenance', {
        operation: LIVE_COMPACT_OPERATION,
        operationId,
        phase: 'started',
        turnIndex: event.turnIndex,
      })
      try {
        const handled = handleTurnEnd(event, ctx, counters)
        emit('maintenance', {
          operation: LIVE_COMPACT_OPERATION,
          operationId,
          phase: 'terminal',
          turnIndex: event.turnIndex,
          result: handled?.result ?? 'skipped',
          cuts: counters.cuts,
          midTurn: Array.isArray(event.toolResults) && event.toolResults.length > 0,
          ...(typeof event.turnIndex === 'number' ? { step: event.turnIndex + 1 } : {}),
        })
        if (!handled) return undefined
        return handled.continue === true
          ? { entries: handled.entries, continue: true }
          : { entries: handled.entries }
      } catch (error) {
        // 先落 failed 终态，再把异常继续抛给 Pi：`ExtensionRunner.emitBoundary` 自带 catch，
        // 会走 `emitError` 记一条扩展错误（路径/栈完整），与本轮无草案的返回值语义一致。
        emit('maintenance', {
          operation: LIVE_COMPACT_OPERATION,
          operationId,
          phase: 'terminal',
          turnIndex: event.turnIndex,
          result: 'failed',
          cuts: counters.cuts,
          error: error instanceof Error ? error.name : typeof error,
        })
        throw error
      }
    })

    /**
     * turn_end 的实际处理体（把早退路径从事件外壳里拆出来，让维护事件能统一收尾）。
     *
     * 返回值语义与旧实现一致：`undefined` = 本轮不返回任何草案。
     */
    const handleTurnEnd = (
      event: TurnEndEvent,
      ctx: ExtensionContext,
      counters: MaintenanceCounters,
    ): TurnEndHandled | undefined => {
      bindStore(ctx)

      // 借鉴 MerkyorLynn/pi-live-compact 0.1.4：中止/错误轮不做任何上下文重写；
      // 截断轮（length）先试输出恢复（PORTING #47），不适用时仍然交给 Pi 溢出恢复。
      if (event.outcome !== 'completed') {
        emit('skip', { reason: event.outcome === 'aborted' ? 'outcome_aborted' : 'outcome_error' })
        return undefined
      }
      if (event.message.role === 'assistant' && event.message.stopReason === 'length') {
        return handleOutputLengthStop(event, ctx)
      }

      // 卡片模仿拦截：模型把卡片格式当成自己的回复输出时（真实故障里还会顺带虚构
      // 测试/委派结果），换掉正文并强制继续一轮。本趟不做切割，压力留到下一次 turn_end。
      const interception = interceptCardImitation(event, emit, imitationRetries, cardMark)
      if (interception) {
        if (interception.forced) imitationRetries += 1
        return { ...interception.result, result: 'completed' }
      }

      // 读取本轮 LLM usage 里的 cacheRead，判定在本次结束前是否处于冷缓存；随后再更新活动时间戳与缓存读数。
      const rawCacheRead = asRecord((event.message as unknown as { usage?: unknown }).usage)?.cacheRead
      const currentCacheRead = typeof rawCacheRead === 'number' && Number.isFinite(rawCacheRead)
        ? rawCacheRead
        : undefined
      const idleMs = lastLlmActivityAt !== undefined ? Math.max(0, now() - lastLlmActivityAt) : 0
      const isCacheCold = (lastLlmActivityAt !== undefined && idleMs >= coldCacheTtlMs)
        || (observedLlmTurns > 0 && lastCacheReadTokens === 0)
      const updateTurnObservation = (nextHostTokens?: number, forceEmitState = true): void => {
        lastLlmActivityAt = now()
        observedLlmTurns += 1
        recallStepCounter += 1
        if (currentCacheRead !== undefined) lastCacheReadTokens = currentCacheRead
        if (nextHostTokens !== undefined) {
          lastHostTokens = nextHostTokens
          economics.observeStep(nextHostTokens)
          // 步长统计也要落盘：否则无掩码/回读事件的会话重启后刹车统计退回先验。
          economicsDirty = true
        }
        if (forceEmitState) emitStateChange()
      }

      const usage = ctx.getContextUsage()
      const projected = event.context.contextEntries
      // 按条目 id 反查原始投影：图片保留要拿到 toolResult 消息的真实 image 块。
      const projectedById = new Map(projected.map((item) => [item.sourceEntry.id, item]))
      const projection = toSpanEntries(projected, algorithm, estimate)
      // ---- 阶段折叠落地（P2，PORTING #70）：pendingFold 优先于本地小切，本轮不再叠加切段 ----
      if (options.stageFold === true && penroFold?.hasPending) {
        const guardAtLanding = appendOnlyGuardReason(options.appendOnlyGuard ?? 'auto', ctx.model, projected.flatMap((entry) => entry.messages))
        if (guardAtLanding) {
          penroFold.dropPending()
          emit('skip', { reason: 'append_only_guard', detail: guardAtLanding })
        } else {
        const protectedForFold = foldProtectedIds(
          projected,
          options.protectCurrentTurn !== false
            ? new Set<string>([event.messageEntryId, ...event.toolResultEntryIds])
            : undefined,
        )
        const folded = penroFold.drainPending(projected, protectedForFold)
        if (folded) {
          emitStateChange()
          return { entries: folded.drafts, result: 'completed' }
        }
        }
      }
      // 上游 1.1.20：带非空 toolResults 的 turn_end 是一次 run 内的步骤边界（中途）；
      // 末轮（toolResults 为空）才是本轮结束。观测状态两边都更新，turnBase/maxTurnGrowth
      // 只在终轮更新（PORTING #64）。
      const midRun = Array.isArray(event.toolResults) && event.toolResults.length > 0
      if (!midRun) midBudget = null
      // 借鉴 0.1.4：用量未知时 fail-closed。文本估算与实际 tokenizer 偏差不可控，
      // 宁可交给官方压缩，也不按猜测的水位切割。
      if (typeof usage?.tokens !== 'number') {
        if (midRun) updateTurnObservation()
        emit('skip', { reason: 'usage_unknown' })
        return undefined
      }
      const hostTotal = usage.tokens
      if (hostTotal < thresholds.minPressureTokens) {
        updateTurnObservation(hostTotal, resumeState !== undefined || options.onStateChange !== undefined)
        if (!midRun) turnBase = hostTotal
        emit('skip', { reason: 'below_pressure', hostTokens: hostTotal, minPressureTokens: thresholds.minPressureTokens })
        return undefined
      }
      if (hostTotal >= thresholds.bigGateTokens) {
        updateTurnObservation(hostTotal)
        emit('skip', { reason: 'big_gate', hostTokens: hostTotal, bigGateTokens: thresholds.bigGateTokens })
        return undefined
      }

      // 官方压缩冷却：新落地的压缩让过一刀，避免把它的摘要立刻卷进 spine 卡片；
      // 首次观测到（含“本来就有摘要”的恢复会话）只建基线，不让行。
      const official = algorithm.latestOfficialCompaction(projected)
      if (official) {
        lastOfficialCompactionId = official.id
        lastOfficialCompactionAt = official.time
      }
      if (compactionTracker.observe(official)) {
        updateTurnObservation(hostTotal)
        emit('skip', { reason: 'cooldown', phase: 'baseline', hostTokens: hostTotal })
        return undefined
      }
      if (algorithm.inCooldownWindow(official, thresholds.cooldownMs, now())) {
        updateTurnObservation(hostTotal)
        emit('skip', { reason: 'cooldown', phase: 'window', hostTokens: hostTotal })
        return undefined
      }

      const resolution = resolveEngineForContext(ctx, algorithm)
      const engine = resolution.engine
      const cloud = engine !== 'local'

      // 经济门控启用时，外层静态迟滞 hold 必须让位：持有区间 [minPressure, effectiveUrgent)
      // 的每轮都要走到 planner 的 ROI 分支才能累积租金、感知定价悬崖/物理刹车；
      // 否则 cache_warm_hold 在静态 urgent 线前短路，经济核全部失效。
      // 关闭时（spine_cards / economicsGate=false / env 急停）保留原静态迟滞行为。
      const economicsGateActive = strategy === 'observation_masking'
        && options.economicsGate !== false
        && process.env.SPINE_ECONOMICS_GATE !== '0'

      // 上游 1.1.20 轮中小切（PORTING #64）：只在 Spine 段落卡片模式下替换轮中全量维护；
      // observation_masking 保持既有步骤级瘦身行为不变。
      if (midRun && strategy === 'spine_cards') {
        const finishMidRun = (nextHostTokens: number = hostTotal): TurnEndHandled | undefined => {
          updateTurnObservation(nextHostTokens)
          return undefined
        }
        if (options.midTurn === false || process.env.SPINE_MID_TURN === '0') {
          emit('skip', { reason: 'mid_turn_disabled', hostTokens: hostTotal })
          return finishMidRun()
        }
        const step = typeof event.turnIndex === 'number'
          && Number.isSafeInteger(event.turnIndex) && event.turnIndex >= 0
          ? event.turnIndex + 1
          : -1
        if (step === 1) midBudget = null
        if (step < 1) return finishMidRun()
        const budget = midBudget ?? (midBudget = { nextStep: 1, charges: [], after: null })
        if (step < budget.nextStep) return finishMidRun()
        const charges = budget.charges.filter((charge) => step - charge.step < algorithm.MID_TURN_WINDOW)
        const spent = charges.reduce((sum, charge) => sum + charge.rewrite, 0)
        if (charges.length >= algorithm.MID_TURN_MAX_CUTS || spent >= algorithm.MID_TURN_REWRITE_LIMIT) {
          emit('skip', {
            reason: 'mid_turn_budget',
            hostTokens: hostTotal,
            cuts: charges.length,
            spent,
          })
          return finishMidRun()
        }
        if (budget.after !== null && hostTotal < budget.after + algorithm.MID_TURN_MIN_GAIN) {
          emit('skip', { reason: 'mid_turn_gain_wait', hostTokens: hostTotal, lastAfter: budget.after })
          return finishMidRun()
        }
        if (!(hostTotal >= thresholds.urgentTokens && hostTotal >= thresholds.minPressureTokens
          && hostTotal > thresholds.keepRoundTokens && hostTotal < thresholds.bigGateTokens)) {
          return finishMidRun()
        }
        // 尝试本身消耗步间隔；只有成功落刀才计入重写预算（与上游逐条同义）。
        budget.charges = charges
        budget.nextStep = step + algorithm.MID_TURN_STEP_GAP
        const protectCurrentTurn = options.protectCurrentTurn !== false
        const protectedEntryIds = protectCurrentTurn
          ? new Set<string>([event.messageEntryId, ...event.toolResultEntryIds])
          : undefined
        const execution = executeCompactionRun({
          projected,
          projectedById,
          projection,
          hostTotal,
          engine,
          resolutionSource: resolution.source,
          drain: true,
          isCacheCold,
          cacheReadTokens: currentCacheRead ?? lastCacheReadTokens,
          protectedEntryIds,
          counters,
          preRequest: false,
          midTurn: true,
          midTurnSpent: spent,
          midTurnCwd: typeof ctx.cwd === 'string' ? ctx.cwd : undefined,
          modelId: ctx.model?.id,
          modelCost: ctx.model?.cost,
        })
        if (execution.drafts.length === 0 || execution.midTurnPrefix === undefined) {
          return finishMidRun()
        }
        budget.after = Math.max(0, execution.simulatedTotal)
        budget.charges.push({ step, rewrite: Math.max(0, budget.after - execution.midTurnPrefix) })
        return {
          entries: execution.drafts,
          result: 'completed',
        }
      }

      const growth = Math.max(0, hostTotal - (turnBase ?? hostTotal))
      maxTurnGrowth = Math.max(maxTurnGrowth, growth)

      // Bug #1 修正：默认 ratio 模式（keepRoundTokens <= minPressureTokens）改用双水位迟滞状态机；
      // 热缓存位于 [minPressureTokens, urgentTokens) 区间内不打穿前缀，直到逼近/超过 urgentTokens
      // 或进入冷缓存窗口才一次性 batch 压回到 keepRoundTokens。origin 绝对值模式保留上游公式。
      const coldTrigger = isCacheCold && hostTotal >= thresholds.minPressureTokens
      const projectedUrgent = maxTurnGrowth > 0 && hostTotal + maxTurnGrowth >= thresholds.urgentTokens
      if (cloud && isHysteresisMode && !economicsGateActive && hostTotal < thresholds.urgentTokens && !projectedUrgent && !coldTrigger) {
        turnBase = hostTotal
        updateTurnObservation(hostTotal)
        emit('skip', {
          reason: 'cache_warm_hold',
          hostTokens: hostTotal,
          urgentTokens: thresholds.urgentTokens,
          cacheReadTokens: currentCacheRead ?? lastCacheReadTokens,
        })
        return undefined
      }

      const projectedOver = maxTurnGrowth > 0 && hostTotal + maxTurnGrowth > thresholds.keepRoundTokens
      // 上游 1.1.16（#80）：projected drain 仍是云端专属，但紧急线对每条引擎都生效——
      // 本地端点在总量达到紧急线（且高于收尾目标）时同样进入 drain。
      // 保留既有 cache_warm_hold 迟滞与双水位 gating：本地/绝对值模式不经过它，行为不变。
      const drain = engine === 'local'
        ? hostTotal >= thresholds.urgentTokens && hostTotal > thresholds.keepRoundTokens
        : (isHysteresisMode ? true : (projectedOver || hostTotal >= thresholds.urgentTokens))

      const protectCurrentTurn = options.protectCurrentTurn !== false
      const protectedEntryIds = protectCurrentTurn
        ? new Set<string>([event.messageEntryId, ...event.toolResultEntryIds])
        : undefined

      const execution = executeCompactionRun({
        projected,
        projectedById,
        projection,
        hostTotal,
        engine,
        resolutionSource: resolution.source,
        drain,
        isCacheCold,
        cacheReadTokens: currentCacheRead ?? lastCacheReadTokens,
        protectedEntryIds,
        counters,
        preRequest: false,
        modelId: ctx.model?.id,
        modelCost: ctx.model?.cost,
      })

      turnBase = execution.simulatedTotal
      updateTurnObservation(execution.simulatedTotal)

      if (execution.drafts.length === 0) return undefined
      return { entries: execution.drafts, result: 'completed' }
    }

    /** 统一执行一次上下文压缩规划（供 turn_end 与冷缓存请求前预压缩共用）。 */
    const executeCompactionRun = (params: {
      projected: ProjectedSessionEntry[]
      projectedById: Map<string, ProjectedSessionEntry>
      projection: SpanProjection
      hostTotal: number
      engine: Engine
      resolutionSource: string
      drain: boolean
      isCacheCold: boolean
      cacheReadTokens: number | undefined
      protectedEntryIds: ReadonlySet<string> | undefined
      counters: MaintenanceCounters
      preRequest: boolean
      midTurn?: boolean
      midTurnSpent?: number
      midTurnCwd?: string
      modelId?: string
      modelCost?: {
        input?: number
        output?: number
        cacheRead?: number
        cacheWrite?: number
      }
    }): { drafts: ContextEditEntryDraft[]; simulatedTotal: number; midTurnPrefix?: number } => {
      const {
        projected,
        projectedById,
        projection,
        hostTotal,
        engine,
        resolutionSource,
        drain,
        isCacheCold,
        cacheReadTokens,
        protectedEntryIds,
        counters,
        preRequest,
      } = params
      const midTurn = params.midTurn === true
      const untrustedBoundaryIds = projection.untrustedBoundaryIds

      // ---- P2-A：L1 Observation Masking 路径（保留完整对话骨架，只瘦身旧 toolResult） ----
      if (strategy === 'observation_masking') {
        const useEconomicsGate = options.economicsGate !== false && process.env.SPINE_ECONOMICS_GATE !== '0'
        // PORTING #69：Penro 模型保守度 lambda（paper-v1 固定 1；auto 把 Flash 等轻量模型识别为 2）。
        const penroLambda = options.penroPreset === 'paper-v1'
          ? 1
          : resolveModelConservatism(params.modelId, options.foldConservatism ?? 'auto').lambda
        const rates = useEconomicsGate
          ? resolveModelPriceRates({ modelId: params.modelId, cost: params.modelCost })
          : undefined
        const multipliers = rates ? computeRateMultipliers(rates, isCacheCold) : undefined
        const cliffInfo = useEconomicsGate
          ? economics.computeEffectiveUrgent({
              urgentTokens: thresholds.urgentTokens,
              usableWindow: contextWindow,
              pricingCliffTokens: rates?.pricingCliffTokens,
            })
          : undefined
        const qOffload = useEconomicsGate ? economics.getOffloadProbability() : undefined
        const tau = useEconomicsGate ? economics.getTau() : undefined
        const maskPlan = planObservationMaskingBatch({
          projected,
          hostTokens: hostTotal,
          targetTokens: thresholds.keepRoundTokens,
          urgentTokens: cliffInfo?.effectiveUrgent ?? thresholds.urgentTokens,
          contextWindow,
          keepRounds: thresholds.keepRounds,
          keepImageRounds: 2,
          isCacheCold,
          ...(useEconomicsGate && multipliers && cliffInfo
            ? {
                economicsGate: {
                  effectiveUrgent: cliffInfo.effectiveUrgent,
                  kRewrite: multipliers.kRewrite,
                  kRtSlice: economics.computeReworkCost(multipliers, hostTotal, 0),
                  qRecall: qOffload ?? 0,
                  tau: tau ?? 1,
                  rentMask: economics.getRentMask(),
                  lambda: penroLambda,
                  kIn: multipliers.kIn,
                },
              }
            : {}),
          protectedEntryIds,
          untrustedBoundaryIds,
          estimateTokens: estimate,
          isToolFailure,
          callCommand: algorithm.callCommand,
          callFilePath: algorithm.callFilePath,
        })
        const economicsTelemetry = useEconomicsGate && cliffInfo
          ? {
              effectiveUrgent: cliffInfo.effectiveUrgent,
              cliffActive: cliffInfo.cliffActive,
              ...(maskPlan.cacheRewriteCost !== undefined ? { cacheRewriteCost: maskPlan.cacheRewriteCost } : {}),
              ...(maskPlan.rentMask !== undefined ? { rentMask: maskPlan.rentMask } : {}),
              ...(qOffload !== undefined ? { qOffload: Number(qOffload.toFixed(4)) } : {}),
              ...(tau !== undefined ? { tau: Number(tau.toFixed(2)) } : {}),
              ...(maskPlan.elasticHeld !== undefined ? { elasticHeld: maskPlan.elasticHeld } : {}),
            }
          : {}
        if (!maskPlan.ok) {
          if (useEconomicsGate && !isCacheCold && maskPlan.reason === 'insufficient_cache_roi' && maskPlan.savedTokens > 0
            && hostTotal < (maskPlan.effectiveUrgent ?? thresholds.urgentTokens)) {
            economics.addRentMask(maskPlan.savedTokens)
            economicsDirty = true
            emitStateChange()
          }
          emit('skip', {
            reason: maskPlan.reason,
            strategy,
            hostTokens: hostTotal,
            savedTokens: maskPlan.savedTokens,
            minRequiredSaved: maskPlan.minRequiredSaved,
            invalidatedSuffixTokens: maskPlan.invalidatedSuffixTokens,
            cacheCold: isCacheCold,
            cacheReadTokens,
            ...economicsTelemetry,
            ...(preRequest ? { phase: 'cold_cache_pre_request' } : {}),
          })
          return { drafts: [], simulatedTotal: hostTotal }
        }
        if (useEconomicsGate) {
          economics.resetRentMask()
          economicsDirty = true
          emitStateChange()
        }
        const boundaryTarget = maskPlan.drafts.find((draft) => untrustedBoundaryIds.has(draft.targetId))
        if (boundaryTarget) {
          emit('skip', {
            reason: 'untrusted_custom_draft',
            strategy,
            targetId: boundaryTarget.targetId,
          })
          return { drafts: [], simulatedTotal: hostTotal }
        }
        if (maskPlan.recallItems.length > 0) {
          const archived = store.putMany(maskPlan.recallItems)
          if (!archived.ok) {
            emit('skip', {
              reason: recallFailureEventReason(archived.reason),
              strategy,
              ...(archived.detail ? { detail: archived.detail } : {}),
            })
            return { drafts: [], simulatedTotal: hostTotal }
          }
          hasActiveRecallHistory = true
        }
        const spans: LiveCompactCutSpanRecord[] = maskPlan.spans.map((span) => ({
          cardEntryId: span.entryId,
          omittedEntryIds: [],
          spanTokens: span.originalTokens,
          cardTokens: span.maskedTokens,
          savedTokens: span.savedTokens,
          recallRefs: span.recalled ? [span.entryId] : (span.ingressRef !== undefined ? [span.ingressRef] : []),
          pointerOnly: true,
          turn: null,
          ...(span.releasedImages > 0 ? { mergedImageCount: span.releasedImages } : {}),
        }))
        counters.cuts = maskPlan.drafts.length
        lastCompactedFrontierEntryId = maskPlan.frontierEntryId
        if (maskPlan.frontierToolCallId) lastCompactedFrontierToolCallId = maskPlan.frontierToolCallId
        hasActiveRecallHistory = true
        // 记录掩码步数：spine_recall 命中这些条目时按实测距离更新 τ（有界，防长会话无界增长）。
        for (const span of maskPlan.spans) {
          maskedEntrySteps.set(span.entryId, recallStepCounter)
        }
        while (maskedEntrySteps.size > 1000) {
          const oldest = maskedEntrySteps.keys().next().value
          if (oldest === undefined) break
          maskedEntrySteps.delete(oldest)
        }

        if (options.onCut) {
          options.onCut({
            sessionId: options.sessionId,
            engine,
            engineSource: resolutionSource,
            hostTokens: hostTotal,
            simulatedTokens: maskPlan.simulatedTokens,
            savedTokens: maskPlan.savedTokens,
            drain,
            spans,
            at: now(),
            strategy,
            cacheCold: isCacheCold,
            cacheReadTokens,
            invalidatedSuffixTokens: maskPlan.invalidatedSuffixTokens,
            ...(preRequest ? { preRequest: true } : {}),
          })
        }
        emit('cut', {
          hostTokens: hostTotal,
          simulatedTokens: maskPlan.simulatedTokens,
          savedTokens: maskPlan.savedTokens,
          drain,
          cuts: maskPlan.drafts.length,
          engine,
          engineSource: resolutionSource,
          strategy,
          cacheCold: isCacheCold,
          cacheReadTokens,
          invalidatedSuffixTokens: maskPlan.invalidatedSuffixTokens,
          ...economicsTelemetry,
          ...(preRequest ? { phase: 'cold_cache_pre_request' } : {}),
        })
        return { drafts: maskPlan.drafts, simulatedTotal: maskPlan.simulatedTokens }
      }

      // ---- spine_cards 路径（含 P0 全部 Bug 修复与动态 Cache ROI 门控） ----
      let work = projection.entries
      let simulatedTotal = hostTotal
      const drafts: ContextEditEntryDraft[] = []
      const spans: LiveCompactCutSpanRecord[] = []
      let cuts = 0
      let firstCutSuffixTokens = 0

      const enableMonotonicFloor = isHysteresisMode && thresholds.minPressureTokens > 4000
      const maxPasses = midTurn ? 1 : MAX_PASSES
      let midTurnPrefix: number | undefined
      for (let pass = 0; pass < maxPasses; pass += 1) {
        if (drain && simulatedTotal <= thresholds.keepRoundTokens) break
        const chunk = selectChunkAwayFromBoundaries({
          work,
          untrustedBoundaryIds,
          select: (entries, leftBases) => algorithm.selectNewestChunk(entries, {
            engine,
            drain,
            ...(midTurn ? {
              midTurn: true,
              ...(params.midTurnCwd !== undefined ? { cwd: params.midTurnCwd } : {}),
            } : {}),
            // PORTING #56：卡片尺寸门（cardSavesEnough/netSavedOf）与逐条目 tokens 必须用同一个
            // CJK 校准估算器；不注入就退回 plan.estimateTokens，从尺寸门侧绕过校准。
            estimate,
            // PORTING #59：窗口左侧全部 token 的基数，缺省 0 即窗口从 `work` 头部开始。
            ...(leftBases.prefixBase > 0 ? { prefixBase: leftBases.prefixBase } : {}),
            // PORTING #60：只给单调地板用，口径是「左侧最新 checkpoint 之后的非 checkpoint
            // tokens」；未开启单调地板时不传，保持与旧行为完全一致。
            ...(enableMonotonicFloor && leftBases.leftUncompactedBase > 0
              ? { leftUncompactedBase: leftBases.leftUncompactedBase }
              : {}),
            ...(enableMonotonicFloor ? { monotonicFloor: true } : {}),
            ...(drain ? { totalTokens: simulatedTotal } : {}),
          }),
          onConflict: (boundary, conflictHead) => emit('skip', {
            reason: 'untrusted_custom_boundary',
            headEntryId: conflictHead.id,
            boundaryEntryId: boundary.id,
          }),
          isCheckpoint: (entry) => algorithm.isCheckpointEntry(entry),
        })
        if (!chunk) {
          emit('skip', { reason: 'no_candidate', cuts, simulatedTokens: simulatedTotal })
          break
        }

        const span = work.slice(chunk.start, chunk.end + 1)
        const head = span[0]
        if (!head) {
          emit('skip', { reason: 'no_candidate', cuts, malformed: true })
          break
        }
        if (protectedEntryIds) {
          const touchesCurrentTurn = span.some((entry) => protectedEntryIds.has(entry.id))
          const touchesProjectionTail = chunk.end >= work.length - 1
          if (touchesCurrentTurn || touchesProjectionTail) {
            emit('skip', {
              reason: 'protected_span',
              target: touchesCurrentTurn ? 'current_turn' : 'projection_tail',
              headEntryId: head.id,
            })
            break
          }
        }

        const tailBeyondKept = chunk.after - (chunk.keptTokens || 0)
        if (!drain && tailBeyondKept > MAX_TAIL_TOKENS && simulatedTotal < thresholds.urgentTokens) {
          emit('skip', {
            reason: 'tail_guard',
            tailBeyondKept,
            maxTailTokens: MAX_TAIL_TOKENS,
            cuts,
          })
          break
        }

        const isPointerOnly = chunk.pointerOnly === true
        const recallItems = buildRecallItems(span)
        // 入站预归档指针继承（§4.2.3）：原文已在 ingress:<toolCallId> 存档，
        // 卡片直接给 ingress ref，不把预览二次归档。
        const ingressPointerItems = buildIngressPointerItems(span)
        const hintItems = [...recallItems, ...ingressPointerItems]
        let cardText = chunk.card.text
        if (hintItems.length > 0) cardText += `\n${algorithm.recallHint(hintItems)}`
        const provisionalCardTokens = estimate(cardText)
        // 上游 1.1.22 #19：卡片成本估算无效（非有限或非正）时保留原文，不得当作通过尺寸门。
        if (!Number.isFinite(provisionalCardTokens) || provisionalCardTokens <= 0) {
          emit('skip', { reason: 'invalid_card_estimate', stage: 'provisional', spanTokens: chunk.tokens, cuts })
          break
        }
        if (provisionalCardTokens >= chunk.tokens) {
          emit('skip', { reason: 'card_not_smaller', spanTokens: chunk.tokens, cardTokens: provisionalCardTokens })
          break
        }

        const placement = planCardPlacement(span, head, provisionalCardTokens, estimate, isPointerOnly)
        if (!placement) {
          emit('skip', { reason: 'placement_rejected', headEntryId: head.id, cuts })
          break
        }

        const preservedSet = new Set(placement.preservedSiblingIds ?? [])
        const omittedCandidates: SpanEntry[] = placement.anchor
          ? span.filter(
            (target) => target.id !== placement.anchor?.id
              && target.id !== placement.cardTarget.id
              && !placement.stubbedEntryIds.includes(target.id)
              && !preservedSet.has(target.id),
          )
          : span.slice(1)
        const rawMergedImages: ImageContent[] = []
        for (const target of omittedCandidates) {
          rawMergedImages.push(...imageBlocksOf(projectedById.get(target.id)))
        }
        const ownCardImagesCount = imageBlocksOf(projectedById.get(placement.cardTarget.id)).length
        const maxMergedAppend = Math.max(0, MAX_SPINE_MERGED_IMAGES - ownCardImagesCount)
        const mergedImages = maxMergedAppend > 0 ? rawMergedImages.slice(-maxMergedAppend) : []
        const droppedImagesCount = rawMergedImages.length - mergedImages.length

        if (mergedImages.length > 0) {
          cardText += `\n${SPINE_IMAGES_MERGED_NOTE}`
        } else if (droppedImagesCount > 0) {
          cardText += `\n${IMAGE_RELEASE_NOTE_PREFIX}${droppedImagesCount} 张历史图片以节省上下文。`
        }
        let cardTokens = estimate(cardText)
        // 同上：图片合并/卡头拼接后的最终卡片估算也必须是有限正数，否则保留原文。
        if (!Number.isFinite(cardTokens) || cardTokens <= 0) {
          emit('skip', { reason: 'invalid_card_estimate', stage: 'final', spanTokens: chunk.tokens, cuts })
          break
        }
        if (cardTokens >= chunk.tokens) {
          emit('skip', { reason: 'card_not_smaller', spanTokens: chunk.tokens, cardTokens })
          break
        }

        // PORTING #58（上游 1.1.18 #89）：`SPINE_CARD_USAGE=1` 时给普通卡追加一行静态用量快照。
        // 插入点在 recallHint、provisional 卡门、卡片落点、图片合并与最终卡门之后：
        // 用量行只能让卡片变大，所以它自己还要再过一遍尺寸门，且不得绕过 `card_not_smaller` 次序。
        const usage = applyCardUsageLine({
          cardText,
          cardTokens,
          chunk,
          drain,
          simulatedTotal,
          pointerOnly: isPointerOnly,
        })
        cardText = usage.cardText
        cardTokens = usage.cardTokens

        // 上游 1.1.20 轮中成本门（PORTING #64）：在最终卡（recallHint/图片/用量行）确定后、
        // 存档与记账前核验；urgentTokens 用 Proma 阈值锚点，其余绝对值常量见 PORTING。
        if (midTurn) {
          const midTurnReason = algorithm.midTurnSkipReason(
            chunk,
            hostTotal,
            cardTokens,
            params.midTurnSpent ?? 0,
            thresholds.urgentTokens,
          )
          if (midTurnReason !== null) {
            emit('skip', {
              reason: 'mid_turn_skip',
              midTurnReason,
              spanTokens: chunk.tokens,
              cardTokens,
              spent: params.midTurnSpent ?? 0,
              cuts,
            })
            break
          }
        }

        // 保留口径保持文本一致（图片不计入 spine 选段模拟，仅限制合并数量防历史截图无限膨胀）。
        const keptTokens = placement.keptTokens - provisionalCardTokens + cardTokens
        if (keptTokens >= chunk.tokens) {
          emit('skip', {
            reason: 'no_net_gain',
            spanTokens: chunk.tokens,
            keptTokens,
            cuts,
          })
          break
        }
        const passSuffixTokens = work.slice(chunk.start).reduce((sum, entry) => sum + entry.tokens, 0)
        if (pass === 0) firstCutSuffixTokens = passSuffixTokens
        const minSavedTokens = resolveSpineMinSavedTokens({
          contextWindow,
          isCacheCold,
          hostTotal,
          urgentTokens: thresholds.urgentTokens,
          invalidatedSuffixTokens: passSuffixTokens,
          thresholds,
        })
        const savedTokens = chunk.tokens - keptTokens
        if (savedTokens < minSavedTokens) {
          emit('skip', {
            reason: 'insufficient_savings',
            spanTokens: chunk.tokens,
            keptTokens,
            savedTokens,
            minSavedTokens,
            invalidatedSuffixTokens: passSuffixTokens,
            cuts,
          })
          break
        }

        if (recallItems.length > 0) {
          const archived = store.putMany(recallItems)
          if (!archived.ok) {
            emit('skip', {
              reason: recallFailureEventReason(archived.reason),
              headEntryId: head.id,
              cuts,
              ...(archived.detail ? { detail: archived.detail } : {}),
            })
            break
          }
          hasActiveRecallHistory = true
        }
        const cardEntryId = placement.cardTarget.id
        const omittedEntryIds = omittedCandidates.map((target) => target.id)
        for (const targetId of omittedEntryIds) {
          drafts.push({ type: 'context_edit', targetId, replacement: null })
        }
        drafts.push({
          type: 'context_edit',
          targetId: cardEntryId,
          replacement: { content: withImageBlocks(cardText, projectedById.get(cardEntryId), mergedImages) },
        })
        for (const stubId of placement.stubbedEntryIds) {
          drafts.push({
            type: 'context_edit',
            targetId: stubId,
            replacement: { content: withImageBlocks(SPINE_SIBLING_STUB, projectedById.get(stubId)) },
          })
        }

        work = applySimulatedWork(
          work,
          chunk,
          placement,
          cardText,
          cardTokens,
          estimate,
        )
        simulatedTotal -= savedTokens
        lastCompactedFrontierEntryId = cardEntryId
        if (placement.cardTarget.toolResultFor) {
          lastCompactedFrontierToolCallId = placement.cardTarget.toolResultFor
        }
        hasActiveRecallHistory = true

        spans.push({
          cardEntryId,
          omittedEntryIds,
          spanTokens: chunk.tokens,
          cardTokens,
          savedTokens,
          recallRefs: hintItems.map((item) => item.id),
          pointerOnly: isPointerOnly,
          turn: head.turn ?? null,
          ...(placement.anchor ? { anchorEntryId: placement.anchor.id } : {}),
          ...(placement.stubbedEntryIds.length > 0 ? { stubbedEntryIds: placement.stubbedEntryIds } : {}),
          ...(mergedImages.length > 0 ? { mergedImageCount: mergedImages.length } : {}),
        })
        cuts += 1
        counters.cuts = cuts
        if (midTurn) midTurnPrefix = chunk.prefix
        if (!drain || midTurn) break
      }

      const boundaryTarget = drafts.find((draft) => untrustedBoundaryIds.has(draft.targetId))
      if (boundaryTarget) {
        emit('skip', {
          reason: 'untrusted_custom_draft',
          targetId: boundaryTarget.targetId,
          cuts,
        })
        return { drafts: [], simulatedTotal: hostTotal }
      }

      if (cuts === 0) return { drafts: [], simulatedTotal }

      if (options.onCut) {
        options.onCut({
          sessionId: options.sessionId,
          engine,
          engineSource: resolutionSource,
          hostTokens: hostTotal,
          simulatedTokens: simulatedTotal,
          savedTokens: hostTotal - simulatedTotal,
          drain,
          spans,
          at: now(),
          strategy,
          cacheCold: isCacheCold,
          cacheReadTokens,
          invalidatedSuffixTokens: firstCutSuffixTokens,
          ...(preRequest ? { preRequest: true } : {}),
          ...(midTurn ? { midTurn: true } : {}),
        })
      }
      emit('cut', {
        hostTokens: hostTotal,
        simulatedTokens: simulatedTotal,
        savedTokens: hostTotal - simulatedTotal,
        drain,
        cuts,
        engine,
        engineSource: resolutionSource,
        strategy,
        cacheCold: isCacheCold,
        cacheReadTokens,
        invalidatedSuffixTokens: firstCutSuffixTokens,
        ...(preRequest ? { phase: 'cold_cache_pre_request' } : {}),
        ...(midTurn ? { midTurn: true } : {}),
      })
      return {
        drafts,
        simulatedTotal,
        ...(midTurnPrefix !== undefined ? { midTurnPrefix } : {}),
      }
    }

    // ---- P1-B：冷缓存请求前预压缩（TTL 过期后发新请求前免费压缩并重建轻前缀缓存） ----
    const runColdCachePreCompaction = async (session: LiveCompactColdSession): Promise<boolean> => {
      try {
        if (!options.isEnabled()) return false
        if (lastLlmActivityAt === undefined) return false
        const idleMs = Math.max(0, now() - lastLlmActivityAt)
        if (idleMs < coldCacheTtlMs) return false

        const sessionFile = session.sessionManager.getSessionFile()
        bindStoreForFile(sessionFile)
        const projected = session.sessionManager.buildSessionProjection().entries
        if (projected.length < 4) return false

        const projectedById = new Map(projected.map((item) => [item.sourceEntry.id, item]))
        const projection = toSpanEntries(projected, algorithm, estimate)
        const estimatedTotal = projected.reduce(
          (sum, item) => sum + estimateProjectedEntryTokens(item, estimate).total,
          0,
        )
        const hostTotal = Math.max(estimatedTotal, lastHostTokens ?? 0)
        if (hostTotal < thresholds.minPressureTokens || hostTotal >= thresholds.bigGateTokens) {
          return false
        }

        const official = algorithm.latestOfficialCompaction(projected)
        if (official) {
          lastOfficialCompactionId = official.id
          lastOfficialCompactionAt = official.time
        }
        if (compactionTracker.observe(official)) return false
        if (algorithm.inCooldownWindow(official, thresholds.cooldownMs, now())) return false

        const resolution = resolveEngineForModelRegistry(session.model, session.modelRegistry, algorithm)
        const counters: MaintenanceCounters = { cuts: 0 }
        const execution = executeCompactionRun({
          projected,
          projectedById,
          projection,
          hostTotal,
          engine: resolution.engine,
          resolutionSource: resolution.source,
          drain: resolution.engine !== 'local',
          isCacheCold: true,
          cacheReadTokens: 0,
          protectedEntryIds: undefined,
          counters,
          preRequest: true,
          modelId: session.model?.id,
          modelCost: session.model?.cost,
        })
        if (execution.drafts.length === 0) return false

        for (const draft of execution.drafts) {
          session.sessionManager.appendContextEdit(draft.targetId, draft.replacement)
        }
        if (typeof session._refreshFinalizedContext === 'function') {
          session._refreshFinalizedContext()
        } else {
          session.agent.state.messages = session.sessionManager.buildSessionProjection().messages
        }
        turnBase = execution.simulatedTotal
        lastHostTokens = execution.simulatedTotal
        emitStateChange()
        return true
      } catch (error) {
        console.warn('[Live Compact] 冷缓存预压缩跳过:', error)
        return false
      }
    }

    options.onReady?.({ runColdCachePreCompaction })
  }
}

/**
 * 最终回复是否在模仿 Spine 卡片：assistant 消息、文本以卡片标记开头、且不带工具调用。
 *
 * 带工具调用的中间消息一律放过——替换它会破坏调用与结果的配对；outcome 不是
 * completed（error / aborted）时也不拦截，那一轮本来就不是模型的正常收尾。
 * 标记只从算法层取（`@proma/live-compact` 已按值再导出 MARK），不另写一份。
 */
function isCardImitation(message: unknown, mark: string): boolean {
  const record = asRecord(message)
  if (record?.role !== 'assistant') return false
  if (readToolCalls(message).length > 0) return false
  const text = messageText(message).trimStart()
  return text === mark || text.startsWith(mark + '\n') || text.startsWith(mark + '\r\n')
}

interface CardImitationInterception {
  result: { entries: (ContextEditEntryDraft | CustomMessageEntryDraft)[]; continue?: boolean }
  /** 本次是否算一次“强制继续”（达到上限后只替换正文，不再 continue）。 */
  forced: boolean
}

/**
 * 拦截模仿卡片的最终回复。
 *
 * 替换内容保留原消息的 thinking 块（thinking 模式的 provider 要求历史里保留它），
 * 卡片正文整段换成拦截说明；未到上限时追加一条纠正 custom_message 并 `continue:true`
 * 要求模型再答一轮，达到上限后只替换正文、不再强制继续（确定性终止）。
 */
function interceptCardImitation(
  event: TurnEndEvent,
  emit: (event: string, fields?: LiveCompactEventFields) => void,
  retries: number,
  mark: string,
): CardImitationInterception | undefined {
  if (event.outcome !== 'completed') return undefined
  if (!isCardImitation(event.message, mark)) return undefined
  const content: AssistantMessage['content'] = withInterceptionStub(event.message)
  const edit: ContextEditEntryDraft = {
    type: 'context_edit',
    targetId: event.messageEntryId,
    replacement: { content },
  }
  if (retries >= MAX_IMITATION_RETRIES) {
    emit('imitation_cap_reached', { attempt: retries })
    return { result: { entries: [edit] }, forced: false }
  }
  const attempt = retries + 1
  emit('imitation_intercepted', { attempt })
  const correction: CustomMessageEntryDraft = {
    type: 'custom_message',
    customType: IMITATION_GUARD_CUSTOM_TYPE,
    content: SPINE_IMITATION_CORRECTION,
    display: false,
    // 版本化 details：让下一轮的分类器能把这条消息与“恰好模仿了相同文本的第三方注入”区分开。
    details: buildSelfInjectedDetails('imitation-guard'),
  }
  return { result: { entries: [edit, correction], continue: true }, forced: true }
}

/** 把消息内容里的 text 块换成拦截说明，thinking 等其余块按原顺序保留。 */
function withInterceptionStub(message: unknown): AssistantMessage['content'] {
  const kept: AssistantMessage['content'] = []
  for (const block of contentBlocks(message)) {
    const record = asRecord(block)
    if (!record) continue
    // 只丢弃模型伪造的正文（text 块）；thinking 块保留，thinking 模式的 provider 要求历史里带着它。
    if (record.type === 'text') continue
    kept.push(block as AssistantMessage['content'][number])
  }
  kept.push({ type: 'text', text: SPINE_INTERCEPTED_STUB })
  return kept
}

/**
 * 一刀的卡片落点计划。
 *
 * - `anchor` 为 null：指针卡形态（头部本身就是工具结果），卡片就地替换头部；
 * - `anchor` 非 null：普通形态，assistant/其他消息头部原样保留，卡片落到 `cardTarget`
 *   （span 内第一个属于头部调用的工具结果），头部的其余结果改写成 stub。
 */
interface CardPlacement {
  anchor: SpanEntry | null
  cardTarget: SpanEntry
  /** 被替换成 stub 的并行兄弟结果 id（保持配对）。 */
  stubbedEntryIds: string[]
  /** 切后仍留在上下文里的估算 token：头部 + 卡片 + 全部 stub（不含图片）。 */
  keptTokens: number
  /** Bug #2 修复：指针卡仅就地替换目标超大 toolResult，保留 anchor 与其余并行兄弟结果原文。 */
  preserveSiblings?: boolean
  preservedSiblingIds?: string[]
}

function resolveSpineMinSavedTokens(input: {
  contextWindow: number
  isCacheCold: boolean
  hostTotal: number
  urgentTokens: number
  invalidatedSuffixTokens: number
  thresholds: LiveCompactThresholds
}): number {
  const { contextWindow, isCacheCold, hostTotal, urgentTokens, invalidatedSuffixTokens, thresholds } = input
  if (thresholds.minPressureTokens <= 4000 || thresholds.bigGateTokens < 30_000) {
    return MIN_SAVED_TOKENS
  }
  const baseMin = isCacheCold
    ? Math.max(1000, Math.round(contextWindow * 0.015))
    : Math.max(4000, Math.round(contextWindow * 0.04))
  const ratioFloor = (!isCacheCold && hostTotal < urgentTokens)
    ? Math.round(invalidatedSuffixTokens * 0.15)
    : 0
  return Math.max(baseMin, ratioFloor)
}

function resolveEngineForModelRegistry(
  model: ExtensionContext['model'] | undefined,
  modelRegistry: ExtensionContext['modelRegistry'] | undefined,
  algorithm: LiveCompactAlgorithm,
): EngineResolution {
  let provider = ''
  let baseURL = ''
  try {
    if (model) {
      provider = typeof model.provider === 'string' ? model.provider : ''
      baseURL = typeof model.baseUrl === 'string' ? model.baseUrl : ''
    }
    if (!baseURL && provider && modelRegistry) {
      const byProvider = new Map<string, ProviderListing>()
      for (const listed of modelRegistry.getAll()) {
        const name = typeof listed.provider === 'string' ? listed.provider : ''
        if (!name) continue
        let row = byProvider.get(name)
        if (!row) {
          row = { provider: name, id: name, baseURL: '', models: [] }
          byProvider.set(name, row)
        }
        const url = typeof listed.baseUrl === 'string' ? listed.baseUrl : ''
        if (!row.baseURL && url) row.baseURL = url
        if (listed.id && url) row.models?.push({ id: listed.id, baseURL: url })
      }
      baseURL = algorithm.lookupProviderURL(provider, Array.from(byProvider.values()), model?.id)
    }
  } catch {
    baseURL = ''
  }
  if (!baseURL) baseURL = algorithm.fallbackProviderURL(provider)
  return algorithm.resolveEngine({ provider, baseURL, env: process.env })
}

function toolResultBlockStartsWithCompactMarker(block: Record<string, unknown>, mark: string): boolean {
  const content = block.content
  if (typeof content === 'string') {
    const trimmed = content.trimStart()
    return trimmed.startsWith(mark) || isObservationMaskedText(trimmed)
  }
  if (Array.isArray(content)) {
    for (const item of content) {
      const itemRec = asRecord(item)
      if (itemRec?.type === 'text' && typeof itemRec.text === 'string') {
        const trimmed = itemRec.text.trimStart()
        return trimmed.startsWith(mark) || isObservationMaskedText(trimmed)
      }
    }
  }
  return false
}

function injectAnthropicFrontierCacheBreakpoint(
  payload: Record<string, unknown>,
  frontierToolCallId: string | undefined,
  mark: string,
): Record<string, unknown> | undefined {
  let existingBreakpoints = 0
  let template: Record<string, unknown> | undefined

  const countFromBlocks = (blocks: unknown): void => {
    if (!Array.isArray(blocks)) return
    for (const block of blocks) {
      const rec = asRecord(block)
      const cc = asRecord(rec?.cache_control)
      if (cc) {
        existingBreakpoints += 1
        template = cc
      }
    }
  }

  countFromBlocks(payload.system)
  if (Array.isArray(payload.tools)) {
    for (const tool of payload.tools) {
      const rec = asRecord(tool)
      const cc = asRecord(rec?.cache_control)
      if (cc) {
        existingBreakpoints += 1
        template = cc
      }
    }
  }
  const messages = payload.messages as unknown[]
  for (const msg of messages) {
    const msgRec = asRecord(msg)
    countFromBlocks(msgRec?.content)
  }

  // Anthropic 硬上限 4 个 cache_control 断点：已用满（如 OAuth 模式 2+1+1）时绝不超限，防止 400。
  if (existingBreakpoints >= 4) return undefined
  const cacheControl = template ? { ...template } : { type: 'ephemeral' }

  for (let msgIdx = messages.length - 2; msgIdx >= 1; msgIdx -= 1) {
    const msgRec = asRecord(messages[msgIdx])
    if (msgRec?.role !== 'user' || !Array.isArray(msgRec.content)) continue
    const blocks = msgRec.content as unknown[]
    for (let blockIdx = blocks.length - 1; blockIdx >= 0; blockIdx -= 1) {
      const blockRec = asRecord(blocks[blockIdx])
      if (!blockRec || blockRec.type !== 'tool_result') continue
      if (blockRec.cache_control) return undefined
      const matchesId = frontierToolCallId !== undefined && blockRec.tool_use_id === frontierToolCallId
      if (!matchesId && !toolResultBlockStartsWithCompactMarker(blockRec, mark)) continue

      const nextBlocks = [...blocks]
      nextBlocks[blockIdx] = { ...blockRec, cache_control: cacheControl }
      const nextMessages = [...messages]
      nextMessages[msgIdx] = { ...msgRec, content: nextBlocks }
      return { ...payload, messages: nextMessages }
    }
  }
  return undefined
}

/**
 * 计算卡片落点；返回 null 表示这一刀必须放弃（畸形 span）。
 */
function planCardPlacement(
  span: SpanEntry[],
  head: SpanEntry,
  cardTokens: number,
  estimateTokens: (text: string) => number,
  pointerOnly = false,
): CardPlacement | null {
  if (head.role === 'toolResult') {
    return { anchor: null, cardTarget: head, stubbedEntryIds: [], keptTokens: cardTokens }
  }
  const anchor = span.find((entry) => entry.role === 'assistant' && entry.toolCalls.length > 0)
  if (!anchor) return null
  const anchorResults = span.filter(
    (entry) => entry.role === 'toolResult' && entry.toolResultFor !== null && anchor.toolCalls.includes(entry.toolResultFor),
  )
  // Bug #2 修复：指针卡仅覆盖单轮调用→目标大结果；若有并行兄弟结果，精确替换末尾的目标结果，保留兄弟结果原文。
  if (pointerOnly) {
    const tail = span[span.length - 1]
    const target = tail && tail.role === 'toolResult' && tail.toolResultFor !== null && anchor.toolCalls.includes(tail.toolResultFor)
      ? tail
      : anchorResults[anchorResults.length - 1]
    if (!target) return null
    const preservedSiblings = anchorResults.filter((entry) => entry.id !== target.id)
    const preservedTokens = anchor.tokens + preservedSiblings.reduce((sum, entry) => sum + entry.tokens, 0)
    return {
      anchor,
      cardTarget: target,
      stubbedEntryIds: [],
      keptTokens: preservedTokens + cardTokens,
      preserveSiblings: true,
      preservedSiblingIds: preservedSiblings.map((entry) => entry.id),
    }
  }
  const cardTarget = anchorResults[0]
  if (!cardTarget) return null
  const stubbedEntryIds = anchorResults.slice(1).map((entry) => entry.id)
  const stubTokens = stubbedEntryIds.length * estimateTokens(SPINE_SIBLING_STUB)
  return {
    anchor,
    cardTarget,
    stubbedEntryIds,
    keptTokens: anchor.tokens + cardTokens + stubTokens,
  }
}

/**
 * 把模拟条目表换成切割后的形态，供 drain 的下一趟在同一张表上继续选段。
 */
function applySimulatedWork(
  work: SpanEntry[],
  chunk: { start: number; end: number },
  placement: CardPlacement,
  cardText: string,
  cardTokens: number,
  estimateTokens: (text: string) => number,
): SpanEntry[] {
  const span = work.slice(chunk.start, chunk.end + 1)
  const head = span[0]
  if (!head) return work
  if (!placement.anchor) {
    // Bug #3 修复：保留 head 原有 role（如 toolResult），与 Pi context_edit 实际落盘保持一致。
    const cardEntry = cardEntryFor(head, head.id, cardText, cardTokens, head.role)
    return [...work.slice(0, chunk.start), cardEntry, ...work.slice(chunk.end + 1)]
  }
  if (placement.preserveSiblings) {
    const preservedSet = new Set(placement.preservedSiblingIds ?? [])
    const kept: SpanEntry[] = []
    for (const entry of span) {
      if (entry.id === placement.anchor.id || preservedSet.has(entry.id)) {
        kept.push(entry)
        continue
      }
      if (entry.id === placement.cardTarget.id) {
        kept.push(cardEntryFor(entry, entry.id, cardText, cardTokens, 'toolResult'))
      }
    }
    return [...work.slice(0, chunk.start), ...kept, ...work.slice(chunk.end + 1)]
  }
  const kept: SpanEntry[] = []
  for (const entry of span) {
    if (entry.id === placement.anchor.id) {
      kept.push(entry)
      continue
    }
    if (entry.id === placement.cardTarget.id) {
      kept.push(cardEntryFor(entry, entry.id, cardText, cardTokens, 'toolResult'))
      continue
    }
    if (placement.stubbedEntryIds.includes(entry.id)) {
      const stubTokens = estimateTokens(SPINE_SIBLING_STUB)
      kept.push(cardEntryFor(entry, entry.id, SPINE_SIBLING_STUB, stubTokens, 'toolResult'))
    }
  }
  return [...work.slice(0, chunk.start), ...kept, ...work.slice(chunk.end + 1)]
}

/** 构造切后条目：保留条目原有的配对/调用/轮次信息，只换文本与角色。 */
function cardEntryFor(
  source: SpanEntry,
  id: string,
  text: string,
  tokens: number,
  role: string,
): SpanEntry {
  return {
    id,
    role,
    text,
    tokens,
    toolCalls: [],
    toolResultFor: role === 'toolResult' ? source.toolResultFor : null,
    isError: false,
    turn: source.turn ?? null,
    call: role === 'toolResult' ? source.call : null,
    backgroundStart: false,
    seq: source.seq,
  }
}

/** Bug #6 修复：从被切段里保留全部非空工具结果原文，不再截断第 4 条及以后导致虚假 recall 承诺。 */
function recallLabelFor(entry: SpanEntry): string {
  return entry.call
    ? `${entry.call.name}${entry.call.command ? ` "${entry.call.command}"` : ''}`
    : 'tool'
}

function buildRecallItems(span: SpanEntry[]): RecallItem[] {
  return span
    .filter((entry) => entry.role === 'toolResult' && entry.text.length > 0 && extractIngressRef(entry.text) === undefined)
    .sort((left, right) => right.text.length - left.text.length)
    .map((entry) => ({
      id: entry.id,
      label: recallLabelFor(entry),
      text: entry.text,
    }))
}

/** 入站预览的指针继承项：只进卡片 recallHint 与 cut 遥测，不进 putMany（原文已在 ingress 存档）。 */
function buildIngressPointerItems(span: SpanEntry[]): RecallItem[] {
  const items: RecallItem[] = []
  for (const entry of span) {
    if (entry.role !== 'toolResult' || entry.text.length === 0) continue
    const ref = extractIngressRef(entry.text)
    if (ref === undefined) continue
    items.push({ id: ref, label: recallLabelFor(entry), text: '' })
  }
  return items
}
