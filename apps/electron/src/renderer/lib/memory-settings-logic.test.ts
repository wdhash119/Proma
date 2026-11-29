import { describe, expect, test } from 'bun:test'
import type { MemorySearchResultItem } from '@proma/shared'
import {
  filterSourceMemoryHits,
  shouldReloadMemoryDocumentAfterImport,
} from './memory-settings-logic'

function makeHit(workspaceSlug: string | undefined, line: number): MemorySearchResultItem {
  return {
    source: workspaceSlug ? `项目/${workspaceSlug}` : '全局画像',
    target: workspaceSlug ? 'MEMORY.md' : 'global-profile',
    line,
    text: `hit-${line}`,
    score: 1,
    ...(workspaceSlug ? { workspaceSlug } : {}),
  }
}

describe('导入后是否重读记忆正文', () => {
  test('Given 草稿未保存且导入成功 When 判断 Then 保留正文不重读', () => {
    expect(shouldReloadMemoryDocumentAfterImport({
      dirty: true,
      currentWorkspaceSlug: 'proma',
      importedWorkspaceSlug: 'proma',
    })).toBe(false)
  })

  test('Given 草稿未保存且部分失败 When 判断 Then 同样保留正文', () => {
    expect(shouldReloadMemoryDocumentAfterImport({
      dirty: true,
      currentWorkspaceSlug: 'proma',
      importedWorkspaceSlug: 'proma',
    })).toBe(false)
  })

  test('Given 草稿未保存且导入了其他项目 When 判断 Then 不重读当前正文', () => {
    expect(shouldReloadMemoryDocumentAfterImport({
      dirty: true,
      currentWorkspaceSlug: 'proma',
      importedWorkspaceSlug: 'other',
    })).toBe(false)
  })

  test('Given 草稿未保存且导入全局画像 When 判断 Then 不重读当前项目正文', () => {
    expect(shouldReloadMemoryDocumentAfterImport({
      dirty: true,
      currentWorkspaceSlug: 'proma',
    })).toBe(false)
  })

  test('Given 草稿干净且导入当前项目 When 判断 Then 重读正文', () => {
    expect(shouldReloadMemoryDocumentAfterImport({
      dirty: false,
      currentWorkspaceSlug: 'proma',
      importedWorkspaceSlug: 'proma',
    })).toBe(true)
  })

  test('Given 草稿干净且导入全局画像到当前全局画像 When 判断 Then 重读正文', () => {
    expect(shouldReloadMemoryDocumentAfterImport({ dirty: false })).toBe(true)
  })

  test('Given 草稿干净且导入其他项目 When 判断 Then 只刷新概览，不重读当前正文', () => {
    expect(shouldReloadMemoryDocumentAfterImport({
      dirty: false,
      currentWorkspaceSlug: 'proma',
      importedWorkspaceSlug: 'other',
    })).toBe(false)
  })
})

describe('「全局 + 当前来源」检索过滤', () => {
  const items = [makeHit(undefined, 1), makeHit('proma', 2), makeHit('other', 3)]

  test('Given 查看某个项目 When 过滤 Then 保留全局命中与该项目的命中', () => {
    expect(filterSourceMemoryHits(items, 'proma').map((hit) => hit.line)).toEqual([1, 2])
  })

  test('Given 查看全局画像 When 过滤 Then 只保留全局命中', () => {
    expect(filterSourceMemoryHits(items, undefined).map((hit) => hit.line)).toEqual([1])
  })

  test('Given 命中数量超过上限 When 过滤 Then 按上限截断', () => {
    const many = Array.from({ length: 40 }, (_, index) => makeHit('proma', index + 1))
    expect(filterSourceMemoryHits(many, 'proma', 30)).toHaveLength(30)
  })
})
