/**
 * 多 Agent 委派树内“单写者”持久化候选记忆通道（Memory v2 P2 §6.3）。
 *
 * - 委派子会话无权调用 `MemoryUpdate`，改用 `MemoryPropose` 提交候选记忆；
 * - 持久化落盘在 `<workspaceMemoryDir>/.candidates/<parentSessionId>.jsonl`：
 *   1. `.candidates` 以 `.` 开头，被 `workspace-memory-change-watcher.ts` 与 `listProjectThemeNames` 自动忽略；
 *   2. 不依赖进程内有 200 条上限的 `DelegationRecord` Map，也不污染 `agent-sessions.json`；
 *   3. 主控异步唤醒（`buildCoordinatorAutoWakeMessage`）读取未消费候选，去重落盘后标记 `consumed`；
 *   4. 未及时吸收的候选由下一轮 Dreaming 兜底审阅与清理。
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { MemoryCandidateRecord } from '@proma/shared'
import { peekWorkspaceMemoryDirectory } from './memory-service'
import { writeTextFileAtomic } from './safe-file'

const CANDIDATES_DIR_NAME = '.candidates'
const MAX_RULE_CHARS = 800
const MAX_EVIDENCE_CHARS = 800
const MAX_PITFALL_CHARS = 600
const MAX_TARGET_CHARS = 120
const MAX_WAKE_PREVIEW_CANDIDATES = 8
/** 已消费/已忽略候选的保留时间；超期后由 GC 清理。 */
export const CANDIDATE_GC_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
/** 单个父会话候选文件的最大记录数；超出时优先丢弃最旧的已完结记录，再丢弃最旧的 pending。 */
export const MAX_CANDIDATES_PER_FILE = 300

export interface ProposeMemoryCandidateInput {
  workspaceSlug: string
  parentSessionId: string
  childSessionId: string
  delegationId?: string
  target?: string
  rule: string
  evidence: string
  pitfall?: string
}

function sanitizeSessionFileId(sessionId: string): string {
  const trimmed = sessionId.trim()
  if (!trimmed) throw new Error('parentSessionId 必填')
  return trimmed.replace(/[^a-zA-Z0-9._-]/g, '_')
}

export function getMemoryCandidatesDir(workspaceSlug: string): string {
  return join(peekWorkspaceMemoryDirectory(workspaceSlug), CANDIDATES_DIR_NAME)
}

export function getParentCandidatesFilePath(workspaceSlug: string, parentSessionId: string): string {
  return join(getMemoryCandidatesDir(workspaceSlug), `${sanitizeSessionFileId(parentSessionId)}.jsonl`)
}

function clipText(raw: string | undefined, maxChars: number): string {
  const value = (raw ?? '').trim().replace(/\r\n/g, '\n')
  if (value.length <= maxChars) return value
  return `${value.slice(0, Math.max(0, maxChars - 1))}…`
}

/**
 * 委派子会话追加写入一条持久化候选记忆。
 */
export function proposeMemoryCandidate(input: ProposeMemoryCandidateInput): MemoryCandidateRecord {
  const workspaceSlug = input.workspaceSlug.trim()
  if (!workspaceSlug) throw new Error('workspaceSlug 必填')

  const parentSessionId = input.parentSessionId.trim()
  if (!parentSessionId) throw new Error('parentSessionId 必填')

  const rule = clipText(input.rule, MAX_RULE_CHARS)
  if (!rule) throw new Error('rule 不能为空')

  const evidence = clipText(input.evidence, MAX_EVIDENCE_CHARS)
  if (!evidence) throw new Error('evidence 不能为空')

  const target = clipText(input.target, MAX_TARGET_CHARS) || undefined
  const pitfall = clipText(input.pitfall, MAX_PITFALL_CHARS) || undefined

  const record: MemoryCandidateRecord = {
    candidateId: `cand_${randomUUID().slice(0, 12)}`,
    parentSessionId,
    workspaceSlug,
    ...(input.delegationId?.trim() ? { delegationId: input.delegationId.trim() } : {}),
    childSessionId: input.childSessionId.trim(),
    ...(target ? { target } : {}),
    rule,
    evidence,
    ...(pitfall ? { pitfall } : {}),
    createdAt: Date.now(),
    status: 'pending',
  }

  const filePath = getParentCandidatesFilePath(workspaceSlug, parentSessionId)
  mkdirSync(getMemoryCandidatesDir(workspaceSlug), { recursive: true })
  appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf-8')
  // 追加式写入保持低开销；每次追加后顺手做一次轻量 GC，防止候选文件无限增长。
  try { gcMemoryCandidates(workspaceSlug) } catch { /* ignore */ }
  return record
}

