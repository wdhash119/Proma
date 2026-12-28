/**
 * 局部图扩散重排与 Hub 惩罚桥接物化（纯 TypeScript 实现，零外部依赖）。
 *
 * 参考 ActionRAG（arXiv:2610.32752v1）核心机制，针对 Proma 本地优先 Markdown 记忆库做轻量化适配：
 * 1. 基于小节节点与显式链接（[[wikilink]] / Markdown 相对链接 / 同文件邻接）构建局部候选子图；
 * 2. 结合节点度数阻尼 h_i = min(1, 1 / ln(max(Δ_i, 2))) 构造有界最短路亲和矩阵 A；
 * 3. 接收者归一化扩散 P = D^{-1}A，幂迭代求稳态分布 x = αs + (1-α)Px，配合 Top-S 种子保护剪枝；
 * 4. 对未直接命中但位于保留种子间二跳路径上的低度中间小节，计算 Hub 惩罚通量 F_{ijτ} 并物化 Top-L 桥接小节。
 */

export interface MemoryGraphChunkNode {
  id: number
  workspaceSlug: string
  target: string
  heading: string
  startLine: number
  content: string
  linkedTargets: string[]
}

export interface MemoryGraphEdge {
  sourceChunkId: number
  targetChunkId: number
  /** 边关联强度 w ∈ (0, 1]：wikilink=1.0、mdlink=0.85、symbol=0.55、same_file=0.45。 */
  weight: number
  kind: 'wikilink' | 'mdlink' | 'symbol' | 'same_file'
}

export interface GraphDiffusionSeed {
  chunkId: number
  /** 初始 RRF 融合分 s_i > 0。 */
  seedScore: number
}

export interface GraphDiffusionConfig {
  /** 最短路跳数上限 H（默认 2）。 */
  maxHops?: number
  /** 距离衰减系数 β（默认 1.0）。 */
  beta?: number
  /** 游走成本下界 δ（默认 0.01）。 */
  delta?: number
  /** 传送概率 α（默认 0.35）。 */
  alpha?: number
  /** 幂迭代最大轮数（默认 20）。 */
  maxIterations?: number
  /** 幂迭代收敛阈值（默认 1e-5）。 */
  convergenceEps?: number
  /** 相对剪枝阈值 ε（默认 0.10）。 */
  pruneEps?: number
  /** 种子保护数 S（默认 6）。 */
  protectedSeeds?: number
  /** 枢纽度数截断上限：超过该度数的节点不作为扩散中转或桥接物化候选（默认 24）。 */
  hubDegreeCutoff?: number
  /** 禁止作为桥接物化输出的目标文件集合（默认包含 MEMORY.md）。 */
  excludedBridgeTargets?: Set<string>
  /** 最多物化的二跳桥接小节数 L（默认 3）。 */
  maxBridgeItems?: number
  /** 桥接小节结构相关性下界 r_τ^+（默认 0.25）。 */
  structuralRelevanceFloor?: number
  /** 是否在最终主命中排序中施加 Hub 度数阻尼（默认 true）。 */
  enableHubDamping?: boolean
}

export interface DiffusedPrimaryScore {
  chunkId: number
  rawDiffusedScore: number
  hubFactor: number
  indexFactor: number
  finalScore: number
  degree: number
}

export interface DiffusedBridgeCandidate {
  chunkId: number
  fluxScore: number
  bridgedChunkIds: [number, number]
  bridgedTargets: [string, string]
  pathDistance: number
}

export interface GraphDiffusionResult {
  primaryScores: Map<number, DiffusedPrimaryScore>
  keptChunkIds: Set<number>
  bridges: DiffusedBridgeCandidate[]
  iterations: number
}

