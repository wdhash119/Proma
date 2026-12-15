import { describe, expect, test } from 'bun:test'
import { createStore } from 'jotai'
import type { AgentSessionMeta } from '@proma/shared'
import {
  agentDelegatedChildIdsAtomFamily,
  agentExplorationBranchesAtomFamily,
  agentExplorationBranchTitlesAtomFamily,
  agentMessageRefreshAtom,
  agentMessageRefreshVersionAtomFamily,
  agentSelectedDelegationSessionAtomFamily,
  agentSessionIdsAtom,
  agentSessionMetaAtomFamily,
  agentSessionsAtom,
  agentSideDelegationMapAtom,
  agentSideSelectionSessionMapAtom,
  agentSideTemporaryAgentMapAtom,
  agentValidSideSelectionSessionAtomFamily,
} from './agent-atoms'

function sessionMeta(id: string, patch: Partial<AgentSessionMeta> = {}): AgentSessionMeta {
  return {
    id,
    title: id,
    workspaceId: 'workspace-1',
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  } as AgentSessionMeta
}

describe('agentSessionMetaAtomFamily 细粒度订阅', () => {
  test('Given 监听会话 A When 只更新无关会话 B 的 meta Then A 不收到通知且 sessions 保留新值', () => {
    const store = createStore()
    const metaA = sessionMeta('a')
    const metaB = sessionMeta('b')
    store.set(agentSessionsAtom, [metaA, metaB])

    const atomA = agentSessionMetaAtomFamily('a')
    let notifyA = 0
    store.sub(atomA, () => { notifyA += 1 })

    const updatedB = sessionMeta('b', { title: 'B 新标题', updatedAt: 2 })
    store.set(agentSessionsAtom, (previous) => previous.map((item) => (item.id === 'b' ? updatedB : item)))

    expect(notifyA).toBe(0)
    expect(store.get(atomA)).toBe(metaA)
    expect(store.get(agentSessionMetaAtomFamily('b'))).toBe(updatedB)
  })

  test('Given 监听会话 A When 更新会话 A 的 meta Then A 收到通知并读取新值', () => {
    const store = createStore()
    store.set(agentSessionsAtom, [sessionMeta('a')])
    const atomA = agentSessionMetaAtomFamily('a')
    let notifyA = 0
    store.sub(atomA, () => { notifyA += 1 })

    const updatedA = sessionMeta('a', { title: 'A 新标题', updatedAt: 3 })
    store.set(agentSessionsAtom, [updatedA])

    expect(notifyA).toBe(1)
    expect(store.get(atomA)).toBe(updatedA)
  })
})

describe('agentSessionIdsAtom 派生集合', () => {
  test('Given 已读取会话 id 集合 When 仅更新 meta 内容且 id 集合不变 Then 集合引用保持稳定', () => {
    const store = createStore()
    store.set(agentSessionsAtom, [sessionMeta('a'), sessionMeta('b')])
    const firstIds = store.get(agentSessionIdsAtom)

    store.set(agentSessionsAtom, [
      sessionMeta('a', { title: 'A 改名', updatedAt: 2 }),
      sessionMeta('b'),
    ])

    expect(store.get(agentSessionIdsAtom)).toBe(firstIds)
    expect(firstIds.has('a')).toBe(true)
    expect(firstIds.has('missing')).toBe(false)
  })

  test('Given 监听 id 集合 When 新增会话 Then 集合内容变化并触发通知', () => {
    const store = createStore()
    store.set(agentSessionsAtom, [sessionMeta('a')])
    let notified = 0
    store.sub(agentSessionIdsAtom, () => { notified += 1 })

    store.set(agentSessionsAtom, [sessionMeta('a'), sessionMeta('b')])

    expect(notified).toBe(1)
    expect(store.get(agentSessionIdsAtom).has('b')).toBe(true)
  })
})

