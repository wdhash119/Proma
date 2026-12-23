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

describe('Observation Masking 费率感知门控与定价悬崖（P3）', () => {
  const buildSameWorkload = (): ProjectedSessionEntry[] => [
    userEntry('u1', '分析旧日志'),
    assistantCall('a1', 'c1', 'read', 'read old'),
    toolResult('t1', 'c1', 'read', bigCode(60_000, 'old')),
    assistantCall('a2', 'c2', 'read', 'read keep1'),
    toolResult('t2', 'c2', 'read', bigCode(40_000, 'keep1')),
    assistantCall('a3', 'c3', 'read', 'read keep2'),
    toolResult('t3', 'c3', 'read', bigCode(40_000, 'keep2')),
  ]

  test('Given 相同负载 When 高价差模型（50×）热缓存 Then 拦截并累计 rentMask，攒够租金后放行', () => {
    const projected = buildSameWorkload()
    const blocked = plan(projected, {
      hostTokens: 120_000,
      urgentTokens: 200_000,
      contextWindow: 256_000,
      keepRounds: 2,
      isCacheCold: false,
      economicsGate: {
        effectiveUrgent: 200_000,
        kRewrite: 49,
        kRtSlice: 1_000,
        qRecall: 0.1,
        tau: 12,
        rentMask: 0,
      },
    })
    expect(blocked.ok).toBe(false)
    if (blocked.ok) throw new Error('expected high-spread model to block')
    expect(blocked.reason).toBe('insufficient_cache_roi')
    expect(blocked.cacheRewriteCost).toBeGreaterThan(0)
    expect(blocked.rentMask).toBe(blocked.savedTokens)

    const unlocked = plan(projected, {
      hostTokens: 120_000,
      urgentTokens: 200_000,
      contextWindow: 256_000,
      keepRounds: 2,
      isCacheCold: false,
      economicsGate: {
        effectiveUrgent: 200_000,
        kRewrite: 49,
        kRtSlice: 1_000,
        qRecall: 0.1,
        tau: 120,
        rentMask: blocked.cacheRewriteCost ?? 0,
      },
    })
    expect(unlocked.ok).toBe(true)
  })

  test('Given 相同负载 When 低价差模型（2×）热缓存 Then 所需租金与重写成本远低于高价差模型（50×）并率先放行', () => {
    const projected: ProjectedSessionEntry[] = [
      userEntry('u1', '分析旧日志'),
      assistantCall('a1', 'c1', 'read', 'read old'),
      toolResult('t1', 'c1', 'read', bigCode(80_000, 'old')),
      assistantCall('a2', 'c2', 'read', 'read keep1'),
      toolResult('t2', 'c2', 'read', bigCode(20_000, 'keep1')),
      assistantCall('a3', 'c3', 'read', 'read keep2'),
      toolResult('t3', 'c3', 'read', bigCode(20_000, 'keep2')),
    ]
    const lowSpread = plan(projected, {
      hostTokens: 120_000,
      urgentTokens: 200_000,
      contextWindow: 256_000,
      keepRounds: 2,
      isCacheCold: false,
      economicsGate: {
        effectiveUrgent: 200_000,
        kRewrite: 1,
        kRtSlice: 500,
        qRecall: 0.1,
        tau: 12,
        rentMask: 15_000,
      },
    })
    const highSpread = plan(projected, {
      hostTokens: 120_000,
      urgentTokens: 200_000,
      contextWindow: 256_000,
      keepRounds: 2,
      isCacheCold: false,
      economicsGate: {
        effectiveUrgent: 200_000,
        kRewrite: 49,
        kRtSlice: 500,
        qRecall: 0.1,
        tau: 12,
        rentMask: 15_000,
      },
    })
    expect(lowSpread.ok).toBe(true)
    expect(highSpread.ok).toBe(false)
  })

  test('Given 1M 窗口但含 200K 定价悬崖 When hostTokens 逼近悬崖达到 effectiveUrgent Then 绕过热缓存重写惩罚提前掩码', () => {
    const projected: ProjectedSessionEntry[] = [
      userEntry('u1', '分析旧日志'),
      assistantCall('a1', 'c1', 'read', 'read old'),
      toolResult('t1', 'c1', 'read', bigCode(200_000, 'old')),
      assistantCall('a2', 'c2', 'read', 'read keep1'),
      toolResult('t2', 'c2', 'read', bigCode(40_000, 'keep1')),
      assistantCall('a3', 'c3', 'read', 'read keep2'),
      toolResult('t3', 'c3', 'read', bigCode(40_000, 'keep2')),
    ]
    const result = plan(projected, {
      hostTokens: 185_000,
      urgentTokens: 750_000,
      contextWindow: 1_000_000,
      keepRounds: 2,
      isCacheCold: false,
      economicsGate: {
        effectiveUrgent: 180_000,
        kRewrite: 49,
        kRtSlice: 2_000,
        qRecall: 0.2,
        tau: 10,
        rentMask: 0,
      },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected cliff-active bypass')
    expect(result.effectiveUrgent).toBe(180_000)
    expect(result.cacheRewriteCost).toBe(0)
  })
})

describe('Observation Masking 入站预览指针继承（设计 §4.2.3）', () => {
  /** 与 live-compact-ingress 的帧格式同形：头部标记 + 原文存档行带 ingress ref。 */
  function ingressPreview(ref: string): string {
    return [
      '[Live Compact · 入站预览]',
      'JSON array (400)',
      `First: ${'x'.repeat(6000)}`,
      `Last: ${'y'.repeat(6000)}`,
      `[原文存档: ${ref} | 共 400 行 / 约 30000 tokens（已省约 27000 tokens）]`,
      `如需查看省略部分，请调用 spine_recall(ref="${ref}", offset=1, limit=160) 或 spine_recall(ref="${ref}", query="...")。`,
    ].join('\n')
  }

  test('Given 旧工具结果已是入站预览 When 掩码 Then stub 直接指向 ingress ref 且不二次归档', () => {
    const projected: ProjectedSessionEntry[] = [
      userEntry('u1', '分析大 JSON'),
      assistantCall('a1', 'c1', 'bash', 'cat big.json'),
      toolResult('t1', 'c1', 'bash', ingressPreview('ingress:call_1')),
      assistantCall('a2', 'c2', 'read', 'read keep1'),
      toolResult('t2', 'c2', 'read', bigCode(40_000, 'keep1')),
      assistantCall('a3', 'c3', 'read', 'read keep2'),
      toolResult('t3', 'c3', 'read', bigCode(40_000, 'keep2')),
    ]
    const result = plan(projected, {
      contextWindow: 30_000,
      hostTokens: 30_000,
      targetTokens: 28_000,
      urgentTokens: 25_000,
      keepRounds: 2,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const t1Draft = result.drafts.find((d) => d.targetId === 't1')
    expect(t1Draft).toBeDefined()
    const content = t1Draft?.replacement?.content
    const text = typeof content === 'string' ? content : ''
    expect(text).toContain('spine_recall(ref="ingress:call_1")')
    expect(text).not.toContain('spine_recall(ref="t1")')
    // 原文已在 ingress 存档：不得把预览再归档一份（防冗余与二重失链）。
    expect(result.recallItems.some((item) => item.id === 't1')).toBe(false)
    const span = result.spans.find((s) => s.entryId === 't1')
    expect(span?.recalled).toBe(false)
    expect(span?.ingressRef).toBe('ingress:call_1')
  })

  test('Given 普通旧工具结果（非入站预览） When 掩码 Then 仍按 entryId 全量归档（行为不变）', () => {
    const projected: ProjectedSessionEntry[] = [
      userEntry('u1', '分析'),
      assistantCall('a1', 'c1', 'read', 'read old'),
      toolResult('t1', 'c1', 'read', bigCode(12_000, 'old')),
      assistantCall('a2', 'c2', 'read', 'read keep1'),
      toolResult('t2', 'c2', 'read', bigCode(40_000, 'keep1')),
      assistantCall('a3', 'c3', 'read', 'read keep2'),
      toolResult('t3', 'c3', 'read', bigCode(40_000, 'keep2')),
    ]
    const result = plan(projected, {
      contextWindow: 30_000,
      hostTokens: 30_000,
      targetTokens: 28_000,
      urgentTokens: 25_000,
      keepRounds: 2,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.recallItems.some((item) => item.id === 't1')).toBe(true)
    const span = result.spans.find((s) => s.entryId === 't1')
    expect(span?.recalled).toBe(true)
    expect(span?.ingressRef).toBeUndefined()
  })
})

describe('Observation Masking τ 弹性尾部保护（设计 §4.3.3）', () => {
  /** t0 在最后一条 user 之前（旧回合）；t1–t4 在当前活跃用户回合内，keepRounds=2 保护 t3/t4。 */
  function elasticProjection(): ProjectedSessionEntry[] {
    return [
      userEntry('u1', '旧任务'),
      assistantCall('a0', 'c0', 'read', 'read old'),
      toolResult('t0', 'c0', 'read', bigCode(60_000, 'old')),
      userEntry('u2', '当前任务'),
      assistantCall('a1', 'c1', 'read', 'read r1'),
      toolResult('t1', 'c1', 'read', bigCode(60_000, 'r1')),
      assistantCall('a2', 'c2', 'read', 'read r2'),
      toolResult('t2', 'c2', 'read', bigCode(60_000, 'r2')),
      assistantCall('a3', 'c3', 'read', 'read r3'),
      toolResult('t3', 'c3', 'read', bigCode(60_000, 'r3')),
      assistantCall('a4', 'c4', 'read', 'read r4'),
      toolResult('t4', 'c4', 'read', bigCode(60_000, 'r4')),
    ]
  }

  const baseGate = {
    effectiveUrgent: 200_000,
    kRewrite: 1,
    kRtSlice: 120_000,
    qRecall: 0.01,
    tau: 10,
    rentMask: 500_000,
  }
  const baseInput = {
    hostTokens: 120_000,
    targetTokens: 70_000,
    urgentTokens: 200_000,
    contextWindow: 256_000,
    keepRounds: 2,
  }

  test('Given 热缓存持有区间 + 活跃回合内近期结果 When 传 kIn Then 弹性尾部持有近期结果、只掩码最后 user 之前的旧结果', () => {
    const result = plan(elasticProjection(), {
      ...baseInput,
      economicsGate: { ...baseGate, kIn: 10 },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    // t1/t2 超出 keepRounds 但仍在活跃回合内：q_i=e^{-stepsAgo/τ} 高，净收益非正 → 持有。
    expect(result.drafts.map((d) => d.targetId)).toEqual(['t0'])
    expect(result.elasticHeld).toBe(2)
  })

  test('Given 相同负载 When 不传 kIn Then 保持 keepRounds 硬边界行为（旧行为不变）', () => {
    const result = plan(elasticProjection(), {
      ...baseInput,
      economicsGate: { ...baseGate },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.drafts.map((d) => d.targetId)).toEqual(['t0', 't1', 't2'])
    expect(result.elasticHeld).toBeUndefined()
  })

  test('Given 达到 effectiveUrgent 或冷缓存 When 弹性条件不成立 Then 旁路弹性保护照常掩码', () => {
    const urgent = plan(elasticProjection(), {
      ...baseInput,
      hostTokens: 210_000,
      economicsGate: { ...baseGate, kIn: 10 },
    })
    expect(urgent.ok).toBe(true)
    if (urgent.ok) {
      expect(urgent.drafts.map((d) => d.targetId)).toContain('t1')
      expect(urgent.elasticHeld).toBeUndefined()
    }

    const cold = plan(elasticProjection(), {
      ...baseInput,
      isCacheCold: true,
      economicsGate: { ...baseGate, kIn: 10 },
    })
    expect(cold.ok).toBe(true)
    if (cold.ok) {
      expect(cold.drafts.map((d) => d.targetId)).toContain('t1')
      expect(cold.elasticHeld).toBeUndefined()
    }
  })
})
