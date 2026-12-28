import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  applyDreamProposalItems,
  buildMemoryDreamPrompt,
  isSafeAutoApplyDreamItem,
  submitDreamProposal,
} from './memory-dream-service'
import {
  analyzeWorkspaceMemoryGraph,
  buildDeterministicGraphLinkProposalItems,
  buildGraphLinkProposalSummary,
  formatGraphReconciliationForDreamPrompt,
  isSameGraphLinkProposalItemSet,
} from './memory-graph-reconcile'
import * as memoryService from './memory-service'

describe('memory-graph-reconcile (Dreaming 离线图谱对齐与自动补链建议)', () => {
  let tempRoot: string
  let workspaceSlug: string
  let memoryDir: string

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'proma-graph-reconcile-'))
    workspaceSlug = 'reconcile-ws'
    const globalMemoryDir = join(tempRoot, 'global')
    const projectMemoryRoot = join(tempRoot, 'workspaces')
    memoryService.setMemoryRootsForTesting({
      globalMemoryDir,
      projectMemoryDir: (slug: string) => join(projectMemoryRoot, slug, 'memory'),
    })
    memoryDir = memoryService.peekWorkspaceMemoryDirectory(workspaceSlug)
    mkdirSync(memoryDir, { recursive: true })
  })

  afterEach(() => {
    memoryService.setMemoryRootsForTesting(undefined)
    rmSync(tempRoot, { recursive: true, force: true })
  })

  test('检出共享稀有技术符号的缺失跨主题链接、单向回链候选与非索引枢纽膨胀，并拒斥高频泛化符号', () => {
    writeFileSync(
      join(memoryDir, 'MEMORY.md'),
      '# 索引\n\n- [安全](preload-security.md)\n- [桥接](sandbox-bridge.md)\n- [鉴权](daemon-auth.md)\n',
      'utf-8',
    )
    writeFileSync(
      join(memoryDir, 'preload-security.md'),
      '# 预加载安全\n\n### 经验：握手通道\n- 使用 `ipc-channel-token` 与 common_hub_sym\n',
      'utf-8',
    )
    writeFileSync(
      join(memoryDir, 'sandbox-bridge.md'),
      '# 沙箱桥接\n\n### 经验：凭证校验\n- 校验 `ipc-channel-token` 并签发 `session-nonce-guard` 与 common_hub_sym\n',
      'utf-8',
    )
    writeFileSync(
      join(memoryDir, 'daemon-auth.md'),
      '# 守护进程鉴权\n\n### 经验：会话续期\n- 依赖 `session-nonce-guard` 与 common_hub_sym\n',
      'utf-8',
    )
    // 单向链接：alpha -> [[beta.md]]，但 beta 未回链 alpha
    writeFileSync(
      join(memoryDir, 'alpha.md'),
      '# Alpha\n\n- 依赖 [[beta.md]] 与 common_hub_sym\n',
      'utf-8',
    )
    writeFileSync(
      join(memoryDir, 'beta.md'),
      '# Beta\n\n- 核心协议配置与 common_hub_sym\n',
      'utf-8',
    )
    // 高连接度非索引枢纽（连接 6 个活跃主题）
    writeFileSync(
      join(memoryDir, 'glossary-hub.md'),
      [
        '# 总览枢纽',
        '',
        '- 关联 [[preload-security.md]] [[sandbox-bridge.md]] [[daemon-auth.md]] [[alpha.md]] [[beta.md]] [[extra.md]]',
      ].join('\n'),
      'utf-8',
    )
    writeFileSync(join(memoryDir, 'extra.md'), '# Extra\n\n- 补充记录\n', 'utf-8')

    const report = analyzeWorkspaceMemoryGraph(workspaceSlug, {
      maxSymbolTargetDf: 4,
      hubWarningDegree: 6,
    })

    // 1. 缺失跨主题链接：检出 (preload-security, sandbox-bridge) 与 (daemon-auth, sandbox-bridge)
    const missingPairs = report.missingLinkSuggestions.map((s) => `${s.sourceTarget}->${s.targetFile}`)
    expect(missingPairs).toContain('preload-security.md->sandbox-bridge.md')
    expect(missingPairs).toContain('daemon-auth.md->sandbox-bridge.md')
    // common_hub_sym 出现在 5 个主题中（> maxSymbolTargetDf=4），不应把 alpha 与 preload-security 错连
    expect(missingPairs).not.toContain('alpha.md->preload-security.md')

    // 2. 单向链接补全候选：beta.md -> alpha.md
    expect(
      report.asymmetricLinkSuggestions.some(
        (s) => s.sourceTarget === 'beta.md' && s.targetFile === 'alpha.md',
      ),
    ).toBe(true)

    // 3. 枢纽膨胀告警：命中 glossary-hub.md，且排除 MEMORY.md
    expect(report.hubWarnings.some((h) => h.target === 'glossary-hub.md' && h.degree >= 6)).toBe(true)
    expect(report.hubWarnings.some((h) => h.target === 'MEMORY.md')).toBe(false)

    // 4. Dreaming 提示词格式化注入
    const promptSection = formatGraphReconciliationForDreamPrompt(report)
    expect(promptSection).toContain('离线图谱对齐与补链候选')
    expect(promptSection).toContain('ipc-channel-token')
    expect(promptSection).toContain('glossary-hub.md')

    const fullPrompt = buildMemoryDreamPrompt(workspaceSlug, [], [], report)
    expect(fullPrompt).toContain('离线图谱对齐与补链候选')
  })

  test('端到端闭环：补链提案带 baseRevision 且 confidence=medium（不自动静默落盘），审批应用后缺失链接清零', async () => {
    writeFileSync(
      join(memoryDir, 'preload-security.md'),
      '# 预加载安全\n\n- 握手携带 `ipc-channel-token`\n',
      'utf-8',
    )
    writeFileSync(
      join(memoryDir, 'sandbox-bridge.md'),
      '# 沙箱桥接\n\n- 校验 `ipc-channel-token` 并设置 nonce TTL 60s\n',
      'utf-8',
    )

    const items = buildDeterministicGraphLinkProposalItems(workspaceSlug)
    expect(items).toHaveLength(1)
    expect(items[0]!.confidence).toBe('medium')

    const proposal = submitDreamProposal(
      workspaceSlug,
      {
        summary: '离线图谱对齐补链提案',
        items,
      },
      { projectMemoryDir: memoryDir },
    )
    // medium 置信度绝不会被 idle_auto_safe 静默应用
    expect(isSafeAutoApplyDreamItem(proposal.items[0]!)).toBe(false)

    const applyResult = await applyDreamProposalItems(
      { workspaceSlug, proposalId: proposal.id },
      { projectMemoryDir: memoryDir },
    )
    expect(applyResult.appliedItemIds).toHaveLength(1)
    expect(applyResult.staleItemIds).toHaveLength(0)

    const updatedContent = readFileSync(join(memoryDir, 'preload-security.md'), 'utf-8')
    expect(updatedContent).toContain('[[sandbox-bridge.md]]')

    // 补链落盘后再次离线分析，该缺失链接候选自动清零
    const afterReport = analyzeWorkspaceMemoryGraph(workspaceSlug)
    expect(afterReport.missingLinkSuggestions).toHaveLength(0)
  })

  test('补链提案去重：同一内容集合可被识别为重复，复用预计算报告不改变结果', () => {
    writeFileSync(join(memoryDir, 'preload-security.md'), '# 预加载安全\n\n- 握手携带 `ipc-channel-token`\n', 'utf-8')
    writeFileSync(join(memoryDir, 'sandbox-bridge.md'), '# 沙箱桥接\n\n- 校验 `ipc-channel-token`\n', 'utf-8')

    const report = analyzeWorkspaceMemoryGraph(workspaceSlug)
    const itemsFromReport = buildDeterministicGraphLinkProposalItems(workspaceSlug, undefined, report)
    const itemsDirect = buildDeterministicGraphLinkProposalItems(workspaceSlug)
    expect(itemsFromReport).toHaveLength(1)
    expect(itemsFromReport[0]!.operations).toEqual(itemsDirect[0]!.operations)

    const proposal = submitDreamProposal(workspaceSlug, {
      summary: buildGraphLinkProposalSummary(itemsFromReport.length),
      items: itemsFromReport,
    }, { projectMemoryDir: memoryDir })

    expect(isSameGraphLinkProposalItemSet(proposal.items, itemsFromReport)).toBe(true)
    expect(isSameGraphLinkProposalItemSet(proposal.items, [])).toBe(false)
  })
})
