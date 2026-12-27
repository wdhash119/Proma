import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { WorkspaceWorktreeRepo } from '@proma/shared'
import { getWorktreeRepos } from './agent-workspace-manager'
import { getAgentWorkspacePath, getAgentWorkspacesIndexPath, resetConfigDirCacheForTests } from './config-paths'
import { normalizeGitRoot } from './git-diff-service'
import {
  collectMainRepoRootsFromDirs,
  dedupeGitRootsByMainRepo,
  isAgentWorktreeBindingAuthorized,
} from './worktree-authorization'

/** 测试夹具：一个临时父目录，内含若干真实 git 仓库与 linked worktree。 */
interface Fixture {
  /** 本次用例的临时根目录，用后删除 */
  root: string
  /** 在主仓库内创建的 linked worktree 绝对路径 */
  worktrees: string[]
}

const fixtures: Fixture[] = []

/** 归一化路径用于断言：跟随 symlink，统一分隔符。 */
function comparable(path: string): string {
  return normalizeGitRoot(realpathSync(path))
}

/** 建一个带一次提交的主仓库，放在 parentDir/name 下。 */
function createRepository(parentDir: string, name: string): string {
  const repoPath = join(parentDir, name)
  mkdirSync(repoPath, { recursive: true })
  execFileSync('git', ['init'], { cwd: repoPath, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.email', 'test@proma.local'], { cwd: repoPath, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.name', 'Proma Test'], { cwd: repoPath, stdio: 'pipe' })
  writeFileSync(join(repoPath, 'tracked.txt'), 'base\n')
  execFileSync('git', ['add', 'tracked.txt'], { cwd: repoPath, stdio: 'pipe' })
  execFileSync('git', ['commit', '-m', 'initial'], { cwd: repoPath, stdio: 'pipe' })
  return repoPath
}

/** 打开一个真实 git 仓库根目录作为夹具；worktree 目录一律放在仓库外以便控制边界。 */
function openFixture(prefix: string): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  const fixture: Fixture = { root, worktrees: [] }
  fixtures.push(fixture)
  return fixture
}

/** 在夹具里加一个 linked worktree；target 为绝对路径时直接用它。 */
function addWorktree(fixture: Fixture, repoPath: string, target: string, branch: string): string {
  execFileSync('git', ['worktree', 'add', '-B', branch, target], { cwd: repoPath, stdio: 'pipe' })
  fixture.worktrees.push(target)
  return target
}

function mainRepoOf(worktreePath: string): string {
  const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: worktreePath,
    stdio: 'pipe',
  })
    .toString()
    .trim()
  return normalizeGitRoot(join(commonDir, '..'))
}

