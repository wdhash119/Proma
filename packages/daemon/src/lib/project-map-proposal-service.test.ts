import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { electronMockState, reclaimEnvMocks, resetEnvMocks } from './test-support/env-mocks'

reclaimEnvMocks()

type MemoryServiceModule = typeof import('./memory-service')
type ReviewModule = typeof import('./project-map-review')
type ProposalModule = typeof import('./project-map-proposal-service')

let setMemoryRootsForTesting: MemoryServiceModule['setMemoryRootsForTesting']
let readMemoryDocument: MemoryServiceModule['readMemoryDocument']
let updateMemory: MemoryServiceModule['updateMemory']
let inspectProjectMap: ReviewModule['inspectProjectMap']
let inspectProjectMapHealth: ReviewModule['inspectProjectMapHealth']
let hashProjectMapContent: ReviewModule['hashProjectMapContent']
let completeProjectMapReview: ReviewModule['completeProjectMapReview']
let PROJECT_MAP_MAX_CHARS: ReviewModule['PROJECT_MAP_MAX_CHARS']
let PROJECT_MAP_REVIEW_INTERVAL_MS: ReviewModule['PROJECT_MAP_REVIEW_INTERVAL_MS']
let applyProjectMapProposal: ProposalModule['applyProjectMapProposal']
let dismissProjectMapProposal: ProposalModule['dismissProjectMapProposal']
let gcProjectMapProposals: ProposalModule['gcProjectMapProposals']
let generateProjectMapProposal: ProposalModule['generateProjectMapProposal']
let getProjectMapBackupsDir: ProposalModule['getProjectMapBackupsDir']
let listProjectMapProposals: ProposalModule['listProjectMapProposals']
let MAX_PROJECT_MAP_PROPOSALS_PER_WORKSPACE: ProposalModule['MAX_PROJECT_MAP_PROPOSALS_PER_WORKSPACE']
let setProjectMapProposalRootsForTesting: ProposalModule['setProjectMapProposalRootsForTesting']
let submitProjectMapProposal: ProposalModule['submitProjectMapProposal']

const workspaceSlug = 'pmap-test-ws'
let root: string
let projectRoot: string
let workspaceRoot: string
let globalMemoryDir: string
let projectMemoryDir: string

beforeAll(async () => {
  const memoryMod = await import('./memory-service')
  const reviewMod = await import('./project-map-review')
  const proposalMod = await import('./project-map-proposal-service')

  setMemoryRootsForTesting = memoryMod.setMemoryRootsForTesting
  readMemoryDocument = memoryMod.readMemoryDocument
  updateMemory = memoryMod.updateMemory
  inspectProjectMap = reviewMod.inspectProjectMap
  inspectProjectMapHealth = reviewMod.inspectProjectMapHealth
  hashProjectMapContent = reviewMod.hashProjectMapContent
  completeProjectMapReview = reviewMod.completeProjectMapReview
  PROJECT_MAP_MAX_CHARS = reviewMod.PROJECT_MAP_MAX_CHARS
  PROJECT_MAP_REVIEW_INTERVAL_MS = reviewMod.PROJECT_MAP_REVIEW_INTERVAL_MS
  applyProjectMapProposal = proposalMod.applyProjectMapProposal
  dismissProjectMapProposal = proposalMod.dismissProjectMapProposal
  gcProjectMapProposals = proposalMod.gcProjectMapProposals
  generateProjectMapProposal = proposalMod.generateProjectMapProposal
  getProjectMapBackupsDir = proposalMod.getProjectMapBackupsDir
  listProjectMapProposals = proposalMod.listProjectMapProposals
  MAX_PROJECT_MAP_PROPOSALS_PER_WORKSPACE = proposalMod.MAX_PROJECT_MAP_PROPOSALS_PER_WORKSPACE
  setProjectMapProposalRootsForTesting = proposalMod.setProjectMapProposalRootsForTesting
  submitProjectMapProposal = proposalMod.submitProjectMapProposal
})

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'proma-pmap-'))
  projectRoot = join(root, 'project')
  workspaceRoot = join(root, 'workspace')
  globalMemoryDir = join(root, 'global-memory')
  projectMemoryDir = join(root, 'project-memory')
  mkdirSync(projectRoot, { recursive: true })
  mkdirSync(workspaceRoot, { recursive: true })
  mkdirSync(globalMemoryDir, { recursive: true })
  mkdirSync(projectMemoryDir, { recursive: true })

  electronMockState.app.appDataDir = join(root, 'electron-data')
  setMemoryRootsForTesting({
    globalMemoryDir,
    projectMemoryDir: () => projectMemoryDir,
  })
  setProjectMapProposalRootsForTesting({
    workspaceRoot,
    projectRoot,
  })
})