function readCandidatesFile(filePath: string): MemoryCandidateRecord[] {
  if (!existsSync(filePath)) return []
  let raw = ''
  try {
    raw = readFileSync(filePath, 'utf-8')
  } catch {
    return []
  }

  const byId = new Map<string, MemoryCandidateRecord>()
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      const parsed = JSON.parse(line) as MemoryCandidateRecord
      if (parsed && typeof parsed.candidateId === 'string' && parsed.candidateId) {
        byId.set(parsed.candidateId, parsed)
      }
    } catch {
      continue
    }
  }
  return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt)
}

/**
 * 列出指定父会话（或整个工作区）尚未被主控消费的候选记忆。
 */
export function listPendingMemoryCandidates(
  workspaceSlug: string,
  parentSessionId?: string,
): MemoryCandidateRecord[] {
  const slug = workspaceSlug.trim()
  if (!slug) return []

  if (parentSessionId?.trim()) {
    const filePath = getParentCandidatesFilePath(slug, parentSessionId)
    return readCandidatesFile(filePath).filter((item) => item.status === 'pending')
  }

  const dir = getMemoryCandidatesDir(slug)
  if (!existsSync(dir)) return []
  const results: MemoryCandidateRecord[] = []
  let entries: string[] = []
  try {
    entries = readdirSync(dir).filter((name) => name.endsWith('.jsonl'))
  } catch {
    return []
  }
  for (const name of entries) {
    for (const item of readCandidatesFile(join(dir, name))) {
      if (item.status === 'pending') results.push(item)
    }
  }
  return results.sort((a, b) => a.createdAt - b.createdAt)
}

/**
 * 将主控已吸收或忽略的候选记忆标记为 `consumed` / `dismissed` 并压缩回写 JSONL。
 */
export function markMemoryCandidatesStatus(
  workspaceSlug: string,
  parentSessionId: string,
  candidateIds: string[],
  status: 'consumed' | 'dismissed' = 'consumed',
): { updatedCount: number; remainingPendingCount: number } {
  const slug = workspaceSlug.trim()
  if (!slug || !parentSessionId.trim() || candidateIds.length === 0) {
    return { updatedCount: 0, remainingPendingCount: 0 }
  }

  const filePath = getParentCandidatesFilePath(slug, parentSessionId)
  const records = readCandidatesFile(filePath)
  if (records.length === 0) return { updatedCount: 0, remainingPendingCount: 0 }

  const targetIds = new Set(candidateIds.map((id) => id.trim()).filter(Boolean))
  const now = Date.now()
  let updatedCount = 0

  const nextRecords = records.map((record) => {
    if (!targetIds.has(record.candidateId) || record.status !== 'pending') {
      return record
    }
    updatedCount += 1
    return {
      ...record,
      status,
      consumedAt: now,
    }
  })

  if (updatedCount > 0) {
    const content = nextRecords.map((item) => JSON.stringify(item)).join('\n')
    // 压缩回写走 safe-file 原子写，避免直接 writeFileSync 截断或崩溃时丢记录。
    writeTextFileAtomic(filePath, content ? `${content}\n` : '')
  }

  const remainingPendingCount = nextRecords.filter((item) => item.status === 'pending').length
  return { updatedCount, remainingPendingCount }
}

