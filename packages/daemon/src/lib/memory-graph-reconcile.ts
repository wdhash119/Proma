/**
 * 离线记忆图谱对齐与自动补链建议（Dreaming 辅助只读分析）。
 *
 * 设计约束：
 * 1. 纯只读、零 LLM、确定性启发式分析：绝不直接修改任何 Markdown 文件，所有补链建议均需经
 *    Dreaming `SubmitDreamProposal` + `baseRevision` 校验与人工审阅后才落盘。
 * 2. 聚焦三类图谱健康度问题（对应 ActionRAG 离线图谱对齐收益）：
 *    - missing-cross-link：两个非索引主题共享稀疏技术符号（2 <= df <= 4），但彼此尚未建立显式双向链接；
 *    - asymmetric-wikilink：主题 A 显式链接了非枢纽主题 B，但 B 尚未回链 A；
 *    - hub-bloat：非 `MEMORY.md` 的主题文件显式外链/结构度数过高（默认 >= 6），提示 Dreaming 不要继续向枢纽堆砌链接。
 */

import { join } from 'node:path'
import { extractWikiLinks } from './memory-audit'
import { extractTechnicalSymbols } from './memory-graph-diffusion'
import { splitMarkdownSections } from './memory-index-service'
import {
  PROJECT_INDEX_TARGET,
  listProjectThemeNames,
  peekWorkspaceMemoryDirectory,
  readMemoryDocument,
  readMemoryFileAt,
} from './memory-service'
import type {
  MemoryGraphHubWarning,
  MemoryGraphLinkSuggestion,
  MemoryGraphReconciliationReport,
} from '@proma/shared'
import type { SubmitDreamProposalItemInput } from './memory-dream-service'
import type { MemoryDreamProposalItem } from '@proma/shared'

export type {
  MemoryGraphHubWarning,
  MemoryGraphLinkSuggestion,
  MemoryGraphReconciliationReport,
}

/** 确定性补链提案 summary 的固定前缀，用于识别已有待审补链提案并去重。 */
export const GRAPH_LINK_PROPOSAL_SUMMARY_PREFIX = '记忆图谱补链提案'

/** 生成确定性补链提案 summary。 */
export function buildGraphLinkProposalSummary(itemCount: number): string {
  return `${GRAPH_LINK_PROPOSAL_SUMMARY_PREFIX}（${itemCount} 条跨主题缺失链接建议，待人工审阅）`
}

function graphItemSignature(item: { target: string; operations?: Array<{ op: string; entry?: string }> }): string {
  const ops = (item.operations ?? [])
    .map((op) => `${op.op}:${op.entry ?? ''}`)
    .sort()
  return `${item.target.toLowerCase()}\u0000${ops.join('\u0001')}`
}

/** 判断已有提案项与新计算的补链项集合是否完全等价（用于避免重复生成同内容 pending 提案）。 */
export function isSameGraphLinkProposalItemSet(
  existingItems: ReadonlyArray<Pick<MemoryDreamProposalItem, 'target' | 'operations' | 'status'>>,
  candidateItems: ReadonlyArray<Pick<SubmitDreamProposalItemInput, 'target' | 'operations'>>,
): boolean {
  const pendingExisting = existingItems.filter((item) => item.status === 'pending')
  if (pendingExisting.length !== candidateItems.length) return false
  const left = pendingExisting.map((item) => graphItemSignature(item)).sort()
  const right = candidateItems.map((item) => graphItemSignature(item)).sort()
  return left.every((sig, idx) => sig === right[idx])
}

export interface AnalyzeMemoryGraphOptions {
  /** 稀疏技术符号的最大跨文件文档频次（默认 4，高于此值视为泛化符号并拒斥）。 */
  maxSymbolTargetDf?: number
  /** 非索引主题文件的枢纽膨胀告警度数阈值（默认 6）。 */
  hubWarningDegree?: number
  /** 每类补链建议最多返回条数（默认 8）。 */
  maxSuggestionsPerKind?: number
}

