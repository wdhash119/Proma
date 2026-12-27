/**
 * 会话切换可见性与流路由修复的约束测试。
 *
 * agent-service 在加载时会拉起 Electron 与 Pi 运行时，因此这里用源码契约
 * 锁定关键分支，并用真实 AgentStreamRouteRegistry 验证重绑语义。
 */

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AgentStreamRouteRegistry } from './agent-stream-route-registry'

const appRoot = join(import.meta.dir, '../../..')

function readApp(relativePath: string): string {
  return readFileSync(join(appRoot, relativePath), 'utf8').replace(/\r\n/g, '\n')
}

interface FakeWebContents {
  id: string
  destroyed: boolean
  isDestroyed(): boolean
}

function fakeWebContents(id: string, destroyed = false): FakeWebContents {
  return { id, destroyed, isDestroyed: () => destroyed }
}

describe('setVisibleAgentSession 去重与流路由保护', () => {
  test('Given 同一 webContents 重复上报相同 sessionId When 调用 Then 在重绑前直接 no-op', () => {
    const service = readApp('src/main/lib/agent-service.ts')
    const start = service.indexOf('export function setVisibleAgentSession')
    expect(start).toBeGreaterThan(-1)
    const body = service.slice(start, start + 1400)

    const guardIndex = body.indexOf('visibleAgentSessionByWebContents.has(webContents)')
    const reboundIndex = body.indexOf('rebindActiveAgentStreams(webContents)')
    expect(guardIndex).toBeGreaterThan(-1)
    expect(guardIndex).toBeLessThan(reboundIndex)
    expect(body.slice(guardIndex, reboundIndex)).toContain('return')
    // 仍保留切出重排与切入立即 flush 的既有优先级语义；切出后不可见则挂起。
    expect(body).toContain('streamForwarder.reprioritize(previousSessionId, false)')
    expect(body).toContain('streamForwarder.suspend(previousSessionId)')
    expect(body).toContain('if (sessionId) streamForwarder.promote(sessionId)')
  })

  test('Given 活跃会话路由已指向当前 renderer When 重绑 Then 不清空 pending 也不重新绑定', () => {
    const service = readApp('src/main/lib/agent-service.ts')
    const start = service.indexOf('function rebindActiveAgentStreams')
    expect(start).toBeGreaterThan(-1)
    const body = service.slice(start, start + 800)

    const guardIndex = body.indexOf('if (currentTarget === webContents) continue')
    const clearIndex = body.indexOf('streamForwarder.clear(snapshot.sessionId)')
    const rebindIndex = body.indexOf('streamRoutes.rebind(snapshot.sessionId, webContents)')
    expect(guardIndex).toBeGreaterThan(-1)
    expect(guardIndex).toBeLessThan(clearIndex)
    expect(guardIndex).toBeLessThan(rebindIndex)
  })
})

describe('AgentStreamRouteRegistry 重绑与销毁语义', () => {
  test('Given renderer 重载 When rebind Then 保留原 run owner 只替换投递目标', () => {
    const registry = new AgentStreamRouteRegistry<FakeWebContents>()
    const oldWc = fakeWebContents('old')
    const newWc = fakeWebContents('new')

    const bound = registry.bind('session-1', oldWc)
    const rebound = registry.rebind('session-1', newWc)

    expect(rebound.ownerId).toBe(bound.ownerId)
    expect(registry.get('session-1')?.target).toBe(newWc)
    expect(registry.getTargetIfOwner('session-1', bound.ownerId)).toBe(newWc)
  })

  test('Given 目标 webContents 已销毁 When 读取路由 Then 返回 undefined 且可被新目标重绑', () => {
    const registry = new AgentStreamRouteRegistry<FakeWebContents>()
    const destroyedWc = fakeWebContents('destroyed', true)
    const newWc = fakeWebContents('new')

    const bound = registry.bind('session-1', destroyedWc)
    expect(registry.get('session-1')).toBeUndefined()
    expect(registry.markTargetDestroyed(destroyedWc)).toEqual(['session-1'])

    registry.rebind('session-1', newWc)
    expect(registry.get('session-1')?.target).toBe(newWc)
    expect(registry.get('session-1')?.ownerId).toBe(bound.ownerId)
  })
})