/**
 * 清理工作区 `.candidates/` 下的过期记录与超量记录。
 * - 已完结（consumed/dismissed）超过 30 天的记录删除；
 * - 单文件超过 MAX_CANDIDATES_PER_FILE 时，优先丢弃最旧的已完结记录，再丢弃最旧的 pending；
 * - 空文件直接删除。
 */
export function gcMemoryCandidates(workspaceSlug: string, now = Date.now()): number {
  const slug = workspaceSlug.trim()
  if (!slug) return 0
  const dir = getMemoryCandidatesDir(slug)
  if (!existsSync(dir)) return 0

  let entries: string[] = []
  try {
    entries = readdirSync(dir).filter((name) => name.endsWith('.jsonl'))
  } catch {
    return 0
  }

  let removed = 0
  for (const name of entries) {
    const filePath = join(dir, name)
    try {
      if (statSync(filePath).size === 0) {
        rmSync(filePath, { force: true })
        continue
      }
    } catch {
      continue
    }

    const records = readCandidatesFile(filePath)
    if (records.length === 0) continue

    const kept = records.filter((record) => {
      if (record.status === 'pending') return true
      const finishedAt = record.consumedAt ?? record.createdAt
      if (now - finishedAt <= CANDIDATE_GC_MAX_AGE_MS) return true
      removed += 1
      return false
    })

    if (kept.length > MAX_CANDIDATES_PER_FILE) {
      const overflow = kept.length - MAX_CANDIDATES_PER_FILE
      // 优先淘汰已完结的最旧记录；仍超量时再淘汰最旧的 pending。
      const ordered = [...kept].sort((a, b) => {
        const aTerminal = a.status !== 'pending' ? 0 : 1
        const bTerminal = b.status !== 'pending' ? 0 : 1
        if (aTerminal !== bTerminal) return aTerminal - bTerminal
        return a.createdAt - b.createdAt
      })
      const dropIds = new Set(ordered.slice(0, overflow).map((item) => item.candidateId))
      removed += dropIds.size
      const filtered = kept.filter((item) => !dropIds.has(item.candidateId))
      kept.length = 0
      kept.push(...filtered)
    }

    if (kept.length === 0) {
      try {
        rmSync(filePath, { force: true })
      } catch { /* ignore */ }
      continue
    }

    if (kept.length !== records.length) {
      const content = kept.sort((a, b) => a.createdAt - b.createdAt).map((item) => JSON.stringify(item)).join('\n')
      writeTextFileAtomic(filePath, `${content}\n`)
    }
  }
  return removed
}

/**
 * 为主控异步唤醒消息（`buildCoordinatorAutoWakeMessage`）格式化未消费的候选记忆摘要。
 */
export function formatPendingCandidatesForWake(
  workspaceSlug: string,
  parentSessionId: string,
): string | null {
  const pending = listPendingMemoryCandidates(workspaceSlug, parentSessionId)
  if (pending.length === 0) return null

  const shown = pending.slice(-MAX_WAKE_PREVIEW_CANDIDATES)
  const folded = pending.length - shown.length
  const lines: string[] = [
    `### 子 Agent 提交的待吸收记忆候选（${pending.length} 条，请去重核实后用 MemoryUpdate 落盘，并调用 ConsumeMemoryCandidates 标记已消费）`,
  ]
  if (folded > 0) {
    lines.push(`- 另有 ${folded} 条更早候选未展开，将在后续整理中保留。`)
  }
  for (const item of shown) {
    const targetPart = item.target ? ` [建议目标: ${item.target}]` : ''
    const pitfallPart = item.pitfall ? ` | 避坑: ${item.pitfall}` : ''
    lines.push(
      `- (${item.candidateId})${targetPart} 规则: ${item.rule} | 证据: ${item.evidence}${pitfallPart}`,
    )
  }
  return lines.join('\n')
}
