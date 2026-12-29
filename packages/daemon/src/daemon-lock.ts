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

import { randomBytes } from 'node:crypto'
import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'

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

/** 新建空锁/半写锁的宽限期（ms）：在此窗口内不将其视作损坏锁直接删除 */
const FRESH_LOCK_GRACE_MS = 500
/** 发现极新空锁/半写锁时的最大退避重试次数 */
const FRESH_LOCK_RETRY_COUNT = 5
/** 每次退避等待间隔（ms） */
const FRESH_LOCK_RETRY_DELAY_MS = 25

function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    const start = Date.now()
    while (Date.now() - start < ms) {
      /* busy-wait fallback */
    }
  }
}

function isHardLinkUnsupportedError(code: string | undefined): boolean {
  return code === 'EXDEV' || code === 'EPERM' || code === 'ENOTSUP' || code === 'ENOSYS' || code === 'EACCES'
}

/**
 * 原子创建锁文件：先将完整 JSON 写入同目录独占临时文件，再通过 `linkSync`
 * 原子链接至 `lockPath`，确保锁文件从出现瞬间即包含完整内容，消除
 * `openSync('wx')` 与 `writeSync()` 之间的 0 字节 TOCTOU 窗口。
 * 仅在底层文件系统不支持硬链接时回退至 `openSync('wx')`。
 */
function tryCreateLockFile(lockPath: string, record: DaemonLockRecord): boolean {
  const payload = JSON.stringify(record, null, 2)
  const tmpPath = join(
    dirname(lockPath),
    `.daemon.lock.${record.pid}.${randomBytes(8).toString('hex')}.tmp`,
  )

  let tmpCreated = false
  try {
    const fd = openSync(tmpPath, 'wx', 0o600)
    tmpCreated = true
    try {
      writeSync(fd, payload, 0, 'utf8')
    } finally {
      closeSync(fd)
    }

    try {
      linkSync(tmpPath, lockPath)
      return true
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'EEXIST') {
        return false
      }
      if (!isHardLinkUnsupportedError(code)) {
        throw err
      }
    }
  } finally {
    if (tmpCreated) {
      try {
        unlinkSync(tmpPath)
      } catch {
        // 清理临时文件失败忽略
      }
    }
  }

  // 文件系统不支持硬链接时的兜底路径
  try {
    const fd = openSync(lockPath, 'wx', 0o600)
    try {
      writeSync(fd, payload, 0, 'utf8')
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

/**
 * 读取已有锁记录；若遇到 0 字节或刚刚写入的半成品锁文件，短退避重试后再判定是否损坏，
 * 避免并发回退路径下误删竞争方正在写入的活锁。
 */
function readDaemonLockWithGrace(configDir: string, lockPath: string, now: () => number): {
  record: DaemonLockRecord | null
  stillWriting: boolean
} {
  for (let retry = 0; retry <= FRESH_LOCK_RETRY_COUNT; retry += 1) {
    const parsed = readDaemonLock(configDir)
    if (parsed) return { record: parsed, stillWriting: false }

    if (!existsSync(lockPath)) {
      return { record: null, stillWriting: false }
    }

    let isFresh = false
    try {
      const st = statSync(lockPath)
      const ageMs = now() - st.mtimeMs
      // 仅在修改时间处于宽限期内（刚创建尚未写完）时视为写入中；超过宽限期的 0 字节/损坏锁仍应回收
      isFresh = ageMs < FRESH_LOCK_GRACE_MS && ageMs >= -FRESH_LOCK_GRACE_MS
    } catch {
      return { record: null, stillWriting: false }
    }

    if (!isFresh) {
      return { record: null, stillWriting: false }
    }

    if (retry < FRESH_LOCK_RETRY_COUNT) {
      sleepSync(FRESH_LOCK_RETRY_DELAY_MS)
    }
  }

  return { record: readDaemonLock(configDir), stillWriting: true }
}

/** 仅当锁文件仍对应指定陈旧记录（或确实损坏）时删除，减少并发回收误删新锁的概率。 */
function removeStaleLockSafely(configDir: string, lockPath: string, staleRecord: DaemonLockRecord | null): void {
  try {
    const current = readDaemonLock(configDir)
    if (staleRecord) {
      if (!current || current.pid !== staleRecord.pid || current.startedAt !== staleRecord.startedAt) {
        return
      }
    } else if (current) {
      // 原本读取失败但此刻已变成有效锁，绝不删除
      return
    }
    unlinkSync(lockPath)
  } catch {
    // 并发回收忽略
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

  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (tryCreateLockFile(lockPath, record)) {
      return {
        lockPath,
        record,
        release: createReleaseFn(lockPath, record),
      }
    }

    const { record: existing, stillWriting } = readDaemonLockWithGrace(configDir, lockPath, now)
    if (existing && isAlive(existing.pid)) {
      throw new DaemonLockConflictError(existing, lockPath)
    }

    if (stillWriting) {
      // 对方在宽限期内持续处于写入态，保守地不误删，进入下一轮或抛出冲突
      continue
    }

    // 锁文件损坏或持有进程已退出：校验一致后清理陈旧锁并重试
    removeStaleLockSafely(configDir, lockPath, existing)
  }

  const finalExisting = readDaemonLock(configDir)
  if (finalExisting) {
    throw new DaemonLockConflictError(finalExisting, lockPath)
  }
  throw new Error(`无法获取 Daemon 单实例锁：${lockPath}`)
}