interface ThemeDocSnapshot {
  target: string
  targetLower: string
  content: string
  outboundLinks: Set<string>
  symbolToHeading: Map<string, string>
}

/**
 * 扫描工作区全部活跃主题文件（排除 MEMORY.md），产出只读图谱对齐与补链建议报告。
 */
export function analyzeWorkspaceMemoryGraph(
  workspaceSlug: string,
  options?: AnalyzeMemoryGraphOptions,
): MemoryGraphReconciliationReport {
  const slug = workspaceSlug.trim()
  const empty: MemoryGraphReconciliationReport = {
    workspaceSlug: slug,
    scannedThemes: 0,
    missingLinkSuggestions: [],
    asymmetricLinkSuggestions: [],
    hubWarnings: [],
  }
  if (!slug) return empty

  const maxSymbolTargetDf = Math.max(2, options?.maxSymbolTargetDf ?? 4)
  const hubWarningDegree = Math.max(3, options?.hubWarningDegree ?? 6)
  const maxSuggestionsPerKind = Math.max(1, options?.maxSuggestionsPerKind ?? 8)

  const projectDir = peekWorkspaceMemoryDirectory(slug)
  const themeNames = listProjectThemeNames(projectDir)
  if (themeNames.length === 0) return empty

  const themeByLower = new Map<string, ThemeDocSnapshot>()
  const canonicalTargetByLower = new Map<string, string>()

  for (const name of themeNames) {
    if (name.toLowerCase() === PROJECT_INDEX_TARGET.toLowerCase()) continue
    const snapshot = readMemoryFileAt(join(projectDir, name))
    if (!snapshot.content.trim()) continue

    const lower = name.toLowerCase()
    canonicalTargetByLower.set(lower, name)

    const outboundLinks = new Set<string>()
    for (const linked of extractWikiLinks(snapshot.content)) {
      const linkedLower = linked.toLowerCase()
      if (linkedLower !== lower && linkedLower !== PROJECT_INDEX_TARGET.toLowerCase()) {
        outboundLinks.add(linkedLower)
      }
    }

    const symbolToHeading = new Map<string, string>()
    for (const chunk of splitMarkdownSections(snapshot.content)) {
      const symbols = extractTechnicalSymbols(`${chunk.heading}\n${chunk.content}`)
      for (const sym of symbols) {
        if (!symbolToHeading.has(sym)) {
          symbolToHeading.set(sym, chunk.heading)
        }
      }
    }

    themeByLower.set(lower, {
      target: name,
      targetLower: lower,
      content: snapshot.content,
      outboundLinks,
      symbolToHeading,
    })
  }

  const docs = [...themeByLower.values()]
  if (docs.length === 0) return empty

  // 1. 计算主题级无向结构度数（仅计有效活跃主题间的显式链接）并检出枢纽膨胀
  const structuralNeighbors = new Map<string, Set<string>>()
  const ensureNeighbors = (key: string): Set<string> => {
    let set = structuralNeighbors.get(key)
    if (!set) {
      set = new Set<string>()
      structuralNeighbors.set(key, set)
    }
    return set
  }

  for (const doc of docs) {
    for (const dstLower of doc.outboundLinks) {
      if (!themeByLower.has(dstLower)) continue
      ensureNeighbors(doc.targetLower).add(dstLower)
      ensureNeighbors(dstLower).add(doc.targetLower)
    }
  }

  const hubTargetsLower = new Set<string>()
  const hubWarnings: MemoryGraphHubWarning[] = []
  for (const doc of docs) {
    const neighbors = structuralNeighbors.get(doc.targetLower)
    const degree = neighbors?.size ?? 0
    if (degree >= hubWarningDegree) {
      hubTargetsLower.add(doc.targetLower)
      hubWarnings.push({
        target: doc.target,
        degree,
        linkedTargets: [...(neighbors ?? [])]
          .map((lower) => canonicalTargetByLower.get(lower) ?? lower)
          .sort(),
      })
    }
  }
  hubWarnings.sort((a, b) => b.degree - a.degree || a.target.localeCompare(b.target))

  // 2. 统计稀疏技术符号的跨主题文档频次（2 <= df <= maxSymbolTargetDf）
  const symbolToDocs = new Map<string, ThemeDocSnapshot[]>()
  for (const doc of docs) {
    if (hubTargetsLower.has(doc.targetLower)) continue
    for (const sym of doc.symbolToHeading.keys()) {
      const list = symbolToDocs.get(sym) ?? []
      list.push(doc)
      symbolToDocs.set(sym, list)
    }
  }

  // 3. 发现 missing-cross-link：共享稀有技术符号但彼此尚无任何显式链接的主题对
  const pairSharedSymbols = new Map<string, { a: ThemeDocSnapshot; b: ThemeDocSnapshot; symbols: string[] }>()
  for (const [sym, matchedDocs] of symbolToDocs.entries()) {
    if (matchedDocs.length < 2 || matchedDocs.length > maxSymbolTargetDf) continue
    for (let i = 0; i < matchedDocs.length; i += 1) {
      for (let j = i + 1; j < matchedDocs.length; j += 1) {
        const left = matchedDocs[i]!
        const right = matchedDocs[j]!
        // 若任意方向已有显式链接，则不算缺失链接
        if (left.outboundLinks.has(right.targetLower) || right.outboundLinks.has(left.targetLower)) continue
        const [a, b] = left.targetLower < right.targetLower ? [left, right] : [right, left]
        const pairKey = `${a.targetLower}\u0000${b.targetLower}`
        const existing = pairSharedSymbols.get(pairKey)
        if (existing) {
          existing.symbols.push(sym)
        } else {
          pairSharedSymbols.set(pairKey, { a, b, symbols: [sym] })
        }
      }
    }
  }

  const missingLinkSuggestions: MemoryGraphLinkSuggestion[] = [...pairSharedSymbols.values()]
    .map(({ a, b, symbols }) => {
      const sortedSymbols = [...new Set(symbols)].sort()
      const topSymbols = sortedSymbols.slice(0, 3)
      const heading = a.symbolToHeading.get(topSymbols[0]!) || undefined
      return {
        kind: 'missing-cross-link' as const,
        sourceTarget: a.target,
        targetFile: b.target,
        sharedSymbols: sortedSymbols,
        ...(heading ? { sourceHeading: heading } : {}),
        suggestedEntry: `- 关联主题：详见 [[${b.target}]]（共享技术锚点：${topSymbols.join(', ')}）`,
        score: sortedSymbols.length,
      }
    })
    .sort((x, y) => y.score - x.score || x.sourceTarget.localeCompare(y.sourceTarget) || x.targetFile.localeCompare(y.targetFile))
    .slice(0, maxSuggestionsPerKind)

  // 4. 发现 asymmetric-wikilink：非枢纽主题 A -> B 存在显式链接，但非枢纽主题 B 未回链 A
  const asymmetricLinkSuggestions: MemoryGraphLinkSuggestion[] = []
  for (const src of docs) {
    if (hubTargetsLower.has(src.targetLower)) continue
    for (const dstLower of src.outboundLinks) {
      const dst = themeByLower.get(dstLower)
      if (!dst || hubTargetsLower.has(dst.targetLower)) continue
      if (dst.outboundLinks.has(src.targetLower)) continue
      const shared: string[] = []
      for (const sym of src.symbolToHeading.keys()) {
        if (dst.symbolToHeading.has(sym)) shared.push(sym)
      }
      const sortedShared = shared.sort()
      asymmetricLinkSuggestions.push({
        kind: 'asymmetric-wikilink',
        sourceTarget: dst.target,
        targetFile: src.target,
        sharedSymbols: sortedShared,
        suggestedEntry: `- 关联主题：回链至 [[${src.target}]]`,
        score: 1 + sortedShared.length * 0.5,
      })
    }
  }
  asymmetricLinkSuggestions.sort(
    (x, y) => y.score - x.score || x.sourceTarget.localeCompare(y.sourceTarget) || x.targetFile.localeCompare(y.targetFile),
  )

  return {
    workspaceSlug: slug,
    scannedThemes: docs.length,
    missingLinkSuggestions,
    asymmetricLinkSuggestions: asymmetricLinkSuggestions.slice(0, maxSuggestionsPerKind),
    hubWarnings,
  }
}

