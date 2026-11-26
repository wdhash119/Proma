/**
 * Agent 绑定 worktree 的授权判定
 *
 * 本地项目的「授权根」常常只是包含仓库的父目录（用户在仓库的上一级选择了
 * 项目文件夹，真实仓库在其子目录里）。原先的判定只用 git 向上回溯主仓库
 * （`git rev-parse --git-common-dir` 只会走祖先目录），这种布局下永远解析不到
 * 主仓库，`SelectWorktree` 于是必然被拒。这里做两处修正：
 *
 * 1. 仓库解析改为双向：授权根自己不在仓库里时，向下扫描其子目录里的仓库根，
 *    并把 linked worktree 归一到它的主仓库再比较。
 * 2. 允许「linked worktree 目录本身已落在授权根内」直接通过。这类目录的读写
 *    本来就被文件访问规则放行（走路径前缀），绑定它不构成扩权；放在授权根
 *    之外的 worktree 仍然要求主仓库可回溯到已授权或已登记仓库。
 */
import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { normalizePathForCompare } from '@proma/shared'
import { findAllGitRoots, getMainRepoRoot, normalizeGitRoot } from './git-diff-service'

/** 判定通过所依据的规则，便于调用方给出可定位的失败原因。 */
export type WorktreeAuthorizationMatch =
  | 'worktree-under-authorized-root'
  | 'authorized-repo'
  | 'registered-repo'

export interface WorktreeAuthorizationResult {
  authorized: boolean
  matchedBy?: WorktreeAuthorizationMatch
  /** 由会话授权根解析出的主仓库根；判定失败时用于提示授权缺口。 */
  authorizedMainRepoRoots: string[]
  /** 由工作区已登记仓库解析出的主仓库根；未读取过时为空。 */
  registeredMainRepoRoots: string[]
}

export interface AgentWorktreeAuthorizationInput {
  /** 待绑定的 linked worktree 路径（绝对路径，允许未解析 symlink） */
  worktreePath: string
  /** 该 worktree 的主仓库根 */
  mainRepoRoot: string
  /** 当前会话的授权根：Agent cwd + 附加目录 */
  authorizedRoots: string[]
  /**
   * 兜底数据源：工作区级已登记的仓库目录。用 thunk 传入，只有在授权根里
   * 解析不到主仓库时才调用，避免为常见情况去读磁盘配置。
   */
  loadRegisteredRepoRoots?: () => Promise<string[]>
}

export interface DedupedGitRepoRoot {
  /** 对外可用的仓库目录；同一主仓库有多个来源时优先主仓库自身，其次其 linked worktree */
  repoRoot: string
  /** 归一化后的主仓库根，用于跨来源去重 */
  mainRepoRoot: string
}

/** 解析成可比较的绝对路径：尽量跟随 symlink，再统一分隔符。 */
function comparablePath(path: string): string {
  const absolute = resolve(path)
  try {
    return normalizePathForCompare(realpathSync(absolute))
  } catch {
    return normalizePathForCompare(absolute)
  }
}

function isWithinRoot(path: string, root: string): boolean {
  if (path === root) return true
  const rel = relative(root, path)
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * 把若干 git 仓库根按主仓库归并。
 *
 * 从项目根向下扫描会把 `.worktrees/*` 也算成独立仓库，不合并就会让同一个仓库
 * 的每个 worktree 都作为单独条目出现在 worktree 仓库列表里。
 */
export async function dedupeGitRootsByMainRepo(roots: string[]): Promise<DedupedGitRepoRoot[]> {
  const byMainRepo = new Map<string, DedupedGitRepoRoot>()

  for (const root of roots) {
    const repoRoot = normalizeGitRoot(root)
    const main = await getMainRepoRoot(repoRoot)
    const mainRepoRoot = main ? normalizeGitRoot(main) : repoRoot
    const existing = byMainRepo.get(mainRepoRoot)
    // 主仓库自身优先于它的 linked worktree；都没有时保留先出现的
    if (!existing || repoRoot === mainRepoRoot) {
      byMainRepo.set(mainRepoRoot, { repoRoot, mainRepoRoot })
    }
  }

  return Array.from(byMainRepo.values())
}

/**
 * 收集目录对应的 git 仓库根：每个目录先向上回溯（目录本身在仓库内），再向下
 * 扫描子目录（仓库位于其下一层）；linked worktree 归一到它的主仓库。结果去重。
 */
export async function collectRepoRootsFromDirs(dirs: string[]): Promise<DedupedGitRepoRoot[]> {
  const candidates: string[] = []
  for (const dir of dirs) {
    const trimmed = typeof dir === 'string' ? dir.trim() : ''
    if (!trimmed) continue
    try {
      candidates.push(...(await findAllGitRoots(trimmed)))
    } catch {
      // 目录不可读或不存在时跳过该来源，不影响其它授权根
      continue
    }
  }
  return dedupeGitRootsByMainRepo(candidates)
}

/** 收集目录对应的主仓库根（已归一、去重），语义同 `collectRepoRootsFromDirs`。 */
export async function collectMainRepoRootsFromDirs(dirs: string[]): Promise<string[]> {
  const repos = await collectRepoRootsFromDirs(dirs)
  return repos.map((repo) => repo.mainRepoRoot)
}

/**
 * 判定 Agent 能否把一个 linked worktree 绑定为会话活动目录。
 *
 * 依次尝试三条规则，命中即通过：worktree 目录落在授权根内 → worktree 主仓库可
 * 由授权根双向解析得到 → worktree 主仓库属于工作区已登记仓库。
 */
export async function isAgentWorktreeBindingAuthorized(
  input: AgentWorktreeAuthorizationInput,
): Promise<WorktreeAuthorizationResult> {
  const worktreePath = comparablePath(input.worktreePath)
  const targetMainRepo = normalizeGitRoot(input.mainRepoRoot)
  const authorizedRoots = (input.authorizedRoots ?? []).filter(
    (root): root is string => typeof root === 'string' && root.trim().length > 0,
  )

  // 1. worktree 已在授权根内：文件访问本来就被放行，绑定不扩权
  if (authorizedRoots.some((root) => isWithinRoot(worktreePath, comparablePath(root)))) {
    return {
      authorized: true,
      matchedBy: 'worktree-under-authorized-root',
      authorizedMainRepoRoots: [],
      registeredMainRepoRoots: [],
    }
  }

  // 2. 授权根双向解析出的主仓库（覆盖「项目根只是仓库父目录」的嵌套布局）
  const authorizedMainRepoRoots = await collectMainRepoRootsFromDirs(authorizedRoots)
  if (authorizedMainRepoRoots.includes(targetMainRepo)) {
    return {
      authorized: true,
      matchedBy: 'authorized-repo',
      authorizedMainRepoRoots,
      registeredMainRepoRoots: [],
    }
  }

  // 3. 工作区已登记仓库兜底（仓库不在任何授权根内时的既有通道）
  const registeredMainRepoRoots = input.loadRegisteredRepoRoots
    ? await collectMainRepoRootsFromDirs(await input.loadRegisteredRepoRoots())
    : []
  if (registeredMainRepoRoots.includes(targetMainRepo)) {
    return {
      authorized: true,
      matchedBy: 'registered-repo',
      authorizedMainRepoRoots,
      registeredMainRepoRoots,
    }
  }

  return { authorized: false, authorizedMainRepoRoots, registeredMainRepoRoots }
}
