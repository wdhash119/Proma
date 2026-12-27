/**
 * 运行时 Skill 过滤与优先级测试（纯函数）
 *
 * 覆盖：工作区 > 内置共享根 > 用户全局的同名优先级；禁用名单不触发低优先级回退；
 * 工作区停用本地 Skill 时遮蔽同名共享内置/用户全局；非 Proma 根目录被过滤。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { reclaimEnvMocks, resetEnvMocks } from './test-support/env-mocks'
import type { SkillLoadResult } from './skill-runtime-override'

reclaimEnvMocks()

const { setBundledDefaultSkillsDirForTesting, resetConfigDirCacheForTests } = await import('./config-paths')
const { createPromaSkillsOverride } = await import('./skill-runtime-override')

let tempDirs: string[] = []
const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE

function makeRoots(): { workspaceRoot: string; bundledRoot: string; globalRoot: string; otherRoot: string } {
  const base = mkdtempSync(join(tmpdir(), 'proma-skill-override-'))
  tempDirs.push(base)
  process.env.HOME = base
  process.env.USERPROFILE = base
  const workspaceRoot = join(base, 'workspace', 'skills')
  const bundledRoot = join(base, 'default-skills')
  // 用户全局根固定为 ~/.AGENTS/skills（与 getWorkspaceSkillDir 的解析保持同一路径）。
  const globalRoot = join(base, '.AGENTS', 'skills')
  const otherRoot = join(base, 'other')
  for (const dir of [workspaceRoot, bundledRoot, globalRoot, otherRoot]) mkdirSync(dir, { recursive: true })
  setBundledDefaultSkillsDirForTesting(bundledRoot)
  return { workspaceRoot, bundledRoot, globalRoot, otherRoot }
}

/** 伪造 ~/.AGENTS/skills 根：通过只读过滤函数的路径归属计算，不需要实际写文件。 */
function makeSkill(root: string, slug: string): SkillLoadResult['skills'][number] {
  return {
    name: slug,
    description: '',
    filePath: join(root, slug, 'SKILL.md'),
    baseDir: join(root, slug),
  } as unknown as SkillLoadResult['skills'][number]
}

function runOverride(
  roots: ReturnType<typeof makeRoots>,
  skills: SkillLoadResult['skills'],
  options: {
    disabledUserSkillSlugs?: string[]
    disabledDefaultSkillSlugs?: string[]
    disabledWorkspaceSkillSlugs?: string[]
  } = {},
): SkillLoadResult {
  const override = createPromaSkillsOverride({
    additionalSkillPaths: [roots.workspaceRoot, roots.bundledRoot, roots.globalRoot],
    ...options,
  })
  return override({ skills, diagnostics: [] })
}

afterEach(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
  tempDirs = []
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = originalUserProfile
  setBundledDefaultSkillsDirForTesting(undefined)
  resetConfigDirCacheForTests()
  resetEnvMocks()
})

describe('createPromaSkillsOverride', () => {
  test('Given 工作区、内置、用户全局有同名 Skill When 过滤 Then 只保留优先级最高的来源', () => {
    const roots = makeRoots()
    const result = runOverride(roots, [
      makeSkill(roots.workspaceRoot, 'alpha'),
      makeSkill(roots.bundledRoot, 'alpha'),
      makeSkill(roots.globalRoot, 'alpha'),
      makeSkill(roots.bundledRoot, 'beta'),
      makeSkill(roots.globalRoot, 'beta'),
    ])

    expect(result.skills.map((skill) => `${skill.name}@${skill.baseDir}`)).toEqual([
      `alpha@${join(roots.workspaceRoot, 'alpha')}`,
      `beta@${join(roots.bundledRoot, 'beta')}`,
    ])
  })

  test('Given 内置 Skill 被工作区禁用 When 过滤 Then 不回退到同名用户全局 Skill，仅保留其他全局项', () => {
    const roots = makeRoots()
    const result = runOverride(
      roots,
      [
        makeSkill(roots.bundledRoot, 'beta'),
        makeSkill(roots.globalRoot, 'beta'),
        makeSkill(roots.globalRoot, 'gamma'),
      ],
      { disabledDefaultSkillSlugs: ['beta'] },
    )

    expect(result.skills.map((skill) => skill.name)).toEqual(['gamma'])
  })

  test('Given 工作区本地 Skill 停用 When 过滤 Then 遮蔽同名共享内置与用户全局 Skill', () => {
    const roots = makeRoots()
    const result = runOverride(
      roots,
      [
        makeSkill(roots.bundledRoot, 'delta'),
        makeSkill(roots.globalRoot, 'delta'),
        makeSkill(roots.globalRoot, 'epsilon'),
      ],
      { disabledWorkspaceSkillSlugs: ['delta'] },
    )

    expect(result.skills.map((skill) => skill.name)).toEqual(['epsilon'])
  })

  test('Given 用户全局禁用名单 When 过滤 Then 不影响工作区与内置同名 Skill', () => {
    const roots = makeRoots()
    const result = runOverride(
      roots,
      [
        makeSkill(roots.workspaceRoot, 'alpha'),
        makeSkill(roots.globalRoot, 'alpha'),
        makeSkill(roots.globalRoot, 'epsilon'),
      ],
      { disabledUserSkillSlugs: ['alpha', 'epsilon'] },
    )

    expect(result.skills.map((skill) => `${skill.name}@${skill.baseDir}`)).toEqual([
      `alpha@${join(roots.workspaceRoot, 'alpha')}`,
    ])
  })

  test('Given 不在 Proma Skill 根目录内的 Skill When 过滤 Then 剔除', () => {
    const roots = makeRoots()
    const result = runOverride(roots, [makeSkill(roots.otherRoot, 'outside')])

    expect(result.skills).toEqual([])
  })
})