const DEFAULT_EXCLUDED_BRIDGE_TARGETS = new Set<string>(['MEMORY.md'])
const INDEX_TARGET_DAMPING = 0.65
const SYMBOL_STOPWORDS = new Set<string>([
  'http', 'https', 'mailto', 'true', 'false', 'null', 'undefined',
  'json', 'jsonl', 'utf-8', 'utf8', 'markdown', 'readme', 'todo', 'fixme',
])
const INLINE_CODE_RE = /`([^`\n]{3,48})`/g
const COMPOUND_SYMBOL_RE = /\b[a-zA-Z][a-zA-Z0-9]*(?:[:._/-][a-zA-Z0-9]+)+\b/g
const CAMEL_OR_ACRONYM_RE = /\b(?:[a-z]+[A-Z][a-zA-Z0-9]{1,}|[A-Z][A-Z0-9_]{2,})\b/g
const PURE_DATE_OR_SEMVER_RE = /^(?:\d{4}-\d{2}-\d{2}|v?\d+(?:\.\d+)+)$/i

/** 计算节点 Hub 阻尼系数 h_i = min(1, 1 / ln(max(degree, 2)))。 */
export function computeHubFactor(degree: number): number {
  const safeDegree = Math.max(2, Number.isFinite(degree) ? degree : 2)
  return Math.min(1, 1 / Math.log(safeDegree))
}

/**
 * 提取小节中的高区分度技术符号锚点（零 LLM、纯确定性）：
 * 覆盖行内反引号标识符、复合技术标识（node:sqlite / busy_timeout / ipc-channel-token）、驼峰与全大写常量。
 * 过滤 .md 文件名（已由显式链接边表达）、日期/版本号与通用停用词。
 */
export function extractTechnicalSymbols(text: string): string[] {
  if (!text) return []
  const stripped = text
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\[\[[^\]]+\]\]/g, ' ')
  const seen = new Set<string>()
  const push = (raw: string): void => {
    const token = raw.trim().replace(/^[`'"]+|[`'"]+$/g, '').toLowerCase()
    if (token.length < 3 || token.length > 48) return
    if (token.endsWith('.md')) return
    if (SYMBOL_STOPWORDS.has(token)) return
    if (PURE_DATE_OR_SEMVER_RE.test(token)) return
    if (/^\d+$/.test(token)) return
    seen.add(token)
  }

  INLINE_CODE_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = INLINE_CODE_RE.exec(stripped)) !== null) {
    const inner = (match[1] ?? '').trim()
    if (!inner || /\s/.test(inner)) continue
    push(inner)
  }

  COMPOUND_SYMBOL_RE.lastIndex = 0
  while ((match = COMPOUND_SYMBOL_RE.exec(stripped)) !== null) {
    push(match[0]!)
  }

  CAMEL_OR_ACRONYM_RE.lastIndex = 0
  while ((match = CAMEL_OR_ACRONYM_RE.exec(stripped)) !== null) {
    push(match[0]!)
  }

  return [...seen]
}

/**
 * 基于稀疏技术符号共现（2 <= targetDf <= maxTargetDf）构建隐式符号锚点边。
 * 仅在跨主题、非索引排除文件间建立弱边（默认权 0.55），自动拒绝高频泛化符号防止制造枢纽噪声。
 */
export function buildSymbolAnchorEdges(
  nodes: MemoryGraphChunkNode[],
  options?: {
    maxTargetDf?: number
    weight?: number
    excludedTargets?: Set<string>
  },
): MemoryGraphEdge[] {
  const maxTargetDf = Math.max(2, options?.maxTargetDf ?? 4)
  const weight = Math.min(0.8, Math.max(0.1, options?.weight ?? 0.55))
  const excludedTargets = options?.excludedTargets ?? DEFAULT_EXCLUDED_BRIDGE_TARGETS

  const symbolToChunks = new Map<string, MemoryGraphChunkNode[]>()
  const symbolToTargets = new Map<string, Set<string>>()

  for (const node of nodes) {
    if (excludedTargets.has(node.target)) continue
    const symbols = extractTechnicalSymbols(`${node.heading}\n${node.content}`)
    for (const sym of symbols) {
      let list = symbolToChunks.get(sym)
      if (!list) {
        list = []
        symbolToChunks.set(sym, list)
      }
      list.push(node)

      let targets = symbolToTargets.get(sym)
      if (!targets) {
        targets = new Set<string>()
        symbolToTargets.set(sym, targets)
      }
      targets.add(node.target.toLowerCase())
    }
  }

  const edges: MemoryGraphEdge[] = []
  const seenPairs = new Set<string>()
  for (const [sym, chunks] of symbolToChunks.entries()) {
    const df = symbolToTargets.get(sym)?.size ?? 0
    if (df < 2 || df > maxTargetDf) continue
    for (let i = 0; i < chunks.length; i += 1) {
      for (let j = i + 1; j < chunks.length; j += 1) {
        const a = chunks[i]!
        const b = chunks[j]!
        if (a.target.toLowerCase() === b.target.toLowerCase()) continue
        const pairKey = a.id < b.id ? `${a.id}:${b.id}` : `${b.id}:${a.id}`
        if (seenPairs.has(pairKey)) continue
        seenPairs.add(pairKey)
        edges.push({
          sourceChunkId: a.id,
          targetChunkId: b.id,
          weight,
          kind: 'symbol',
        })
      }
    }
  }

  return edges
}

