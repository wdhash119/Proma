/**
 * 会话 JSONL 文件安全读写：
 * - 整体创建/分叉使用临时文件 + rename 原子写入；
 * - 单条追加使用追加写 + fsync，失败时尽量回滚到追加前长度；
 * - 解析损坏行/缺失文件抛出带行号的明确诊断，不静默丢数据。
 */
import {
  closeSync,
  existsSync,
  ftruncateSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import type { SessionTreeEntry, SessionTreeHeader } from './types.ts'

export type JsonRecord = Record<string, unknown>

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 原子写入完整会话文件（header + entries）。 */
export function writeSessionTreeFileAtomic(
  filePath: string,
  header: SessionTreeHeader,
  entries: readonly SessionTreeEntry[],
): void {
  const parent = dirname(filePath)
  mkdirSync(parent, { recursive: true })
  const content = [
    JSON.stringify(header),
    ...entries.map((entry) => JSON.stringify(entry)),
  ].join('\n') + '\n'
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tempPath, content, { encoding: 'utf-8' })
    renameSync(tempPath, filePath)
  } catch (error) {
    try {
      if (existsSync(tempPath)) {
        unlinkSync(tempPath)
      }
    } catch {
      // 清理临时文件失败不覆盖原始错误
    }
    throw new Error(`写入会话文件失败（${filePath}）：${errorMessage(error)}`)
  }
}

/** 安全追加单条 entry 行。 */
export function appendSessionEntryLine(filePath: string, entry: SessionTreeEntry): void {
  const line = `${JSON.stringify(entry)}\n`
  let sizeBefore = 0
  try {
    sizeBefore = statSync(filePath).size
  } catch {
    sizeBefore = 0
  }
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'a')
    writeSync(fd, line)
    fsyncSync(fd)
  } catch (error) {
    if (fd !== undefined) {
      try {
        ftruncateSync(fd, sizeBefore)
      } catch {
        // 回滚失败时仍抛出原始写入错误
      }
    }
    throw new Error(`追加会话条目失败（${filePath}）：${errorMessage(error)}`)
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // 忽略关闭失败
      }
    }
  }
}

export interface SessionFileLine {
  lineNumber: number
  value: unknown
}

/** 读取并逐行严格解析 JSON（空行忽略；损坏行给出明确行号并抛错）。 */
export function readSessionFileLines(filePath: string): SessionFileLine[] {
  if (!existsSync(filePath)) {
    throw new Error(`会话文件不存在：${filePath}`)
  }
  const raw = readFileSync(filePath, 'utf-8')
  const result: SessionFileLine[] = []
  const lines = raw.split(/\r?\n/)
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? ''
    if (line.trim().length === 0) {
      continue
    }
    const lineNumber = index + 1
    try {
      const value: unknown = JSON.parse(line)
      result.push({ lineNumber, value })
    } catch (error) {
      throw new Error(`会话文件第 ${lineNumber} 行 JSON 损坏（${filePath}）：${errorMessage(error)}`)
    }
  }
  return result
}
