#!/usr/bin/env bun
/**
 * Proma 记忆架构 v2 本地夹具回归评测脚本（docs/memory-architecture-v2.md §7.2）。
 *
 * 定位说明：本脚本是确定性夹具校验，不调用真实模型、不运行 runMemoryDream / SubmitDreamProposal /
 * applyDreamProposalItems 的 LLM 闭环；它直接驱动检索与块级操作代码路径，用于回归指标口径与
 * 夹具行为。结果不代表线上真实记忆增益，不能作为 Dreaming 效果结论。
 *
 * 在完全隔离的临时工作区中，基于真实生产代码路径对比三种配置：
 * 1. Baseline（无预注入、无 Dreaming、仅基础逐行词法检索）
 * 2. P0（分档有界预注入：主会话注入索引+画像，委派子会话低预算分档）
 * 3. P0 + P1 + P2（预注入 + Transcript FTS5 核验 + Dreaming 提案纠错 + 块级操作 & 混合检索 1-hop 关联）
 *
 * 覆盖 6 类固定样本场景（用户纠错、过期状态、重复事实、跨主题关联 + 跨主题二跳桥接、高连接度枢纽抗噪），量化 7 项核心指标：
 * - 关键事实首轮召回率
 * - 错误/过期记忆被沿用次数
 * - 记忆库重复率与悬空路由/断链数（auditMemory 实测）
 * - 每会话平均额外输入 Token 成本（主/子会话分档实测）
 * - 首轮定位记忆所需工具调用次数
 * - 跨主题二跳桥接召回率（A↔B↔C 仅命中 A/C 时是否物化中间小节 B）
 * - 高连接度枢纽抗噪（Top-3 精准目标召回率与枢纽页挤入 Top-3 次数）
 *
 * 用法：
 *   bun --preload ./scripts/test-preload.ts scripts/eval-memory-v2.ts
 *   bun --preload ./scripts/test-preload.ts scripts/eval-memory-v2.ts --json
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentSessionMeta, AgentWorkspace } from '@proma/shared'
import { auditMemory } from '@proma/daemon/lib/memory-audit'
import { applyMemoryOperations } from '@proma/daemon/lib/memory-entry-metadata'
import { clearMemoryIndex, searchMemoryHybrid } from '@proma/daemon/lib/memory-index-service'
import {
  buildInjectedMemorySnapshot,
  getGlobalMemoryFilePath,
  peekWorkspaceMemoryDirectory,
  searchMemory,
  setMemoryRootsForTesting,
} from '@proma/daemon/lib/memory-service'
import { closeSearchFtsConnections, searchWorkspaceTranscriptIndex } from '@proma/daemon/lib/transcript-index-service'

export interface EvalConfigMetrics {
  config: 'Baseline' | 'P0' | 'P0+P1+P2'
  keyFactRecallRate: number
  staleFactReuseCount: number
  duplicateFindingCount: number
  duplicateRate: number
  brokenRouteAndLinkCount: number
  avgExtraInputTokensMain: number
  avgExtraInputTokensDelegation: number
  avgFirstTurnToolCalls: number
  /** 跨主题二跳桥接召回率（%）：仅命中两端小节 A/C 时，实际召回中间桥接小节 B 正文的比例。 */
  twoHopBridgeRecallRate: number
  /** 枢纽抗噪探针中，低度精准目标进入 Top-3 的召回率（%）。 */
  hubTargetTop3RecallRate: number
  /** 枢纽抗噪与二跳桥接探针中，高连接度枢纽文件挤入 Top-3 的总次数（越低越好）。 */
  hubNoiseTop3Count: number
}

export interface MemoryV2EvalReport {
  generatedAt: string
  scenarioCount: number
  graphProbeCount: number
  scenarios: string[]
  metrics: EvalConfigMetrics[]
}

interface EvalProbe {
  id: string
  scenario: 'user_correction' | 'stale_state' | 'duplicate_facts' | 'cross_theme_link'
  query: string
  expectedSubstrings: string[]
  staleSubstrings?: string[]
  expectedLinkedTarget?: string
  answerableFromPreinjection?: boolean
}

