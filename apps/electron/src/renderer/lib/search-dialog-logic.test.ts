import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentSessionMeta, MemorySearchResultItem } from '@proma/shared'
import {
  SEARCH_DIALOG_DEBOUNCE_MS,
  buildTitleCandidates,
  canTriggerSearch,
  createDebouncedSearchTrigger,
  filterMemoryHitsForWorkspace,
  isSearchQueryLongEnough,
  mergeSessionSearchResults,
  resolveSearchSinceMs,
  type SessionContentHit,
} from './search-dialog-logic'

function sessionMeta(id: string, patch: Partial<AgentSessionMeta> = {}): AgentSessionMeta {
  return {
    id,
    title: `会话 ${id}`,
    workspaceId: 'ws-a',
    createdAt: 1,
    updatedAt: 10,
    ...patch,
  } as AgentSessionMeta
}

function contentHit(sessionId: string, messageId: string, snippet: string): SessionContentHit {
  return {
    sessionId,
    sessionTitle: `会话 ${sessionId}`,
    messageId,
    role: 'assistant',
    snippet,
    matchStart: 0,
    matchLength: 2,
  }
}

describe('搜索能力优化 P2：SearchDialog 查询触发规则', () => {
  test('Given 中文单字 When 判断触发 Then 允许搜索', () => {
    expect(isSearchQueryLongEnough('锁')).toBe(true)
    expect(canTriggerSearch('  锁  ')).toBe(true)
  })

  test('Given ASCII 单字或空白 When 判断触发 Then 拒绝搜索', () => {
    expect(isSearchQueryLongEnough('a')).toBe(false)
    expect(isSearchQueryLongEnough('1')).toBe(false)
    expect(isSearchQueryLongEnough('   ')).toBe(false)
    expect(isSearchQueryLongEnough('')).toBe(false)
  })

  test('Given 两个及以上字符 When 判断触发 Then 允许搜索', () => {
    expect(isSearchQueryLongEnough('ab')).toBe(true)
    expect(isSearchQueryLongEnough('锁存')).toBe(true)
  })

  test('Given 时间范围筛选 When 解析 since Then 7 天 / 30 天返回对应毫秒时间戳，全部返回 undefined', () => {
    const now = 1_700_000_000_000
    expect(resolveSearchSinceMs('7d', now)).toBe(now - 7 * 24 * 60 * 60 * 1000)
    expect(resolveSearchSinceMs('30d', now)).toBe(now - 30 * 24 * 60 * 60 * 1000)
    expect(resolveSearchSinceMs('all', now)).toBeUndefined()
  })
})

describe('搜索能力优化 P2：150ms 防抖实时搜索', () => {
  interface PendingTimer {
    handler: () => void
    timeout: number
  }

  test('Given 默认防抖配置 When 检查 Then 防抖时长为 150ms', () => {
    expect(SEARCH_DIALOG_DEBOUNCE_MS).toBe(150)
  })

  test('Given 连续多次输入 When 防抖计时结束 Then 仅最后一次触发一次搜索', () => {
    const pending = new Map<number, PendingTimer>()
    let nextId = 0
    let fired = 0
    let lastDelay = 0
    const trigger = createDebouncedSearchTrigger(() => { fired += 1 }, SEARCH_DIALOG_DEBOUNCE_MS, {
      setTimeout: (handler, timeout) => {
        nextId += 1
        lastDelay = timeout
        pending.set(nextId, { handler, timeout })
        return nextId as unknown as ReturnType<typeof setTimeout>
      },
      clearTimeout: (timer) => {
        pending.delete(timer as unknown as number)
      },
    })

    trigger.schedule()
    trigger.schedule()
    trigger.schedule()

    expect(pending.size).toBe(1)
    expect(lastDelay).toBe(150)
    expect(fired).toBe(0)

    const [only] = [...pending.values()]
    only!.handler()
    expect(fired).toBe(1)
  })

  test('Given 防抖计时未触发 When 调用 cancel Then 不再触发搜索', () => {
    const pending = new Map<number, () => void>()
    let nextId = 0
    let fired = 0
    const trigger = createDebouncedSearchTrigger(() => { fired += 1 }, 150, {
      setTimeout: (handler) => {
        nextId += 1
        pending.set(nextId, handler)
        return nextId as unknown as ReturnType<typeof setTimeout>
      },
      clearTimeout: (timer) => {
        pending.delete(timer as unknown as number)
      },
    })

    trigger.schedule()
    trigger.cancel()
    expect(pending.size).toBe(0)
    expect(fired).toBe(0)
  })

  test('Given 防抖挂起 When Enter 立即触发 Then 清除计时器并立刻执行一次', () => {
    const pending = new Map<number, () => void>()
    let nextId = 0
    let fired = 0
    const trigger = createDebouncedSearchTrigger(() => { fired += 1 }, 150, {
      setTimeout: (handler) => {
        nextId += 1
        pending.set(nextId, handler)
        return nextId as unknown as ReturnType<typeof setTimeout>
      },
      clearTimeout: (timer) => {
        pending.delete(timer as unknown as number)
      },
    })

    trigger.schedule()
    trigger.triggerNow()
    expect(pending.size).toBe(0)
    expect(fired).toBe(1)
  })
})

