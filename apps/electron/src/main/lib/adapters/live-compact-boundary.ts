/**
 * Live Compact 的 custom 消息边界分类（Proma 专属，`@proma/live-compact` PORTING #45）。
 *
 * 背景：Pi 把扩展注入的 `custom_message` 放进选段投影时，`AgentMessage.role` 还是 `custom`，
 * 直到 `convertToLlm` 才变成 `user`。算法层 `select.ts` 只用 `role === "user"` 判定用户边界与
 * 不可信提示（`untrustedNotice`、短尾跳过、向左扩展遇 `crossUser:false` 时停止、最后一条 user
 * 作为候选上限），并且只把 `assistant` 条目当可信来源。所以：
 *
 * - 我们自己注入的纠正消息不会形成硬边界（预期行为：它是系统的后续指令，可以跨）；
 * - 但**任何**未知来源的 `custom_message` 也不会形成硬边界，等于让第三方注入的自由文本
 *   变成可被压缩跨越的普通内容——这是真正的 bug。
 *
 * 本模块只做分类：不改会话原文、不改 LLM 消息。调用方按结论决定交给算法的 `SpanEntry.role`：
 * 只有**严格**匹配本扩展生产者规格的注入保留 `custom`（可跨），其余一律按 `user` 处理
 * （`untrustedNotice` + 用户边界）。任何无法判定的输入都走保守分支。
 */

import type { ProjectedSessionEntry } from '@earendil-works/pi-coding-agent'

/** 本扩展注入消息的 `details.producer` 标记。 */
export const SELF_INJECTED_PRODUCER = 'proma-live-compact'

/** 模仿拦截纠正消息的 `customType`（精确匹配，不做前缀或大小写归一）。 */
export const IMITATION_GUARD_CUSTOM_TYPE = 'live-compact-imitation-guard'

/** 输出触顶恢复（第一次）注入的 `customType`；同样是精确匹配的自家标记。 */
export const OUTPUT_RECOVERY_CUSTOM_TYPE = 'live-compact-output-recovery'

/** 输出触顶恢复（第二次、收敛用）注入的 `customType`。 */
export const OUTPUT_RECOVERY_FINAL_CUSTOM_TYPE = 'live-compact-output-recovery-final'

/** 版本化 `details` 的当前版本；键集合与取值都必须精确匹配。 */
export const SELF_INJECTION_DETAILS_VERSION = 1

/** 本扩展会注入的消息种类；后续新增种类时在这里扩展，并同步 `SELF_INJECTIONS`。 */
export type SelfInjectedMessageKind = 'imitation-guard' | 'output-recovery' | 'output-recovery-final'

/**
 * 模仿拦截注入的纠正正文。
 *
 * 这是**唯一真源**：生产者（`pi-live-compact-extension.ts` 的拦截分支）与分类器共用它，
 * 因此正文漂移会同时改变两侧，而不是悄悄让自家消息降级成不可跨（或反过来放宽识别）。
 */
export const SPINE_IMITATION_CORRECTION = '【系统纠正】你上一条回复以「Spine extract.」开头，模仿了系统上下文压缩卡片的格式。那是系统生成的压缩产物，不是有效的助手回复，已被拦截移除。请不要在回复中使用该格式。现在请：1) 如果任务尚未完成（例如有仍在运行的委派、未重跑的测试、未核实的结果），继续执行必要步骤；2) 用正常语言给出当前真实状态的总结，只陈述你实际执行过的操作和真实结果，不要虚构工具调用、测试结果或委派结果。'

/**
 * 输出触顶恢复（第一次）的指令正文。
 *
 * 与 `SPINE_IMITATION_CORRECTION` 同理：这是生产者与分类器共用的唯一真源，正文漂移会同时
 * 影响两侧，不会悄悄让自家消息降级成不可跨。
 */
export const OUTPUT_RECOVERY_INSTRUCTION = '【系统恢复】上一条回复因触发输出长度上限被截断，不是正常收尾，内容也不完整。请从已经完成的工作继续原请求：小步推进，每一步之后立刻用工具验证真实结果（读文件、跑测试、看命令输出），不要重复已完成的工作，不要虚构工具调用或测试结果；完成后用简洁语言汇报实际状态。'

/** 输出触顶恢复（第二次）的指令正文：先要一个真实工具动作，压低分析篇幅。 */
export const OUTPUT_RECOVERY_FINAL_INSTRUCTION = '【系统恢复·收敛】本次运行已连续两次触顶输出上限。请先立刻做一个能推进任务的小工具调用（读一个文件、列一次目录或跑一条最小命令），拿到真实结果之后再继续；分析过程从简，不要长篇复述已知信息或重述计划。'

/** 新注入消息携带的版本化 `details` 形状：三个键，没有额外字段。 */
export interface SelfInjectedDetails {
  producer: typeof SELF_INJECTED_PRODUCER
  kind: SelfInjectedMessageKind
  version: typeof SELF_INJECTION_DETAILS_VERSION
}

/** 构造本扩展当前版本的 `details`；生产者唯一入口。 */
export function buildSelfInjectedDetails(kind: SelfInjectedMessageKind): SelfInjectedDetails {
  return {
    producer: SELF_INJECTED_PRODUCER,
    kind,
    version: SELF_INJECTION_DETAILS_VERSION,
  }
}

/** 一条自家注入的规格：customType、正文与 details 都必须逐项精确匹配。 */
interface SelfInjectionSpec {
  readonly customType: string
  readonly body: string
  readonly details: SelfInjectedDetails
  /**
   * 是否允许两侧同时缺失 `details` 的 legacy 形态。
   *
   * 只有 `imitation-guard` 需要这一豁免：它在 #45 之前就已经落过盘，历史会话里存在没有
   * `details` 的同正文消息。此后新增的注入种类（`output-recovery*`）没有 legacy 存量，
   * 两侧必须精确匹配版本化 `details`——否则一条只有相同正文的第三方注入就能冒充自家消息。
   */
  readonly legacyDetailsAllowed: boolean
}