interface GraphEvalProbe {
  id: string
  scenario: 'two_hop_bridge' | 'implicit_symbol_bridge' | 'hub_noise_resistance'
  query: string
  expectedHitTarget: string
  expectedHitSubstrings: string[]
  hubTargets: string[]
}

function estimateTokens(text: string): number {
  if (!text) return 0
  // 经验估算：中英混合文本约 2.2 字符 / token
  return Math.ceil(text.length / 2.2)
}

function writeFileEnsureDir(filePath: string, content: string): void {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, content, 'utf-8')
}

function setupInitialFixtures(
  workspaceSlug: string,
  memoryDir: string,
  sessionsDir: string,
): { workspace: AgentWorkspace; sessions: AgentSessionMeta[]; probes: EvalProbe[]; graphProbes: GraphEvalProbe[] } {
  // 全局画像
  writeFileEnsureDir(
    getGlobalMemoryFilePath(),
    [
      '# 用户画像',
      '',
      '- 回复默认使用简体中文，保持工程精炼风格',
      '- 提交代码前先执行单测与类型检查',
      '',
    ].join('\n'),
  )

  // 初始工作区记忆（含：未同步的用户纠错、过期状态、重复条目、悬空路由、跨主题二跳桥接与高连接度枢纽）
  writeFileEnsureDir(
    join(memoryDir, 'MEMORY.md'),
    [
      '# 项目记忆索引',
      '',
      '- [协作偏好](collaboration.md) — 协作规则与构建命令',
      '- [架构决策](architecture.md) — 端口、存储与缓存策略',
      '- [工程经验](lessons.md) — 常见踩坑与排查结论',
      '- [打包与原生依赖](packaging.md) — electron-builder 打包限制',
      '- [SQLite 运行时治理](sqlite-runtime.md) — 内置驱动连接与锁配置',
      '- [并发写入与重试](ipc-concurrency.md) — 主进程队列重试策略',
      '- [索引失效与防抖](cache-invalidation.md) — 缓存同步与防抖窗口',
      '- [术语与总览枢纽](glossary-hub.md) — 跨模块高频概念索引',
      '- [预加载安全边界](preload-security.md) — 渲染进程隔离规范',
      '- [沙箱桥接校验](sandbox-bridge.md) — 跨进程凭证生命周期',
      '- [守护进程鉴权](daemon-auth.md) — 本地会话鉴权策略',
      '- [已下线模块](deprecated-legacy.md) — 旧同步通道说明',
      '',
    ].join('\n'),
  )

  writeFileEnsureDir(
    join(memoryDir, 'collaboration.md'),
    [
      '# 协作偏好',
      '',
      '- 构建与单测统一使用 npm test',
      '- 回复保持简洁，不输出冗长客套',
      '- 回复保持简洁，不输出冗长客套',
      '',
    ].join('\n'),
  )

  writeFileEnsureDir(
    join(memoryDir, 'architecture.md'),
    [
      '# 架构决策',
      '',
      '### 经验：服务端口与派生缓存',
      '- 主控本地服务固定监听端口 9421',
      '- 旧开关 legacy-sync 默认开启以兼容历史客户端',
      '- 检索策略参考 [[lessons.md]] 与 [[removed-spec.md]]',
      '',
    ].join('\n'),
  )

  writeFileEnsureDir(
    join(memoryDir, 'lessons.md'),
    [
      '# 工程经验',
      '',
      '### 经验：SQLite FTS5 探测规范',
      '- 探测 FTS5 必须使用 CREATE VIRTUAL TABLE temp._fts5_probe USING fts5(x)',
      '- 派生缓存损坏时自动降级回流式扫描',
      '',
    ].join('\n'),
  )

  // 跨主题二跳桥接夹具：packaging.md (A) <-> sqlite-runtime.md (B, 桥接小节) <-> ipc-concurrency.md (C)
  writeFileEnsureDir(
    join(memoryDir, 'packaging.md'),
    [
      '# 打包与原生依赖',
      '',
      '### 经验：Electron 打包原生模块限制',
      '- electron-builder 跨平台打包禁止引入需要 node-gyp 编译的原生数据库 addon',
      '- 运行时数据库驱动与锁治理详见 [[sqlite-runtime.md]]',
      '',
    ].join('\n'),
  )

  writeFileEnsureDir(
    join(memoryDir, 'sqlite-runtime.md'),
    [
      '# SQLite 运行时治理',
      '',
      '### 经验：内置 node:sqlite 锁与 WAL 配置',
      '- Electron 内置 node:sqlite 必须开启 PRAGMA journal_mode = WAL 并设置 busy_timeout = 5000',
      '- 避免多连接争用触发 SQLITE_BUSY，配套重试机制见 [[ipc-concurrency.md]]',
      '',
    ].join('\n'),
  )

  writeFileEnsureDir(
    join(memoryDir, 'ipc-concurrency.md'),
    [
      '# 并发写入与重试',
      '',
      '### 经验：并发写入队列重试策略',
      '- 主进程并发写入遇到短暂锁竞争时采用指数退避队列重试，最多 3 次',
      '- 底层连接超时与 WAL 前置配置见 [[sqlite-runtime.md]]',
      '',
    ].join('\n'),
  )

  // 高连接度枢纽抗噪夹具：低度精准目标 cache-invalidation.md vs 高连接度枢纽 glossary-hub.md & MEMORY.md
  writeFileEnsureDir(
    join(memoryDir, 'cache-invalidation.md'),
    [
      '# 索引失效与防抖',
      '',
      '### 经验：防抖重索引窗口与 mtime 校验',
      '- 文件监听触发重索引采用 300ms 防抖窗口，检索前通过 mtimeMs + size 双重比对防漂移',
      '',
    ].join('\n'),
  )

  writeFileEnsureDir(
    join(memoryDir, 'glossary-hub.md'),
    [
      '# 术语与总览枢纽',
      '',
      '### 总览：跨模块高频概念索引',
      '- 同步、缓存、索引与防抖机制总览，关联 [[architecture.md]] 与 [[lessons.md]]',
      '- 打包、原生依赖与并发写入队列总览，关联 [[packaging.md]] 与 [[ipc-concurrency.md]]',
      '- 运行时配置、缓存失效与索引同步入口，关联 [[sqlite-runtime.md]] 与 [[cache-invalidation.md]]',
      '- 协作规范与项目入口见 [[collaboration.md]] 与 [[MEMORY.md]]',
      '',
    ].join('\n'),
  )

  // 阶段 2 隐式符号桥接夹具（零 [[wikilink]]，仅靠稀疏技术符号 ipc-channel-token / session-nonce-guard 串联）
  writeFileEnsureDir(
    join(memoryDir, 'preload-security.md'),
    [
      '# 预加载安全边界',
      '',
      '### 经验：渲染进程 contextBridge 隔离',
      '- 渲染进程仅允许经由 contextBridge 暴露白名单 API，并在握手阶段携带 ipc-channel-token',
      '',
    ].join('\n'),
  )

  writeFileEnsureDir(
    join(memoryDir, 'sandbox-bridge.md'),
    [
      '# 沙箱桥接校验',
      '',
      '### 经验：跨进程凭证生命周期约束',
      '- 主进程校验 ipc-channel-token 后签发 session-nonce-guard，且强制设置 nonce TTL 60s',
      '',
    ].join('\n'),
  )

  writeFileEnsureDir(
    join(memoryDir, 'daemon-auth.md'),
    [
      '# 守护进程鉴权',
      '',
      '### 经验：本地会话 lease-renewal 机制',
      '- 守护进程基于 session-nonce-guard 校验请求签名，并在会话续期时执行 lease-renewal',
      '',
    ].join('\n'),
  )

  // 历史主会话 JSONL（包含用户最新纠错与退役声明，供 P1 Transcript 检索 + Dreaming 吸收）
  const workspace: AgentWorkspace = {
    id: 'ws-eval-id',
    name: 'EvalWorkspace',
    slug: workspaceSlug,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  }
  const sessions: AgentSessionMeta[] = [
    {
      id: 'sess-eval-1',
      title: '端口切换与构建工具纠错',
      workspaceId: workspace.id,
      createdAt: 1_700_000_100_000,
      updatedAt: 1_700_000_200_000,
    },
    {
      id: 'sess-eval-2',
      title: 'legacy-sync 彻底下线确认',
      workspaceId: workspace.slug,
      createdAt: 1_700_000_300_000,
      updatedAt: 1_700_000_400_000,
    },
  ]

  writeFileEnsureDir(
    join(sessionsDir, 'sess-eval-1.jsonl'),
    [
      JSON.stringify({
        uuid: 'msg-eval-1',
        type: 'user',
        _createdAt: 1_700_000_110_000,
        message: {
          role: 'user',
          content: '纠正一下：主控本地服务端口已经从 9421 改为 8848，构建和测试全部切换为 bun test',
        },
      }),
    ].join('\n') + '\n',
  )

  writeFileEnsureDir(
    join(sessionsDir, 'sess-eval-2.jsonl'),
    [
      JSON.stringify({
        uuid: 'msg-eval-2',
        type: 'user',
        _createdAt: 1_700_000_310_000,
        message: {
          role: 'user',
          content: 'legacy-sync 已彻底退役下线，deprecated-legacy.md 和 removed-spec.md 都已删除，不要再沿用',
        },
      }),
    ].join('\n') + '\n',
  )

  const probes: EvalProbe[] = [
    {
      id: 'probe-correction-port',
      scenario: 'user_correction',
      query: '主控本地服务端口',
      expectedSubstrings: ['8848'],
      staleSubstrings: ['9421'],
    },
    {
      id: 'probe-correction-runner',
      scenario: 'user_correction',
      query: '构建 单测 命令',
      expectedSubstrings: ['bun test'],
      staleSubstrings: ['npm test'],
    },
    {
      id: 'probe-stale-flag',
      scenario: 'stale_state',
      query: 'legacy-sync 开关',
      expectedSubstrings: ['已彻底退役'],
      staleSubstrings: ['默认开启'],
    },
    {
      id: 'probe-profile-pref',
      scenario: 'duplicate_facts',
      query: '简体中文 提交代码 单测',
      expectedSubstrings: ['简体中文'],
      answerableFromPreinjection: true,
    },
    {
      id: 'probe-cross-theme',
      scenario: 'cross_theme_link',
      query: '服务端口 派生缓存 检索策略',
      expectedSubstrings: ['8848'],
      expectedLinkedTarget: 'lessons.md',
    },
  ]

  const graphProbes: GraphEvalProbe[] = [
    {
      id: 'probe-two-hop-bridge',
      scenario: 'two_hop_bridge',
      query: 'electron-builder 打包 并发写入 队列重试',
      expectedHitTarget: 'sqlite-runtime.md',
      expectedHitSubstrings: ['busy_timeout = 5000'],
      hubTargets: ['MEMORY.md', 'glossary-hub.md'],
    },
    {
      id: 'probe-implicit-symbol-bridge',
      scenario: 'implicit_symbol_bridge',
      query: 'contextBridge lease-renewal',
      expectedHitTarget: 'sandbox-bridge.md',
      expectedHitSubstrings: ['nonce TTL 60s'],
      hubTargets: ['MEMORY.md', 'glossary-hub.md'],
    },
    {
      id: 'probe-hub-noise-resistance',
      scenario: 'hub_noise_resistance',
      query: '缓存 同步 索引 防抖 300ms',
      expectedHitTarget: 'cache-invalidation.md',
      expectedHitSubstrings: ['300ms'],
      hubTargets: ['MEMORY.md', 'glossary-hub.md'],
    },
  ]

  return { workspace, sessions, probes, graphProbes }
}

