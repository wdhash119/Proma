/**
 * `session.compact` 控制面 RPC 纯逻辑测试。
 *
 * 真实验证 `buildSessionCompactInput` 的校验顺序、错误信息与输入白名单；
 * 再用源码契约断言确认 `control-rpc-handlers.ts` 的注册器确实走真实路径
 * （不导入 agent-service，避免拉起 Pi 运行时与 Electron 依赖）。
 */

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CONTROL_RPC_METHODS, type AgentSessionMeta } from '@proma/shared'
import { buildSessionCompactInput, type SessionCompactDeps } from './session-compact'

function makeMeta(overrides: Partial<AgentSessionMeta> = {}): AgentSessionMeta {
  return {
    id: 's-1',
    title: 'test',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as unknown as AgentSessionMeta
}

function makeDeps(overrides: Partial<SessionCompactDeps> = {}): SessionCompactDeps {
  return {
    getSessionMeta: () => makeMeta(),
    isSessionBusy: () => false,
    ...overrides,
  }
}

describe('buildSessionCompactInput 参数与会话校验', () => {
  test('缺少对象参数时给出可读错误', () => {
    expect(() => buildSessionCompactInput(undefined, makeDeps())).toThrow('session.compact 缺少对象参数')
    expect(() => buildSessionCompactInput(null, makeDeps())).toThrow('session.compact 缺少对象参数')
    expect(() => buildSessionCompactInput([], makeDeps())).toThrow('session.compact 缺少对象参数')
  })

  test('sessionId 缺失或空白时给出可读错误', () => {
    expect(() => buildSessionCompactInput({}, makeDeps())).toThrow('session.compact 参数 "sessionId"')
    expect(() => buildSessionCompactInput({ sessionId: '' }, makeDeps())).toThrow('session.compact 参数 "sessionId"')
    expect(() => buildSessionCompactInput({ sessionId: '   ' }, makeDeps())).toThrow('session.compact 参数 "sessionId"')
    expect(() => buildSessionCompactInput({ sessionId: 123 }, makeDeps())).toThrow('session.compact 参数 "sessionId"')
  })

  test('会话不存在时抛出包含 sessionId 的清晰错误', () => {
    const deps = makeDeps({ getSessionMeta: () => undefined })
    expect(() => buildSessionCompactInput({ sessionId: 'missing-1' }, deps)).toThrow(
      'session.compact 找不到会话：missing-1',
    )
  })

  test('会话忙碌时拒绝并发压缩，提示等待当前 run 结束', () => {
    let busyChecked = false
    const deps = makeDeps({
      isSessionBusy: (sessionId) => {
        busyChecked = sessionId === 's-busy'
        return sessionId === 's-busy'
      },
    })
    expect(() => buildSessionCompactInput({ sessionId: 's-busy' }, deps)).toThrow(
      'session.compact 会话正在运行或排队中，无法压缩：s-busy',
    )
    expect(busyChecked).toBe(true)
  })

  test('会话 meta 与参数都缺少 channelId 时给出可读错误', () => {
    const deps = makeDeps({ getSessionMeta: () => makeMeta({ channelId: undefined }) })
    expect(() => buildSessionCompactInput({ sessionId: 's-1' }, deps)).toThrow(
      'session.compact 会话缺少 channelId：s-1',
    )
  })
})

describe('buildSessionCompactInput 输入构造', () => {
  test('从会话 meta 组装 headless /compact 输入', () => {
    const deps = makeDeps({
      getSessionMeta: () => makeMeta({
        id: 's-1',
        channelId: 'ch-1',
        modelId: 'model-1',
        workspaceId: 'ws-1',
        sdkSessionId: 'sdk-1',
        piSessionFile: 'C:/tmp/pi.jsonl',
      }),
    })
    const input = buildSessionCompactInput({ sessionId: 's-1' }, deps)
    expect(input).toEqual({
      sessionId: 's-1',
      userMessage: '/compact',
      channelId: 'ch-1',
      modelId: 'model-1',
      workspaceId: 'ws-1',
    })
  })

  test('显式 channelId / modelId 优先于会话 meta，空白值被忽略', () => {
    const deps = makeDeps({
      getSessionMeta: () => makeMeta({ channelId: 'ch-meta', modelId: 'model-meta' }),
    })
    const input = buildSessionCompactInput(
      { sessionId: 's-1', channelId: 'ch-param', modelId: 'model-param' },
      deps,
    )
    expect(input.channelId).toBe('ch-param')
    expect(input.modelId).toBe('model-param')

    const fallback = buildSessionCompactInput(
      { sessionId: 's-1', channelId: '  ', modelId: '' },
      deps,
    )
    expect(fallback.channelId).toBe('ch-meta')
    expect(fallback.modelId).toBe('model-meta')
  })

  test('不传播隐藏回合标记与运行时身份字段', () => {
    const deps = makeDeps({ getSessionMeta: () => makeMeta({ channelId: 'ch-1', workspaceId: 'ws-1' }) })
    const input = buildSessionCompactInput({
      sessionId: 's-1',
      internalTurn: { source: 'collaboration', boardId: 'b-1' },
      memoryDreamMode: true,
      projectMapProposalMode: true,
      runGeneration: 7,
      userMessage: '/evil',
      triggeredBy: 'user',
      permissionModeOverride: 'bypassPermissions',
    }, deps)
    expect(input).toEqual({
      sessionId: 's-1',
      userMessage: '/compact',
      channelId: 'ch-1',
      workspaceId: 'ws-1',
    })
    expect('internalTurn' in input).toBe(false)
    expect('memoryDreamMode' in input).toBe(false)
    expect('projectMapProposalMode' in input).toBe(false)
    expect('runGeneration' in input).toBe(false)
  })
})

describe('control-rpc-handlers 注册契约', () => {
  const handlersSource = readFileSync(join(import.meta.dir, 'control-rpc-handlers.ts'), 'utf8')

  function extractRegistration(method: string): string {
    const start = handlersSource.indexOf(`register('${method}'`)
    expect(start).toBeGreaterThan(-1)
    // 以注册块起始后的下一个顶层 register( 或注释分节作为结束边界。
    const rest = handlersSource.slice(start + 1)
    const nextRegister = rest.indexOf('\n  register(')
    const nextSection = rest.indexOf('\n  // =====')
    const candidates = [nextRegister, nextSection].filter((index) => index >= 0)
    const end = candidates.length > 0 ? Math.min(...candidates) : rest.length
    return rest.slice(0, end)
  }

  test('session.compact 使用真实实现而非 ControlRpcNotImplementedError', () => {
    const block = extractRegistration('session.compact')
    expect(block).toContain('buildSessionCompactInput')
    expect(block).toContain('isAgentSessionBusy')
    expect(block).toContain('launchHeadlessAgentRun(input)')
    expect(block).toContain('compacting: true')
    expect(block).not.toContain('ControlRpcNotImplementedError')
  })

  test('agent.visibility.set 已不在协议清单与注册器中（改用桌面端 IPC）', () => {
    expect(CONTROL_RPC_METHODS as readonly string[]).not.toContain('agent.visibility.set')
    expect(handlersSource).not.toContain('agent.visibility.set')
    expect(handlersSource).not.toContain('ControlRpcNotImplementedError')
  })
})