interface UndirectedNeighbor {
  neighborId: number
  weight: number
}

function buildUndirectedAdjacency(
  nodes: MemoryGraphChunkNode[],
  edges: MemoryGraphEdge[],
): {
  adjacency: Map<number, UndirectedNeighbor[]>
  targetDegreeMap: Map<string, number>
} {
  const nodeById = new Map<number, MemoryGraphChunkNode>()
  for (const node of nodes) nodeById.set(node.id, node)

  const pairWeights = new Map<number, Map<number, number>>()
  const targetNeighbors = new Map<string, Set<string>>()

  const ensureNeighborMap = (id: number): Map<number, number> => {
    let map = pairWeights.get(id)
    if (!map) {
      map = new Map<number, number>()
      pairWeights.set(id, map)
    }
    return map
  }

  const addTargetLink = (a: string, b: string): void => {
    if (a === b) return
    let setA = targetNeighbors.get(a)
    if (!setA) {
      setA = new Set<string>()
      targetNeighbors.set(a, setA)
    }
    setA.add(b)

    let setB = targetNeighbors.get(b)
    if (!setB) {
      setB = new Set<string>()
      targetNeighbors.set(b, setB)
    }
    setB.add(a)
  }

  for (const edge of edges) {
    if (edge.sourceChunkId === edge.targetChunkId) continue
    const src = nodeById.get(edge.sourceChunkId)
    const dst = nodeById.get(edge.targetChunkId)
    if (!src || !dst) continue
    const w = Math.min(1, Math.max(0.05, edge.weight))

    const mapA = ensureNeighborMap(src.id)
    const prevA = mapA.get(dst.id) ?? 0
    if (w > prevA) mapA.set(dst.id, w)

    const mapB = ensureNeighborMap(dst.id)
    const prevB = mapB.get(src.id) ?? 0
    if (w > prevB) mapB.set(src.id, w)

    if (edge.kind === 'wikilink' || edge.kind === 'mdlink') {
      addTargetLink(src.target, dst.target)
    }
  }

  const adjacency = new Map<number, UndirectedNeighbor[]>()
  for (const [id, map] of pairWeights.entries()) {
    adjacency.set(
      id,
      [...map.entries()].map(([neighborId, weight]) => ({ neighborId, weight })),
    )
  }

  const targetDegreeMap = new Map<string, number>()
  for (const node of nodes) {
    if (!targetDegreeMap.has(node.target)) {
      targetDegreeMap.set(node.target, targetNeighbors.get(node.target)?.size ?? 0)
    }
  }

  return { adjacency, targetDegreeMap }
}

/**
 * 执行局部图扩散重排与 Hub 惩罚桥接物化。
 */