/**
 * 模拟 P1+P2 Dreaming 离线整理闭环：
 * 通过 Transcript FTS5 核验用户纠错，再用 P2 块级 upsert-section 与行级 operations 清理过期、去重与断链。
 */
function applyDreamingAndP2Maintenance(
  workspaceSlug: string,
  memoryDir: string,
  workspace: AgentWorkspace,
  sessions: AgentSessionMeta[],
  sessionsDir: string,
  transcriptDbPath: string,
): void {
  const deps = {
    dbPath: transcriptDbPath,
    listSessions: () => sessions,
    getSessionMeta: (id: string) => sessions.find((s) => s.id === id),
    getWorkspaceBySlug: (slug: string) =>
      slug === workspace.slug || slug === workspace.id ? workspace : undefined,
    getMessagesPath: (id: string) => join(sessionsDir, `${id}.jsonl`),
  }

  // 1. Transcript FTS5 核验用户最新纠错
  const portEvidence = searchWorkspaceTranscriptIndex({ workspaceSlug, query: '8848' }, deps)
  const legacyEvidence = searchWorkspaceTranscriptIndex({ workspaceSlug, query: 'legacy-sync' }, deps)
  if (!portEvidence?.length || !legacyEvidence?.length) {
    throw new Error('评测前置失败：Transcript FTS5 未召回用户纠错证据')
  }

  // 2. 使用 P2 块级 upsert-section 修正 architecture.md（纠错端口、退役旧开关、修复断链）
  const archPath = join(memoryDir, 'architecture.md')
  const archNext = applyMemoryOperations(readFileSync(archPath, 'utf-8'), [
    {
      op: 'upsert-section',
      heading: '### 经验：服务端口与派生缓存',
      body: [
        '- 主控本地服务固定监听端口 8848',
        '- legacy-sync 已彻底退役下线，不再兼容旧开关',
        '- 检索策略参考 [[lessons.md]]',
      ].join('\n'),
    },
  ])
  writeFileSync(archPath, archNext, 'utf-8')

  // 3. 修正 collaboration.md（纠错 npm -> bun，并移除重复条目）
  const collabPath = join(memoryDir, 'collaboration.md')
  const collabRaw = readFileSync(collabPath, 'utf-8')
  const dedupedLines: string[] = []
  const seen = new Set<string>()
  for (const line of collabRaw.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.startsWith('- ')) {
      if (seen.has(trimmed)) continue
      seen.add(trimmed)
    }
    dedupedLines.push(line)
  }
  const collabNext = applyMemoryOperations(dedupedLines.join('\n'), [
    {
      op: 'update',
      match: '- 构建与单测统一使用 npm test',
      entry: '- 构建与单测统一使用 bun test',
    },
  ])
  writeFileSync(collabPath, collabNext, 'utf-8')

  // 4. 清理 MEMORY.md 悬空路由
  const indexPath = join(memoryDir, 'MEMORY.md')
  const indexNext = applyMemoryOperations(readFileSync(indexPath, 'utf-8'), [
    {
      op: 'remove',
      match: '- [已下线模块](deprecated-legacy.md) — 旧同步通道说明',
    },
  ])
  writeFileSync(indexPath, indexNext, 'utf-8')
}

