/**
 * 输出触顶恢复的 custom 消息边界分类（Proma 专属，PORTING #47）。
 *
 * P1 架构重构：已移除废弃的 `live-compact-imitation-guard` legacy 分支，
 * 仅保留 `output-recovery` 与 `output-recovery-final` 两种自家注入的精确识别。
 */

import type { ProjectedSessionEntry } from '@earendil-works/pi-coding-agent'

/** 自家注入消息的 `details.producer` 标记。 */
export const SELF_INJECTED_PRODUCER = 'proma-live-compact'

/** 输出触顶恢复（第一次）注入的 `customType`。 */
export const OUTPUT_RECOVERY_CUSTOM_TYPE = 'live-compact-output-recovery'

/** 输出触顶恢复（第二次、收敛用）注入的 `customType`。 */
export const OUTPUT_RECOVERY_FINAL_CUSTOM_TYPE = 'live-compact-output-recovery-final'

/** 版本化 `details` 的当前版本；键集合与取值都必须精确匹配。 */
export const SELF_INJECTION_DETAILS_VERSION = 1

export type SelfInjectedMessageKind = 'output-recovery' | 'output-recovery-final'

/** 输出触顶恢复（第一次）的指令正文（生产者与分类器唯一真源）。 */
export const OUTPUT_RECOVERY_INSTRUCTION = '【系统恢复】上一条回复因触发输出长度上限被截断，不是正常收尾，内容也不完整。请从已经完成的工作继续原请求：小步推进，每一步之后立刻用工具验证真实结果（读文件、跑测试、看命令输出），不要重复已完成的工作，不要虚构工具调用或测试结果；完成后用简洁语言汇报实际状态。'

/** 输出触顶恢复（第二次）的指令正文：先要一个真实工具动作，压低分析篇幅。 */
export const OUTPUT_RECOVERY_FINAL_INSTRUCTION = '【系统恢复·收敛】本次运行已连续两次触顶输出上限。请先立刻做一个能推进任务的小工具调用（读一个文件、列一次目录或跑一条最小命令），拿到真实结果之后再继续；分析过程从简，不要长篇复述已知信息或重述计划。'

interface SelfInjectedDetails {
  producer: typeof SELF_INJECTED_PRODUCER
  kind: SelfInjectedMessageKind
  version: typeof SELF_INJECTION_DETAILS_VERSION
}

/** 构造版本化 `details`；生产者唯一入口。 */
export function buildSelfInjectedDetails(kind: SelfInjectedMessageKind): SelfInjectedDetails {
  return {
    producer: SELF_INJECTED_PRODUCER,
    kind,
    version: SELF_INJECTION_DETAILS_VERSION,
  }
}

interface SelfInjectionSpec {
  readonly customType: string
  readonly body: string
  readonly details: SelfInjectedDetails
}

const SELF_INJECTIONS: readonly SelfInjectionSpec[] = [
  {
    customType: OUTPUT_RECOVERY_CUSTOM_TYPE,
    body: OUTPUT_RECOVERY_INSTRUCTION,
    details: buildSelfInjectedDetails('output-recovery'),
  },
  {
    customType: OUTPUT_RECOVERY_FINAL_CUSTOM_TYPE,
    body: OUTPUT_RECOVERY_FINAL_INSTRUCTION,
    details: buildSelfInjectedDetails('output-recovery-final'),
  },
]

type CustomInjectionClassification = 'self' | 'untrusted'
type BoundaryClassifiableEntry = Pick<ProjectedSessionEntry, 'sourceEntry' | 'messages'>

export function isCustomProjectedEntry(item: BoundaryClassifiableEntry): boolean {
  const source = asRecord(item.sourceEntry)
  const message = asRecord(item.messages[0])
  if (!source || !message) return false
  return source.type === 'custom_message' || message.role === 'custom'
}

/**
 * 分类一个投影条目是否为本扩展严格识别的输出恢复注入。
 * 两侧 `customType`、`display: false`、正文与版本化 `details` 必须全部精确匹配。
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
  if (!detailsMatch(source.details, spec.details) || !detailsMatch(message.details, spec.details)) {
    return 'untrusted'
  }
  return 'self'
}

function contentEqualsBody(content: unknown, body: string): boolean {
  if (typeof content === 'string') return content === body
  if (!Array.isArray(content) || content.length !== 1) return false
  const block = asRecord(content[0])
  return block?.type === 'text' && block.text === body
}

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
