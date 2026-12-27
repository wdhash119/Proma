/**
 * 项目地图（项目根 `AGENTS.md`）的读取与复查记录原语。
 *
 * 「项目地图」指项目根那一份常驻 `AGENTS.md`：它记录不看就会在本项目犯错的
 * 子项目结构、常用命令与红线。这里负责两件事：
 * 1. 读出内容、字符数、revision，并判断是否需要复查；
 * 2. 记录「实际完成复查」的时间（写 Proma 元数据，不碰文件 mtime）。
 *
 * 字符数一律排除遗留 `proma:*` 受管块，避免把历史脚手架算进预算。
 */

import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { ProjectMapHealthStatus, ProjectMapHealthSummary } from '@proma/shared'
import { detectLegacyManagedBlocks, stripLegacyManagedBlocks } from './project-memory-scaffold'
import { inspectLegacyProjectInstructions } from './project-instruction-inspect'
import { writeJsonFileAtomic } from './safe-file'

/** 计算项目地图正文哈希（仅依赖正文内容，不含 mtime，避免仅 touch 误报冲突）。 */
export function hashProjectMapContent(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

/** 项目地图复查间隔：一周。 */
export const PROJECT_MAP_REVIEW_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000
/** 常驻项目护栏的字符预算（非空白字符）。 */
export const PROJECT_MAP_MAX_CHARS = 4000
/** 低于该字符数视为描述不足，需在本轮补全。 */
export const PROJECT_MAP_MIN_CHARS = 200

type ProjectMapStatus = '已存在' | '待完善' | '缺失' | '不可安全修改'

interface ProjectMapSnapshot {
  /** 期望路径：总是项目根下的 AGENTS.md。 */
  path: string
  status: ProjectMapStatus
  content?: string
  /** 去掉记忆关联块后的非空白字符数。 */
  characterCount?: number
  modifiedAt?: number
  /** 内容哈希；用于复查记录的乐观校验。 */
  revision?: string
}

interface ProjectMapReviewState extends ProjectMapSnapshot {
  /** 上一次实际完成复查的时间（仅当 revision 仍匹配时有效）。 */
  checkedAt?: number
  /** 距离最近一次「修改或实际复查」是否已超过复查间隔。 */
  reviewDue: boolean
}

interface ProjectMapReviewRecord {
  checkedAt: number
  revision: string
  summary: string
}

function countChars(content: string): number {
  return Array.from(content.replace(/\s/g, '')).length
}

/**
 * 读取项目地图。
 *
 * 只认项目根下的 `AGENTS.md` / `AGENTS.MD`，不向上越界；符号链接、目录等
 * 非普通文件一律标记「不可安全修改」，交由用户处理，不尝试改写。
 */
export function inspectProjectMap(projectRoot: string): ProjectMapSnapshot {
  for (const name of ['AGENTS.md', 'AGENTS.MD'] as const) {
    const path = join(projectRoot, name)
    try {
      const stats = lstatSync(path)
      if (!stats.isFile()) return { path, status: '不可安全修改' }
      const content = readFileSync(path, 'utf8')
      const projectContent = stripLegacyManagedBlocks(content)
      const characterCount = countChars(projectContent)
      return {
        path,
        content,
        characterCount,
        modifiedAt: stats.mtimeMs,
        status: characterCount < PROJECT_MAP_MIN_CHARS ? '待完善' : '已存在',
        revision: createHash('sha256').update(`${name}\0${stats.mtimeMs}\0${content}`).digest('hex'),
      }
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') {
        return { path, status: '不可安全修改' }
      }
    }
  }
  return { path: join(projectRoot, 'AGENTS.md'), status: '缺失' }
}

/** 复查记录的落盘路径；按项目根真实路径做 key，避免中文与大小写差异。 */
function reviewRecordPath(workspaceRoot: string, projectRoot: string): string {
  let identity = resolve(projectRoot)
  try {
    identity = realpathSync.native(projectRoot)
  } catch { /* 项目根可能已删除，仍用 resolve 结果作为 key */ }
  const key = createHash('sha256').update(identity).digest('hex')
  return join(workspaceRoot, 'project-map-reviews', `${key}.json`)
}

/** 读取项目地图与复查状态；记录仅在 revision 匹配当前内容时生效。 */
export function readProjectMapReviewState(
  workspaceRoot: string,
  projectRoot: string,
  now = Date.now(),
): ProjectMapReviewState {
  const map = inspectProjectMap(projectRoot)
  let checkedAt: number | undefined
  try {
    const record = JSON.parse(readFileSync(reviewRecordPath(workspaceRoot, projectRoot), 'utf8')) as unknown
    if (
      record && typeof record === 'object'
      && 'revision' in record && record.revision === map.revision
      && 'checkedAt' in record && typeof record.checkedAt === 'number'
      && Number.isFinite(record.checkedAt) && record.checkedAt > 0 && record.checkedAt <= now
    ) {
      checkedAt = record.checkedAt
    }
  } catch { /* 无记录或记录损坏时按未复查处理 */ }

  return {
    ...map,
    checkedAt,
    // 文件从未修改过（缺失/不可改）时不算逾期，避免对空项目反复提醒。
    reviewDue: map.modifiedAt !== undefined
      && now - Math.max(map.modifiedAt, checkedAt ?? 0) > PROJECT_MAP_REVIEW_INTERVAL_MS,
  }
}