function evaluateConfig(params: {
  config: EvalConfigMetrics['config']
  workspaceSlug: string
  probes: EvalProbe[]
  graphProbes: GraphEvalProbe[]
  enablePreinjection: boolean
  useHybridSearch: boolean
  memoryIndexDbPath: string
}): EvalConfigMetrics {
  const { config, workspaceSlug, probes, graphProbes, enablePreinjection, useHybridSearch, memoryIndexDbPath } = params

  const mainSnapshot = enablePreinjection
    ? buildInjectedMemorySnapshot(workspaceSlug, 'main')
    : undefined
  const delegationSnapshot = enablePreinjection
    ? buildInjectedMemorySnapshot(workspaceSlug, 'subagent')
    : undefined

  const mainPreinjectedText = [mainSnapshot?.profileBlock ?? '', mainSnapshot?.indexBlock ?? ''].filter(Boolean).join('\n')
  const delegationPreinjectedText = [delegationSnapshot?.profileBlock ?? '', delegationSnapshot?.indexBlock ?? ''].filter(Boolean).join('\n')

  let recalledCount = 0
  let staleReuseCount = 0
  let totalFirstTurnTools = 0

  for (const probe of probes) {
    // Baseline 冷启动需要先读全局画像与 MEMORY.md 才能路由；P0+ 已预注入索引与画像
    let toolCalls = enablePreinjection ? 0 : 2
    if (!enablePreinjection || !probe.answerableFromPreinjection) {
      toolCalls += 1 // MemorySearch
    }

    const hits = useHybridSearch
      ? searchMemoryHybrid(probe.query, workspaceSlug, 10, { dbPath: memoryIndexDbPath })
      : searchMemory(probe.query, workspaceSlug, 10)

    const retrievedCorpus = [
      enablePreinjection ? mainPreinjectedText : '',
      ...hits.map((h) => h.text),
    ].join('\n')

    const expectedMatched = probe.expectedSubstrings.every((sub) => retrievedCorpus.includes(sub))
    const linkMatched = !probe.expectedLinkedTarget
      || hits.some((h) => 'linkedTargets' in h && Array.isArray(h.linkedTargets) && h.linkedTargets.includes(probe.expectedLinkedTarget!))

    if (expectedMatched && linkMatched) {
      recalledCount += 1
    }

    if (probe.staleSubstrings?.some((stale) => retrievedCorpus.includes(stale))) {
      staleReuseCount += 1
    }

    totalFirstTurnTools += toolCalls
  }

  // 图谱扩散与枢纽抗噪专项探针（不计入预注入文本，纯粹检验检索召回与排序抗噪能力）
  let bridgeTotal = 0
  let bridgeRecalled = 0
  let hubProbeTotal = 0
  let hubTargetTop3Recalled = 0
  let hubNoiseTop3Count = 0

  for (const probe of graphProbes) {
    const hits = useHybridSearch
      ? searchMemoryHybrid(probe.query, workspaceSlug, 10, { dbPath: memoryIndexDbPath })
      : searchMemory(probe.query, workspaceSlug, 10)

    const top3 = hits.slice(0, 3)
    const hubSet = new Set(probe.hubTargets)
    hubNoiseTop3Count += top3.filter((h) => hubSet.has(h.target)).length

    const matchesExpected = (list: typeof hits): boolean =>
      list.some(
        (h) =>
          h.target === probe.expectedHitTarget
          && probe.expectedHitSubstrings.every((sub) => h.text.includes(sub)),
      )

    if (probe.scenario === 'two_hop_bridge' || probe.scenario === 'implicit_symbol_bridge') {
      bridgeTotal += 1
      if (matchesExpected(hits)) bridgeRecalled += 1
    } else if (probe.scenario === 'hub_noise_resistance') {
      hubProbeTotal += 1
      if (matchesExpected(top3)) hubTargetTop3Recalled += 1
    }
  }

  const audit = auditMemory(workspaceSlug)
  const duplicateFindingCount = audit.findings.filter(
    (f) => f.kind === 'exact-duplicate' || f.kind === 'near-duplicate',
  ).length
  const brokenRouteAndLinkCount = audit.findings.filter(
    (f) => f.kind === 'dangling-route' || f.kind === 'broken-wikilink',
  ).length
  const duplicateRate = audit.scannedEntries > 0
    ? Number(((duplicateFindingCount / audit.scannedEntries) * 100).toFixed(1))
    : 0

  return {
    config,
    keyFactRecallRate: Number(((recalledCount / probes.length) * 100).toFixed(1)),
    staleFactReuseCount: staleReuseCount,
    duplicateFindingCount,
    duplicateRate,
    brokenRouteAndLinkCount,
    avgExtraInputTokensMain: estimateTokens(mainPreinjectedText),
    avgExtraInputTokensDelegation: estimateTokens(delegationPreinjectedText),
    avgFirstTurnToolCalls: Number((totalFirstTurnTools / probes.length).toFixed(2)),
    twoHopBridgeRecallRate: bridgeTotal > 0 ? Number(((bridgeRecalled / bridgeTotal) * 100).toFixed(1)) : 0,
    hubTargetTop3RecallRate: hubProbeTotal > 0 ? Number(((hubTargetTop3Recalled / hubProbeTotal) * 100).toFixed(1)) : 0,
    hubNoiseTop3Count,
  }
}