afterEach(() => {
  setProjectMapProposalRootsForTesting(undefined)
  setMemoryRootsForTesting(undefined)
  rmSync(root, { recursive: true, force: true })
  resetEnvMocks()
})

function validMapBody(): string {
  return '# 项目约定\n\n' + '- 使用 Bun 运行测试与类型检查，遵循四层 IPC 契约。\n'.repeat(16)
}

describe('inspectProjectMapHealth 只读诊断', () => {
  test('Given 缺失 AGENTS.md When 诊断 Then 返回 missing 且识别 CLAUDE.md 与外层旧规则', () => {
    writeFileSync(join(projectRoot, 'CLAUDE.md'), '# Legacy Claude\n', 'utf8')
    writeFileSync(join(workspaceRoot, 'AGENTS.md'), '# Outer Rules\n', 'utf8')

    const health = inspectProjectMapHealth(workspaceSlug, workspaceRoot, projectRoot)

    expect(health.exists).toBe(false)
    expect(health.status).toBe('missing')
    expect(health.hasLegacyClaudeMd).toBe(true)
    expect(health.legacyOuterAgentsPaths).toEqual([join(workspaceRoot, 'AGENTS.md')])
    expect(health.budgetChars).toBe(PROJECT_MAP_MAX_CHARS)
  })

  test('Given workspaceRoot 与 projectRoot 重合 When 诊断 Then legacyOuterAgentsPaths 为空', () => {
    writeFileSync(join(projectRoot, 'AGENTS.md'), validMapBody(), 'utf8')

    const health = inspectProjectMapHealth(workspaceSlug, projectRoot, projectRoot)

    expect(health.legacyOuterAgentsPaths).toEqual([])
    expect(health.status).toBe('healthy')
  })

  test('Given 仅含空白或遗留注释块 When 诊断 Then 返回 empty 并标记 legacyBlocks', () => {
    const content = [
      '<!-- proma:memory:start -->',
      '## 记忆维护',
      '<!-- proma:memory:end -->',
      '',
      '<!-- proma:knowledge-maintenance:start -->',
      '## 知识维护',
      '<!-- proma:knowledge-maintenance:end -->',
      '',
    ].join('\n')
    writeFileSync(join(projectRoot, 'AGENTS.md'), content, 'utf8')

    const health = inspectProjectMapHealth(workspaceSlug, workspaceRoot, projectRoot)

    expect(health.exists).toBe(true)
    expect(health.status).toBe('empty')
    expect(health.characterCount).toBe(0)
    expect(health.legacyBlocks).toEqual({ hasMemoryBlock: true, hasKnowledgeBlock: true })
  })

  test('Given 内容过短 When 诊断 Then 返回 too_short', () => {
    writeFileSync(join(projectRoot, 'AGENTS.md'), '# 短\n\n- 很少\n', 'utf8')

    const health = inspectProjectMapHealth(workspaceSlug, workspaceRoot, projectRoot)

    expect(health.status).toBe('too_short')
  })

  test('Given 内容超出 4000 非空白字符 When 诊断 Then 返回 over_budget', () => {
    writeFileSync(join(projectRoot, 'AGENTS.md'), '# 项目\n\n' + '规则说明'.repeat(1200), 'utf8')

    const health = inspectProjectMapHealth(workspaceSlug, workspaceRoot, projectRoot)

    expect(health.status).toBe('over_budget')
    expect(health.characterCount).toBeGreaterThan(PROJECT_MAP_MAX_CHARS)
  })

  test('Given 超 7 天未修改且未复查 When 诊断 Then 返回 review_due；复查后恢复 healthy', () => {
    writeFileSync(join(projectRoot, 'AGENTS.md'), validMapBody(), 'utf8')
    const later = Date.now() + PROJECT_MAP_REVIEW_INTERVAL_MS + 60_000

    const due = inspectProjectMapHealth(workspaceSlug, workspaceRoot, projectRoot, later)
    expect(due.status).toBe('review_due')
    expect(due.reviewDue).toBe(true)

    const map = inspectProjectMap(projectRoot)
    completeProjectMapReview(workspaceRoot, projectRoot, map.revision!, '已复查全部脚本与目录', later)

    const healthy = inspectProjectMapHealth(workspaceSlug, workspaceRoot, projectRoot, later)
    expect(healthy.status).toBe('healthy')
    expect(healthy.reviewDue).toBe(false)
    expect(healthy.checkedAt).toBe(later)
  })

  test('Given AGENTS.md 是符号链接 When 诊断 Then 返回 unwritable', () => {
    const real = join(root, 'real.md')
    writeFileSync(real, validMapBody(), 'utf8')
    symlinkSync(real, join(projectRoot, 'AGENTS.md'))

    const health = inspectProjectMapHealth(workspaceSlug, workspaceRoot, projectRoot)

    expect(health.status).toBe('unwritable')
    expect(health.exists).toBe(false)
  })
})

