/**
 * 内置 Skills 共享只读根、按工作区禁用名单、fork 副本与一次性迁移的行为测试。
 *
 * 全部在临时 HOME + 临时内置 bundle 目录中执行，不触碰真实 ~/.proma 或仓库 default-skills。
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { reclaimEnvMocks, resetEnvMocks } from './test-support/env-mocks'

reclaimEnvMocks()

const {
  getAgentWorkspacePath,
  getDefaultSkillsMigrationStatePath,
  getLegacyDefaultSkillsCacheDir,
  resetConfigDirCacheForTests,
  setBundledDefaultSkillsDirForTesting,
  setConfigPackagedForTests,
} = await import('./config-paths')
const manager = await import('./agent-workspace-manager')

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV
let tempDirs: string[] = []

function writeSkill(
  root: string,
  slug: string,
  options: { version?: string; body?: string; extraFiles?: Record<string, string> } = {},
): void {
  const dir = join(root, slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'SKILL.md'),
    [
      '---',
      `name: ${slug}`,
      `description: bundled ${slug}`,
      `version: ${options.version ?? '1.0.0'}`,
      '---',
      '',
      options.body ?? `# ${slug}`,
    ].join('\n'),
    'utf8',
  )
  for (const [relativePath, content] of Object.entries(options.extraFiles ?? {})) {
    const filePath = join(dir, relativePath)
    mkdirSync(join(filePath, '..'), { recursive: true })
    writeFileSync(filePath, content, 'utf8')
  }
}

function writeLocalSkill(workspaceSlug: string, slug: string, content: string): void {
  const dir = join(getAgentWorkspacePath(workspaceSlug), 'skills', slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), content, 'utf8')
}

function setupFixture(): { home: string; bundle: string } {
  delete process.env.PROMA_DEV
  const home = mkdtempSync(join(tmpdir(), 'proma-builtin-home-'))
  tempDirs.push(home)
  process.env.HOME = home
  process.env.USERPROFILE = home
  resetConfigDirCacheForTests()
  setConfigPackagedForTests(true)

  const bundle = mkdtempSync(join(tmpdir(), 'proma-builtin-bundle-'))
  tempDirs.push(bundle)
  writeSkill(bundle, 'alpha', {
    version: '2.0.0',
    body: '# Alpha bundled',
    extraFiles: { 'references/guide.md': 'alpha guide' },
  })
  writeSkill(bundle, 'beta', { version: '1.0.0', body: '# Beta bundled' })
  setBundledDefaultSkillsDirForTesting(bundle)
  return { home, bundle }
}

beforeEach(() => {
  delete process.env.PROMA_DEV
  resetConfigDirCacheForTests()
})

afterEach(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
  tempDirs = []
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = originalUserProfile
  if (originalPromaDev === undefined) delete process.env.PROMA_DEV
  else process.env.PROMA_DEV = originalPromaDev
  setBundledDefaultSkillsDirForTesting(undefined)
  resetConfigDirCacheForTests()
  resetEnvMocks()
})

describe('内置 Skills 共享只读根', () => {
  test('Given 新建工作区 When 读取 Skills Then 直接来自 bundle 根且工作区不复制内置目录', async () => {
    setupFixture()
    const workspace = await manager.createAgentWorkspace('shared-root')

    const skills = manager.getAllWorkspaceSkills(workspace.slug)
    expect(skills.map((skill) => skill.slug).sort()).toEqual(['alpha', 'beta'])
    expect(skills.every((skill) => skill.source === 'builtin')).toBe(true)
    expect(skills.find((skill) => skill.slug === 'alpha')?.version).toBe('2.0.0')
    expect(skills.every((skill) => skill.enabled)).toBe(true)

    // 工作区只按需创建空的 skills/ 目录，不再复制内置 Skill 文件。
    const workspaceSkillsDir = join(getAgentWorkspacePath(workspace.slug), 'skills')
    expect(readdirSync(workspaceSkillsDir)).toEqual([])
    expect(manager.getWorkspaceCapabilities(workspace.slug).skills.map((skill) => skill.slug).sort())
      .toEqual(['alpha', 'beta'])
    expect(manager.hasWorkspaceLocalSkill(workspace.slug, 'alpha')).toBe(false)
    expect(manager.isBundledDefaultSkill('alpha')).toBe(true)
  })

  test('Given 内置 Skill 开关 When 关闭后再开启 Then 只写工作区禁用名单且不改动共享目录', async () => {
    const { home, bundle } = setupFixture()
    const workspace = await manager.createAgentWorkspace('toggle-list')
    const configPath = join(home, '.proma', 'agent-workspaces', workspace.slug, 'config.json')

    manager.setBundledDefaultSkillEnabled(workspace.slug, 'alpha', false)

    expect(manager.getDisabledDefaultSkillSlugs(workspace.slug)).toEqual(new Set(['alpha']))
    expect(JSON.parse(readFileSync(configPath, 'utf8')).disabledDefaultSkillSlugs).toEqual(['alpha'])
    expect(manager.getAllWorkspaceSkills(workspace.slug).find((skill) => skill.slug === 'alpha')?.enabled).toBe(false)
    expect(manager.getAllWorkspaceSkills(workspace.slug).find((skill) => skill.slug === 'beta')?.enabled).toBe(true)
    expect(existsSync(join(bundle, 'alpha', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(getAgentWorkspacePath(workspace.slug), 'skills', 'alpha'))).toBe(false)

    manager.setBundledDefaultSkillEnabled(workspace.slug, 'alpha', true)
    expect(manager.getDisabledDefaultSkillSlugs(workspace.slug).size).toBe(0)
    expect(manager.getAllWorkspaceSkills(workspace.slug).find((skill) => skill.slug === 'alpha')?.enabled).toBe(true)
    expect(() => manager.setBundledDefaultSkillEnabled(workspace.slug, 'missing', false)).toThrow('不存在')
  })

  test('Given 内置 Skill When fork 后再删除本地副本 Then 回到共享内置版本', async () => {
    setupFixture()
    const workspace = await manager.createAgentWorkspace('fork-flow')
    const forked = await manager.forkBundledDefaultSkill(workspace.slug, 'alpha')

    expect(forked.slug).toBe('alpha')
    expect(forked.source).toBeUndefined()
    expect(forked.enabled).toBe(true)
    expect(existsSync(join(getAgentWorkspacePath(workspace.slug), 'skills', 'alpha', 'references', 'guide.md'))).toBe(true)

    const skills = manager.getAllWorkspaceSkills(workspace.slug)
    const alpha = skills.find((skill) => skill.slug === 'alpha')
    expect(alpha?.source).toBeUndefined()
    expect(skills.find((skill) => skill.slug === 'beta')?.source).toBe('builtin')
    await expect(manager.forkBundledDefaultSkill(workspace.slug, 'alpha'))
      .rejects.toThrow('当前项目已存在同名 Skill')

    manager.writeWorkspaceSkillContent(workspace.slug, 'alpha', '---\nname: alpha\ndescription: local\n---\n\n# Local edit\n')
    expect(manager.readWorkspaceSkillContent(workspace.slug, 'alpha')).toContain('# Local edit')
    expect(manager.readBundledSkillContent('alpha')).toContain('# Alpha bundled')

    // 只读子文件可读，且读取优先级为工作区本地优先。
    expect(manager.listSkillFiles(workspace.slug, 'alpha').map((node) => node.name)).toEqual(['references'])
    expect(manager.readSkillFile(workspace.slug, 'alpha', 'references/guide.md').content).toBe('alpha guide')
    const bundleFiles = manager.listSkillFiles(workspace.slug, 'beta')
    expect(Array.isArray(bundleFiles)).toBe(true)

    // fork 后可像普通本地 Skill 一样停用、删除；删除后共享内置版本重新可见。
    manager.toggleWorkspaceSkill(workspace.slug, 'alpha', false)
    expect(manager.hasWorkspaceLocalSkill(workspace.slug, 'alpha')).toBe(true)
    manager.deleteWorkspaceSkill(workspace.slug, 'alpha')
    expect(manager.hasWorkspaceLocalSkill(workspace.slug, 'alpha')).toBe(false)
    expect(manager.getAllWorkspaceSkills(workspace.slug).find((skill) => skill.slug === 'alpha')?.source).toBe('builtin')
  })
})

describe('内置 Skills 一次性迁移', () => {
  test('Given 旧工作区副本与旧缓存 When 迁移 Then 清理未修改副本、保留覆盖并把停用状态写入名单', async () => {
    const { bundle } = setupFixture()
    const activeWorkspace = await manager.createAgentWorkspace('legacy-active')
    const inactiveWorkspace = await manager.createAgentWorkspace('legacy-inactive')

    const activeSkillsDir = join(getAgentWorkspacePath(activeWorkspace.slug), 'skills')
    mkdirSync(activeSkillsDir, { recursive: true })
    cpSync(join(bundle, 'alpha'), join(activeSkillsDir, 'alpha'), { recursive: true })
    // 旧 Windows 副本可能带 CRLF 且运行过脚本生成 __pycache__；这些不应被当成用户修改。
    writeFileSync(
      join(activeSkillsDir, 'alpha', 'SKILL.md'),
      readFileSync(join(activeSkillsDir, 'alpha', 'SKILL.md'), 'utf8').replace(/\n/g, '\r\n'),
      'utf8',
    )
    writeFileSync(
      join(activeSkillsDir, 'alpha', 'references', 'guide.md'),
      readFileSync(join(activeSkillsDir, 'alpha', 'references', 'guide.md'), 'utf8').replace(/\n/g, '\r\n'),
      'utf8',
    )
    mkdirSync(join(activeSkillsDir, 'alpha', '__pycache__'), { recursive: true })
    writeFileSync(join(activeSkillsDir, 'alpha', '__pycache__', 'helper.cpython-312.pyc'), 'noise', 'utf8')
    cpSync(join(bundle, 'beta'), join(activeSkillsDir, 'beta'), { recursive: true })
    writeFileSync(join(activeSkillsDir, 'beta', 'SKILL.md'), '---\nname: beta\n---\n\n# User modified beta\n', 'utf8')
    writeLocalSkill(activeWorkspace.slug, 'custom-skill', '---\nname: custom-skill\n---\n')
    for (const retiredSlug of ['tool-builder', 'proma-build-in-proma-app', 'proma-cloud-sdk']) {
      mkdirSync(join(activeSkillsDir, retiredSlug), { recursive: true })
      writeFileSync(join(activeSkillsDir, retiredSlug, 'SKILL.md'), `---\nname: ${retiredSlug}\n---\n`, 'utf8')
    }

    const workspaceDir = getAgentWorkspacePath(inactiveWorkspace.slug)
    const inactiveSkillsDir = join(workspaceDir, 'skills-inactive')
    mkdirSync(inactiveSkillsDir, { recursive: true })
    cpSync(join(bundle, 'alpha'), join(inactiveSkillsDir, 'alpha'), { recursive: true })
    cpSync(join(bundle, 'beta'), join(inactiveSkillsDir, 'beta'), { recursive: true })
    writeFileSync(join(inactiveSkillsDir, 'beta', 'SKILL.md'), '---\nname: beta\n---\n\n# Disabled local edit\n', 'utf8')

    const legacyCache = getLegacyDefaultSkillsCacheDir()
    mkdirSync(join(legacyCache, 'alpha'), { recursive: true })
    writeFileSync(join(legacyCache, 'alpha', 'SKILL.md'), '---\nname: alpha\n---\n', 'utf8')

    manager.migrateLegacyDefaultSkills()

    // 未修改的 active 副本与退役副本被删除；修改过的副本保留为项目覆盖。
    expect(existsSync(join(activeSkillsDir, 'alpha'))).toBe(false)
    expect(existsSync(join(activeSkillsDir, 'beta'))).toBe(true)
    expect(existsSync(join(activeSkillsDir, 'custom-skill'))).toBe(true)
    expect(existsSync(join(activeSkillsDir, 'tool-builder'))).toBe(false)
    expect(existsSync(join(activeSkillsDir, 'proma-build-in-proma-app'))).toBe(false)
    expect(existsSync(join(activeSkillsDir, 'proma-cloud-sdk'))).toBe(false)
    expect(manager.getDisabledDefaultSkillSlugs(activeWorkspace.slug).size).toBe(0)

    // 未修改的 inactive 副本被删除并转为禁用名单；修改过的停用副本保留且保持禁用。
    expect(existsSync(join(inactiveSkillsDir, 'alpha'))).toBe(false)
    expect(existsSync(join(inactiveSkillsDir, 'beta'))).toBe(true)
    expect([...manager.getDisabledDefaultSkillSlugs(inactiveWorkspace.slug)].sort()).toEqual(['alpha', 'beta'])
    const inactiveList = manager.getAllWorkspaceSkills(inactiveWorkspace.slug)
    expect(inactiveList.find((skill) => skill.slug === 'alpha')?.source).toBe('builtin')
    expect(inactiveList.find((skill) => skill.slug === 'alpha')?.enabled).toBe(false)
    expect(inactiveList.find((skill) => skill.slug === 'beta')?.source).toBeUndefined()
    expect(inactiveList.find((skill) => skill.slug === 'beta')?.enabled).toBe(false)

    // 旧缓存清理完毕并写入一次性迁移标记。
    expect(existsSync(legacyCache)).toBe(false)
    expect(existsSync(getDefaultSkillsMigrationStatePath())).toBe(true)

    // 标记存在后迁移幂等短路，不再扫描清理新增的旧副本。
    cpSync(join(bundle, 'alpha'), join(activeSkillsDir, 'alpha'), { recursive: true })
    manager.migrateLegacyDefaultSkills()
    expect(existsSync(join(activeSkillsDir, 'alpha'))).toBe(true)
    expect(JSON.parse(readFileSync(getDefaultSkillsMigrationStatePath(), 'utf8')).version).toBe(2)
  })

  test('Given 旧缓存模板落后于当前 bundle When 迁移 Then 与旧缓存一致的副本也清理', async () => {
    const { bundle } = setupFixture()
    const cacheDir = getLegacyDefaultSkillsCacheDir()
    const cachedAlpha = join(cacheDir, 'alpha')
    mkdirSync(cachedAlpha, { recursive: true })
    writeFileSync(
      join(cachedAlpha, 'SKILL.md'),
      '---\nname: alpha\ndescription: bundled alpha\nversion: 1.0.0\n---\n\n# Old cached alpha\n',
      'utf8',
    )

    const workspace = await manager.createAgentWorkspace('legacy-cache-ref')
    const workspaceSkillsDir = join(getAgentWorkspacePath(workspace.slug), 'skills')
    mkdirSync(workspaceSkillsDir, { recursive: true })
    cpSync(cachedAlpha, join(workspaceSkillsDir, 'alpha'), { recursive: true })
    expect(existsSync(join(bundle, 'alpha', 'SKILL.md'))).toBe(true)

    manager.migrateLegacyDefaultSkills()

    expect(existsSync(join(workspaceSkillsDir, 'alpha'))).toBe(false)
    expect(existsSync(cacheDir)).toBe(false)
  })

  test('Given 应用内置目录缺失 When 迁移 Then 保守跳过，不删除旧副本也不写完成标记', async () => {
    const { home } = setupFixture()
    const workspace = await manager.createAgentWorkspace('missing-bundle')
    const legacyCopy = join(getAgentWorkspacePath(workspace.slug), 'skills', 'alpha')
    mkdirSync(legacyCopy, { recursive: true })
    writeFileSync(join(legacyCopy, 'SKILL.md'), '---\nname: alpha\n---\n', 'utf8')

    setBundledDefaultSkillsDirForTesting(join(home, 'no-such-bundle'))
    manager.migrateLegacyDefaultSkills()

    expect(existsSync(join(legacyCopy, 'SKILL.md'))).toBe(true)
    expect(existsSync(getDefaultSkillsMigrationStatePath())).toBe(false)
  })
})
