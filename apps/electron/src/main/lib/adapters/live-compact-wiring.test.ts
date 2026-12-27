import { beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  AGENT_RUNTIME_METHODS,
  PROMA_DEFAULT_PERMISSION_MODE,
} from '@proma/shared'
import {
  agentRuntimeClientMockState,
  reclaimAgentRuntimeClientMock,
  resetAgentRuntimeClientMock,
} from '../test-support/agent-runtime-client-mock'
import type { PromaKernelQueryOptions } from './proma-kernel-adapter'
import type { LiveCompactQueryInput } from '../live-compact-settings'

reclaimAgentRuntimeClientMock()

beforeEach(() => {
  resetAgentRuntimeClientMock()
  agentRuntimeClientMockState.onQueryStart = ({ emit }) => {
    queueMicrotask(() => emit(AGENT_RUNTIME_METHODS.EVENT_QUERY_END, {}))
  }
})

const { PiUtilityAdapter } = await import('./pi-utility-adapter')

function createQueryInput(liveCompact?: LiveCompactQueryInput): PromaKernelQueryOptions {
  return {
    sessionId: 'session-1',
    prompt: '你好',
    model: 'test-model',
    cwd: 'D:\\project',
    apiKey: 'test-key',
    baseUrl: 'https://api.example.com/v1',
    provider: 'custom',
    permissionMode: PROMA_DEFAULT_PERMISSION_MODE,
    systemPrompt: '',
    piAgentDir: 'D:\\proma-test\\agent',
    piSessionDir: 'D:\\proma-test\\sessions',
    ...(liveCompact ? { liveCompact } : {}),
  }
}

const liveCompactInput: LiveCompactQueryInput = {
  enabled: true,
  mode: 'fusion',
  ingressOffload: true,
  localCut: true,
  stageFold: true,
  penroPreset: 'latest',
  foldConservatism: 'auto',
  activeWorkHysteresis: 2,
  appendOnlyGuard: 'auto',
  contextWindow: 200_000,
  configDir: 'D:\\proma-test',
}

describe('Live Compact 精简查询传递（无 SPINE_* fork env）', () => {
  test('Given 会话已启用 When 启动 utility 进程 Then 不再注入 SPINE_* env 且查询参数原样到达', async () => {
    const adapter = new PiUtilityAdapter()

    for await (const message of adapter.query(createQueryInput(liveCompactInput))) {
      void message
    }

    expect(agentRuntimeClientMockState.lastOptions?.env).toBeUndefined()
    expect(agentRuntimeClientMockState.queryInput?.liveCompact).toEqual(liveCompactInput)
    expect(() => structuredClone(agentRuntimeClientMockState.queryInput)).not.toThrow()
  })

  test('Given 默认关闭 When 启动 utility 进程 Then 不注入 env 且查询输入无该字段', async () => {
    const adapter = new PiUtilityAdapter()

    for await (const message of adapter.query(createQueryInput())) {
      void message
    }

    expect(agentRuntimeClientMockState.lastOptions?.env).toBeUndefined()
    expect(agentRuntimeClientMockState.queryInput?.liveCompact).toBeUndefined()
  })

  test('Given query 输入含 onLiveCompactState 函数回调 When 跨进程序列化 Then 剥离函数且不抛 DataCloneError', async () => {
    const adapter = new PiUtilityAdapter()
    const inputWithCallback: PromaKernelQueryOptions = {
      ...createQueryInput(liveCompactInput),
      onLiveCompactState: () => undefined,
    }
    for await (const message of adapter.query(inputWithCallback)) {
      void message
    }
    expect(agentRuntimeClientMockState.queryInput).toBeDefined()
    expect('onLiveCompactState' in (agentRuntimeClientMockState.queryInput ?? {})).toBe(false)
  })
})

describe('Live Compact 接线契约（源码级）', () => {
  const read = (file: string): string => readFileSync(join(import.meta.dir, file), 'utf8')

  test('Given Kernel adapter When Live Compact 开关变化 Then 原生 reserve 按安全线兜底且无旧 thresholds 依赖', () => {
    const source = read('proma-kernel-adapter.ts')
    expect(source).toContain('requested: input.liveCompact?.enabled === true,')
    expect(source).toContain('const liveCompactRun = resolveLiveCompactRun({')
    expect(source).toContain('calculatePiAutoCompactionReserveTokensWithLiveCompact(contextWindow)')
    expect(source).toContain(': calculatePiAutoCompactionReserveTokens(contextWindow)')
    expect(source).not.toContain('liveCompact.thresholds')
    expect(source).toContain('outputRecovery: { enabled: true },')
    expect(source).toContain('createLiveCompactExtension(liveCompactOptions)')
  })

  test('Given utility adapter When 启动子进程 Then 不再引用 thresholds.env 或 SPINE_* 注入', () => {
    const source = read('pi-utility-adapter.ts')
    expect(source).not.toContain('thresholds.env')
    expect(source).not.toContain('SPINE_')
  })

  test('Given 编排层与共享类型 When 检查 Then 已接入 liveCompactFrozen / liveCompactPreset 与状态推送', () => {
    const orchestrator = readFileSync(join(import.meta.dir, '../agent-orchestrator.ts'), 'utf8')
    expect(orchestrator).toContain('buildLiveCompactQueryInput({')
    expect(orchestrator).toContain('this.liveCompactStateListener?.(sessionId, updated.liveCompactState)')

    const agentTypes = readFileSync(
      join(import.meta.dir, '../../../../../../packages/shared/src/types/agent.ts'),
      'utf8',
    )
    expect(agentTypes).toContain('liveCompactFrozen?: boolean')
    expect(agentTypes).toContain('liveCompactPreset?: LiveCompactPenroPreset')
    expect(agentTypes).toContain("UPDATE_SESSION_LIVE_COMPACT_CONTROL: 'agent:update-session-live-compact-control'")
    expect(agentTypes).toContain("LIVE_COMPACT_STATE_UPDATED: 'agent:live-compact-state-updated'")
  })
})