describe('strip_legacy_blocks 确定性清理与批准应用', () => {
  test('Given 含旧 Proma 注释块 When 生成并批准提案 Then 备份原文件、精准清理且复查变干净', async () => {
    const targetPath = join(projectRoot, 'AGENTS.md')
    const original = [
      '# 项目约定',
      '',
      '<!-- proma:memory:start -->',
      '## 记忆维护',
      '- 旧路径 C:\\Users\\demo\\.proma',
      '<!-- proma:memory:end -->',
      '',
      '## 命令',
      '- bun test',
      '',
      '<!-- proma:knowledge-maintenance:start -->',
      '## 协作知识演进',
      '- 旧说明',
      '<!-- proma:knowledge-maintenance:end -->',
      '',
    ].join('\n')
    writeFileSync(targetPath, original, 'utf8')

    const gen = await generateProjectMapProposal({ workspaceSlug, kind: 'strip_legacy_blocks' })
    expect(gen.status).toBe('completed')
    expect(gen.proposal).toBeDefined()
    expect(gen.proposal!.kind).toBe('strip_legacy_blocks')
    expect(gen.proposal!.afterContent).not.toContain('proma:memory')
    expect(gen.proposal!.afterContent).not.toContain('proma:knowledge-maintenance')
    expect(gen.proposal!.afterContent).toContain('# 项目约定')
    expect(gen.proposal!.afterContent).toContain('- bun test')

    const apply = await applyProjectMapProposal({ workspaceSlug, proposalId: gen.proposal!.id })
    expect(apply.status).toBe('applied')
    expect(apply.backupPath).toBeTruthy()
    expect(readFileSync(apply.backupPath!, 'utf8')).toBe(original)
    expect(existsSync(getProjectMapBackupsDir(workspaceSlug))).toBe(true)

    const updated = readFileSync(targetPath, 'utf8')
    expect(updated).not.toContain('<!-- proma:')
    expect(updated).toContain('- bun test')

    const healthAfter = inspectProjectMapHealth(workspaceSlug, workspaceRoot, projectRoot)
    expect(healthAfter.legacyBlocks).toEqual({ hasMemoryBlock: false, hasKnowledgeBlock: false })

    const secondGen = await generateProjectMapProposal({ workspaceSlug, kind: 'strip_legacy_blocks' })
    expect(secondGen.status).toBe('empty')
  })
})

