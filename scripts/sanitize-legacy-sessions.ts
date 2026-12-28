#!/usr/bin/env bun
/**
 * 一次性迁移脚本：清理历史 Agent 会话 JSONL 中未剥离的内嵌 base64 图片与超长文本。
 *
 * 背景：早期 sanitizeOversizedMessage 只识别 Anthropic 形状的 `source.data` 图片块，
 * Pi 运行时实际落盘的是块顶层 `data`，导致超限行里的图片从未被剥离。
 * 修复判定逻辑后，存量文件需要按同一写入路径判定回填清洗。
 *
 * 行为约定：
 * - 判定与写入路径完全一致：复用 agent-session-manager 的
 *   serializeSDKMessageForStorage（仅当该行序列化长度 > MAX_SDK_MESSAGE_LENGTH 才裁剪）；
 * - 逐行处理，未发生变化的行保持原字节；无任何变更的文件不写盘（幂等，可重复运行）；
 * - 写盘前把将改动的文件备份到同目录 `${file}.pre-sanitize.bak`（已存在不覆盖）；
 * - 跳过最近 5 分钟内被写入的文件（可能正被活动会话追加），并打印跳过列表；
 * - 保持 JSONL 的行切分与末尾换行；
 * - 支持 `--dry-run`（只统计与打印，不写盘、不备份）。
 *
 * 用法：
 *   bun scripts/sanitize-legacy-sessions.ts --dry-run
 *   bun scripts/sanitize-legacy-sessions.ts
 */

import { copyFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { getAgentSessionsDir } from '../packages/daemon/src/lib/config-paths'
import {
  MAX_SDK_MESSAGE_LENGTH,
  serializeSDKMessageForStorage,
} from '../packages/daemon/src/lib/agent-session-manager'
import { writeTextFileAtomic } from '../packages/daemon/src/lib/safe-file'
import type { SDKMessage } from '@proma/shared'

/** 最近写入保护窗口：避免和活动会话的追写竞争。 */
export const RECENT_WRITE_WINDOW_MS = 5 * 60 * 1000
/** 迁移前备份文件后缀（与被迁移文件同目录）。 */
export const BACKUP_SUFFIX = '.pre-sanitize.bak'

export interface SanitizedLineResult {
  /** 清洗后的行内容（无变更时即原字符串）。 */
  line: string
  /** 该行是否发生替换。 */
  changed: boolean
}

export interface SanitizedContentResult {
  /** 清洗后的整份 JSONL 内容（无变更时与输入相同）。 */
  content: string
  /** 发生替换的行数。 */
  changedLines: number
  /** 非空行总数。 */
  totalLines: number
}

/**
 * 按写入路径判定清洗单行 JSONL。
 *
 * - 空行与未超限行原样返回（不解析，避免对 50MB 级大文件做无谓 JSON.parse）；
 * - 损坏行原样保留，交给读取端既有的坏行跳过逻辑处理。
 */
export function sanitizeStoredLine(line: string): SanitizedLineResult {
  if (line.trim().length === 0) return { line, changed: false }
  // 与 serializeSDKMessageForStorage 的触发条件一致：只有超限行才会被裁剪
  if (line.length <= MAX_SDK_MESSAGE_LENGTH) return { line, changed: false }

  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return { line, changed: false }
  }

  const sanitized = serializeSDKMessageForStorage(parsed as SDKMessage)
  return sanitized === line ? { line, changed: false } : { line: sanitized, changed: true }
}

/** 清洗整份 JSONL 文本，保持原有行切分与末尾换行。 */
export function sanitizeJsonlContent(content: string): SanitizedContentResult {
  const lines = content.split('\n')
  let changedLines = 0
  let totalLines = 0
  const next = lines.map((line) => {
    if (line.trim().length > 0) totalLines += 1
    const result = sanitizeStoredLine(line)
    if (result.changed) changedLines += 1
    return result.line
  })
  return { content: next.join('\n'), changedLines, totalLines }
}

export interface MigrateOptions {
  /** 只统计并打印，不写盘、不备份。 */
  dryRun: boolean
  /** 最近写入保护窗口（毫秒），默认 5 分钟。 */
  recentWindowMs?: number
  /** 当前时间戳（毫秒），便于测试注入。 */
  now?: number
  /** 进度输出回调，默认 console.log。 */
}

export interface FileMigrationReport {
  name: string
  beforeBytes: number
  afterBytes: number
  totalLines: number
  changedLines: number
  wrote: boolean
  backupCreated: boolean
}

export interface SkippedFileReport {
  name: string
  mtimeMs: number
  sizeBytes: number
  reason: string
}

export interface MigrateSummary {
  dir: string
  dryRun: boolean
  totalJsonlFiles: number
  unchangedFiles: number
  failedFiles: string[]
  changedFiles: FileMigrationReport[]
  skippedRecent: SkippedFileReport[]
  /** 迁移前整个目录 *.jsonl 的总字节数（含跳过文件）。 */
  totalBeforeBytes: number
  /** 迁移后整个目录 *.jsonl 的总字节数（含跳过文件）。 */
  totalAfterBytes: number
  changedLines: number
}

