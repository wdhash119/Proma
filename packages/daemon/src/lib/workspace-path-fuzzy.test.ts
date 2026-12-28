import { describe, expect, test } from 'bun:test'
import { buildSegmentInitials, scorePathMatch } from './workspace-path-fuzzy'

interface Candidate {
  name: string
  path: string
}

function rank(query: string, candidates: Candidate[]): Array<{ name: string; path: string; score: number; matchIndices: number[]; pathMatchIndices: number[] }> {
  const matched: Array<{ name: string; path: string; score: number; matchIndices: number[]; pathMatchIndices: number[] }> = []
  for (const candidate of candidates) {
    const result = scorePathMatch(query, candidate.name, candidate.path)
    if (!result) continue
    matched.push({
      name: candidate.name,
      path: candidate.path,
      score: result.score,
      matchIndices: result.matchIndices,
      pathMatchIndices: result.pathMatchIndices,
    })
  }
  matched.sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.name.localeCompare(b.name))
  return matched
}

const REPO_FILES: Candidate[] = [
  { name: 'web-search-service.ts', path: 'packages/daemon/src/lib/web-search-service.ts' },
  { name: 'web-search-settings-service.ts', path: 'packages/daemon/src/lib/web-search-settings-service.ts' },
  { name: 'workspace-state-store.ts', path: 'packages/daemon/src/lib/workspace-state-store.ts' },
  { name: 'transcript-search-service.ts', path: 'packages/daemon/src/lib/transcript-search-service.ts' },
  { name: 'FileSearchBar.tsx', path: 'apps/electron/src/renderer/components/file-browser/FileSearchBar.tsx' },
  { name: 'file-search-sources.ts', path: 'apps/electron/src/renderer/components/file-browser/file-search-sources.ts' },
  { name: 'search-fts-core.ts', path: 'packages/daemon/src/lib/search-fts-core.ts' },
  { name: 'workspace-watcher.ts', path: 'packages/daemon/src/lib/workspace-watcher.ts' },
  { name: 'README.md', path: 'README.md' },
]

describe('路径模糊评分：分级与排名', () => {
  test('wss 缩写应命中 web-search-service.ts 且排名前 3', () => {
    const ranked = rank('wss', REPO_FILES)
    const top3 = ranked.slice(0, 3).map((item) => item.name)
    expect(top3).toContain('web-search-service.ts')
    // 缩写命中实际位置：w(0) s(4) s(11)
    const hit = ranked.find((item) => item.name === 'web-search-service.ts')
    expect(hit?.matchIndices).toEqual([0, 4, 11])
  })

  test('lib/web 路径分段匹配应命中 lib/web-search-service.ts 且排名前 3', () => {
    const ranked = rank('lib/web', REPO_FILES)
    const top3 = ranked.slice(0, 3).map((item) => item.name)
    expect(top3).toContain('web-search-service.ts')
    const hit = ranked.find((item) => item.name === 'web-search-service.ts')
    expect(hit && hit.pathMatchIndices.length).toBeGreaterThan(0)
    // 命中下标应落在 "lib/web" 对应的路径字符上
    const path = 'packages/daemon/src/lib/web-search-service.ts'
    const highlighted = hit!.pathMatchIndices.map((index) => path[index]).join('')
    expect(highlighted).toBe('libweb')
  })

  test('分级顺序：精确文件名 > 前缀 > 缩写 > 连续子串 > 路径分段 > 子序列', () => {
    const candidates: Candidate[] = [
      { name: 'web.ts', path: 'src/web.ts' }, // 精确
      { name: 'web-search.ts', path: 'src/web-search.ts' }, // 前缀
      { name: 'world-entry-builder.ts', path: 'src/world-entry-builder.ts' }, // 缩写 web
      { name: 'homeweb.ts', path: 'src/homeweb.ts' }, // 连续子串
      { name: 'search.ts', path: 'lib/web-search.ts' }, // 路径分段
      { name: 'wax-ebb.ts', path: 'wax-ebb.ts' }, // 子序列
    ]
    const ranked = rank('web', candidates).map((item) => item.name)
    expect(ranked[0]).toBe('web.ts')
    expect(ranked[1]).toBe('web-search.ts')
    expect(ranked.indexOf('world-entry-builder.ts')).toBeLessThan(ranked.indexOf('homeweb.ts'))
    expect(ranked.indexOf('homeweb.ts')).toBeLessThan(ranked.indexOf('search.ts'))
  })

  test('文件名精确与前缀命中返回连续 matchIndices', () => {
    const exact = scorePathMatch('readme.md', 'README.md', 'README.md')
    expect(exact?.matchIndices).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8])
    const prefix = scorePathMatch('file', 'FileSearchBar.tsx', 'src/FileSearchBar.tsx')
    expect(prefix?.matchIndices).toEqual([0, 1, 2, 3])
  })

  test('驼峰首字母可被缩写命中', () => {
    const match = scorePathMatch('fsb', 'FileSearchBar.tsx', 'components/FileSearchBar.tsx')
    expect(match).not.toBeNull()
    expect(match?.matchIndices).toEqual([0, 4, 10])
    expect(buildSegmentInitials('FileSearchBar.tsx').letters).toBe('fsbt')
  })

  test('完全不相关的查询返回 null', () => {
    expect(scorePathMatch('zzzzqqq', 'README.md', 'README.md')).toBeNull()
    expect(scorePathMatch('   ', 'README.md', 'README.md')).toBeNull()
  })
})