describe('renderer 可见会话同步去抖与工作区写盘跳过', () => {
  test('Given activeSessionId 中间态抖动 When 同步可见会话 Then 微任务合并并按最后值去重', () => {
    const hook = readApp('src/renderer/hooks/useGlobalAgentListeners.ts')
    const start = hook.indexOf('const pushVisibleAgentStreamSession')
    expect(start).toBeGreaterThan(-1)
    const body = hook.slice(start, start + 1800)

    expect(body).toContain('if (visibleAgentSessionId === lastSyncedVisibleSessionId) return')
    expect(body).toContain('queueMicrotask(')
    expect(body).toContain('if (visibleSyncDisposed || visibleSyncScheduled) return')
  })

  test('Given 目标工作区与当前一致 When 打开会话 Then 不调用 persistAgentWorkspaceSetting 写盘', () => {
    const hook = readApp('src/renderer/hooks/useOpenSession.ts')

    expect(hook).toContain('store.get(currentAgentWorkspaceIdAtom) !== session.workspaceId')
    expect(hook).toContain('if (workspaceChanged)')
    // persistAgentWorkspaceSetting 调用点由 useOpenSession.test.ts 等覆盖，这里只锁同工作区不写盘守卫。
  })
})

describe('嵌入视图可见会话集合与不可见 partial 缓冲', () => {
  test('Given 嵌入可见会话集合 When 检查 agent-service Then 按 webContents 维护并导出设置入口', () => {
    const service = readApp('src/main/lib/agent-service.ts')

    expect(service).toContain('new WeakMap<WebContents, Set<string>>()')
    expect(service).toContain('export function setVisibleEmbeddedAgentSessions(webContents: WebContents, sessionIds: string[]): void')
    // 可见定义 = 前台会话或嵌入可见集合内。
    expect(service).toContain('visibleAgentSessionByWebContents.get(webContents) === sessionId')
    expect(service).toContain('visibleEmbeddedAgentSessionsByWebContents.get(webContents)?.has(sessionId) === true')
    // 移除且不再可见的会话挂起，新增可见会话释放合并快照。
    const start = service.indexOf('export function setVisibleEmbeddedAgentSessions')
    const body = service.slice(start, start + 1400)
    expect(body).toContain('if (!isAgentSessionVisible(sessionId)) streamForwarder.suspend(sessionId)')
    expect(body).toContain('if (isAgentSessionVisible(sessionId)) streamForwarder.release(sessionId)')
  })

  test('Given EventBus 转发中间件 When 检查可见性入参 Then 前台/嵌入可见/不可见三态正确传递', () => {
    const service = readApp('src/main/lib/agent-service.ts')
    const start = service.indexOf('eventBus.use(')
    expect(start).toBeGreaterThan(-1)
    const body = service.slice(start, start + 900)

    // foreground 传给 forwarder 决定 20fps/4fps，visible 为 foreground || 嵌入可见。
    expect(body).toContain('const foreground = visibleAgentSessionByWebContents.get(wc) === sessionId')
    expect(body).toContain('|| visibleEmbeddedAgentSessionsByWebContents.get(wc)?.has(sessionId) === true')
    expect(body).toContain('foreground,\n        visible,')
  })

  test('Given webContents 销毁 When 清理挂钩触发 Then 同时清理嵌入可见集合', () => {
    const service = readApp('src/main/lib/agent-service.ts')
    const start = service.indexOf('wc.once(\'destroyed\'')
    expect(start).toBeGreaterThan(-1)
    const body = service.slice(start, start + 500)

    expect(body).toContain('streamForwarder.clear(sessionIdToClear)')
    expect(body).toContain('visibleAgentSessionByWebContents.delete(wc)')
    expect(body).toContain('visibleEmbeddedAgentSessionsByWebContents.delete(wc)')
  })

  test('Given 嵌入可见通道 IPC handler When 检查 Then 校验入参并调用 agent-service 导出', () => {
    const ipc = readApp('src/main/ipc.ts')
    const start = ipc.indexOf('AGENT_IPC_CHANNELS.SET_VISIBLE_STREAM_EMBEDDED_SESSIONS')
    expect(start).toBeGreaterThan(-1)
    const body = ipc.slice(start, start + 700)

    expect(ipc).toContain('setVisibleEmbeddedAgentSessions')
    expect(body).toContain('normalizeVisibleEmbeddedSessionIds(sessionIds)')
    expect(body).toContain('setVisibleEmbeddedAgentSessions(event.sender')
  })
})
