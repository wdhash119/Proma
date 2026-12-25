import { describe, expect, test } from 'bun:test'
import type { ProjectedSessionEntry } from '@earendil-works/pi-coding-agent'
import { PenroFoldRuntime } from './live-compact-penro-fold'
import { LiveCompactRecallStore } from './live-compact-recall-store'

function project(id: string, message: Record<string, unknown>): ProjectedSessionEntry {
  return { sourceEntry: { id }, messages: [message] } as unknown as ProjectedSessionEntry
}

function history(): ProjectedSessionEntry[] {
  const big = 'result payload '.repeat(400)
  return [
    project('u1', { role: 'user', content: [{ type: 'text', text: 'task one' }] }),
    project('a1', {
      role: 'assistant',
      stopReason: 'toolUse',
      content: [
        { type: 'text', text: 'step 1' },
        { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } },
      ],
    }),
    project('t1', { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: big }] }),
    project('u2', { role: 'user', content: [{ type: 'text', text: 'task two' }] }),
    project('a2', { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: 'current' }] }),
  ]
}

function makeRuntime(overrides: Partial<ConstructorParameters<typeof PenroFoldRuntime>[0]> = {}): {
  runtime: PenroFoldRuntime
  store: LiveCompactRecallStore
  events: Array<{ event: string; fields: Record<string, unknown> }>
} {
  const store = new LiveCompactRecallStore()
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const runtime = new PenroFoldRuntime(
    {
      stageFold: true,
      penroPreset: 'paper-v1',
      foldConservatism: 'auto',
      contextWindow: 200_000,
      ...overrides,
    },
    store,
    (event, fields = {}) => events.push({ event, fields }),
    undefined,
  )
  return { runtime, store, events }
}

const model = { id: 'test-model', cost: { input: 1, cacheRead: 1, output: 1 } }

describe('Penro 阶段折叠控制器（P2）', () => {
  test('Given 已完成工作与活跃用户 When 反复请求 Then 累积租金后生成 notice 并注入 grant', () => {
    const { runtime } = makeRuntime()
    let notice: string | undefined
    for (let i = 0; i < 80; i += 1) {
      notice = runtime.prepareNotice(history(), 30_000, model, model.id)
      if (notice) break
    }
    expect(notice).toBeDefined()
    expect(notice).toContain('<live_compact_notice>')
    expect(notice).toContain('spine_recall')
    expect(runtime.getGrantState()?.spans.length).toBeGreaterThan(0)
  })

  test('Given 有效 notice When 单独调用 fold Then fail-closed 归档并生成 turn_end 草案', () => {
    const { runtime, store, events } = makeRuntime()
    let notice: string | undefined
    for (let i = 0; i < 80; i += 1) {
      notice = runtime.prepareNotice(history(), 30_000, model, model.id)
      if (notice) break
    }
    expect(notice).toBeDefined()
    const grant = runtime.getGrantState()
    const targetId = grant?.spans[0]?.[0]
    expect(targetId).toBeDefined()
    if (!targetId) return

    const withCall = [
      ...history().slice(0, 4),
      project('foldCall', {
        role: 'assistant',
        stopReason: 'toolUse',
        content: [
          { type: 'toolCall', id: 'call-fold', name: 'spine_recall', arguments: { action: 'fold' } },
        ],
      }),
    ]
    const result = runtime.queueFold('call-fold', [{ start_id: targetId, text: 'folded state' }], withCall)
    expect(result.queued).toBe(1)
    const foldId = result.targets[0] ?? ''
    expect(store.lookup(foldId).item?.text).toContain('result payload')
    expect(store.lookup(`${foldId}:catalog`).item?.text).toContain('#L1-L')
    expect(events.some((e) => e.event === 'stage_fold' && e.fields.phase === 'queued')).toBe(true)

    // turn_end 后投影多了 fold 工具结果；折叠范围仍连续可落地。
    const landing = [
      ...history().slice(0, 4),
      project('foldCall', {
        role: 'assistant',
        stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 'call-fold', name: 'spine_recall', arguments: { action: 'fold' } }],
      }),
      project('foldResult', { role: 'toolResult', toolCallId: 'call-fold', toolName: 'spine_recall', content: [{ type: 'text', text: 'ok' }] }),
    ]
    const drained = runtime.drainPending(landing)
    expect(drained?.plans).toHaveLength(1)
    expect(drained?.drafts).toHaveLength(grant?.spans[0]?.[1] ? 2 : 2)
    const firstDraft = drained?.drafts[0] as { targetId?: string; replacement?: { content?: Array<{ text?: string }> } } | undefined
    expect(firstDraft?.replacement?.content?.[0]?.text).toContain('[Live Compact · 阶段折叠]')
    expect(firstDraft?.replacement?.content?.[0]?.text).toContain('folded state')
    expect(drained?.drafts[1]?.replacement).toBeNull()
    expect(events.some((e) => e.event === 'stage_fold' && e.fields.phase === 'landed')).toBe(true)
  })

  test('Given 受保护条目命中折叠范围 When queueFold Then 拒绝且不产生存档', () => {
    const { runtime, store } = makeRuntime()
    let notice: string | undefined
    for (let i = 0; i < 80; i += 1) {
      notice = runtime.prepareNotice(history(), 30_000, model, model.id)
      if (notice) break
    }
    const targetId = runtime.getGrantState()?.spans[0]?.[0]
    expect(targetId).toBeDefined()
    if (!targetId) return
    const withCall = [
      ...history().slice(0, 4),
      project('foldCall', {
        role: 'assistant',
        stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 'call-fold', name: 'spine_recall', arguments: { action: 'fold' } }],
      }),
    ]
    expect(() => runtime.queueFold('call-fold', [{ start_id: targetId, text: 'x' }], withCall, {
      protectedEntryIds: new Set(['a1']),
    })).toThrow(/Protected fold range/)
    expect(store.size).toBe(0)
  })

  test('Given stageFold 关闭 When prepareNotice/queue Then 无 notice 且拒绝 fold', () => {
    const { runtime } = makeRuntime({ stageFold: false })
    expect(runtime.prepareNotice(history(), 30_000, model, model.id)).toBeUndefined()
    expect(() => runtime.queueFold('call-fold', [{ start_id: 'ra1', text: 'x' }], history())).toThrow(/Stage fold disabled/)
  })
})
