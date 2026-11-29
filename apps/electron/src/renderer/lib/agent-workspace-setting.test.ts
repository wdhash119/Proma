import { describe, expect, test } from 'bun:test'
import type { AgentWorkspace } from '@proma/shared'
import {
  persistAgentWorkspaceSetting,
  shouldPersistAgentWorkspaceId,
} from './agent-workspace-setting'

function makeWorkspace(id: string, kind: AgentWorkspace['kind']): AgentWorkspace {
  return {
    id,
    name: id,
    slug: id,
    ...(kind ? { kind } : {}),
    createdAt: 0,
    updatedAt: 0,
  }
}

const PROJECT_WORKSPACE = makeWorkspace('ws-proma', 'project')
const STEWARD_WORKSPACE = makeWorkspace('ws-steward', 'steward')

describe('settings.agentWorkspaceId 持久化判断', () => {
  test('Given 打开普通项目会话 When 判断 Then 允许写入默认工作区', () => {
    expect(shouldPersistAgentWorkspaceId('ws-proma', [PROJECT_WORKSPACE, STEWARD_WORKSPACE])).toBe(true)
  })

  test('Given 打开管家会话 When 判断 Then 不写入默认工作区，避免把管家变成默认项目', () => {
    expect(shouldPersistAgentWorkspaceId('ws-steward', [PROJECT_WORKSPACE, STEWARD_WORKSPACE])).toBe(false)
  })

  test('Given 旧索引缺少 kind When 判断 Then 按普通项目处理，保持原行为', () => {
    expect(shouldPersistAgentWorkspaceId('ws-legacy', [makeWorkspace('ws-legacy', undefined)])).toBe(true)
  })

  test('Given 工作区列表尚未加载 When 判断 Then 暂缓写入，列表就绪后再同步', () => {
    expect(shouldPersistAgentWorkspaceId('ws-proma', [])).toBe(false)
    expect(shouldPersistAgentWorkspaceId('ws-steward', [])).toBe(false)
  })

  test('Given 会话没有工作区 When 判断 Then 不写入', () => {
    expect(shouldPersistAgentWorkspaceId(undefined, [PROJECT_WORKSPACE])).toBe(false)
    expect(shouldPersistAgentWorkspaceId(null, [PROJECT_WORKSPACE])).toBe(false)
  })
})

describe('persistAgentWorkspaceSetting 副作用', () => {
  test('Given 普通项目 When 调用 Then 只写入该 workspaceId', () => {
    const patches: Array<{ agentWorkspaceId: string }> = []
    persistAgentWorkspaceSetting('ws-proma', [PROJECT_WORKSPACE], (patch) => {
      patches.push(patch)
      return Promise.resolve({})
    })

    expect(patches).toEqual([{ agentWorkspaceId: 'ws-proma' }])
  })

  test('Given 管家工作区 When 调用 Then 不调用 updateSettings', () => {
    let calls = 0
    persistAgentWorkspaceSetting('ws-steward', [PROJECT_WORKSPACE, STEWARD_WORKSPACE], () => {
      calls += 1
      return Promise.resolve({})
    })

    expect(calls).toBe(0)
  })

  test('Given 写入被拒绝 When 返回 Then 不抛出未捕获异常', async () => {
    const errors: unknown[] = []
    const originalError = console.error
    console.error = (...args: unknown[]) => { errors.push(args) }
    try {
      persistAgentWorkspaceSetting('ws-proma', [PROJECT_WORKSPACE], () => Promise.reject(new Error('ipc down')))
      // 让 rejection 的 catch 回调有机会执行。
      await new Promise((resolve) => setTimeout(resolve, 0))
    } finally {
      console.error = originalError
    }

    expect(errors).toHaveLength(1)
  })
})