describe('agentMessageRefreshVersionAtomFamily 分会话刷新版本', () => {
  test('Given 监听会话 A 的刷新版本 When 只递增会话 B Then A 不通知且 B 版本递增', () => {
    const store = createStore()
    const versionA = agentMessageRefreshVersionAtomFamily('a')
    const versionB = agentMessageRefreshVersionAtomFamily('b')
    let notifyA = 0
    store.sub(versionA, () => { notifyA += 1 })

    store.set(versionB, (version) => version + 1)

    expect(notifyA).toBe(0)
    expect(store.get(versionA)).toBe(0)
    expect(store.get(versionB)).toBe(1)
    expect(store.get(agentMessageRefreshAtom).get('b')).toBe(1)
  })

  test('Given 监听会话 A 的刷新版本 When 递增 A 两次 Then 通知两次且兼容 Map 同步', () => {
    const store = createStore()
    const versionA = agentMessageRefreshVersionAtomFamily('a')
    let notified = 0
    store.sub(versionA, () => { notified += 1 })

    store.set(versionA, (version) => version + 1)
    store.set(versionA, (version) => version + 1)

    expect(notified).toBe(2)
    expect(store.get(versionA)).toBe(2)
    expect(store.get(agentMessageRefreshAtom).get('a')).toBe(2)
  })
})

describe('探索分支派生 atom', () => {
  test('Given 主线有两条探索分支 When 更新无关会话 meta Then 分支列表引用稳定且不通知', () => {
    const store = createStore()
    const branchOld = sessionMeta('branch-1', {
      explorationParentSessionId: 'main',
      explorationSourceMessageId: 'source-1',
      updatedAt: 10,
    })
    const branchNew = sessionMeta('branch-2', {
      explorationParentSessionId: 'main',
      explorationSourceMessageId: 'source-2',
      updatedAt: 20,
    })
    const other = sessionMeta('other')
    store.set(agentSessionsAtom, [branchOld, branchNew, other, sessionMeta('main')])
    const branchesAtom = agentExplorationBranchesAtomFamily('main')
    const firstBranches = store.get(branchesAtom)
    let notified = 0
    store.sub(branchesAtom, () => { notified += 1 })

    store.set(agentSessionsAtom, (previous) => previous.map((item) => (
      item.id === 'other' ? sessionMeta('other', { title: '无关更新', updatedAt: 99 }) : item
    )))

    expect(notified).toBe(0)
    expect(store.get(branchesAtom)).toBe(firstBranches)
    expect(firstBranches.map((item) => item.id)).toEqual(['branch-2', 'branch-1'])
  })

  test('Given 分支标题 atom When 分支对应会话标题变化 Then 标题列表更新；无关会话变化不通知', () => {
    const store = createStore()
    const branch = sessionMeta('branch-1', { title: '旧分支标题' })
    const other = sessionMeta('other')
    store.set(agentSessionsAtom, [branch, other])
    store.set(agentSideTemporaryAgentMapAtom, new Map([
      ['main', [{ sessionId: 'branch-1', sourceMessageId: 'source-1', sourceLabel: '主线' }]],
    ]))
    const titlesAtom = agentExplorationBranchTitlesAtomFamily('main')
    expect(store.get(titlesAtom)).toEqual(['旧分支标题'])
    let notified = 0
    store.sub(titlesAtom, () => { notified += 1 })

    store.set(agentSessionsAtom, (previous) => previous.map((item) => (
      item.id === 'other' ? sessionMeta('other', { title: '无关会话变化' }) : item
    )))
    expect(notified).toBe(0)
    expect(store.get(titlesAtom)).toEqual(['旧分支标题'])

    store.set(agentSessionsAtom, (previous) => previous.map((item) => (
      item.id === 'branch-1' ? sessionMeta('branch-1', { title: '新分支标题' }) : item
    )))
    expect(notified).toBe(1)
    expect(store.get(titlesAtom)).toEqual(['新分支标题'])
  })
})