/**
 * 将图谱对齐只读报告格式化为注入 Dreaming 提示词的精炼 Markdown 片段。
 */
export function formatGraphReconciliationForDreamPrompt(
  report: MemoryGraphReconciliationReport | undefined,
): string {
  if (!report) return ''
  const hasMissing = report.missingLinkSuggestions.length > 0
  const hasAsymmetric = report.asymmetricLinkSuggestions.length > 0
  const hasHubs = report.hubWarnings.length > 0
  if (!hasMissing && !hasAsymmetric && !hasHubs) return ''

  const lines: string[] = [
    '',
    '## 离线图谱对齐与补链候选（只读启发式分析）',
    '以下候选基于稀疏技术符号共现与显式双向链接拓扑自动发现。请先用 `MemoryInspect` 核对两端原文确实存在因果/依赖关联，再通过 `SubmitDreamProposal` 提交补链提案（避免机械堆砌无意义链接）：',
  ]

  if (hasMissing) {
    lines.push('### 缺失跨主题链接候选（共享稀有技术符号但无显式 [[wikilink]]）')
    for (const item of report.missingLinkSuggestions) {
      lines.push(
        `- \`${item.sourceTarget}\` -> \`[[${item.targetFile}]]\`（共享锚点：${item.sharedSymbols.slice(0, 4).join(', ')}）| 建议条目：\`${item.suggestedEntry}\``,
      )
    }
  }

  if (hasAsymmetric) {
    lines.push('### 单向链接补全候选（存在 A -> B 但缺少回链 B -> A）')
    for (const item of report.asymmetricLinkSuggestions) {
      lines.push(
        `- 可在 \`${item.sourceTarget}\` 评估补充回链 \`[[${item.targetFile}]]\`${item.sharedSymbols.length > 0 ? `（共享锚点：${item.sharedSymbols.slice(0, 3).join(', ')}）` : ''}`,
      )
    }
  }

  if (hasHubs) {
    lines.push('### 高连接度枢纽膨胀提醒（切勿继续向枢纽文件堆砌链接）')
    for (const hub of report.hubWarnings) {
      lines.push(
        `- \`${hub.target}\` 当前显式关联度数=${hub.degree}（关联：${hub.linkedTargets.slice(0, 6).join(', ')}${hub.linkedTargets.length > 6 ? ' 等' : ''}），请保持克制或拆分高噪声总览段落。`,
      )
    }
  }

  return lines.join('\n')
}

