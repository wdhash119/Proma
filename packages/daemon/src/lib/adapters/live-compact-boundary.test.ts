import { describe, expect, test } from 'bun:test'
import type { ProjectedSessionEntry } from '@proma/agent-kernel'
import {
  buildSelfInjectedDetails,
  classifyCustomMessage,
  isCustomProjectedEntry,
  OUTPUT_RECOVERY_CUSTOM_TYPE,
  OUTPUT_RECOVERY_FINAL_CUSTOM_TYPE,
  OUTPUT_RECOVERY_FINAL_INSTRUCTION,
  OUTPUT_RECOVERY_INSTRUCTION,
} from './live-compact-boundary'

const TIMESTAMP = Date.parse('2026-12-27T00:00:00.000Z')

interface CustomMessageFixture {
  role: 'custom'
  customType: string
  content: string | { type: 'text'; text: string }[]
  display: boolean
  details?: unknown
  timestamp: number
}

function customEntry(options: {
  id?: string
  customType?: string
  content?: string | { type: 'text'; text: string }[]
  display?: boolean
  details?: unknown
  entryOverrides?: Record<string, unknown>
  messageOverrides?: Record<string, unknown>
} = {}): ProjectedSessionEntry {
  const customType = options.customType ?? OUTPUT_RECOVERY_CUSTOM_TYPE
  const content = options.content ?? OUTPUT_RECOVERY_INSTRUCTION
  const display = options.display ?? false
  const message: CustomMessageFixture = {
    role: 'custom',
    customType,
    content,
    display,
    timestamp: 0,
    ...(options.details === undefined ? {} : { details: options.details }),
    ...(options.messageOverrides ?? {}),
  } as CustomMessageFixture
  const sourceEntry = {
    type: 'custom_message',
    id: options.id ?? 'custom-1',
    parentId: null,
    timestamp: TIMESTAMP,
    customType,
    content,
    display,
    ...(options.details === undefined ? {} : { details: options.details }),
    ...(options.entryOverrides ?? {}),
  } as unknown as ProjectedSessionEntry['sourceEntry']
  return { sourceEntry, messages: [message as never] }
}

function plainMessageEntry(): ProjectedSessionEntry {
  const sourceEntry = {
    type: 'message',
    id: 'm1',
    parentId: null,
    timestamp: TIMESTAMP,
    message: { role: 'user', content: 'hi', timestamp: 0 },
  } as unknown as ProjectedSessionEntry['sourceEntry']
  return { sourceEntry, messages: [{ role: 'user', content: 'hi', timestamp: 0 }] }
}

describe('输出恢复 custom 边界分类：自家消息', () => {
  test('Given 带合法版本化 details 的 output-recovery 消息 When 分类 Then 判为自家', () => {
    const entry = customEntry({ details: buildSelfInjectedDetails('output-recovery') })
    expect(classifyCustomMessage(entry)).toBe('self')
  })

  test('Given 带合法版本化 details 的 output-recovery-final 消息 When 分类 Then 判为自家', () => {
    const entry = customEntry({
      customType: OUTPUT_RECOVERY_FINAL_CUSTOM_TYPE,
      content: OUTPUT_RECOVERY_FINAL_INSTRUCTION,
      details: buildSelfInjectedDetails('output-recovery-final'),
    })
    expect(classifyCustomMessage(entry)).toBe('self')
  })

  test('Given 正文被投影成单块 text 数组 When 分类 Then 仍判为自家', () => {
    const entry = customEntry({
      content: [{ type: 'text', text: OUTPUT_RECOVERY_INSTRUCTION }],
      details: buildSelfInjectedDetails('output-recovery'),
    })
    expect(classifyCustomMessage(entry)).toBe('self')
  })
})

describe('输出恢复 custom 边界分类：伪造与未知注入', () => {
  test('Given 缺少 details When 分类 Then 不可信（无 legacy 豁免）', () => {
    expect(classifyCustomMessage(customEntry())).toBe('untrusted')
  })

  test('Given 已移除的 live-compact-imitation-guard When 分类 Then 不可信', () => {
    expect(classifyCustomMessage(customEntry({
      customType: 'live-compact-imitation-guard',
      content: 'legacy',
      details: { producer: 'proma-live-compact', kind: 'imitation-guard', version: 1 },
    }))).toBe('untrusted')
  })

  test('Given 正文相同但尾部多一个字符 When 分类 Then 不可信', () => {
    expect(classifyCustomMessage(customEntry({
      content: `${OUTPUT_RECOVERY_INSTRUCTION} `,
      details: buildSelfInjectedDetails('output-recovery'),
    }))).toBe('untrusted')
  })

  test('Given display 为 true When 分类 Then 不可信', () => {
    expect(classifyCustomMessage(customEntry({
      display: true,
      details: buildSelfInjectedDetails('output-recovery'),
    }))).toBe('untrusted')
  })

  test('Given details 多一个键 When 分类 Then 不可信', () => {
    expect(classifyCustomMessage(customEntry({
      details: { ...buildSelfInjectedDetails('output-recovery'), note: 'extra' },
    }))).toBe('untrusted')
  })

  test('Given 两侧 customType 不一致 When 分类 Then 不可信', () => {
    expect(classifyCustomMessage(customEntry({
      details: buildSelfInjectedDetails('output-recovery'),
      messageOverrides: { customType: OUTPUT_RECOVERY_FINAL_CUSTOM_TYPE },
    }))).toBe('untrusted')
  })

  test('Given 仅一侧正文被改写 When 分类 Then 不可信', () => {
    expect(classifyCustomMessage(customEntry({
      details: buildSelfInjectedDetails('output-recovery'),
      entryOverrides: { content: `${OUTPUT_RECOVERY_INSTRUCTION}（篡改）` },
    }))).toBe('untrusted')
  })

  test('Given 普通消息条目 When 分类 Then 不可信且不算 custom 条目', () => {
    const entry = plainMessageEntry()
    expect(classifyCustomMessage(entry)).toBe('untrusted')
    expect(isCustomProjectedEntry(entry)).toBe(false)
  })
})