describe('migrate_outer_agents 确定性合并与归档', () => {
  test('Given 仅外层存在旧规则 When 生成并批准合并 Then 写入项目根并将外层文件归档到 instruction-archive/', async () => {
    const outerPath = join(workspaceRoot, 'AGENTS.md')
    const outerContent = '# 外层项目约定\n\n- 使用 Bun 运行测试。\n'
    writeFileSync(outerPath, outerContent, 'utf8')

    const gen = await generateProjectMapProposal({ workspaceSlug, kind: 'migrate_outer_agents' })
    expect(gen.status).toBe('completed')
    expect(gen.proposal!.legacyOuterSources).toHaveLength(1)

    const apply = await applyProjectMapProposal({ workspaceSlug, proposalId: gen.proposal!.id })
    expect(apply.status).toBe('applied')
    expect(readFileSync(join(projectRoot, 'AGENTS.md'), 'utf8')).toContain('使用 Bun 运行测试')
    expect(existsSync(outerPath)).toBe(false)

    const archiveRoot = join(workspaceRoot, 'instruction-archive')
    expect(existsSync(archiveRoot)).toBe(true)
    const archiveDirs = readdirSync(archiveRoot)
    expect(archiveDirs).toHaveLength(1)
    expect(readFileSync(join(archiveRoot, archiveDirs[0]!, 'AGENTS.md'), 'utf8')).toBe(outerContent)
  })

  test('Given 提案生成后外层旧文件被修改 When 批准应用 Then 标记 stale 且保留双方原文', async () => {
    const outerPath = join(workspaceRoot, 'AGENTS.md')
    writeFileSync(outerPath, '# 旧规则\n', 'utf8')

    const gen = await generateProjectMapProposal({ workspaceSlug, kind: 'migrate_outer_agents' })
    expect(gen.status).toBe('completed')

    writeFileSync(outerPath, '# 外层用户新改动\n', 'utf8')

    const apply = await applyProjectMapProposal({ workspaceSlug, proposalId: gen.proposal!.id })
    expect(apply.status).toBe('stale')
    expect(apply.proposal.status).toBe('stale')
    expect(existsSync(join(projectRoot, 'AGENTS.md'))).toBe(false)
    expect(readFileSync(outerPath, 'utf8')).toBe('# 外层用户新改动\n')
  })
})

describe('baseRevision 冲突检测（内容哈希，不含 mtime）', () => {
  test('Given 仅 touch 修改 mtime 而正文未变 When 批准应用 Then 正常应用不误报 stale', async () => {
    const targetPath = join(projectRoot, 'AGENTS.md')
    const original = '# 项目\n\n<!-- proma:memory:start -->\n旧块\n<!-- proma:memory:end -->\n\n- 保留\n'
    writeFileSync(targetPath, original, 'utf8')

    const gen = await generateProjectMapProposal({ workspaceSlug, kind: 'strip_legacy_blocks' })
    expect(gen.status).toBe('completed')

    const future = new Date(Date.now() + 3600_000)
    utimesSync(targetPath, future, future)

    const apply = await applyProjectMapProposal({ workspaceSlug, proposalId: gen.proposal!.id })
    expect(apply.status).toBe('applied')
  })

  test('Given 提案生成后磁盘正文被修改 When 批准应用 Then 拒绝覆盖并标记 stale', async () => {
    const targetPath = join(projectRoot, 'AGENTS.md')
    writeFileSync(targetPath, '# 原始\n\n<!-- proma:memory:start -->\n旧\n<!-- proma:memory:end -->\n', 'utf8')

    const gen = await generateProjectMapProposal({ workspaceSlug, kind: 'strip_legacy_blocks' })
    expect(gen.status).toBe('completed')

    const userEdit = '# 用户手动编辑的新规则\n'
    writeFileSync(targetPath, userEdit, 'utf8')

    const apply = await applyProjectMapProposal({ workspaceSlug, proposalId: gen.proposal!.id })
    expect(apply.status).toBe('stale')
    expect(apply.proposal.status).toBe('stale')
    expect(readFileSync(targetPath, 'utf8')).toBe(userEdit)
  })
})