describe('选区与协作委派派生 atom', () => {
  test('Given 选区 Agent 仍存在 When 更新无关会话 meta Then 选区派生 atom 引用稳定且不通知', () => {
    const store = createStore()
    const selection = { sessionId: 'selection-1', sourceLabel: '选区' }
    store.set(agentSessionsAtom, [sessionMeta('selection-1'), sessionMeta('other')])
    store.set(agentSideSelectionSessionMapAtom, new Map([['main', selection]]))
    const validSelectionAtom = agentValidSideSelectionSessionAtomFamily('main')
    expect(store.get(validSelectionAtom)).toBe(selection)
    let notified = 0
    store.sub(validSelectionAtom, () => { notified += 1 })

    store.set(agentSessionsAtom, [
      sessionMeta('selection-1'),
      sessionMeta('other', { title: '无关更新' }),
    ])

    expect(notified).toBe(0)
    expect(store.get(validSelectionAtom)).toBe(selection)
  })

  test('Given 选区 Agent 被删除 When 会话列表移除该 id Then 选区派生 atom 回落为 null', () => {
    const store = createStore()
    store.set(agentSessionsAtom, [sessionMeta('selection-1')])
    store.set(agentSideSelectionSessionMapAtom, new Map([
      ['main', { sessionId: 'selection-1', sourceLabel: '选区' }],
    ]))
    const validSelectionAtom = agentValidSideSelectionSessionAtomFamily('main')

    store.set(agentSessionsAtom, [sessionMeta('other')])

    expect(store.get(validSelectionAtom)).toBeNull()
  })

  test('Given 子会话已选中观察 When 只更新无关子代理 meta Then 委派会话 meta 引用稳定且不通知', () => {
    const store = createStore()
    const child = sessionMeta('child-1', { parentSessionId: 'main', sourceDelegationId: 'delegation-1' })
    const sibling = sessionMeta('child-2', { parentSessionId: 'main', sourceDelegationId: 'delegation-2' })
    store.set(agentSessionsAtom, [child, sibling, sessionMeta('main')])
    store.set(agentSideDelegationMapAtom, new Map([['main', 'child-1']]))
    const selectedAtom = agentSelectedDelegationSessionAtomFamily('main')
    expect(store.get(selectedAtom)).toBe(child)
    let notified = 0
    store.sub(selectedAtom, () => { notified += 1 })

    store.set(agentSessionsAtom, [
      child,
      sessionMeta('child-2', { parentSessionId: 'main', sourceDelegationId: 'delegation-2', title: '兄弟完成', updatedAt: 5 }),
      sessionMeta('main'),
    ])

    expect(notified).toBe(0)
    expect(store.get(selectedAtom)).toBe(child)
  })

  test('Given 父会话有直属子会话 When 会话列表变化 Then 子会话 id 集合仅更新实际增删的成员', () => {
    const store = createStore()
    const child = sessionMeta('child-1', { parentSessionId: 'main', sourceDelegationId: 'delegation-1' })
    const plainChild = sessionMeta('plain-child', { parentSessionId: 'main' })
    store.set(agentSessionsAtom, [child, plainChild, sessionMeta('main')])
    const childIdsAtom = agentDelegatedChildIdsAtomFamily('main')
    const firstIds = store.get(childIdsAtom)
    expect(Array.from(firstIds)).toEqual(['child-1'])
    let notified = 0
    store.sub(childIdsAtom, () => { notified += 1 })

    store.set(agentSessionsAtom, [
      child,
      plainChild,
      sessionMeta('main', { title: '主线改名', updatedAt: 2 }),
    ])
    expect(notified).toBe(0)
    expect(store.get(childIdsAtom)).toBe(firstIds)

    store.set(agentSessionsAtom, [
      child,
      sessionMeta('child-3', { parentSessionId: 'main', sourceDelegationId: 'delegation-3' }),
      plainChild,
      sessionMeta('main', { title: '主线改名', updatedAt: 2 }),
    ])
    expect(notified).toBe(1)
    expect(store.get(childIdsAtom).has('child-3')).toBe(true)
  })
})