export function runLocalGraphDiffusion(
  nodes: MemoryGraphChunkNode[],
  edges: MemoryGraphEdge[],
  seeds: GraphDiffusionSeed[],
  config?: GraphDiffusionConfig,
): GraphDiffusionResult {
  const emptyResult: GraphDiffusionResult = {
    primaryScores: new Map(),
    keptChunkIds: new Set(),
    bridges: [],
    iterations: 0,
  }
  if (nodes.length === 0 || seeds.length === 0) return emptyResult

  const maxHops = Math.max(1, Math.min(3, config?.maxHops ?? 2))
  const beta = config?.beta ?? 1.0
  const delta = config?.delta ?? 0.01
  const alpha = Math.min(0.95, Math.max(0.05, config?.alpha ?? 0.35))
  const maxIterations = Math.max(1, config?.maxIterations ?? 20)
  const convergenceEps = config?.convergenceEps ?? 1e-5
  const pruneEps = config?.pruneEps ?? 0.10
  const protectedSeeds = Math.max(1, config?.protectedSeeds ?? 6)
  const hubDegreeCutoff = Math.max(4, config?.hubDegreeCutoff ?? 24)
  const excludedBridgeTargets = config?.excludedBridgeTargets ?? DEFAULT_EXCLUDED_BRIDGE_TARGETS
  const maxBridgeItems = Math.max(0, config?.maxBridgeItems ?? 3)
  const structuralRelevanceFloor = Math.min(0.9, Math.max(0.05, config?.structuralRelevanceFloor ?? 0.25))
  const enableHubDamping = config?.enableHubDamping ?? true

  const nodeById = new Map<number, MemoryGraphChunkNode>()
  for (const node of nodes) nodeById.set(node.id, node)

  const seedMap = new Map<number, number>()
  let maxSeedScore = 0
  let sumSeedScore = 0
  for (const seed of seeds) {
    if (!nodeById.has(seed.chunkId) || !(seed.seedScore > 0)) continue
    const prev = seedMap.get(seed.chunkId) ?? 0
    const next = Math.max(prev, seed.seedScore)
    seedMap.set(seed.chunkId, next)
  }
  for (const val of seedMap.values()) {
    if (val > maxSeedScore) maxSeedScore = val
    sumSeedScore += val
  }
  if (seedMap.size === 0 || sumSeedScore <= 0) return emptyResult

  const { adjacency, targetDegreeMap } = buildUndirectedAdjacency(nodes, edges)

  const getDegree = (chunkId: number): number => {
    const node = nodeById.get(chunkId)
    return node ? (targetDegreeMap.get(node.target) ?? 0) : 0
  }
  const getHubFactor = (chunkId: number): number => computeHubFactor(getDegree(chunkId))
  const getIndexFactor = (chunkId: number): number => {
    const node = nodeById.get(chunkId)
    return node && excludedBridgeTargets.has(node.target) ? INDEX_TARGET_DAMPING : 1.0
  }

  // 1. 提取局部候选子图 V_cand：所有种子 + 非超枢纽 1-hop 邻居（覆盖二跳桥接中间小节 τ）
  const candSet = new Set<number>(seedMap.keys())
  for (const seedId of seedMap.keys()) {
    const deg = getDegree(seedId)
    if (deg > hubDegreeCutoff) continue
    for (const { neighborId } of adjacency.get(seedId) ?? []) {
      candSet.add(neighborId)
    }
  }
  const candIds = [...candSet]
  const n = candIds.length
  const idxOf = new Map<number, number>()
  candIds.forEach((id, idx) => idxOf.set(id, idx))

  // 归一化种子分布 s 与节点相关性 r_v
  const s = new Float64Array(n)
  const rel = new Float64Array(n)
  const hubF = new Float64Array(n)
  const idxF = new Float64Array(n)
  for (let i = 0; i < n; i += 1) {
    const id = candIds[i]!
    const rawSeed = seedMap.get(id) ?? 0
    s[i] = rawSeed / sumSeedScore
    rel[i] = Math.max(structuralRelevanceFloor, maxSeedScore > 0 ? rawSeed / maxSeedScore : 0)
    hubF[i] = getHubFactor(id)
    idxF[i] = getIndexFactor(id)
  }

  // 2. 在 V_cand 内按跳数上界 H 构造最短路亲和矩阵 A
  //    边遍历成本：c(u -> v) = max(delta, 1 - w_uv * r_v * h_v)
  //    这样经过低度精准小节的路径成本低于经过高连接度枢纽的路径。
  const rowNeighbors: Array<Array<{ j: number; weight: number }>> = Array.from({ length: n }, () => [])

  for (let i = 0; i < n; i += 1) {
    const bestDist = new Float64Array(n)
    bestDist.fill(Infinity)
    bestDist[i] = 0

    // 分层 Bellman-Ford / BFS（最多 H=2 或 3 轮，局部子图极小，简洁无堆开销）
    let frontier = new Set<number>([i])
    for (let hop = 1; hop <= maxHops && frontier.size > 0; hop += 1) {
      const nextFrontier = new Set<number>()
      for (const uIdx of frontier) {
        const uId = candIds[uIdx]!
        // 中间节点若超过 hubDegreeCutoff 则不再向外转发，抑制超枢纽穿透
        if (hop > 1 && getDegree(uId) > hubDegreeCutoff) continue
        const uDist = bestDist[uIdx]!
        for (const { neighborId, weight } of adjacency.get(uId) ?? []) {
          const vIdx = idxOf.get(neighborId)
          if (vIdx === undefined || vIdx === i) continue
          const stepCost = Math.max(delta, 1 - weight * rel[vIdx]! * hubF[vIdx]!)
          const nextDist = uDist + stepCost
          if (nextDist < bestDist[vIdx]!) {
            bestDist[vIdx] = nextDist
            nextFrontier.add(vIdx)
          }
        }
      }
      frontier = nextFrontier
    }

    let rowSum = 0
    const rowEntries: Array<{ j: number; aij: number }> = []
    for (let j = 0; j < n; j += 1) {
      if (j === i || !Number.isFinite(bestDist[j]!)) continue
      const aij = Math.exp(-beta * bestDist[j]!) * rel[j]! * (enableHubDamping ? hubF[j]! : 1.0)
      if (aij > 0) {
        rowEntries.push({ j, aij })
        rowSum += aij
      }
    }
    if (rowSum > 0) {
      rowNeighbors[i] = rowEntries.map(({ j, aij }) => ({ j, weight: aij / rowSum }))
    }
  }

  // 3. 接收者归一化幂迭代：x^(t+1) = α s + (1 - α) P x^(t)
  let x = Float64Array.from(s)
  let nextX = new Float64Array(n)
  let iterations = 0
  for (let iter = 1; iter <= maxIterations; iter += 1) {
    iterations = iter
    let maxDiff = 0
    for (let i = 0; i < n; i += 1) {
      let diffused = 0
      const row = rowNeighbors[i]!
      for (let k = 0; k < row.length; k += 1) {
        const entry = row[k]!
        diffused += entry.weight * x[entry.j]!
      }
      const val = alpha * s[i]! + (1 - alpha) * diffused
      nextX[i] = val
      const diff = Math.abs(val - x[i]!)
      if (diff > maxDiff) maxDiff = diff
    }
    const tmp = x
    x = nextX
    nextX = tmp
    if (maxDiff < convergenceEps) break
  }

  // 4. 种子保护与相对剪枝：K = {i : x_i >= ε * max_j x_j} ∪ Top_S(s)
  let maxMass = 0
  for (let i = 0; i < n; i += 1) {
    if (x[i]! > maxMass) maxMass = x[i]!
  }

  const topProtectedSeedIds = [...seedMap.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, protectedSeeds)
    .map(([id]) => id)

  const keptChunkIds = new Set<number>(topProtectedSeedIds)
  if (maxMass > 0) {
    const threshold = pruneEps * maxMass
    for (let i = 0; i < n; i += 1) {
      if (x[i]! >= threshold) {
        keptChunkIds.add(candIds[i]!)
      }
    }
  }

  // 组装主命中扩散分（对高连接度枢纽与纯索引页施加度数阻尼）
  const primaryScores = new Map<number, DiffusedPrimaryScore>()
  for (let i = 0; i < n; i += 1) {
    const id = candIds[i]!
    const rawDiffusedScore = x[i]!
    const hubFactor = enableHubDamping ? hubF[i]! : 1.0
    const indexFactor = enableHubDamping ? idxF[i]! : 1.0
    primaryScores.set(id, {
      chunkId: id,
      rawDiffusedScore,
      hubFactor,
      indexFactor,
      finalScore: rawDiffusedScore * hubFactor * indexFactor,
      degree: getDegree(id),
    })
  }

  // 5. Hub 惩罚二跳桥接物化：
  //    对未直接命中（seedScore === 0）、非排除目标、且度数 <= hubDegreeCutoff 的候选小节 τ，
  //    检查其是否直接桥接两个不同主题的保留节点 i, j ∈ K（i — τ — j），计算通量：
  //    F_{ijτ} = (x_i + x_j) * exp(-β * d_{iτj}) * r_τ^+ * h_i * h_j * h_τ
  const bridges: DiffusedBridgeCandidate[] = []
  if (maxBridgeItems > 0) {
    const candidateBridges: DiffusedBridgeCandidate[] = []
    for (let tIdx = 0; tIdx < n; tIdx += 1) {
      const tauId = candIds[tIdx]!
      if (seedMap.has(tauId)) continue
      const tauNode = nodeById.get(tauId)
      if (!tauNode) continue
      if (excludedBridgeTargets.has(tauNode.target)) continue
      if (getDegree(tauId) > hubDegreeCutoff) continue

      // 找到 τ 直接相连的、属于不同主题的保留节点（优先保留真实种子，避免噪声二跳级联）
      const linkedKeptNeighbors: Array<{ idx: number; id: number; target: string; stepCost: number }> = []
      for (const { neighborId, weight } of adjacency.get(tauId) ?? []) {
        if (!keptChunkIds.has(neighborId)) continue
        if (!seedMap.has(neighborId)) continue
        const neighborNode = nodeById.get(neighborId)
        if (!neighborNode || neighborNode.target === tauNode.target) continue
        if (excludedBridgeTargets.has(neighborNode.target)) continue
        const nIdx = idxOf.get(neighborId)
        if (nIdx === undefined) continue
        const stepCost = Math.max(delta, 1 - weight * structuralRelevanceFloor * hubF[tIdx]!)
        linkedKeptNeighbors.push({
          idx: nIdx,
          id: neighborId,
          target: neighborNode.target,
          stepCost,
        })
      }

      if (linkedKeptNeighbors.length < 2) continue

      let bestFlux = 0
      let bestPair: [number, number] | null = null
      let bestTargets: [string, string] | null = null
      let bestDist = Infinity

      for (let a = 0; a < linkedKeptNeighbors.length; a += 1) {
        for (let b = a + 1; b < linkedKeptNeighbors.length; b += 1) {
          const na = linkedKeptNeighbors[a]!
          const nb = linkedKeptNeighbors[b]!
          if (na.target === nb.target) continue
          const pathDist = na.stepCost + nb.stepCost
          const flux =
            (x[na.idx]! + x[nb.idx]!)
            * Math.exp(-beta * pathDist)
            * structuralRelevanceFloor
            * hubF[na.idx]!
            * hubF[nb.idx]!
            * hubF[tIdx]!
          if (flux > bestFlux) {
            bestFlux = flux
            bestPair = [na.id, nb.id]
            bestTargets = [na.target, nb.target]
            bestDist = pathDist
          }
        }
      }

      if (bestFlux > 0 && bestPair && bestTargets) {
        candidateBridges.push({
          chunkId: tauId,
          fluxScore: bestFlux,
          bridgedChunkIds: bestPair,
          bridgedTargets: bestTargets,
          pathDistance: bestDist,
        })
      }
    }

    candidateBridges.sort((a, b) => b.fluxScore - a.fluxScore || a.pathDistance - b.pathDistance)
    const seenBridgeTargets = new Set<string>()
    for (const candidate of candidateBridges) {
      const node = nodeById.get(candidate.chunkId)
      if (!node || seenBridgeTargets.has(node.target)) continue
      seenBridgeTargets.add(node.target)
      bridges.push(candidate)
      if (bridges.length >= maxBridgeItems) break
    }
  }

  return {
    primaryScores,
    keptChunkIds,
    bridges,
    iterations,
  }
}
