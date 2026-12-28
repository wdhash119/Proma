import { describe, expect, test } from 'bun:test'
import {
  buildSymbolAnchorEdges,
  computeHubFactor,
  extractTechnicalSymbols,
  runLocalGraphDiffusion,
  type MemoryGraphChunkNode,
  type MemoryGraphEdge,
} from './memory-graph-diffusion'

function makeNode(id: number, target: string, content: string): MemoryGraphChunkNode {
  return {
    id,
    workspaceSlug: 'ws-test',
    target,
    heading: `小节 ${target}`,
    startLine: 1,
    content,
    linkedTargets: [],
  }
}

describe('memory-graph-diffusion (局部图扩散重排与 Hub 惩罚桥接物化)', () => {
  test('computeHubFactor 随节点度数单调递减且受限于 (0, 1]', () => {
    expect(computeHubFactor(1)).toBe(1)
    expect(computeHubFactor(2)).toBe(1)
    expect(computeHubFactor(4)).toBeLessThan(1)
    expect(computeHubFactor(8)).toBeLessThan(computeHubFactor(4))
    expect(computeHubFactor(32)).toBeGreaterThan(0)
  })

  test('跨主题二跳桥接：仅命中 A 与 C 时物化中间桥接小节 B，且排除 MEMORY.md', () => {
    const nodes: MemoryGraphChunkNode[] = [
      makeNode(1, 'packaging.md', 'electron-builder 打包限制'),
      makeNode(2, 'sqlite-runtime.md', 'node:sqlite 开启 WAL 并设置 busy_timeout = 5000'),
      makeNode(3, 'ipc-concurrency.md', '主进程并发写入队列重试'),
      makeNode(4, 'MEMORY.md', '项目记忆索引'),
    ]
    const edges: MemoryGraphEdge[] = [
      { sourceChunkId: 1, targetChunkId: 2, weight: 1.0, kind: 'wikilink' },
      { sourceChunkId: 2, targetChunkId: 3, weight: 1.0, kind: 'wikilink' },
      { sourceChunkId: 4, targetChunkId: 1, weight: 0.85, kind: 'mdlink' },
      { sourceChunkId: 4, targetChunkId: 2, weight: 0.85, kind: 'mdlink' },
      { sourceChunkId: 4, targetChunkId: 3, weight: 0.85, kind: 'mdlink' },
    ]

    const result = runLocalGraphDiffusion(nodes, edges, [
      { chunkId: 1, seedScore: 0.032 },
      { chunkId: 3, seedScore: 0.030 },
    ])

    expect(result.bridges.length).toBeGreaterThanOrEqual(1)
    expect(result.bridges[0]!.chunkId).toBe(2)
    expect(result.bridges[0]!.bridgedTargets.sort()).toEqual(['ipc-concurrency.md', 'packaging.md'])
    expect(result.bridges.some((b) => b.chunkId === 4)).toBe(false)
  })

  test('高连接度枢纽抗噪：低度精准目标在扩散后压制高连接度枢纽与索引页', () => {
    const nodes: MemoryGraphChunkNode[] = [
      makeNode(1, 'cache-invalidation.md', '300ms 防抖窗口与 mtime 校验'),
      makeNode(2, 'glossary-hub.md', '缓存 同步 索引 防抖 总览枢纽'),
      makeNode(3, 'MEMORY.md', '项目记忆索引'),
      makeNode(4, 't1.md', '主题 1'),
      makeNode(5, 't2.md', '主题 2'),
      makeNode(6, 't3.md', '主题 3'),
      makeNode(7, 't4.md', '主题 4'),
      makeNode(8, 't5.md', '主题 5'),
      makeNode(9, 't6.md', '主题 6'),
    ]
    const edges: MemoryGraphEdge[] = [
      // glossary-hub 与 MEMORY.md 均高连接度（连接全部 7+ 个其他主题）
      ...([1, 3, 4, 5, 6, 7, 8, 9] as const).map((dst) => ({
        sourceChunkId: 2,
        targetChunkId: dst,
        weight: 1.0,
        kind: 'wikilink' as const,
      })),
      ...([1, 2, 4, 5, 6, 7, 8, 9] as const).map((dst) => ({
        sourceChunkId: 3,
        targetChunkId: dst,
        weight: 0.85,
        kind: 'mdlink' as const,
      })),
    ]

    // 即使枢纽初始词法分略高于精准目标，施加 Hub 阻尼后精准目标仍排第一
    const result = runLocalGraphDiffusion(nodes, edges, [
      { chunkId: 2, seedScore: 0.035 },
      { chunkId: 3, seedScore: 0.034 },
      { chunkId: 1, seedScore: 0.030 },
    ])

    const targetScore = result.primaryScores.get(1)!.finalScore
    const hubScore = result.primaryScores.get(2)!.finalScore
    const indexScore = result.primaryScores.get(3)!.finalScore

    expect(targetScore).toBeGreaterThan(hubScore)
    expect(targetScore).toBeGreaterThan(indexScore)
    expect(result.keptChunkIds.has(1)).toBe(true)
    expect(result.keptChunkIds.has(2)).toBe(true)
  })

  test('阶段 2 隐式技术符号锚点：无 wikilink 时通过稀疏符号完成二跳桥接，且拒斥高频泛化符号', () => {
    const symbols = extractTechnicalSymbols(
      '启用 `node:sqlite` 与 busy_timeout 并忽略 [[other.md]] 与 2026-12-28 与 https://example.com/a_b',
    )
    expect(symbols).toContain('node:sqlite')
    expect(symbols).toContain('busy_timeout')
    expect(symbols).not.toContain('other.md')
    expect(symbols).not.toContain('2026-12-28')

    const nodes: MemoryGraphChunkNode[] = [
      makeNode(1, 'preload-security.md', '渲染层仅通过 contextBridge 暴露 ipc-channel-token 与 common_hub_sym'),
      makeNode(2, 'sandbox-bridge.md', '校验 ipc-channel-token 并绑定 session-nonce-guard，设置 nonce TTL 60s 与 common_hub_sym'),
      makeNode(3, 'daemon-auth.md', '会话鉴权通过 session-nonce-guard 触发 token-rotation 与 common_hub_sym'),
      makeNode(4, 'extra-a.md', '包含泛化符号 common_hub_sym'),
      makeNode(5, 'extra-b.md', '包含泛化符号 common_hub_sym'),
      makeNode(6, 'MEMORY.md', '索引页提及 ipc-channel-token 与 session-nonce-guard'),
    ]

    const symbolEdges = buildSymbolAnchorEdges(nodes, { maxTargetDf: 4 })
    // common_hub_sym 出现在 5 个文件中 (> maxTargetDf=4)，不应连到 extra-a / extra-b
    expect(symbolEdges.some((e) => e.sourceChunkId === 4 || e.targetChunkId === 4)).toBe(false)
    // MEMORY.md 被排除
    expect(symbolEdges.some((e) => e.sourceChunkId === 6 || e.targetChunkId === 6)).toBe(false)

    const result = runLocalGraphDiffusion(nodes, symbolEdges, [
      { chunkId: 1, seedScore: 0.032 },
      { chunkId: 3, seedScore: 0.031 },
    ])
    expect(result.bridges).toHaveLength(1)
    expect(result.bridges[0]!.chunkId).toBe(2)
    expect(result.bridges[0]!.bridgedTargets.sort()).toEqual(['daemon-auth.md', 'preload-security.md'])
  })

  test('空输入或孤立节点安全返回且不抛异常', () => {
    const empty = runLocalGraphDiffusion([], [], [])
    expect(empty.primaryScores.size).toBe(0)
    expect(empty.bridges).toHaveLength(0)

    const isolated = runLocalGraphDiffusion(
      [makeNode(1, 'solo.md', '孤立节点')],
      [],
      [{ chunkId: 1, seedScore: 0.5 }],
    )
    expect(isolated.primaryScores.get(1)?.finalScore).toBeGreaterThan(0)
    expect(isolated.bridges).toHaveLength(0)
  })
})
