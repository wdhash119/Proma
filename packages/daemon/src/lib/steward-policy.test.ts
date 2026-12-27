/**
 * 管家策略纯函数测试。
 *
 * 覆盖 v2→v3 工作区类型迁移、删除保护、配置规整与管辖范围判定；
 * 不读写真实 ~/.proma 目录。
 */

import { describe, expect, test } from 'bun:test'
import type { AgentWorkspace } from '@proma/shared'
import {
  assertWorkspaceArchivable,
  assertWorkspaceDeletable,
  migrateStewardWorkspaceNameAndOrder,
  migrateWorkspaceKinds,
  pinStewardWorkspacesFirst,
  STEWARD_WORKSPACE_NAME,
} from './workspace-kind-policy'
import { isWorkspaceInScope, normalizeStewardConfig } from './steward-policy'

function workspace(overrides: Partial<AgentWorkspace> = {}): AgentWorkspace {
  return {
    id: 'workspace-1',
    name: '项目',
    slug: 'project-1',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

describe('工作区 kind 迁移', () => {
  test('缺失 kind 的旧工作区补为 project', () => {
    const index = { version: 2, workspaces: [workspace(), workspace({ id: 'workspace-2', slug: 'project-2' })] }
    migrateWorkspaceKinds(index)
    expect(index.workspaces.map((item) => item.kind)).toEqual(['project', 'project'])
  })

  test('已有 kind 不被覆盖', () => {
    const index = {
      version: 2,
      workspaces: [
        workspace({ kind: 'steward', slug: 'steward' }),
        workspace({ kind: 'project', id: 'workspace-2', slug: 'project-2' }),
      ],
    }
    migrateWorkspaceKinds(index)
    expect(index.workspaces[0]!.kind).toBe('steward')
    expect(index.workspaces[1]!.kind).toBe('project')
  })
})

describe('工作区删除保护', () => {
  test('默认项目不可删除', () => {
    expect(() => assertWorkspaceDeletable(workspace({ slug: 'default' }))).toThrow('默认项目不能删除')
  })

  test('智能会话工作区不可删除', () => {
    expect(() => assertWorkspaceDeletable(workspace({ kind: 'steward', slug: 'steward' }))).toThrow('智能会话工作区不能删除')
  })

  test('普通项目允许进入删除流程', () => {
    expect(() => assertWorkspaceDeletable(workspace({ kind: 'project' }))).not.toThrow()
  })

  test('默认项目与智能会话不能归档，普通项目可以', () => {
    expect(() => assertWorkspaceArchivable(workspace({ slug: 'default' }))).toThrow('默认项目不能归档')
    expect(() => assertWorkspaceArchivable(workspace({ kind: 'steward', slug: 'steward' }))).toThrow('智能会话工作区不能归档')
    expect(() => assertWorkspaceArchivable(workspace({ kind: 'project' }))).not.toThrow()
  })
})

describe('智能会话改名与置顶策略', () => {
  test('Given 历史「管家」位于普通项目之后 When 执行 v3→v4 迁移 Then 更名为「智能会话」并置顶', () => {
    const projectA = workspace({ id: 'p-1', name: '项目甲', slug: 'p1', kind: 'project' })
    const legacySteward = workspace({ id: 's-1', name: '管家', slug: 'steward', kind: 'steward' })
    const projectB = workspace({ id: 'p-2', name: '项目乙', slug: 'p2', kind: 'project' })
    const index = { workspaces: [projectA, legacySteward, projectB] }

    migrateStewardWorkspaceNameAndOrder(index)

    expect(index.workspaces.map((item) => item.id)).toEqual(['s-1', 'p-1', 'p-2'])
    expect(index.workspaces[0]?.name).toBe(STEWARD_WORKSPACE_NAME)
  })

  test('Given 任意顺序工作区列表 When pinStewardWorkspacesFirst Then 智能会话始终在最前且其余顺序不变', () => {
    const ordered = pinStewardWorkspacesFirst([
      workspace({ id: 'p-1', kind: 'project' }),
      workspace({ id: 'p-2', kind: 'project' }),
      workspace({ id: 's-1', kind: 'steward' }),
    ])
    expect(ordered.map((item) => item.id)).toEqual(['s-1', 'p-1', 'p-2'])
  })
})

describe('管家配置规整', () => {
  test('空配置回落到保守默认值', () => {
    const config = normalizeStewardConfig(undefined)
    expect(config.enabled).toBe(false)
    expect(config.scope).toBe('all')
    expect(config.reviewPolicy).toBe('manual')
    expect(config.remote.directMessageOnly).toBe(true)
    expect(config.remote.allowedSenderIds).toEqual([])
    expect(config.workspaceIds).toEqual([])
  })

  test('selected 模式去重并过滤空 ID', () => {
    const config = normalizeStewardConfig({
      scope: 'selected',
      workspaceIds: ['a', 'a', '', '  ', 'b'],
    })
    expect(config.scope).toBe('selected')
    expect(config.workspaceIds).toEqual(['a', 'b'])
  })

  test('非法枚举值回落到 all 与 manual', () => {
    const config = normalizeStewardConfig({
      scope: 'everything' as never,
      reviewPolicy: 'auto_all' as never,
    })
    expect(config.scope).toBe('all')
    expect(config.reviewPolicy).toBe('manual')
  })

  test('显式关闭私聊限制会被保留', () => {
    const config = normalizeStewardConfig({
      remote: { directMessageOnly: false, allowedSenderIds: ['user-1', 'user-1'] },
    })
    expect(config.remote.directMessageOnly).toBe(false)
    expect(config.remote.allowedSenderIds).toEqual(['user-1'])
  })
})

describe('管辖范围判定', () => {
  const allConfig = normalizeStewardConfig({ enabled: true, scope: 'all' })
  const selectedConfig = normalizeStewardConfig({ enabled: true, scope: 'selected', workspaceIds: ['workspace-1'] })

  test('all 模式包含普通项目但排除管家自身', () => {
    expect(isWorkspaceInScope(workspace(), allConfig)).toBe(true)
    expect(isWorkspaceInScope(workspace({ kind: 'steward', slug: 'steward' }), allConfig)).toBe(false)
  })

  test('selected 模式只包含白名单项目', () => {
    expect(isWorkspaceInScope(workspace(), selectedConfig)).toBe(true)
    expect(isWorkspaceInScope(workspace({ id: 'workspace-2', slug: 'project-2' }), selectedConfig)).toBe(false)
  })

  test('selected 模式下管家自身仍被排除', () => {
    const config = normalizeStewardConfig({
      enabled: true,
      scope: 'selected',
      workspaceIds: ['steward-id'],
    })
    expect(isWorkspaceInScope(workspace({ id: 'steward-id', kind: 'steward', slug: 'steward' }), config)).toBe(false)
  })
})