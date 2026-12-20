import { describe, expect, test } from 'bun:test'
import type { ProjectedSessionEntry, SessionMessageEntry } from '@earendil-works/pi-coding-agent'
import type { AssistantMessage, ImageContent, Message, ToolResultMessage, Usage, UserMessage } from '@earendil-works/pi-ai'
import { isToolFailure, callCommand, callFilePath } from '@proma/live-compact'
import { estimateLiveCompactTokens } from './live-compact-token-estimator'
import {
  estimateProjectedEntryTokens,
  IMAGE_TOKEN_ESTIMATE,
  OBSERVATION_MASK_HEADER,
  planObservationMaskingBatch,
} from './live-compact-observation-masking'

const TS = '2026-12-08T08:00:00.000Z'

function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

function entry(id: string, message: Message): ProjectedSessionEntry {
  const sourceEntry: SessionMessageEntry = {
    type: 'message',
    id,
    parentId: null,
    timestamp: TS,
    message,
  }
  return { sourceEntry, messages: [message] }
}

function userEntry(id: string, text: string): ProjectedSessionEntry {
  const msg: UserMessage = { role: 'user', content: text, timestamp: 0 }
  return entry(id, msg)
}

function assistantCall(
  id: string,
  callId: string,
  name: string,
  text: string,
  args: Record<string, string | number | boolean | null> = { file_path: `${id}.ts` },
): ProjectedSessionEntry {
  const msg: AssistantMessage = {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'reasoning stays intact', thinkingSignature: 'sig' },
      { type: 'text', text },
      { type: 'toolCall', id: callId, name, arguments: args },
    ],
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'claude-sonnet-4',
    usage: emptyUsage(),
    stopReason: 'toolUse',
    timestamp: 0,
  }
  return entry(id, msg)
}

function toolResult(id: string, callId: string, toolName: string, text: string, isError = false): ProjectedSessionEntry {
  const msg: ToolResultMessage = {
    role: 'toolResult',
    toolCallId: callId,
    toolName,
    content: [{ type: 'text', text }],
    isError,
    timestamp: 0,
  }
  return entry(id, msg)
}

function toolResultWithImage(
  id: string,
  callId: string,
  toolName: string,
  text: string,
  imageCount = 1,
): ProjectedSessionEntry {
  const images: ImageContent[] = Array.from({ length: imageCount }, (_, i) => ({
    type: 'image',
    data: `img-${i}`,
    mimeType: 'image/png',
  }))
  const msg: ToolResultMessage = {
    role: 'toolResult',
    toolCallId: callId,
    toolName,
    content: [{ type: 'text', text }, ...images],
    isError: false,
    timestamp: 0,
  }
  return entry(id, msg)
}

function bigCode(chars: number, marker = 'line'): string {
  const row = `export const ${marker}Value = 1234567890; // sample payload\n`
  return row.repeat(Math.ceil(chars / row.length)).slice(0, chars)
}

function plan(projected: ProjectedSessionEntry[], overrides: Partial<Parameters<typeof planObservationMaskingBatch>[0]> = {}) {
  return planObservationMaskingBatch({
    projected,
    hostTokens: 155_000,
    targetTokens: 70_000,
    urgentTokens: 150_000,
    contextWindow: 200_000,
    keepRounds: 2,
    keepImageRounds: 2,
    isCacheCold: false,
    estimateTokens: estimateLiveCompactTokens,
    isToolFailure,
    callCommand,
    callFilePath,
    ...overrides,
  })
}