describe('slim_down 联动 memoryItems 原子落盘与失败保护', () => {
  test('Given 配套 memoryItems revision 匹配 When 批准应用 Then 先落盘记忆再更新 AGENTS.md', async () => {
    const targetPath = join(projectRoot, 'AGENTS.md')
    const longContent = '# 项目约定\n\n' + '- 详细排障记录\n'.repeat(400)
    writeFileSync(targetPath, longContent, 'utf8')
    writeFileSync(join(projectMemoryDir, 'MEMORY.md'), '# 项目记忆索引\n', 'utf8')
    const indexDoc = readMemoryDocument('MEMORY.md', workspaceSlug)

    const proposal = submitProjectMapProposal(workspaceSlug, {
      projectRoot,
      targetPath,
      kind: 'slim_down',
      baseRevision: hashProjectMapContent(longContent),
      beforeContent: longContent,
      afterContent: '# 项目约定\n\n- 精简护栏。\n',
      summary: '瘦身下沉排障记录到 troubleshooting.md',
      memoryItems: [
        {
          kind: 'add',
          target: 'troubleshooting.md',
          baseRevision: hashProjectMapContent(''),
          rationale: '承接下沉的排障细节',
          content: '# 排障细节\n\n- 保留原详细排障记录。\n',
        },
        {
          kind: 'add',
          target: 'MEMORY.md',
          baseRevision: indexDoc.revision,
          rationale: '登记 troubleshooting.md 路由',
          operations: [{ op: 'add', entry: '- 排障细节见 [troubleshooting.md](troubleshooting.md)。' }],
        },
      ],
    })

    const apply = await applyProjectMapProposal({ workspaceSlug, proposalId: proposal.id })
    expect(apply.status).toBe('applied')
    expect(readFileSync(targetPath, 'utf8')).toBe('# 项目约定\n\n- 精简护栏。\n')
    expect(readMemoryDocument('troubleshooting.md', workspaceSlug).content).toContain('保留原详细排障记录')
    expect(readMemoryDocument('MEMORY.md', workspaceSlug).content).toContain('troubleshooting.md')
  })

  test('Given 任一配套 memoryItem revision 过期 When 批准应用 Then 中止且不改写 AGENTS.md 或记忆', async () => {
    const targetPath = join(projectRoot, 'AGENTS.md')
    const longContent = '# 项目约定\n\n' + '- 详细内容\n'.repeat(400)
    writeFileSync(targetPath, longContent, 'utf8')
    writeFileSync(join(projectMemoryDir, 'MEMORY.md'), '# 项目记忆索引\n', 'utf8')
    const indexDoc = readMemoryDocument('MEMORY.md', workspaceSlug)

    // 模拟用户在提案生成后改写了 MEMORY.md
    updateMemory(
      {
        target: 'MEMORY.md',
        revision: indexDoc.revision,
        summary: '用户新编辑',
        operations: [{ op: 'add', entry: '- 用户新增条目。' }],
      },
      workspaceSlug,
    )

    const proposal = submitProjectMapProposal(workspaceSlug, {
      projectRoot,
      targetPath,
      kind: 'slim_down',
      baseRevision: hashProjectMapContent(longContent),
      beforeContent: longContent,
      afterContent: '# 项目约定\n\n- 精简护栏。\n',
      summary: '瘦身下沉测试失败保护',
      memoryItems: [
        {
          kind: 'add',
          target: 'details.md',
          baseRevision: hashProjectMapContent(''),
          rationale: '新建细节文件',
          content: '# 细节\n\n- 不应在失败时落盘。\n',
        },
        {
          kind: 'add',
          target: 'MEMORY.md',
          baseRevision: indexDoc.revision,
          rationale: '过期的索引更新',
          operations: [{ op: 'add', entry: '- 细节见 details.md。' }],
        },
      ],
    })

    const apply = await applyProjectMapProposal({ workspaceSlug, proposalId: proposal.id })
    expect(apply.status).toBe('error')
    expect(readFileSync(targetPath, 'utf8')).toBe(longContent)
    expect(existsSync(join(projectMemoryDir, 'details.md'))).toBe(false)
    expect(readMemoryDocument('MEMORY.md', workspaceSlug).content).toContain('用户新增条目')
  })
})

describe('提案生命周期管理与 GC', () => {
  test('Given 超过 10 份提案或 30 天终态提案 When 持久化与 GC Then 正确裁剪与忽略', () => {
    const targetPath = join(projectRoot, 'AGENTS.md')
    const baseRev = hashProjectMapContent('')

    for (let i = 0; i < MAX_PROJECT_MAP_PROPOSALS_PER_WORKSPACE + 3; i++) {
      submitProjectMapProposal(workspaceSlug, {
        projectRoot,
        targetPath,
        kind: 'create',
        baseRevision: baseRev,
        beforeContent: '',
        afterContent: `# 提案 ${i}\n`,
        summary: `生成提案 ${i}`,
      })
    }

    const list = listProjectMapProposals(workspaceSlug)
    expect(list.length).toBeLessThanOrEqual(MAX_PROJECT_MAP_PROPOSALS_PER_WORKSPACE)

    const dismissed = dismissProjectMapProposal({ workspaceSlug, proposalId: list[0]!.id })
    expect(dismissed.status).toBe('dismissed')

    const removed = gcProjectMapProposals(workspaceSlug, Date.now() + 31 * 24 * 60 * 60 * 1000)
    expect(removed).toBeGreaterThanOrEqual(1)
  })
})
