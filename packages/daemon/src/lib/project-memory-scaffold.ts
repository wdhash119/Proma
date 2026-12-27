/**
 * 项目记忆脚手架与遗留受管块只读检测/剥离工具。
 *
 * 分工：
 * - 本模块负责在 `~/.proma/` 内建立真实记忆脚手架，并提供遗留受管块的只读检测与剥离辅助；
 * - 不再自动创建或改写项目根 `AGENTS.md`（项目根保持跨工具可移植，严禁写入本机绝对路径或 Proma 私有注释块）；
 * - `memory-service.ts` 负责正文的单条维护、检索与历史版本。
 */

import { lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getGlobalMemoryFilePath, getWorkspaceMemoryDirectory, MAX_MEMORY_FILE_BYTES, PROJECT_INDEX_TARGET } from './memory-service'
import { writeTextFileAtomic } from './safe-file'

/** 一次项目能力维护的作用域。 */
export interface ProjectMemoryContext {
  /** 用户已授权的项目根；不得向上越界。 */
  projectRoot: string
  /** 当前工作区 slug，决定项目记忆目录。 */
  workspaceSlug: string
}

interface ProjectMemoryPaths {
  /** 全局画像文件绝对路径。 */
  profile: string
  /** 项目记忆索引绝对路径。 */
  index: string
}

/** 遗留受管块检测结果（供健康诊断与一键清理复用）。 */
export interface LegacyManagedBlocksDetection {
  hasMemoryBlock: boolean
  hasKnowledgeBlock: boolean
}

/** 遗留受管块正则：成对匹配，避免跨标签误吞用户正文。 */
const MEMORY_BLOCK_SOURCE = '<!-- proma:memory:start -->[\\s\\S]*?<!-- proma:memory:end -->'
const KNOWLEDGE_BLOCK_SOURCE = '<!-- proma:knowledge-maintenance:start -->[\\s\\S]*?<!-- proma:knowledge-maintenance:end -->'

/** 全局画像的初始脚手架：说明用途，不写入任何未经核验的用户事实。 */
const PROFILE_SCAFFOLD = `# 全局用户画像

此文件记录换个新项目也成立的个人背景与跨项目稳定偏好；每条例出来源与核验时间，不编造事实。

## 事实

`

/** 项目索引的初始脚手架：说明三层架构，不预置任何结论。 */
const INDEX_SCAFFOLD = `# 项目记忆索引

此文件维护主题入口和适用条件；详细内容按需读取。全局画像由运行时独立加载。

## 主题

暂无已确认的项目记忆。
`

/** 项目记忆的两条绝对路径。 */
export function getProjectMemoryPaths(ctx: ProjectMemoryContext): ProjectMemoryPaths {
  return {
    profile: getGlobalMemoryFilePath(),
    index: join(getWorkspaceMemoryDirectory(ctx.workspaceSlug), PROJECT_INDEX_TARGET),
  }
}

/**
 * 读取用于判断是否需要脚手架的文本文件。
 *
 * 只有「不存在」或「明确为空」才返回 undefined，允许调用方建立脚手架；
 * 符号链接、非普通文件、超过 512 KiB 或读取失败一律抛错——绝不能把读不到
 * 的用户内容当成空文件静默重建。阈值与记忆服务、规则检查保持一致。
 */
function readTextFile(path: string): string | undefined {
  let stats
  try {
    stats = lstatSync(path)
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return undefined
    throw error
  }
  if (stats.isSymbolicLink()) throw new Error(`拒绝读写符号链接：${path}`)
  if (!stats.isFile()) throw new Error(`路径不是普通文件，不能安全初始化：${path}`)
  if (stats.size === 0) return undefined
  if (stats.size > MAX_MEMORY_FILE_BYTES) {
    throw new Error(`文件超过 ${MAX_MEMORY_FILE_BYTES / 1024} KiB，不能自动覆盖：${path}`)
  }
  return readFileSync(path, 'utf8')
}

/**
 * 确保全局画像与项目索引存在且具备真实脚手架。
 *
 * 返回本次实际创建的文件，供上层判断 `changed`；已存在且非空的文件绝不覆盖，
 * 符号链接、非普通文件、超大文件或读取失败时直接抛错中止，不做隐式重建。
 */
export function ensureMemoryFiles(ctx: ProjectMemoryContext): ProjectMemoryPaths & { created: string[] } {
  const paths = getProjectMemoryPaths(ctx)
  const created: string[] = []

  if (!readTextFile(paths.profile)) {
    mkdirSync(dirname(paths.profile), { recursive: true })
    writeTextFileAtomic(paths.profile, PROFILE_SCAFFOLD)
    created.push(paths.profile)
  }

  if (!readTextFile(paths.index)) {
    mkdirSync(dirname(paths.index), { recursive: true })
    writeTextFileAtomic(paths.index, INDEX_SCAFFOLD)
    created.push(paths.index)
  }

  return { ...paths, created }
}

/**
 * 纯只读检测正文是否包含历史版本写入的 Proma 受管注释块。
 * 供阶段 2 健康诊断与一键清理提案复用。
 */
export function detectLegacyManagedBlocks(content: string): LegacyManagedBlocksDetection {
  return {
    hasMemoryBlock: new RegExp(MEMORY_BLOCK_SOURCE).test(content),
    hasKnowledgeBlock: new RegExp(KNOWLEDGE_BLOCK_SOURCE).test(content),
  }
}

/**
 * 纯只读移除正文中的 `proma:memory` 与 `proma:knowledge-maintenance` 受管注释块，
 * 规整移除后遗留的多余空行，输出以单个 `\n` 结尾；仅剩空白时返回空串。
 */
export function stripLegacyManagedBlocks(content: string): string {
  const stripped = content
    .replace(new RegExp(MEMORY_BLOCK_SOURCE, 'g'), '')
    .replace(new RegExp(KNOWLEDGE_BLOCK_SOURCE, 'g'), '')
    .replace(/\r\n/g, '\n')
    .replace(/\n(?:[ \t]*\n){2,}/g, '\n\n')
    .replace(/^(?:[ \t]*\n)+/, '')
    .replace(/(?:\n[ \t]*)+$/, '')
  return stripped.trim() === '' ? '' : `${stripped}\n`
}

/** 兼容别名：移除遗留受管块后的正文，用于字符预算统计。 */
export const stripMemoryAssociation = stripLegacyManagedBlocks

/**
 * 记忆写入的进程内串行锁。
 *
 * 同一次会话里并发调用多个记忆工具时，避免两个写入读到同一 revision 后互相覆盖。
 * 只解决单进程并发；跨进程仍由 revision 乐观锁兜底。
 */
const writeChains = new Map<string, Promise<unknown>>()

export async function withMemoryWriteLock<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
  const previous = writeChains.get(key) ?? Promise.resolve()
  const next = previous.then(fn, fn)
  // 记录链尾但不让它变成未处理的 rejection，并在 finally 中比对同一个 tail 引用以便及时清理。
  const tail = next.catch(() => undefined)
  writeChains.set(key, tail)
  try {
    return await next
  } finally {
    if (writeChains.get(key) === tail) {
      writeChains.delete(key)
    }
  }
}

/** 供测试清理锁状态。 */
export function resetMemoryWriteLocksForTesting(): void {
  writeChains.clear()
}

/** 供测试检查当前活跃写锁键数量。 */
export function getActiveMemoryWriteLockCountForTesting(): number {
  return writeChains.size
}