/**
 * 将 `missingLinkSuggestions` 转为带最新 `baseRevision` 的待审 Dreaming 提案项（`confidence: 'medium'`，
 * 确保即使在 `idle_auto_safe` 下也不会绕过人工确认）。
 */
export function buildDeterministicGraphLinkProposalItems(
  workspaceSlug: string,
  options?: AnalyzeMemoryGraphOptions,
  precomputedReport?: MemoryGraphReconciliationReport,
): SubmitDreamProposalItemInput[] {
  const report = precomputedReport ?? analyzeWorkspaceMemoryGraph(workspaceSlug, options)
  if (report.missingLinkSuggestions.length === 0) return []

  const items: SubmitDreamProposalItemInput[] = []
  for (const suggestion of report.missingLinkSuggestions) {
    const doc = readMemoryDocument(suggestion.sourceTarget, workspaceSlug)
    items.push({
      kind: 'add',
      target: suggestion.sourceTarget,
      baseRevision: doc.revision,
      rationale: `图谱对齐补链：与 ${suggestion.targetFile} 共享稀有技术符号（${suggestion.sharedSymbols.slice(0, 4).join(', ')}），补充显式 [[${suggestion.targetFile}]] 以便跨主题二跳检索。`,
      confidence: 'medium',
      operations: [
        {
          op: 'add',
          entry: suggestion.suggestedEntry,
        },
      ],
    })
  }
  return items
}
