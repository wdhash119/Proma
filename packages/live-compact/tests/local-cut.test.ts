import assert from 'node:assert/strict'
import test from 'node:test'
import {
  LOCAL_CUT_MARKER,
  extractIngressPointer,
  isLocalCutCard,
  resolveGuardUserSpans,
  resolvePressureTokens,
  resolveStartTokens,
  selectLocalCuts,
  type LocalCutEntry,
} from '../src/local-cut.ts'

const user = (id: string, text = 'task'): LocalCutEntry => ({
  sourceId: id,
  message: { role: 'user', content: [{ type: 'text', text }] },
})

const assistantCalls = (id: string, calls: Array<{ id: string; name: string; arguments?: unknown }>): LocalCutEntry => ({
  sourceId: id,
  message: {
    role: 'assistant',
    content: calls.map((c) => ({ type: 'toolCall', id: c.id, name: c.name, arguments: c.arguments ?? {} })),
  },
})

const result = (
  id: string,
  callId: string,
  name: string,
  text: string,
  extra: Partial<LocalCutEntry['message']> = {},
): LocalCutEntry => ({
  sourceId: id,
  message: {
    role: 'toolResult',
    toolCallId: callId,
    toolName: name,
    content: [{ type: 'text', text }],
    ...extra,
  },
})

test('resolveStartTokens, resolvePressureTokens and resolveGuardUserSpans follow adaptive thresholds', () => {
  assert.equal(resolveStartTokens(200_000), 48_000)
  assert.equal(resolveStartTokens(40_000), 10_000)
  assert.equal(resolveStartTokens(2_000), 1_000)
  assert.equal(resolveStartTokens(200_000, 12_000), 12_000)

  assert.equal(resolvePressureTokens(200_000, 48_000), 170_000)
  assert.equal(resolvePressureTokens(100_000, 25_000), 75_424)
  assert.equal(resolvePressureTokens(200_000, 48_000, 150_000), 150_000)

  assert.equal(resolveGuardUserSpans(100_000, 200_000, 48_000), 1)
  assert.equal(resolveGuardUserSpans(170_000, 200_000, 48_000), 0)
  assert.equal(resolveGuardUserSpans(100_000, 200_000, 48_000, undefined, 0), 0)
})

test('adaptive guard protects active user task and clears previous completed task on next user message', () => {
  const big = 'line payload data\n'.repeat(400)
  const entries: LocalCutEntry[] = [
    user('u1', 'first task'),
    assistantCalls('a1', [{ id: 'c1', name: 'bash', arguments: { command: 'cat log' } }]),
    result('t1', 'c1', 'bash', big),
    user('u2', 'second task'),
    assistantCalls('a2', [{ id: 'c2', name: 'bash', arguments: { command: 'cat current' } }]),
    result('t2', 'c2', 'bash', big),
  ]

  // totalTokens < pressureTokens (170k): guardUserSpans = 1 → t1 is cut, t2 is protected.
  const cuts = selectLocalCuts(entries, { totalTokens: 60_000, contextWindow: 200_000 })
  assert.equal(cuts.length, 1)
  assert.equal(cuts[0]?.targetId, 't1')
  assert.equal(cuts[0]?.pool, 'done')
  assert.ok(cuts[0]?.cardText.startsWith(LOCAL_CUT_MARKER))
  assert.ok(cuts[0]?.cardText.includes('[原文存档: t1]'))
  assert.ok((cuts[0]?.savedTokens ?? 0) >= 200)
})

test('pressure relaxes user guard and falls back to keepRounds=3', () => {
  const big = 'line payload data\n'.repeat(400)
  const entries: LocalCutEntry[] = [
    user('u1', 'single long task'),
    assistantCalls('a1', [{ id: 'c1', name: 'bash', arguments: { command: 'step 1' } }]),
    result('t1', 'c1', 'bash', big),
    assistantCalls('a2', [{ id: 'c2', name: 'bash', arguments: { command: 'step 2' } }]),
    result('t2', 'c2', 'bash', big),
    assistantCalls('a3', [{ id: 'c3', name: 'bash', arguments: { command: 'step 3' } }]),
    result('t3', 'c3', 'bash', big),
    assistantCalls('a4', [{ id: 'c4', name: 'bash', arguments: { command: 'step 4' } }]),
    result('t4', 'c4', 'bash', big),
  ]

  // Below pressure: active task protected → 0 cuts.
  assert.equal(selectLocalCuts(entries, { totalTokens: 60_000, contextWindow: 200_000 }).length, 0)

  // At pressure: guard relaxed to 0, keepRounds=3 → only t1 is eligible.
  const pressured = selectLocalCuts(entries, { totalTokens: 175_000, contextWindow: 200_000 })
  assert.deepEqual(pressured.map((c) => c.targetId), ['t1'])
  assert.equal(pressured[0]?.pool, 'active')
})

test('parallel toolResults evaluate independently, keep failed by default, preserve images and inherit ingress ref', () => {
  const big = 'output line content\n'.repeat(400)
  const failed = 'error: boom\n'.repeat(50) + '[exit code: 1]'
  const ingressText = `[Live Compact · 入站预览]\n${'summary line '.repeat(400)}\n[原文存档: ingress:c_ing | 共 10 行 / 约 2000 tokens]`
  const img = { type: 'image' as const, data: 'abc', mimeType: 'image/png' }
  const entries: LocalCutEntry[] = [
    user('u1', 'done'),
    assistantCalls('a1', [
      { id: 'c_read', name: 'read', arguments: { path: 'a.ts' } },
      { id: 'c_bash', name: 'bash', arguments: { command: 'ls' } },
      { id: 'c_err', name: 'bash', arguments: { command: 'bad' } },
      { id: 'c_ing', name: 'bash', arguments: { command: 'big' } },
    ]),
    result('t_read', 'c_read', 'read', 'short'),
    {
      sourceId: 't_bash',
      message: {
        role: 'toolResult',
        toolCallId: 'c_bash',
        toolName: 'bash',
        content: [{ type: 'text', text: big }, img],
      },
    },
    result('t_err', 'c_err', 'bash', failed, { isError: true }),
    result('t_ing', 'c_ing', 'bash', ingressText),
    user('u2', 'next'),
  ]

  const cuts = selectLocalCuts(entries, { totalTokens: 60_000, contextWindow: 200_000 })
  assert.deepEqual(cuts.map((c) => c.targetId), ['t_bash', 't_ing'])
  assert.deepEqual(cuts[0]?.images, [img])
  assert.equal(cuts[0]?.replacementContent[0]?.type, 'image')
  assert.equal(cuts[1]?.ingressRef, 'ingress:c_ing')
  assert.ok(cuts[1]?.cardText.includes('[原文存档: ingress:c_ing]'))
})

test('isLocalCutCard recognizes current and legacy card headers and prevents double-cutting', () => {
  assert.equal(isLocalCutCard(`${LOCAL_CUT_MARKER}\nbody`), true)
  assert.equal(isLocalCutCard('[Live Compact · 结果精简]\nbody'), true)
  assert.equal(isLocalCutCard('[Live Compact · 已归档工具输出]\nbody'), true)
  assert.equal(isLocalCutCard('Spine extract.\nbody'), true)
  assert.equal(isLocalCutCard('spine-checkpoint\nbody'), true)
  assert.equal(isLocalCutCard('normal tool output'), false)
  assert.equal(
    extractIngressPointer('[Live Compact · 入站预览]\nhead\n[原文存档: ingress:call_42 | 共 10 行]'),
    'ingress:call_42',
  )
})
