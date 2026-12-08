import { describe, expect, test } from 'bun:test'
import type { AgentSessionMeta, AgentWorkspace } from '@proma/shared'
import {
  partitionSidebarProjectGroups,
  pinStewardWorkspacesFirst,
  prependWorkspacePreservingStewardTop,
  resolveStewardOriginSessionId,
} from './steward-sidebar-order'

function makeWorkspace(partial: Partial<AgentWorkspace> & { id: string }): AgentWorkspace {
  return {
    name: partial.id,
    slug: partial.id,
    kind: 'project',
    createdAt: 1,
    updatedAt: 1,
    ...partial,
  }
}

function makeSession(partial: Partial<AgentSessionMeta> & { id: string; workspaceId: string }): AgentSessionMeta {
  return {
    title: partial.id,
    createdAt: 1,
    updatedAt: 1,
    ...partial,
  }
}

describe('侧栏智能会话置顶排序', () => {
  test('Given 智能会话已存在 When 新建普通项目 Then 智能会话仍固定第一位，新项目排在普通项目最前', () => {
    const steward = makeWorkspace({ id: 'ws-steward', name: '智能会话', slug: 'steward', kind: 'steward' })
    const oldProject = makeWorkspace({ id: 'ws-old', name: '旧项目' })
    const newProject = makeWorkspace({ id: 'ws-new', name: '新项目' })

    const next = prependWorkspacePreservingStewardTop([steward, oldProject], newProject)
    expect(next.map((item) => item.id)).toEqual(['ws-steward', 'ws-new', 'ws-old'])
  })

  test('Given 启用智能会话 When 插入已有项目列表 Then 智能会话插入顶端且去重', () => {
    const oldProject = makeWorkspace({ id: 'ws-old' })
    const steward = makeWorkspace({ id: 'ws-steward', kind: 'steward' })

    const first = prependWorkspacePreservingStewardTop([oldProject], steward)
    expect(first.map((item) => item.id)).toEqual(['ws-steward', 'ws-old'])

    const second = prependWorkspacePreservingStewardTop(first, steward)
    expect(second.map((item) => item.id)).toEqual(['ws-steward', 'ws-old'])
  })

  test('Given 混合分组列表 When partitionSidebarProjectGroups Then 智能会话独立拆出，不受项目区排序影响', () => {
    const steward = makeWorkspace({ id: 'ws-steward', kind: 'steward' })
    const projectA = makeWorkspace({ id: 'ws-a' })
    const projectB = makeWorkspace({ id: 'ws-b' })
    const ordered = pinStewardWorkspacesFirst([projectA, steward, projectB]).map((workspace) => ({
      workspace,
      sessions: [],
    }))

    const { stewardGroup, projectGroups } = partitionSidebarProjectGroups(ordered)
    expect(stewardGroup?.workspace.id).toBe('ws-steward')
    expect(projectGroups.map((item) => item.workspace.id)).toEqual(['ws-a', 'ws-b'])
  })

  test('Given 智能会话被置顶 When 解析来源会话 ID Then 仍能定位到有效会话而不是返回 null', () => {
    const pinnedSmart = makeSession({ id: 's-pinned', workspaceId: 'ws-steward', pinned: true, updatedAt: 100 })
    const archivedSmart = makeSession({ id: 's-archived', workspaceId: 'ws-steward', archived: true, updatedAt: 200 })
    const draftSmart = makeSession({ id: 's-draft', workspaceId: 'ws-steward', isDraft: true, updatedAt: 300 })
    const otherSession = makeSession({ id: 's-other', workspaceId: 'ws-proj', updatedAt: 400 })

    expect(
      resolveStewardOriginSessionId('ws-steward', [pinnedSmart, archivedSmart, draftSmart, otherSession], null),
    ).toBe('s-pinned')
    expect(
      resolveStewardOriginSessionId('ws-steward', [pinnedSmart, otherSession], 's-pinned'),
    ).toBe('s-pinned')
  })
})
