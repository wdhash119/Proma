import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { estimateLiveCompactTokens } from './live-compact-token-estimator'
import { LiveCompactEconomics } from './live-compact-economics'
import { LiveCompactRecallStore, recallStoreResult } from './live-compact-recall-store'
import { INGRESS_PREVIEW_HEADER, tryIngressOffload } from './live-compact-ingress'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function createStore(opts?: { maxSidecarBytes?: number }) {
  const root = mkdtempSync(join(tmpdir(), 'proma-ingress-'))
  roots.push(root)
  const sessionFile = join(root, 'session.jsonl')
  const store = new LiveCompactRecallStore(opts)
  store.bind(sessionFile)
  return store
}

describe('live-compact-ingress: L0 入站动态预归档', () => {
  test('大 JSON 输出被归档为结构化预览，且保留非文本块并可分页取回', () => {
    const store = createStore()
    const economics = new LiveCompactEconomics()
    const items = Array.from({ length: 400 }, (_, i) => ({
      id: i,
      name: `entry-${i}`,
      payload: 'x'.repeat(120),
    }))
    const rawJson = JSON.stringify(items)
    const imageBlock = { type: 'image' as const, data: 'abc', mimeType: 'image/png' }

    const result = tryIngressOffload({
      toolCallId: 'call_json_1',
      toolName: 'bash',
      args: { command: 'cat big.json' },
      content: [{ type: 'text', text: rawJson }, imageBlock],
      isError: false,
      enabled: true,
      isCacheCold: false,
      latestTokens: 40_000,
      modelId: 'deepseek-v4.1-flash',
      economics,
      store,
      estimateTokens: estimateLiveCompactTokens,
    })

    expect(result.offloaded).toBe(true)
    if (!result.offloaded) return
    expect(result.ref).toBe('ingress:call_json_1')
    expect(result.content).toHaveLength(2)
    expect(result.content[1]).toEqual(imageBlock)
    const preview = result.content[0]
    expect(preview?.type).toBe('text')
    if (preview?.type === 'text') {
      expect(preview.text).toContain(INGRESS_PREVIEW_HEADER)
      expect(preview.text).toContain('JSON array (400)')
      expect(preview.text).toContain('spine_recall(ref="ingress:call_json_1"')
    }

    const recalled = recallStoreResult(store, 'call_json_1')
    expect(recalled.found).toBe(true)
    expect(recalled.resolvedRef).toBe('ingress:call_json_1')
  })

  test('普通长日志保留首尾与首个诊断行，排除工具与 sidecar 路径不拦截', () => {
    const store = createStore()
    const economics = new LiveCompactEconomics()
    const lines = Array.from({ length: 400 }, (_, i) =>
      i === 120 ? 'ERROR TS2345: argument mismatch in handler' : `log line ${i}: ${'detail '.repeat(16)}`,
    )

    const offloaded = tryIngressOffload({
      toolCallId: 'call_log_1',
      toolName: 'bash',
      args: { command: 'npm test' },
      content: [{ type: 'text', text: lines.join('\n') }],
      isError: false,
      enabled: true,
      isCacheCold: false,
      latestTokens: 30_000,
      modelId: 'deepseek-v4.1-flash',
      economics,
      store,
      estimateTokens: estimateLiveCompactTokens,
    })
    expect(offloaded.offloaded).toBe(true)
    if (offloaded.offloaded && offloaded.content[0]?.type === 'text') {
      expect(offloaded.content[0].text).toContain('[首个诊断 @ L121]')
    }

    const excluded = tryIngressOffload({
      toolCallId: 'call_recall_1',
      toolName: 'spine_recall',
      args: { ref: 'x' },
      content: [{ type: 'text', text: lines.join('\n') }],
      isError: false,
      enabled: true,
      isCacheCold: false,
      latestTokens: 30_000,
      economics,
      store,
      estimateTokens: estimateLiveCompactTokens,
    })
    expect(excluded).toEqual({ offloaded: false, reason: 'excluded_tool' })

    const sidecarTouch = tryIngressOffload({
      toolCallId: 'call_sidecar_1',
      toolName: 'bash',
      args: { command: 'cat session.jsonl.spine.jsonl' },
      content: [{ type: 'text', text: lines.join('\n') }],
      isError: false,
      enabled: true,
      isCacheCold: false,
      latestTokens: 30_000,
      economics,
      store,
      estimateTokens: estimateLiveCompactTokens,
    })
    expect(sidecarTouch).toEqual({ offloaded: false, reason: 'touches_sidecar' })
  })

  test('sidecar 容量不足时 fail-open 原样放行', () => {
    const store = createStore({ maxSidecarBytes: 128 })
    const economics = new LiveCompactEconomics()
    const bigText = Array.from({ length: 300 }, (_, i) => `row ${i}: ${'payload '.repeat(20)}`).join('\n')

    const result = tryIngressOffload({
      toolCallId: 'call_cap_1',
      toolName: 'bash',
      args: { command: 'cat huge.log' },
      content: [{ type: 'text', text: bigText }],
      isError: false,
      enabled: true,
      isCacheCold: false,
      latestTokens: 20_000,
      modelId: 'deepseek-v4.1-flash',
      economics,
      store,
      estimateTokens: estimateLiveCompactTokens,
    })
    expect(result).toEqual({ offloaded: false, reason: 'store_failed' })
  })

  test('Given ≤65 行输出 When 入站预览 Then 首尾不重叠且不声称「已省略」', () => {
    const store = createStore()
    const economics = new LiveCompactEconomics()
    const lines = Array.from({ length: 40 }, (_, i) => `row ${i}: ${'detail '.repeat(40)}`)
    const result = tryIngressOffload({
      toolCallId: 'call_short_1',
      toolName: 'bash',
      args: { command: 'cat medium.log' },
      content: [{ type: 'text', text: lines.join('\n') }],
      isError: false,
      enabled: true,
      isCacheCold: false,
      latestTokens: 30_000,
      modelId: 'deepseek-v4.1-flash',
      economics,
      store,
      estimateTokens: estimateLiveCompactTokens,
    })
    expect(result.offloaded).toBe(true)
    if (!result.offloaded) return
    const preview = result.content[0]
    if (preview?.type !== 'text') throw new Error('预览应为文本块')
    expect(preview.text).toContain('row 0')
    expect(preview.text).toContain('row 39')
    expect(preview.text).not.toContain('已省略')
  })
})
