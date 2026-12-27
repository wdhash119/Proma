/**
 * 运行时 Skill 过滤与优先级合并（纯函数，便于单测）
 *
 * Pi 资源加载器按传入路径顺序加载 Skill（先加载者按 name 胜出），Proma 在其上再收口：
 * - 只保留允许的 Proma Skill 根目录（工作区、内置共享根、用户全局）；
 * - 优先级：工作区本地（active）> 内置共享只读根 > 用户全局；
 * - 同一 slug 以高优先级来源为准；高优先级来源被禁用时也不会回退到低优先级同名 Skill；
 * - 工作区 local Skill 停用（skills-inactive/）时，同名内置与用户全局 Skill 也被遮蔽；
 * - 分别应用用户全局禁用名单（AppSettings）、内置按工作区禁用名单（config.json）。
 */

import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'
import { getBundledDefaultSkillsDir, getUserAgentsSkillsDir } from './config-paths'
import { isDisabledRootSkill, isDisabledUserGlobalSkill } from './user-global-skill-filter'

export interface SkillLoadResult {
  skills: Array<{ name: string; filePath: string; baseDir: string; description?: string }>
  diagnostics: Array<{ type: 'error' | 'warn'; path?: string; message: string }>
}

export interface SkillOverrideOptions {
  additionalSkillPaths?: string[]
  disabledUserSkillSlugs?: string[]
  disabledDefaultSkillSlugs?: string[]
  disabledWorkspaceSkillSlugs?: string[]
}

function realpathIfExists(path: string): string | undefined {
  try {
    return realpathSync.native(path)
  } catch {
    return undefined
  }
}

function findNearestExistingPath(path: string): string | undefined {
  let current = path
  while (true) {
    try {
      lstatSync(current)
      return current
    } catch {
      const parent = dirname(current)
      if (parent === current) return undefined
      current = parent
    }
  }
}

/** 解析路径的真实位置；目标尚未存在时沿最近的已存在父目录解析，防止符号链接逃逸。 */
export function resolveGuardedRealPath(path: string): string {
  const resolved = resolve(path)
  const exact = realpathIfExists(resolved)
  if (exact) return exact

  const nearestExisting = findNearestExistingPath(resolved)
  if (!nearestExisting) return resolved

  const nearestReal = realpathIfExists(nearestExisting)
  if (!nearestReal) return resolved

  const tail = relative(nearestExisting, resolved)
  return tail ? resolve(nearestReal, tail) : nearestReal
}

export function isPathWithinRoot(path: string, root: string): boolean {
  if (path === root) return true
  const rel = relative(root, path)
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel)
}

function buildAllowedSkillRoots(additionalSkillPaths: string[] | undefined): string[] {
  return (additionalSkillPaths ?? [])
    .map((path) => resolveGuardedRealPath(path))
    .filter((path, index, arr) => arr.indexOf(path) === index)
}

function isPromaSkillPath(path: string | undefined, allowedRoots: string[]): boolean {
  if (!path || allowedRoots.length === 0) return false
  const guardedPath = resolveGuardedRealPath(path)
  return allowedRoots.some((root) => isPathWithinRoot(guardedPath, root))
}

export function createPromaSkillsOverride(
  options: SkillOverrideOptions,
): (base: SkillLoadResult) => SkillLoadResult {
  const allowedRoots = buildAllowedSkillRoots(options.additionalSkillPaths)
  const disabledUserSlugs = new Set(options.disabledUserSkillSlugs ?? [])
  const disabledDefaultSlugs = new Set(options.disabledDefaultSkillSlugs ?? [])
  const disabledWorkspaceSlugs = new Set(options.disabledWorkspaceSkillSlugs ?? [])

  // 用户全局根目录固定为 ~/.AGENTS/skills（与 config-paths 同一来源）；
  // 名单非空时再按目录归属过滤，避免给所有 Skill 增加无谓比较。
  const userGlobalRoot = disabledUserSlugs.size > 0 ? resolveGuardedRealPath(getUserAgentsSkillsDir()) : undefined
  const bundledRoot = disabledDefaultSlugs.size > 0
    ? (() => {
        const dir = getBundledDefaultSkillsDir()
        return dir ? resolveGuardedRealPath(dir) : undefined
      })()
    : undefined

  const isDisabledSkill = (skill: SkillLoadResult['skills'][number]): boolean => {
    const baseDir = resolveGuardedRealPath(skill.baseDir || dirname(skill.filePath))
    if (userGlobalRoot && isDisabledUserGlobalSkill(baseDir, userGlobalRoot, disabledUserSlugs)) {
      return true
    }
    return bundledRoot !== undefined && isDisabledRootSkill(baseDir, bundledRoot, disabledDefaultSlugs)
  }

  return (base) => {
    const skills: SkillLoadResult['skills'] = []
    const seenSlugs = new Set<string>()
    for (const skill of base.skills) {
      if (!isPromaSkillPath(skill.filePath, allowedRoots) && !isPromaSkillPath(skill.baseDir, allowedRoots)) continue
      const slug = basename(skill.baseDir || dirname(skill.filePath))
      // 本地 Skill 停用时，同 slug 的共享内置/用户全局 Skill 一并遮蔽，避免界面显示停用但运行时被回退注入。
      if (disabledWorkspaceSlugs.has(slug)) continue
      // 同一 slug 以先加载（高优先级根）的来源为准：即使高优先级来源被禁用，
      // 也由它占用该 slug，不回退到较低优先级的同名 Skill。
      if (seenSlugs.has(slug)) continue
      seenSlugs.add(slug)
      if (isDisabledSkill(skill)) continue
      skills.push(skill)
    }
    return {
      skills,
      diagnostics: base.diagnostics.filter((diagnostic) => isPromaSkillPath(diagnostic.path, allowedRoots)),
    }
  }
}