/** 迁移一个目录下的全部 *.jsonl，返回汇总；不修改 *.jsonl 之外的任何文件。 */
export function migrateSessionsDir(dir: string, options: MigrateOptions): MigrateSummary {
  const { dryRun } = options
  const recentWindowMs = options.recentWindowMs ?? RECENT_WRITE_WINDOW_MS
  const now = options.now ?? Date.now()
  const log = (message: string): void => console.log(message)

  const names = readdirSync(dir)
    .filter((name) => name.endsWith('.jsonl'))
    .sort()

  const summary: MigrateSummary = {
    dir,
    dryRun,
    totalJsonlFiles: names.length,
    unchangedFiles: 0,
    failedFiles: [],
    changedFiles: [],
    skippedRecent: [],
    totalBeforeBytes: 0,
    totalAfterBytes: 0,
    changedLines: 0,
  }

  for (const name of names) {
    const filePath = join(dir, name)
    let sizeBytes = 0
    let mtimeMs = 0
    try {
      const stats = statSync(filePath)
      sizeBytes = stats.size
      mtimeMs = stats.mtimeMs
    } catch (error) {
      summary.failedFiles.push(name)
      log(`[跳过] 无法读取文件状态: ${name} (${String(error)})`)
      continue
    }

    summary.totalBeforeBytes += sizeBytes
    summary.totalAfterBytes += sizeBytes

    if (now - mtimeMs < recentWindowMs) {
      const secondsAgo = Math.max(0, Math.round((now - mtimeMs) / 1000))
      summary.skippedRecent.push({
        name,
        mtimeMs,
        sizeBytes,
        reason: `最近 ${secondsAgo}s 内被写入（保护窗口 ${Math.round(recentWindowMs / 1000)}s）`,
      })
      continue
    }

    const original = readFileSync(filePath, 'utf-8')
    const beforeBytes = Buffer.byteLength(original, 'utf-8')
    const { content, changedLines, totalLines } = sanitizeJsonlContent(original)

    if (changedLines === 0) {
      summary.unchangedFiles += 1
      continue
    }

    const afterBytes = Buffer.byteLength(content, 'utf-8')
    let wrote = false
    let backupCreated = false

    if (!dryRun) {
      const backupPath = `${filePath}${BACKUP_SUFFIX}`
      try {
        if (!existsSync(backupPath)) {
          copyFileSync(filePath, backupPath)
          backupCreated = true
        }
        writeTextFileAtomic(filePath, content)
        wrote = true
      } catch (error) {
        summary.failedFiles.push(name)
        log(`[失败] ${name}: ${String(error)}`)
        continue
      }
    }

    // 写回后更新目录总量（dry-run 也用计算结果反映预期变化）
    summary.totalAfterBytes += afterBytes - beforeBytes
    summary.changedLines += changedLines
    summary.changedFiles.push({
      name,
      beforeBytes,
      afterBytes,
      totalLines,
      changedLines,
      wrote,
      backupCreated,
    })

    const prefix = dryRun ? '[dry-run]' : '[已迁移]'
    log(
      `${prefix} ${name}: ${beforeBytes} → ${afterBytes} 字节（-${beforeBytes - afterBytes}），` +
      `替换 ${changedLines}/${totalLines} 行${backupCreated ? '，已备份' : ''}`,
    )
  }

  return summary
}

/** 打印跳过列表与汇总。 */
export function printSummary(summary: MigrateSummary): void {
  if (summary.skippedRecent.length > 0) {
    console.log(`跳过最近写入的文件（${summary.skippedRecent.length} 个）：`)
    for (const skipped of summary.skippedRecent) {
      console.log(`  - ${skipped.name} (${skipped.sizeBytes} 字节，${skipped.reason})`)
    }
  } else {
    console.log('跳过最近写入的文件：无')
  }

  const saved = summary.totalBeforeBytes - summary.totalAfterBytes
  console.log('—— 汇总 ——')
  console.log(`目录: ${summary.dir}${summary.dryRun ? '（dry-run，未写盘）' : ''}`)
  console.log(`JSONL 文件数: ${summary.totalJsonlFiles}（改动 ${summary.changedFiles.length}，未变 ${summary.unchangedFiles}，跳过 ${summary.skippedRecent.length}，失败 ${summary.failedFiles.length}）`)
  console.log(`替换行数: ${summary.changedLines}`)
  console.log(`目录总字节: ${summary.totalBeforeBytes} → ${summary.totalAfterBytes}（节省 ${saved} 字节，约 ${(saved / 1024 / 1024).toFixed(1)} MB）`)
  if (summary.failedFiles.length > 0) {
    console.log(`失败文件: ${summary.failedFiles.join(', ')}`)
  }
}

function main(): void {
  const dryRun = process.argv.includes('--dry-run')
  const dir = getAgentSessionsDir()
  const summary = migrateSessionsDir(dir, { dryRun })
  printSummary(summary)
  if (summary.failedFiles.length > 0) {
    process.exitCode = 1
  }
}

// 仅作为脚本入口时执行；被测试 import 时不触发真实目录迁移
if (import.meta.main) {
  main()
}
