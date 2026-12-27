import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { estimateLiveCompactTokens } from './live-compact-token-estimator'
import { PolicyController, resolvePriceRates } from '@proma/live-compact'

function makePolicy(modelId = 'deepseek-v4.1-flash', initial?: { offloadAlpha?: number; offloadBeta?: number }): PolicyController {
  const policy = new PolicyController({
    usableWindow: 200_000,
    rates: resolvePriceRates(modelId),
    preset: 'latest',
  })
  if (initial?.offloadAlpha !== undefined) policy.est.offloadAlpha = initial.offloadAlpha
  if (initial?.offloadBeta !== undefined) policy.est.offloadBeta = initial.offloadBeta
  return policy
}
import { LiveCompactRecallStore, recallStoreResult } from './live-compact-recall-store'
import {
  allowStructuredContent,
  INGRESS_PREVIEW_HEADER,
  tryIngressOffload,
} from './live-compact-ingress'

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
    const policy = makePolicy('deepseek-v4.1-flash')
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
      policy,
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
    const policy = makePolicy('deepseek-v4.1-flash')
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
      policy,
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
      policy,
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
      policy,
      store,
      estimateTokens: estimateLiveCompactTokens,
    })
    expect(sidecarTouch).toEqual({ offloaded: false, reason: 'touches_sidecar' })
  })

  test('sidecar 容量不足时 fail-open 原样放行', () => {
    const store = createStore({ maxSidecarBytes: 128 })
    const policy = makePolicy('deepseek-v4.1-flash')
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
      policy,
      store,
      estimateTokens: estimateLiveCompactTokens,
    })
    expect(result).toEqual({ offloaded: false, reason: 'store_failed' })
  })

  test('Given ≤65 行输出 When 入站预览 Then 首尾不重叠且不声称「已省略」', () => {
    const store = createStore()
    const policy = makePolicy('deepseek-v4.1-flash')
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
      policy,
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

  test('Given Pi 1.11+ structuredContent 与 nested call When 检查放行策略 Then 仅允许已知纯文本结构并原样透传', () => {
    expect(allowStructuredContent('read', undefined)).toBe(true)
    expect(allowStructuredContent('read', 'plain file text')).toBe(true)
    expect(allowStructuredContent('read', { bad: true })).toBe(false)
    expect(allowStructuredContent('bash', { output: 'ok', exitCode: 0 })).toBe(true)
    expect(allowStructuredContent('powershell', { output: 'ok' })).toBe(true)
    expect(allowStructuredContent('bash', ['not-object'])).toBe(false)
    expect(allowStructuredContent('bash', { noOutput: 1 })).toBe(false)
    expect(allowStructuredContent('custom_mcp', { data: 1 })).toBe(false)

    const store = createStore()
    const policy = makePolicy('deepseek-v4.1-flash')
    const bigText = Array.from({ length: 400 }, (_, i) => `line ${i}: ${'payload '.repeat(20)}`).join('\n')

    const nested = tryIngressOffload({
      toolCallId: 'parent/1',
      parentToolCallId: 'parent',
      toolName: 'bash',
      args: { command: 'ls' },
      content: [{ type: 'text', text: bigText }],
      isError: false,
      enabled: true,
      isCacheCold: false,
      latestTokens: 40_000,
      modelId: 'deepseek-v4.1-flash',
      policy,
      store,
      estimateTokens: estimateLiveCompactTokens,
    })
    expect(nested).toEqual({ offloaded: false, reason: 'nested_call' })

    const rejected = tryIngressOffload({
      toolCallId: 'call_sc_bad',
      toolName: 'custom_mcp',
      args: {},
      content: [{ type: 'text', text: bigText }],
      structuredContent: { items: [1, 2, 3] },
      isError: false,
      enabled: true,
      isCacheCold: false,
      latestTokens: 40_000,
      modelId: 'deepseek-v4.1-flash',
      policy,
      store,
      estimateTokens: estimateLiveCompactTokens,
    })
    expect(rejected).toEqual({ offloaded: false, reason: 'structured_content' })

    const sc = { output: bigText, exitCode: 0 }
    const allowed = tryIngressOffload({
      toolCallId: 'call_sc_ok',
      toolName: 'bash',
      args: { command: 'cat big.log' },
      content: [{ type: 'text', text: bigText }],
      structuredContent: sc,
      isError: false,
      enabled: true,
      isCacheCold: false,
      latestTokens: 40_000,
      modelId: 'deepseek-v4.1-flash',
      policy,
      store,
      estimateTokens: estimateLiveCompactTokens,
    })
    expect(allowed.offloaded).toBe(true)
    if (allowed.offloaded) {
      expect(allowed.structuredContent).toEqual(sc)
    }
  })

  test('Given 含 emoji 代理对的长文本与孤立代理项 When 入站预览 Then 截断不劈开代理对且拒绝非良构 UTF-16', () => {
    const store = createStore()
    const policy = makePolicy('deepseek-v4.1-flash')

    const malformed = tryIngressOffload({
      toolCallId: 'call_bad_utf16',
      toolName: 'bash',
      args: { command: 'echo bad' },
      content: [{ type: 'text', text: 'bad\uD800pair'.repeat(5000) }],
      isError: false,
      enabled: true,
      isCacheCold: false,
      latestTokens: 40_000,
      modelId: 'deepseek-v4.1-flash',
      policy,
      store,
      estimateTokens: estimateLiveCompactTokens,
    })
    expect(malformed).toEqual({ offloaded: false, reason: 'malformed_utf16' })

    // 精确在 1500 字符边界放置 😀，验证 safeSliceStart 不劈开代理对。
    const headWithEmoji = `${'a'.repeat(1499)}😀${'b'.repeat(20)}`
    const body = Array.from({ length: 120 }, (_, i) => `row ${i}: ${'detail '.repeat(25)}`).join('\n')
    const result = tryIngressOffload({
      toolCallId: 'call_emoji_1',
      toolName: 'bash',
      args: { command: 'cat emoji.log' },
      content: [{ type: 'text', text: `${headWithEmoji}\n${body}` }],
      isError: false,
      enabled: true,
      isCacheCold: false,
      latestTokens: 40_000,
      modelId: 'deepseek-v4.1-flash',
      policy,
      store,
      estimateTokens: estimateLiveCompactTokens,
    })
    expect(result.offloaded).toBe(true)
    if (result.offloaded && result.content[0]?.type === 'text') {
      expect(result.content[0].text.isWellFormed()).toBe(true)
    }
  })

  test('Given appendOnlyGuarded 且逼近宿主压缩线 When 成功纯文本命令输出越线 Then 触发 append-only-pressure 提前归档', () => {
    const store = createStore()
    // 抬高回读先验（q=0.5）并配合 gpt-4o（kIn=2），使常规经济阈值约 8K+ tokens，
    // 从而确保约 4K tokens 的输出不会走 priced，只有 append-only-pressure 才会提前归档。
    const policy = makePolicy('gpt-4o', { offloadAlpha: 10, offloadBeta: 10 })
    // 约 4000 tokens（16000 chars）：低于常规经济阈值，但大于 2 * DEFAULT_PREVIEW_TOKENS（1300）且越过 room=3500。
    const mediumOutput = Array.from({ length: 200 }, (_, i) => `ok line ${i}: ${'x'.repeat(66)}`).join('\n')

    const pressured = tryIngressOffload({
      toolCallId: 'call_pressure_1',
      toolName: 'bash',
      args: { command: 'rg foo' },
      content: [{ type: 'text', text: mediumOutput }],
      details: { exitCode: 0 },
      isError: false,
      enabled: true,
      isCacheCold: false,
      latestTokens: 180_000,
      modelId: 'gpt-4o',
      appendOnlyGuarded: true,
      penroPreset: 'latest',
      compactionRoomTokens: 3_500,
      policy,
      store,
      estimateTokens: estimateLiveCompactTokens,
    })
    expect(pressured.offloaded).toBe(true)
    if (pressured.offloaded) {
      expect(pressured.reason).toBe('append-only-pressure')
    }

    // 非零 exitCode、未处于 appendOnlyGuarded、或 paper-v1 预设时不触发提前归档。
    const failedExit = tryIngressOffload({
      toolCallId: 'call_pressure_fail',
      toolName: 'bash',
      args: { command: 'rg foo' },
      content: [{ type: 'text', text: mediumOutput }],
      details: { exitCode: 1 },
      isError: false,
      enabled: true,
      isCacheCold: false,
      latestTokens: 180_000,
      modelId: 'gpt-4o',
      appendOnlyGuarded: true,
      penroPreset: 'latest',
      compactionRoomTokens: 3_500,
      policy,
      store,
      estimateTokens: estimateLiveCompactTokens,
    })
    expect(failedExit.offloaded).toBe(false)

    const notGuarded = tryIngressOffload({
      toolCallId: 'call_pressure_unguarded',
      toolName: 'bash',
      args: { command: 'rg foo' },
      content: [{ type: 'text', text: mediumOutput }],
      details: { exitCode: 0 },
      isError: false,
      enabled: true,
      isCacheCold: false,
      latestTokens: 180_000,
      modelId: 'gpt-4o',
      appendOnlyGuarded: false,
      penroPreset: 'latest',
      compactionRoomTokens: 3_500,
      policy,
      store,
      estimateTokens: estimateLiveCompactTokens,
    })
    expect(notGuarded.offloaded).toBe(false)
  })
})