afterEach(() => {
  // 用例之间不共享夹具，统一在每条用例后清掉临时目录
  for (const fixture of fixtures.splice(0)) {
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

describe('Agent worktree 绑定授权', () => {
  test('Given 项目根只是仓库的父目录 When 绑定根内 worktree Then 通过（嵌套仓库布局不再被拒）', async () => {
    const fixture = openFixture('proma-worktree-auth-nested-')
    const repoPath = createRepository(fixture.root, 'Proma')
    const worktreePath = addWorktree(fixture, repoPath, join(repoPath, '.worktrees', 'feature-a'), 'feature-a')

    const decision = await isAgentWorktreeBindingAuthorized({
      worktreePath,
      mainRepoRoot: mainRepoOf(worktreePath),
      // 会话授权根是仓库的上一级，本身不是 git 仓库
      authorizedRoots: [fixture.root],
    })

    expect(decision.authorized).toBe(true)
    expect(decision.matchedBy).toBe('worktree-under-authorized-root')
  })

  test('Given 授权根是主仓库且 worktree 建在授权根之外 When 判定 Then 通过 authorized-repo', async () => {
    const fixture = openFixture('proma-worktree-auth-outside-')
    const repoPath = createRepository(fixture.root, 'Repo')
    const worktreePath = addWorktree(fixture, repoPath, join(fixture.root, 'worktrees-outside'), 'outside-a')

    const decision = await isAgentWorktreeBindingAuthorized({
      worktreePath,
      mainRepoRoot: mainRepoOf(worktreePath),
      authorizedRoots: [repoPath],
    })

    expect(decision.authorized).toBe(true)
    expect(decision.matchedBy).toBe('authorized-repo')
    expect(decision.authorizedMainRepoRoots).toContain(comparable(repoPath))
  })

  test('Given worktree 属于未授权仓库且在授权根之外 When 判定 Then 拒绝并给出候选仓库根', async () => {
    const fixture = openFixture('proma-worktree-auth-reject-')
    const authorizedRepo = createRepository(fixture.root, 'Authorized')
    const otherRepo = createRepository(fixture.root, 'Other')
    const foreignWorktree = addWorktree(fixture, otherRepo, join(fixture.root, 'other-worktrees', 'foreign'), 'foreign')

    const decision = await isAgentWorktreeBindingAuthorized({
      worktreePath: foreignWorktree,
      mainRepoRoot: mainRepoOf(foreignWorktree),
      authorizedRoots: [authorizedRepo],
    })

    expect(decision.authorized).toBe(false)
    expect(decision.authorizedMainRepoRoots).toEqual([comparable(authorizedRepo)])
    expect(decision.authorizedMainRepoRoots).not.toContain(comparable(otherRepo))
  })

  test('Given 授权根解析不到仓库 When 已登记仓库命中 Then 通过 registered-repo 且按需才读登记配置', async () => {
    const fixture = openFixture('proma-worktree-auth-registered-')
    const repoPath = createRepository(fixture.root, 'Registered')
    const worktreePath = addWorktree(fixture, repoPath, join(fixture.root, 'registered-worktrees', 'r1'), 'r1')
    let registeredCalls = 0

    const decision = await isAgentWorktreeBindingAuthorized({
      worktreePath,
      mainRepoRoot: mainRepoOf(worktreePath),
      // 授权根里没有任何 git 仓库（例如只授权了一个空目录）
      authorizedRoots: [join(fixture.root, 'no-repo-here')],
      loadRegisteredRepoRoots: async () => {
        registeredCalls += 1
        return [repoPath]
      },
    })

    expect(decision.authorized).toBe(true)
    expect(decision.matchedBy).toBe('registered-repo')
    expect(registeredCalls).toBe(1)
  })

  test('Given worktree 已在授权根内 When 判定 Then 不去读已登记仓库配置', async () => {
    const fixture = openFixture('proma-worktree-auth-skip-registry-')
    const repoPath = createRepository(fixture.root, 'InRoot')
    const worktreePath = addWorktree(fixture, repoPath, join(repoPath, '.worktrees', 'in-root'), 'in-root')
    let registeredCalls = 0

    const decision = await isAgentWorktreeBindingAuthorized({
      worktreePath,
      mainRepoRoot: mainRepoOf(worktreePath),
      authorizedRoots: [fixture.root],
      loadRegisteredRepoRoots: async () => {
        registeredCalls += 1
        return []
      },
    })

    expect(decision.authorized).toBe(true)
    expect(registeredCalls).toBe(0)
  })

  test('Given 多个 worktree 同时作为仓库来源 When 归并 Then 只保留主仓库目录', async () => {
    const fixture = openFixture('proma-worktree-auth-dedupe-')
    const repoPath = createRepository(fixture.root, 'Multi')
    const innerWorktree = addWorktree(fixture, repoPath, join(repoPath, '.worktrees', 'inner'), 'inner')
    const outerWorktree = addWorktree(fixture, repoPath, join(fixture.root, 'outer-worktrees', 'outer'), 'outer')

    const deduped = await dedupeGitRootsByMainRepo([innerWorktree, outerWorktree, repoPath])

    expect(deduped).toHaveLength(1)
    expect(deduped[0]!.repoRoot).toBe(comparable(repoPath))
    expect(deduped[0]!.mainRepoRoot).toBe(comparable(repoPath))
  })

  test('Given 项目根只是仓库的父目录 When 解析主仓库根 Then 向下解析得到该仓库', async () => {
    const fixture = openFixture('proma-worktree-auth-scan-')
    const repoPath = createRepository(fixture.root, 'Nested')
    const worktreePath = addWorktree(fixture, repoPath, join(repoPath, '.worktrees', 'nested'), 'nested')

    const fromProjectRoot = await collectMainRepoRootsFromDirs([fixture.root])
    // 授权根本身就在 linked worktree 里时，也要归一到主仓库而不是 worktree 目录
    const fromWorktree = await collectMainRepoRootsFromDirs([worktreePath])

    expect(fromProjectRoot).toEqual([comparable(repoPath)])
    expect(fromWorktree).toEqual([comparable(repoPath)])
  })

  test('Given 某个授权根不存在 When 解析主仓库根 Then 跳过该来源而不是抛错', async () => {
    const fixture = openFixture('proma-worktree-auth-missing-')
    const repoPath = createRepository(fixture.root, 'Survivor')

    const roots = await collectMainRepoRootsFromDirs([join(fixture.root, 'gone'), '', repoPath])

    expect(roots).toEqual([comparable(repoPath)])
  })
})

describe('Agent worktree 绑定接线', () => {
  test('Given 主进程实现 When 检查接线 Then Agent 工具与工作区仓库列表都接入双向解析', () => {
    const appRoot = join(import.meta.dir, '../../../../apps/electron')
    const piTools = readFileSync(join(appRoot, '../../packages/daemon/src/lib/adapters/pi-builtin-tools.ts'), 'utf8')
    const workspaceManager = readFileSync(join(appRoot, '../../packages/daemon/src/lib/agent-workspace-manager.ts'), 'utf8')

    // Agent 工具不再自己做“只能向上回溯”的等式判定
    expect(piTools).toContain('isAgentWorktreeBindingAuthorized({')
    // 拒绝时要把两侧仓库根暴露到错误信息里
    expect(piTools).toContain('不在当前会话的授权范围内')
    // 工作区级仓库列表必须把本地项目根纳入扫描，并按主仓库归并
    expect(workspaceManager).toContain('getProjectFilesPath(workspaceSlug)')
    expect(workspaceManager).toContain('collectRepoRootsFromDirs(scanRoots)')
  })
})

/**
 * 这些用例把 HOME/USERPROFILE 指向临时目录，让工作区索引与 config 落在测试夹具里，
 * 端到端验证 getWorktreeRepos 的自动探测与手工配置归并，不触碰真实的 ~/.proma。
 */
describe('工作区仓库列表与手工配置归并', () => {
  const originalHome = process.env.HOME
  const originalUserProfile = process.env.USERPROFILE
  const originalPromaDev = process.env.PROMA_DEV
  let home: string

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'proma-worktree-repos-home-')))
    process.env.HOME = home
    process.env.USERPROFILE = home
    process.env.PROMA_DEV = '1'
    resetConfigDirCacheForTests()
  })

  afterEach(() => {
    rmSync(home, { recursive: true, force: true })
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
    if (originalUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = originalUserProfile
    if (originalPromaDev === undefined) delete process.env.PROMA_DEV
    else process.env.PROMA_DEV = originalPromaDev
    resetConfigDirCacheForTests()
  })

  function writeWorkspaceFixture(projectRoot: string, slug: string, worktreeRepos: WorkspaceWorktreeRepo[]): void {
    const indexPath = getAgentWorkspacesIndexPath()
    mkdirSync(dirname(indexPath), { recursive: true })
    writeFileSync(indexPath, JSON.stringify({
      version: 2,
      workspaces: [{ id: `id-${slug}`, name: slug, slug, projectRootPath: projectRoot, createdAt: 0, updatedAt: 0 }],
    }), 'utf8')
    const workspaceDir = getAgentWorkspacePath(slug)
    mkdirSync(workspaceDir, { recursive: true })
    writeFileSync(join(workspaceDir, 'config.json'), JSON.stringify({ worktreeRepos }), 'utf8')
  }

  test('Given 手工配置指向已探测仓库的 worktree When 获取仓库列表 Then 归并为一条并保留自定义元数据', async () => {
    const fixture = openFixture('proma-worktree-repos-merge-')
    const repoPath = createRepository(fixture.root, 'Proma')
    const worktreePath = addWorktree(fixture, repoPath, join(fixture.root, 'manual-worktrees', 'm1'), 'm1')
    const customWorktreesDir = join(fixture.root, 'custom-worktrees')
    writeWorkspaceFixture(fixture.root, 'repos-merge', [
      { name: '自定义名称', repoPath: worktreePath, worktreesPath: customWorktreesDir, priority: 5 },
    ])

    const repos = await getWorktreeRepos('repos-merge')

    expect(repos).toHaveLength(1)
    expect(repos[0]!.repoPath).toBe(comparable(repoPath))
    expect(repos[0]!.name).toBe('自定义名称')
    expect(repos[0]!.worktreesPath).toBe(customWorktreesDir)
    expect(repos[0]!.priority).toBe(5)
  })

  test('Given 同主仓库的手工配置未自定义元数据 When 归并 Then 保留自动探测的默认值', async () => {
    const fixture = openFixture('proma-worktree-repos-defaults-')
    const repoPath = createRepository(fixture.root, 'Proma')
    const worktreePath = addWorktree(fixture, repoPath, join(fixture.root, 'manual-worktrees', 'm1'), 'm1')
    writeWorkspaceFixture(fixture.root, 'repos-defaults', [
      { name: '', repoPath: worktreePath, worktreesPath: '' },
    ])

    const repos = await getWorktreeRepos('repos-defaults')

    expect(repos).toHaveLength(1)
    expect(repos[0]!.repoPath).toBe(comparable(repoPath))
    expect(repos[0]!.name).toBe(basename(repoPath))
    expect(repos[0]!.worktreesPath).toBe('')
    expect(repos[0]!.priority).toBe(1)
  })

  test('Given 手工配置含失效路径与扫描范围外的独立仓库 When 获取仓库列表 Then 过滤失效条目并保留独立仓库', async () => {
    const fixture = openFixture('proma-worktree-repos-manual-')
    const repoPath = createRepository(fixture.root, 'Proma')
    const outside = openFixture('proma-worktree-repos-outside-')
    const extraRepo = createRepository(outside.root, 'Extra')
    writeWorkspaceFixture(fixture.root, 'repos-manual', [
      { name: '陈旧', repoPath: join(fixture.root, 'gone'), worktreesPath: '' },
      { name: '额外仓库', repoPath: extraRepo, worktreesPath: '', priority: 2 },
    ])

    const repos = await getWorktreeRepos('repos-manual')

    // 手工配置条目保留用户原始路径字符串，比较时统一归一化
    expect(repos.map((repo) => comparable(repo.repoPath))).toEqual([comparable(repoPath), comparable(extraRepo)])
    expect(repos[1]!.name).toBe('额外仓库')
  })
})