const SELF_INJECTIONS: readonly SelfInjectionSpec[] = [
  {
    customType: IMITATION_GUARD_CUSTOM_TYPE,
    body: SPINE_IMITATION_CORRECTION,
    details: buildSelfInjectedDetails('imitation-guard'),
    legacyDetailsAllowed: true,
  },
  // 输出恢复的两种注入都是本项（PORTING #47）之后才出现的形态，没有 legacy 落盘消息，
  // 因此两侧 `details` 必须同时精确匹配 `producer` / `kind` / `version`，不存在豁免。
  {
    customType: OUTPUT_RECOVERY_CUSTOM_TYPE,
    body: OUTPUT_RECOVERY_INSTRUCTION,
    details: buildSelfInjectedDetails('output-recovery'),
    legacyDetailsAllowed: false,
  },
  {
    customType: OUTPUT_RECOVERY_FINAL_CUSTOM_TYPE,
    body: OUTPUT_RECOVERY_FINAL_INSTRUCTION,
    details: buildSelfInjectedDetails('output-recovery-final'),
    legacyDetailsAllowed: false,
  },
]

/** 分类结论：`self` 保留 custom 角色（可跨），`untrusted` 按 user 硬边界处理。 */
export type CustomInjectionClassification = 'self' | 'untrusted'

/** 只读取分类需要的字段，便于测试构造最小输入。 */
export type BoundaryClassifiableEntry = Pick<ProjectedSessionEntry, 'sourceEntry' | 'messages'>

/**
 * 投影条目是否属于 custom 消息形态（会话条目声明 `custom_message`，或投影消息 role 已是 `custom`）。
 *
 * 只作为分类前的快速过滤，不表示“自家”：能否跨越由 `classifyCustomMessage` 决定。
 */
export function isCustomProjectedEntry(item: BoundaryClassifiableEntry): boolean {
  const source = asRecord(item.sourceEntry)
  const message = asRecord(item.messages[0])
  if (!source || !message) return false
  return source.type === 'custom_message' || message.role === 'custom'
}

/**
 * 分类一个投影条目是否为本扩展严格识别的注入。
 *
 * 判定顺序（任一步失败即 `untrusted`）：
 * 1. 条目来源必须是 `custom_message`，且会话条目与投影消息上的 `customType` 都存在并一致；
 * 2. 两处的 `display` 都必须是显式 `false`（`true` / 缺失都不算）；
 * 3. `customType` 必须命中自家规格表；
 * 4. `sourceEntry.content` 与 `messages[0].content` 都必须与规格正文完全一致（字符串，或单个
 *    同文 text 块）；只对其中一侧校验会让另一侧被改写的注入混过去；
 * 5. 两侧 `details` 必须同形：同时是 legacy 缺失（本项修复前已落盘的消息），或同时精确等于规格
 *    `details`（键集合与每个值都校验，任何额外键直接失败）。不允许一侧缺失给另一侧放宽。
 */
export function classifyCustomMessage(item: BoundaryClassifiableEntry): CustomInjectionClassification {
  const source = asRecord(item.sourceEntry)
  const message = asRecord(item.messages[0])
  if (!source || !message) return 'untrusted'
  if (source.type !== 'custom_message') return 'untrusted'

  const customType = source.customType
  if (typeof customType !== 'string' || customType.length === 0) return 'untrusted'
  if (message.customType !== customType) return 'untrusted'
  if (source.display !== false || message.display !== false) return 'untrusted'

  const spec = SELF_INJECTIONS.find((candidate) => candidate.customType === customType)
  if (!spec) return 'untrusted'
  if (!contentEqualsBody(source.content, spec.body)) return 'untrusted'
  if (!contentEqualsBody(message.content, spec.body)) return 'untrusted'
  if (!detailsPairMatch(source.details, message.details, spec)) return 'untrusted'
  return 'self'
}

/** 正文比对：生产者写的是字符串；持久化后可能是单个 text 块，两者都要求完全相等。 */
function contentEqualsBody(content: unknown, body: string): boolean {
  if (typeof content === 'string') return content === body
  if (!Array.isArray(content) || content.length !== 1) return false
  const block = asRecord(content[0])
  return block?.type === 'text' && block.text === body
}

/**
 * 两侧 `details` 的同形校验。
 *
 * 要么两侧都是 legacy（整键缺失），要么两侧都精确匹配版本化形状；混合形态（一侧缺失、另一侧
 * 带合法 v1）一律失败——否则「一侧缺失」会被用来给另一侧放宽识别口径。
 */
function detailsPairMatch(source: unknown, message: unknown, spec: SelfInjectionSpec): boolean {
  if ((source === undefined) !== (message === undefined)) return false
  if (source === undefined) return spec.legacyDetailsAllowed
  return detailsMatch(source, spec.details) && detailsMatch(message, spec.details)
}

/**
 * 单侧 `details` 必须恰好是 `producer` / `kind` / `version` 三个自有键且取值精确相等。
 *
 * legacy 缺失的放宽不在这一层做，而是由 `detailsPairMatch` 要求两侧同时缺失。
 */
function detailsMatch(details: unknown, expected: SelfInjectedDetails): boolean {
  const record = asRecord(details)
  if (!record) return false
  const keys = Object.keys(record).sort()
  if (keys.length !== 3) return false
  if (keys[0] !== 'kind' || keys[1] !== 'producer' || keys[2] !== 'version') return false
  return record.producer === expected.producer
    && record.kind === expected.kind
    && record.version === expected.version
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}