/**
 * 进程级单实例互斥锁（`<configDir>/daemon.lock`）。
 *
 * 防止 Electron 桌面端与独立 Headless Daemon 并发抢写 JSONL 会话索引
 * 或导致飞书/钉钉/Slack/微信长连接重复互踢。
 *
 * 特性：
 * - 通过 `openSync(..., 'wx')` 原子创建，避免竞争条件；
 * - 发现已有锁时探测 PID 存活状态：已退出的陈旧锁会自动回收重建；
 * - 退出时校验 PID 与 startedAt 一致后才删除，避免误删新实例的锁。
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'

export type DaemonRunMode = 'headless' | 'electron'

export interface DaemonLockRecord {
  readonly version: 1
  readonly pid: number
  readonly startedAt: number
  readonly mode: DaemonRunMode
  readonly hostname: string
}

export interface DaemonLockHandle {
  readonly lockPath: string
  readonly record: DaemonLockRecord
  release(): void
}

export class DaemonLockConflictError extends Error {
  constructor(public readonly existing: DaemonLockRecord, public readonly lockPath: string) {
    super(
      `已有 Proma ${existing.mode === 'electron' ? '桌面端' : 'Headless Daemon'} 实例正在运行` +
        `（PID: ${existing.pid}，锁文件: ${lockPath}）。请先退出该实例后再启动。`,
    )
    this.name = 'DaemonLockConflictError'
  }
}

export function getDaemonLockPath(configDir: string): string {
  return join(configDir, 'daemon.lock')
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    // EPERM 说明进程存在但当前用户无权限发信号，仍视为存活
    return code === 'EPERM'
  }
}

export function readDaemonLock(configDir: string): DaemonLockRecord | null {
  const lockPath = getDaemonLockPath(configDir)
  if (!existsSync(lockPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<DaemonLockRecord>
    if (
      parsed.version !== 1
      || typeof parsed.pid !== 'number'
      || typeof parsed.startedAt !== 'number'
      || (parsed.mode !== 'headless' && parsed.mode !== 'electron')
    ) {
      return null
    }
    return {
      version: 1,
      pid: parsed.pid,
      startedAt: parsed.startedAt,
      mode: parsed.mode,
      hostname: typeof parsed.hostname === 'string' ? parsed.hostname : '',
    }
  } catch {
    return null
  }
}

function tryCreateLockFile(lockPath: string, record: DaemonLockRecord): boolean {
  try {
    const fd = openSync(lockPath, 'wx', 0o600)
    try {
      writeSync(fd, JSON.stringify(record, null, 2), 0, 'utf8')
    } finally {
      closeSync(fd)
    }
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      return false
    }
    throw err
  }
}

function createReleaseFn(lockPath: string, own: DaemonLockRecord): () => void {
  let released = false
  return () => {
    if (released) return
    released = true
    try {
      const current = readFileSync(lockPath, 'utf8')
      const parsed = JSON.parse(current) as Partial<DaemonLockRecord>
      if (parsed.pid === own.pid && parsed.startedAt === own.startedAt) {
        unlinkSync(lockPath)
      }
    } catch {
      // 锁文件可能已被外部清理，忽略
    }
  }
}

export interface AcquireDaemonLockOptions {
  configDir: string
  mode: DaemonRunMode
  /** 仅用于测试：注入自定义 PID 存活检测函数 */
  isAlive?: (pid: number) => boolean
  /** 仅用于测试：注入当前 PID */
  pid?: number
  /** 仅用于测试：注入时间戳 */
  now?: () => number
}

/**
 * 获取单实例互斥锁；若检测到已退出的陈旧锁会自动清理并重试一次。
 */
export function acquireDaemonLock(options: AcquireDaemonLockOptions): DaemonLockHandle {
  const {
    configDir,
    mode,
    isAlive = isProcessAlive,
    pid = process.pid,
    now = Date.now,
  } = options

  mkdirSync(configDir, { recursive: true, mode: 0o700 })
  const lockPath = getDaemonLockPath(configDir)
  const record: DaemonLockRecord = {
    version: 1,
    pid,
    startedAt: now(),
    mode,
    hostname: hostname(),
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (tryCreateLockFile(lockPath, record)) {
      return {
        lockPath,
        record,
        release: createReleaseFn(lockPath, record),
      }
    }

    const existing = readDaemonLock(configDir)
    if (existing && isAlive(existing.pid)) {
      throw new DaemonLockConflictError(existing, lockPath)
    }

    // 锁文件损坏或持有进程已退出：清理陈旧锁后重试
    try {
      unlinkSync(lockPath)
    } catch {
      // 并发回收忽略
    }
  }

  const finalExisting = readDaemonLock(configDir)
  if (finalExisting) {
    throw new DaemonLockConflictError(finalExisting, lockPath)
  }
  throw new Error(`无法获取 Daemon 单实例锁：${lockPath}`)
}