describe('Observation Masking 引擎', () => {
  test('Given 大量旧工具结果与最新保留轮 When 批量规划 Then 100% 保留 user/assistant、按 FIFO 压到 targetTokens 即停且全量归档（>3 条也全部入库）', () => {
    const projected: ProjectedSessionEntry[] = [
      userEntry('u1', '请排查并重构模块'),
      assistantCall('a1', 'c1', 'read', '决定采用 A 方案'),
      toolResult('t1', 'c1', 'read', bigCode(40_000, 'one')),
      assistantCall('a2', 'c2', 'bash', '运行测试'),
      toolResult('t2', 'c2', 'bash', bigCode(40_000, 'two')),
      assistantCall('a3', 'c3', 'grep', '搜索引用'),
      toolResult('t3', 'c3', 'grep', bigCode(40_000, 'three')),
      assistantCall('a4', 'c4', 'read', '继续看第四个文件'),
      toolResult('t4', 'c4', 'read', bigCode(40_000, 'four')),
      // 最近 2 个保留轮（a5/t5, a6/t6）
      assistantCall('a5', 'c5', 'read', '看最新文件 5'),
      toolResult('t5', 'c5', 'read', bigCode(40_000, 'five')),
      assistantCall('a6', 'c6', 'read', '看最新文件 6'),
      toolResult('t6', 'c6', 'read', bigCode(10_000, 'six')),
      userEntry('u2', '收到'),
    ]

    const result = plan(projected, { targetTokens: 120_000, keepRounds: 2 })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected ok')

    // 只改写 t1..t4 中的旧 toolResult，绝不删除/改写任何 user 或 assistant（哪怕含「决定采用」等词）
    for (const draft of result.drafts) {
      expect(['t1', 't2', 't3', 't4']).toContain(draft.targetId)
      expect(draft.replacement).not.toBeNull()
      expect(typeof draft.replacement?.content).toBe('string')
      expect(String(draft.replacement?.content)).toContain(OBSERVATION_MASK_HEADER)
      expect(String(draft.replacement?.content)).toContain(`spine_recall(ref="${draft.targetId}")`)
    }
    // t1..t4 每条约 10K tokens，从 155K 压到 120K 只需切前 4 条（超过 3 条上限仍全部进 recallItems）
    expect(result.drafts.map((d) => d.targetId)).toEqual(['t1', 't2', 't3', 't4'])
    expect(result.recallItems.map((item) => item.id)).toEqual(['t1', 't2', 't3', 't4'])
    expect(result.frontierEntryId).toBe('t4')
    expect(result.frontierToolCallId).toBe('c4')
    expect(result.simulatedTokens).toBeLessThanOrEqual(120_000)

    // 到 targetTokens 即停：若 targetTokens = 140K，只切 t1、t2，保留 t3/t4 原文
    const partial = plan(projected, { targetTokens: 140_000, keepRounds: 2 })
    expect(partial.ok).toBe(true)
    if (!partial.ok) throw new Error('expected partial ok')
    expect(partial.drafts.map((d) => d.targetId)).toEqual(['t1', 't2'])
  })

  test('Given 中等长度失败诊断（<=1800 token）与超长失败日志（>1800 token） When 规划 Then 分别原样保留与留头尾诊断并全量归档', () => {
    const mediumError = 'TypeError: Cannot read properties of undefined (reading "id")\n    at foo.ts:42:9'
    const hugeErrorLines = [
      'Running test suite...',
      'Environment: node 22',
      ...Array.from({ length: 200 }, (_, i) => `ok test #${i} ${'padding '.repeat(6)}`),
      'FAILED: integration_spec crashed with exit code 1',
      'AssertionError: expected 200 to equal 500',
    ].join('\n')

    const projected: ProjectedSessionEntry[] = [
      userEntry('u1', '跑测试'),
      assistantCall('a1', 'c1', 'bash', 'run 1'),
      toolResult('t-med-err', 'c1', 'bash', mediumError, true),
      assistantCall('a2', 'c2', 'bash', 'run 2'),
      toolResult('t-huge-err', 'c2', 'bash', hugeErrorLines, true),
      assistantCall('a3', 'c3', 'read', 'read 3'),
      toolResult('t3', 'c3', 'read', bigCode(20_000, 'three')),
      assistantCall('a4', 'c4', 'read', 'read 4'),
      toolResult('t4', 'c4', 'read', bigCode(4_000, 'four')),
      assistantCall('a5', 'c5', 'read', 'read 5'),
      toolResult('t5', 'c5', 'read', bigCode(4_000, 'five')),
    ]

    const result = plan(projected, { isCacheCold: true, hostTokens: 110_000, keepRounds: 2 })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected ok')

    expect(result.drafts.some((d) => d.targetId === 't-med-err')).toBe(false)
    const hugeDraft = result.drafts.find((d) => d.targetId === 't-huge-err')
    expect(hugeDraft).toBeDefined()
    const summary = String(hugeDraft?.replacement?.content ?? '')
    expect(summary).toContain('FAILED: integration_spec')
    expect(summary).toContain('AssertionError')
    expect(summary).toContain('spine_recall(ref="t-huge-err")')
    expect(result.recallItems.some((item) => item.id === 't-huge-err')).toBe(true)
  })

  test('Given 含图片的工具结果 When 旧轮超出 keepImageRounds Then 释放旧图片并精确扣除图片 token，近期图片保留', () => {
    const projected: ProjectedSessionEntry[] = [
      userEntry('u1', '看几张截图'),
      assistantCall('a1', 'c1', 'browser', 'shot 1'),
      toolResultWithImage('t1', 'c1', 'browser', 'old screenshot 1', 3),
      assistantCall('a2', 'c2', 'browser', 'shot 2'),
      toolResultWithImage('t2', 'c2', 'browser', 'recent screenshot 2', 1),
      assistantCall('a3', 'c3', 'browser', 'shot 3'),
      toolResultWithImage('t3', 'c3', 'browser', 'newest screenshot 3', 1),
    ]

    // keepRounds=1 允许清理 t1/t2 的文本范围，但 keepImageRounds=2 保护 t2、t3 的图片，只释放 t1 的 3 张图（4500 token）
    const result = plan(projected, { keepRounds: 1, keepImageRounds: 2, isCacheCold: true })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected ok')

    expect(result.drafts.map((d) => d.targetId)).toEqual(['t1'])
    expect(result.spans[0]?.releasedImages).toBe(3)
    expect(result.savedTokens).toBeGreaterThan(3 * IMAGE_TOKEN_ESTIMATE - 100)
    expect(String(result.drafts[0]?.replacement?.content)).toContain('已释放 3 张历史图片')
  })

  test('Given 热缓存且净省占比不足 15% 后缀 When 规划 Then 返回 insufficient_cache_roi 保护热缓存；冷缓存同批放行', () => {
    // t1 只有 4500 token，而后面还有 100K 热缓存前缀
    const projected: ProjectedSessionEntry[] = [
      userEntry('u1', 'task'),
      assistantCall('a1', 'c1', 'read', 'old read'),
      toolResult('t1', 'c1', 'read', bigCode(18_000, 'smallish')),
      assistantCall('a2', 'c2', 'read', 'huge recent 1'),
      toolResult('t2', 'c2', 'read', bigCode(160_000, 'keep1')),
      assistantCall('a3', 'c3', 'read', 'huge recent 2'),
      toolResult('t3', 'c3', 'read', bigCode(160_000, 'keep2')),
    ]

    const hotRejected = plan(projected, {
      hostTokens: 110_000, // 低于 150K urgent
      urgentTokens: 150_000,
      isCacheCold: false,
      keepRounds: 2,
    })
    expect(hotRejected.ok).toBe(false)
    if (hotRejected.ok) throw new Error('expected rejection')
    expect(hotRejected.reason).toBe('insufficient_cache_roi')

    // 同样的消息在冷缓存下（重建缓存无额外成本）允许放行
    const coldAllowed = plan(projected, {
      hostTokens: 110_000,
      urgentTokens: 150_000,
      isCacheCold: true,
      keepRounds: 2,
    })
    expect(coldAllowed.ok).toBe(true)
  })

  test('Given assistant toolCall.arguments 与 thinking 块 When 估算条目 token Then 计入两者与图片估算', () => {
    const bigWrite = assistantCall('aw', 'cw', 'write', 'writing file', {
      path: 'huge.ts',
      content: 'x'.repeat(8000),
    })
    const imgResult = toolResultWithImage('ti', 'ci', 'read', 'caption', 2)

    const writeBreakdown = estimateProjectedEntryTokens(bigWrite, estimateLiveCompactTokens)
    expect(writeBreakdown.argTokens).toBeGreaterThan(1900)
    expect(writeBreakdown.thinkingTokens).toBeGreaterThan(0)
    expect(writeBreakdown.total).toBeGreaterThan(writeBreakdown.textTokens + 1900)

    const imgBreakdown = estimateProjectedEntryTokens(imgResult, estimateLiveCompactTokens)
    expect(imgBreakdown.imageCount).toBe(2)
    expect(imgBreakdown.imageTokens).toBe(2 * IMAGE_TOKEN_ESTIMATE)
  })

  test('Given 已归档过的 toolResult When 再次规划 Then 跳过不重复压缩', () => {
    const projected: ProjectedSessionEntry[] = [
      userEntry('u1', 'task'),
      assistantCall('a1', 'c1', 'read', 'read 1'),
      toolResult('t1', 'c1', 'read', `${OBSERVATION_MASK_HEADER}\n已归档`),
      assistantCall('a2', 'c2', 'read', 'read 2'),
      toolResult('t2', 'c2', 'read', bigCode(20_000, 'two')),
      assistantCall('a3', 'c3', 'read', 'read 3'),
      toolResult('t3', 'c3', 'read', bigCode(20_000, 'three')),
    ]

    const result = plan(projected, { isCacheCold: true, keepRounds: 2 })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected no_candidate')
    expect(result.reason).toBe('no_candidate')
  })
})

describe('Observation Masking 预览截断（PORTING #66）', () => {
  test('Given 首行第 157 个码元是 emoji 高代理 When 生成摘要预览 Then 不劈开代理对', () => {
    const projected: ProjectedSessionEntry[] = [
      userEntry('u1', '检查旧输出'),
      assistantCall('a1', 'c1', 'read', '读取旧文件'),
      toolResult('t1', 'c1', 'read', 'a'.repeat(156) + '😀' + 'b'.repeat(160000)),
      assistantCall('a2', 'c2', 'read', '读取新文件 1'),
      toolResult('t2', 'c2', 'read', bigCode(40_000, 'keep1')),
      assistantCall('a3', 'c3', 'read', '读取新文件 2'),
      toolResult('t3', 'c3', 'read', bigCode(40_000, 'keep2')),
    ]
    const result = plan(projected, { keepRounds: 2, targetTokens: 70_000 })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected ok')
    const draft = result.drafts.find((item) => item.targetId === 't1')
    expect(draft).toBeDefined()
    const summary = String(draft?.replacement?.content ?? '')
    expect(summary).toContain('摘要: ' + 'a'.repeat(156) + '...')
    expect(summary).not.toContain('\ud83d')
    expect(summary).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
  })
})