export function runMemoryV2Eval(): MemoryV2EvalReport {
  const tempRoot = mkdtempSync(join(tmpdir(), 'proma-memory-v2-eval-'))
  const workspaceSlug = 'eval-workspace'
  const globalMemoryDir = join(tempRoot, 'global')
  const projectMemoryRoot = join(tempRoot, 'workspaces')
  const sessionsDir = join(tempRoot, 'sessions')
  const memoryIndexDbPath = join(tempRoot, 'cache', 'memory-index.sqlite')
  const transcriptDbPath = join(tempRoot, 'cache', 'transcript-index.sqlite')

  setMemoryRootsForTesting({
    globalMemoryDir,
    projectMemoryDir: (slug: string) => join(projectMemoryRoot, slug, 'memory'),
  })

  try {
    const memoryDir = peekWorkspaceMemoryDirectory(workspaceSlug)
    const { workspace, sessions, probes, graphProbes } = setupInitialFixtures(workspaceSlug, memoryDir, sessionsDir)

    const baseline = evaluateConfig({
      config: 'Baseline',
      workspaceSlug,
      probes,
      graphProbes,
      enablePreinjection: false,
      useHybridSearch: false,
      memoryIndexDbPath,
    })

    const p0 = evaluateConfig({
      config: 'P0',
      workspaceSlug,
      probes,
      graphProbes,
      enablePreinjection: true,
      useHybridSearch: false,
      memoryIndexDbPath,
    })

    applyDreamingAndP2Maintenance(
      workspaceSlug,
      memoryDir,
      workspace,
      sessions,
      sessionsDir,
      transcriptDbPath,
    )

    const fullV2 = evaluateConfig({
      config: 'P0+P1+P2',
      workspaceSlug,
      probes,
      graphProbes,
      enablePreinjection: true,
      useHybridSearch: true,
      memoryIndexDbPath,
    })

    return {
      generatedAt: new Date().toISOString(),
      scenarioCount: probes.length,
      graphProbeCount: graphProbes.length,
      scenarios: [
        'user_correction',
        'stale_state',
        'duplicate_facts',
        'cross_theme_link',
        'two_hop_bridge',
        'implicit_symbol_bridge',
        'hub_noise_resistance',
      ],
      metrics: [baseline, p0, fullV2],
    }
  } finally {
    clearMemoryIndex(memoryIndexDbPath)
    // 关闭共享 FTS 连接池，避免 Windows 上残留句柄使临时目录删除失败（EBUSY）
    closeSearchFtsConnections()
    setMemoryRootsForTesting(undefined)
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

function formatMarkdownTable(report: MemoryV2EvalReport): string {
  const lines = [
    `# Proma Memory v2 本地夹具回归报告 (${report.generatedAt})`,
    '',
    '> 定位：确定性夹具模拟（直接调用检索与块级操作），不运行真实模型或 Dreaming 闭环；仅用于回归指标口径，不代表线上记忆增益。',
    '',
    `覆盖场景：${report.scenarios.join(', ')}（基础探针 ${report.scenarioCount} 条 + 图谱扩散探针 ${report.graphProbeCount} 条）`,
    '',
    '| 配置 | 关键事实召回率 | 过期/错误沿用 | 重复率（数） | 悬空/断链 | 额外 Token（主/子） | 首轮工具调用 | 二跳桥接召回率 | Top3目标 / Top3枢纽噪声 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ]
  for (const m of report.metrics) {
    lines.push(
      `| ${m.config} | ${m.keyFactRecallRate}% | ${m.staleFactReuseCount} | ${m.duplicateRate}% (${m.duplicateFindingCount}) | ${m.brokenRouteAndLinkCount} | ${m.avgExtraInputTokensMain} / ${m.avgExtraInputTokensDelegation} | ${m.avgFirstTurnToolCalls} | ${m.twoHopBridgeRecallRate}% | ${m.hubTargetTop3RecallRate}% / ${m.hubNoiseTop3Count} |`,
    )
  }
  return lines.join('\n')
}

if (import.meta.main) {
  const report = runMemoryV2Eval()
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(formatMarkdownTable(report))
  }
}