/**
 * 记录一次实际完成的复查。
 *
 * 必须带当前 revision：文件在此之后被改动时记录立即失效，
 * 也禁止用 `touch` 或改写 `AGENTS.md` 日期来伪造复查时间。
 */
export function completeProjectMapReview(
  workspaceRoot: string,
  projectRoot: string,
  revision: string,
  summary: string,
  now = Date.now(),
): ProjectMapReviewRecord {
  if (!summary.trim()) {
    throw new Error('请说明实际核验的内容、依据以及更新或无需更新的结论。')
  }
  const map = inspectProjectMap(projectRoot)
  if (!map.revision || map.status === '不可安全修改') {
    throw new Error('项目地图缺失或不可安全修改，不能记录检查完成。')
  }
  if (map.revision !== revision) {
    throw new Error('AGENTS.md 已发生变化，请重新读取并核验后再记录检查完成。')
  }
  const record: ProjectMapReviewRecord = { checkedAt: now, revision, summary: summary.trim() }
  const path = reviewRecordPath(workspaceRoot, projectRoot)
  mkdirSync(dirname(path), { recursive: true })
  writeJsonFileAtomic(path, record)
  return record
}

/** 检测项目根是否存在普通文件形态的 CLAUDE.md / CLAUDE.MD。 */
function hasRegularLegacyClaudeMd(projectRoot: string): boolean {
  for (const name of ['CLAUDE.md', 'CLAUDE.MD'] as const) {
    try {
      if (lstatSync(join(projectRoot, name)).isFile()) return true
    } catch { /* 不存在或不可读取时按不存在处理 */ }
  }
  return false
}

/**
 * 只读诊断项目根 AGENTS.md 的健康度。
 *
 * 状态优先级：`unwritable` > `missing` > `empty` > `too_short` > `over_budget` > `review_due` > `healthy`。
 * 返回的 `revision` 仅基于正文 `sha256(content ?? '')`，不含 mtime。
 */
export function inspectProjectMapHealth(
  workspaceSlug: string,
  workspaceRoot: string,
  projectRoot: string,
  now = Date.now(),
): ProjectMapHealthSummary {
  const state = readProjectMapReviewState(workspaceRoot, projectRoot, now)
  const content = state.content ?? ''
  const exists = state.status !== '缺失' && state.status !== '不可安全修改'
  const characterCount = exists ? (state.characterCount ?? 0) : 0
  const legacyBlocks = exists
    ? detectLegacyManagedBlocks(content)
    : { hasMemoryBlock: false, hasKnowledgeBlock: false }

  let status: ProjectMapHealthStatus
  if (state.status === '不可安全修改') {
    status = 'unwritable'
  } else if (state.status === '缺失') {
    status = 'missing'
  } else if (characterCount === 0) {
    status = 'empty'
  } else if (characterCount < PROJECT_MAP_MIN_CHARS) {
    status = 'too_short'
  } else if (characterCount > PROJECT_MAP_MAX_CHARS) {
    status = 'over_budget'
  } else if (state.reviewDue) {
    status = 'review_due'
  } else {
    status = 'healthy'
  }

  const hasValidAgents = exists && status !== 'empty' && status !== 'too_short'
  const hasLegacyClaudeMd = !hasValidAgents && hasRegularLegacyClaudeMd(projectRoot)
  const legacyOuter = inspectLegacyProjectInstructions({
    workspaceSlug,
    workspaceRoot,
    projectRoot,
  })
  const legacyOuterAgentsPaths = legacyOuter.sources.map((source) => source.path)

  return {
    workspaceSlug,
    projectRoot,
    path: state.path,
    exists,
    status,
    characterCount,
    budgetChars: PROJECT_MAP_MAX_CHARS,
    minChars: PROJECT_MAP_MIN_CHARS,
    ...(state.modifiedAt !== undefined ? { modifiedAt: state.modifiedAt } : {}),
    ...(state.checkedAt !== undefined ? { checkedAt: state.checkedAt } : {}),
    reviewDue: state.reviewDue,
    ...(exists ? { revision: hashProjectMapContent(content) } : {}),
    legacyBlocks,
    hasLegacyClaudeMd,
    legacyOuterAgentsPaths,
  }
}