describe('搜索能力优化 P2：标题命中与正文命中合并', () => {
  test('Given 同一会话同时命中标题与正文 When 合并结果 Then 保留摘要且标记标题命中与条数角标', () => {
    const merged = mergeSessionSearchResults(
      [{ sessionId: 's1', title: '搜索优化方案讨论', updatedAt: 20 }],
      [
        contentHit('s1', 'm1', '…搜索优化方案的实际落地细节…'),
        contentHit('s2', 'm2', '…另一个会话的正文命中…'),
      ],
    )

    expect(merged).toHaveLength(2)
    const titleHit = merged.find((item) => item.sessionId === 's1')
    expect(titleHit?.titleMatched).toBe(true)
    expect(titleHit?.hits).toHaveLength(1)
    expect(titleHit?.hits[0]?.snippet).toContain('搜索优化方案')
    expect(titleHit?.hitCount).toBe(1)

    const contentOnly = merged.find((item) => item.sessionId === 's2')
    expect(contentOnly?.titleMatched).toBe(false)
    expect(contentOnly?.hits).toHaveLength(1)
    expect(contentOnly?.hitCount).toBe(1)
  })

  test('Given 同一会话多条正文命中 When 合并结果 Then 同 messageId 去重且角标为命中条数', () => {
    const merged = mergeSessionSearchResults(
      [{ sessionId: 's1', title: '标题也命中', updatedAt: 20 }],
      [
        contentHit('s1', 'm1', '第一条摘要'),
        contentHit('s1', 'm1', '重复摘要'),
        contentHit('s1', 'm2', '第二条摘要'),
      ],
    )

    expect(merged).toHaveLength(1)
    expect(merged[0]?.hits.map((hit) => hit.messageId)).toEqual(['m1', 'm2'])
    expect(merged[0]?.hitCount).toBe(2)
  })

  test('Given 会话列表 When 应用工作区/归档/时间筛选与标题匹配 Then 只返回符合条件的候选', () => {
    const sessions = [
      sessionMeta('active-a', { title: '搜索目标 活跃', workspaceId: 'ws-a', updatedAt: 500 }),
      sessionMeta('archived-a', { title: '搜索目标 归档', workspaceId: 'ws-a', archived: true, updatedAt: 500 }),
      sessionMeta('active-b', { title: '搜索目标 其他工作区', workspaceId: 'ws-b', updatedAt: 500 }),
      sessionMeta('old-a', { title: '搜索目标 旧会话', workspaceId: 'ws-a', updatedAt: 100 }),
      sessionMeta('no-match', { title: '无关标题', workspaceId: 'ws-a', updatedAt: 500 }),
    ]
    const matchesTitle = (title: string, query: string): boolean => title.includes(query)

    const scoped = buildTitleCandidates({
      sessions,
      matchesTitle,
      query: '搜索目标',
      workspaceId: 'ws-a',
      onlyCurrentWorkspace: true,
      includeArchived: false,
      sinceMs: 200,
    })
    expect(scoped.map((item) => item.sessionId)).toEqual(['active-a'])

    const withArchived = buildTitleCandidates({
      sessions,
      matchesTitle,
      query: '搜索目标',
      workspaceId: 'ws-a',
      onlyCurrentWorkspace: true,
      includeArchived: true,
      sinceMs: 200,
    })
    expect(withArchived.map((item) => item.sessionId).sort()).toEqual(['active-a', 'archived-a'])
  })

  test('Given 记忆命中 When 仅当前工作区筛选 Then 保留全局画像与当前项目命中', () => {
    const items: MemorySearchResultItem[] = [
      { source: '全局画像', target: 'global-profile', line: 1, text: '全局事实', score: 1 },
      { source: '项目A/项目记忆/MEMORY.md', target: 'MEMORY.md', line: 2, text: '项目 A 事实', score: 0.9, workspaceSlug: 'ws-a' },
      { source: '项目B/项目记忆/MEMORY.md', target: 'MEMORY.md', line: 3, text: '项目 B 事实', score: 0.8, workspaceSlug: 'ws-b' },
    ]

    const filtered = filterMemoryHitsForWorkspace(items, 'ws-a', true)
    expect(filtered.map((item) => item.text)).toEqual(['全局事实', '项目 A 事实'])
    expect(filterMemoryHitsForWorkspace(items, 'ws-a', false)).toHaveLength(3)
  })
})

describe('搜索能力优化 P2：SearchDialog 组件契约', () => {
  const source = readFileSync(join(import.meta.dir, '../components/app-shell/SearchDialog.tsx'), 'utf-8')

  test('Given SearchDialog 源码 When 检查 Then 接入防抖与多域 Tab 筛选条', () => {
    expect(source).toContain('SEARCH_DIALOG_DEBOUNCE_MS')
    expect(source).toContain('searchAgentSessionMessages({')
    expect(source).toContain('searchAllMemory')
    expect(source).toContain('searchWorkspaceFiles')
    expect(source).toContain('当前工作区')
    expect(source).toContain('包含归档')
    expect(source).toContain('7 天')
  })

  test('Given SearchDialog 源码 When 检查 Agent 搜索 Then 不再硬编码模型并指引使用受控工具', () => {
    expect(source).not.toContain('deepseek-v4-flash')
    expect(source).toContain('TranscriptSearch')
    expect(source).toContain('MemorySearch')
  })

  test('Given SearchDialog 源码 When 检查跳转 Then 打开会话时传递 targetMessageId', () => {
    expect(source).toContain('targetMessageId')
    expect(source).toContain('openSession(')
  })
})
