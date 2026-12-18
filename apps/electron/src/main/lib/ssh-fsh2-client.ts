/**
 * FSH2 多路复用二进制帧协议客户端（对接 `flash-sh --serve`）
 *
 * 线缆格式（双端小端序，14 字节固定头 + 变长载荷）：
 *   magic:       4 bytes ("FSH2")
 *   req_id:      u32 LE (0 = 握手/控制帧; >=1 = 客户端请求)
 *   msg_type:    u8
 *   flags:       u8 (bit 0 = END, bit 1 = ERROR, bit 2 = BINARY)
 *   payload_len: u32 LE (上限 64 MiB)
 *   payload:     payload_len bytes
 */

import type { Readable, Writable } from 'node:stream'

export const FSH2_MAGIC = Buffer.from('FSH2', 'ascii')
export const FSH2_HEADER_LEN = 14
export const FSH2_MAX_FRAME_LEN = 64 * 1024 * 1024

export const FSH2_FLAG_END = 0x01
export const FSH2_FLAG_ERROR = 0x02
export const FSH2_FLAG_BINARY = 0x04

export const FSH2_MSG = {
  HELLO: 0x01,
  PING: 0x02,
  PONG: 0x03,

  EXEC_REQ: 0x10,
  EXEC_STDOUT: 0x11,
  EXEC_STDERR: 0x12,
  EXEC_EXIT: 0x13,
  CANCEL: 0x14,

  BG_START: 0x20,
  BG_LIST: 0x21,
  BG_STATUS: 0x22,
  BG_LOGS: 0x23,
  BG_STOP: 0x24,

  FS_STAT: 0x30,
  FS_LIST: 0x31,
  FS_READ: 0x32,
  FS_WRITE: 0x33,
  FS_EDIT: 0x34,
  FS_MKDIR: 0x35,
  FS_MOVE: 0x36,
  FS_DELETE: 0x37,

  SEARCH_GREP: 0x40,
  SEARCH_FIND: 0x41,

  RESP: 0x80,
} as const

export interface Fsh2Hello {
  protocol: string
  version: string
  os: string
  arch: string
  pid: number
  home: string
  capabilities: string[]
}

export interface Fsh2ExecRequest {
  cmd: string
  cwd?: string
  timeout_ms?: number
  env?: Record<string, string>
}

export interface Fsh2ExecResult {
  exitCode: number
  timedOut: boolean
  cancelled: boolean
  durationMs: number
  stdout: Buffer
  stderr: Buffer
}

export interface Fsh2FsStatResult {
  exists: boolean
  is_dir: boolean
  is_file: boolean
  is_symlink: boolean
  size: number
  mtime_ms: number | null
  mode: number
  resolved_path?: string
}

export interface Fsh2FsListEntry {
  name: string
  path: string
  is_dir: boolean
  is_symlink: boolean
  size: number
  mtime_ms: number | null
}

export interface Fsh2FsListResult {
  current_path: string
  parent_path: string | null
  entries: Fsh2FsListEntry[]
}

export interface Fsh2FsReadResult {
  path: string
  encoding: 'utf8' | 'base64'
  content: string
  is_binary: boolean
  total_bytes: number
  total_lines: number
  truncated: boolean
  sha256: string
}

export interface Fsh2FsWriteResult {
  path: string
  bytes_written: number
  sha256: string
}

export interface Fsh2FsEditItem {
  old_text: string
  new_text: string
  replace_all?: boolean
}

export interface Fsh2FsEditResult {
  path: string
  replacements: number
  sha256: string
}

export interface Fsh2SearchGrepMatch {
  path: string
  line: number
  column: number
  text: string
}

export interface Fsh2SearchGrepResult {
  matches: Fsh2SearchGrepMatch[]
  files_searched: number
  truncated: boolean
}

export interface Fsh2SearchFindEntry {
  path: string
  rel_path: string
  is_dir: boolean
  size: number
  mtime_ms: number | null
}

export interface Fsh2SearchFindResult {
  entries: Fsh2SearchFindEntry[]
  truncated: boolean
}

export interface Fsh2BgJob {
  job_id: string
  pid: number
  running: boolean
  cmd: string
  cwd: string
  log_path: string
  log_size: number
  started_at_ms: number
}

export interface Fsh2BgLogsResult {
  job_id: string
  running: boolean
  content: string
  offset: number
  next_offset: number
  total_size: number
  truncated: boolean
}

export class Fsh2Error extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'Fsh2Error'
    this.code = code
  }
}

interface PendingRequest {
  kind: 'single' | 'exec'
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  onStdout?: (chunk: Buffer) => void
  onStderr?: (chunk: Buffer) => void
  stdoutChunks?: Buffer[]
  stderrChunks?: Buffer[]
  timer?: ReturnType<typeof setTimeout>
}

export interface Fsh2ClientOptions {
  /** 握手等待超时（毫秒），默认 8000 */
  helloTimeoutMs?: number
  /** 普通 RPC 请求默认超时（毫秒），默认 30000 */
  requestTimeoutMs?: number
  /** 底层连接关闭回调 */
  onClose?: (reason?: Error) => void
}

/** 构造一条完整的 FSH2 二进制帧。 */
export function encodeFsh2Frame(
  reqId: number,
  msgType: number,
  flags: number,
  payload: Buffer,
): Buffer {
  if (payload.length > FSH2_MAX_FRAME_LEN) {
    throw new Fsh2Error('FRAME_TOO_LARGE', `FSH2 frame exceeds limit (${payload.length} bytes)`)
  }
  const frame = Buffer.allocUnsafe(FSH2_HEADER_LEN + payload.length)
  FSH2_MAGIC.copy(frame, 0)
  frame.writeUInt32LE(reqId >>> 0, 4)
  frame.writeUInt8(msgType & 0xff, 8)
  frame.writeUInt8(flags & 0xff, 9)
  frame.writeUInt32LE(payload.length >>> 0, 10)
  if (payload.length > 0) {
    payload.copy(frame, FSH2_HEADER_LEN)
  }
  return frame
}

export class Fsh2Client {
  private readonly stdin: Writable
  private readonly stdout: Readable
  private readonly pending = new Map<number, PendingRequest>()
  private readonly requestTimeoutMs: number
  private readonly onCloseCb?: (reason?: Error) => void

  private recvBuf: Buffer = Buffer.alloc(0)
  private nextReqId = 1
  private closed = false
  private helloInfo: Fsh2Hello | null = null
  private helloResolve: ((info: Fsh2Hello) => void) | null = null
  private helloReject: ((err: Error) => void) | null = null
  private readonly helloPromise: Promise<Fsh2Hello>
  private helloTimer: ReturnType<typeof setTimeout> | null = null

  private readonly handleData = (chunk: Buffer | string): void => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (buf.length === 0) return
    this.recvBuf = this.recvBuf.length === 0 ? buf : Buffer.concat([this.recvBuf, buf])
    this.drainFrames()
  }

  private readonly handleEnd = (): void => {
    this.failAndClose(new Fsh2Error('EOF', 'FSH2 transport closed'))
  }

  private readonly handleError = (err: Error): void => {
    this.failAndClose(err)
  }

  constructor(stdin: Writable, stdout: Readable, options: Fsh2ClientOptions = {}) {
    this.stdin = stdin
    this.stdout = stdout
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000
    this.onCloseCb = options.onClose

    const helloTimeoutMs = options.helloTimeoutMs ?? 8_000
    this.helloPromise = new Promise<Fsh2Hello>((resolve, reject) => {
      this.helloResolve = resolve
      this.helloReject = reject
      this.helloTimer = setTimeout(() => {
        this.failAndClose(new Fsh2Error('HELLO_TIMEOUT', `FSH2 handshake timed out after ${helloTimeoutMs}ms`))
      }, helloTimeoutMs)
    })
    // 防止在调用方尚未 await ready() 时触发 unhandledRejection
    this.helloPromise.catch(() => {})

    this.stdout.on('data', this.handleData)
    this.stdout.on('end', this.handleEnd)
    this.stdout.on('close', this.handleEnd)
    this.stdout.on('error', this.handleError)
    this.stdin.on('error', this.handleError)
  }

  get isAlive(): boolean {
    return !this.closed && this.helloInfo !== null
  }

  get hello(): Fsh2Hello | null {
    return this.helloInfo
  }

  ready(): Promise<Fsh2Hello> {
    return this.helloPromise
  }

  close(reason?: Error): void {
    this.failAndClose(reason ?? new Fsh2Error('CLOSED', 'FSH2 client closed'))
  }

  private failAndClose(error: Error): void {
    if (this.closed) return
    this.closed = true
    if (this.helloTimer) {
      clearTimeout(this.helloTimer)
      this.helloTimer = null
    }
    this.stdout.off('data', this.handleData)
    this.stdout.off('end', this.handleEnd)
    this.stdout.off('close', this.handleEnd)
    this.stdout.off('error', this.handleError)
    this.stdin.off('error', this.handleError)

    try {
      this.stdin.end()
    } catch {
      // ignore
    }

    if (this.helloReject) {
      const rej = this.helloReject
      this.helloResolve = null
      this.helloReject = null
      rej(error)
    }

    for (const [id, req] of this.pending.entries()) {
      if (req.timer) clearTimeout(req.timer)
      this.pending.delete(id)
      req.reject(error)
    }

    this.onCloseCb?.(error)
  }

  private drainFrames(): void {
    while (this.recvBuf.length >= FSH2_HEADER_LEN) {
      // 在首次收到 HELLO 前，允许跳过远端登录脚本偶尔印出的杂散前缀直至匹配 "FSH2"
      if (!this.helloInfo) {
        const magicIdx = this.recvBuf.indexOf(FSH2_MAGIC)
        if (magicIdx === -1) {
          // 保留最后 3 字节以防 "FSH2" 跨 chunk 边界
          if (this.recvBuf.length > 3) {
            this.recvBuf = this.recvBuf.subarray(this.recvBuf.length - 3)
          }
          return
        }
        if (magicIdx > 0) {
          this.recvBuf = this.recvBuf.subarray(magicIdx)
          if (this.recvBuf.length < FSH2_HEADER_LEN) return
        }
      } else if (!this.recvBuf.subarray(0, 4).equals(FSH2_MAGIC)) {
        this.failAndClose(new Fsh2Error('PROTOCOL_ERROR', 'Invalid FSH2 frame magic'))
        return
      }

      const reqId = this.recvBuf.readUInt32LE(4)
      const msgType = this.recvBuf.readUInt8(8)
      const flags = this.recvBuf.readUInt8(9)
      const payloadLen = this.recvBuf.readUInt32LE(10)

      if (payloadLen > FSH2_MAX_FRAME_LEN) {
        this.failAndClose(new Fsh2Error('PROTOCOL_ERROR', `FSH2 frame payload too large: ${payloadLen}`))
        return
      }
      const totalLen = FSH2_HEADER_LEN + payloadLen
      if (this.recvBuf.length < totalLen) {
        return
      }

      const payload = Buffer.from(this.recvBuf.subarray(FSH2_HEADER_LEN, totalLen))
      this.recvBuf = this.recvBuf.subarray(totalLen)
      this.dispatchFrame(reqId, msgType, flags, payload)
    }
  }

  private dispatchFrame(reqId: number, msgType: number, flags: number, payload: Buffer): void {
    if (reqId === 0 && msgType === FSH2_MSG.HELLO) {
      try {
        const parsed = JSON.parse(payload.toString('utf-8')) as Fsh2Hello
        this.helloInfo = parsed
        if (this.helloTimer) {
          clearTimeout(this.helloTimer)
          this.helloTimer = null
        }
        if (this.helloResolve) {
          const res = this.helloResolve
          this.helloResolve = null
          this.helloReject = null
          res(parsed)
        }
      } catch (err) {
        this.failAndClose(new Fsh2Error('PROTOCOL_ERROR', `Malformed FSH2 HELLO: ${String(err)}`))
      }
      return
    }

    const req = this.pending.get(reqId)
    if (!req) return

    if ((flags & FSH2_FLAG_ERROR) !== 0) {
      this.pending.delete(reqId)
      if (req.timer) clearTimeout(req.timer)
      try {
        const parsed = JSON.parse(payload.toString('utf-8')) as { code?: string; message?: string }
        req.reject(new Fsh2Error(parsed.code || 'REMOTE_ERROR', parsed.message || 'Remote error'))
      } catch {
        req.reject(new Fsh2Error('REMOTE_ERROR', payload.toString('utf-8') || 'Remote error'))
      }
      return
    }

    if (req.kind === 'exec') {
      if (msgType === FSH2_MSG.EXEC_STDOUT) {
        if (req.onStdout) {
          req.onStdout(payload)
        } else {
          req.stdoutChunks?.push(payload)
        }
        return
      }
      if (msgType === FSH2_MSG.EXEC_STDERR) {
        if (req.onStderr) {
          req.onStderr(payload)
        } else {
          req.stderrChunks?.push(payload)
        }
        return
      }
      if (msgType === FSH2_MSG.EXEC_EXIT) {
        this.pending.delete(reqId)
        if (req.timer) clearTimeout(req.timer)
        try {
          const parsed = JSON.parse(payload.toString('utf-8')) as {
            exit_code?: number
            timed_out?: boolean
            cancelled?: boolean
            duration_ms?: number
          }
          const result: Fsh2ExecResult = {
            exitCode: typeof parsed.exit_code === 'number' ? parsed.exit_code : 1,
            timedOut: Boolean(parsed.timed_out),
            cancelled: Boolean(parsed.cancelled),
            durationMs: typeof parsed.duration_ms === 'number' ? parsed.duration_ms : 0,
            stdout: req.stdoutChunks ? Buffer.concat(req.stdoutChunks) : Buffer.alloc(0),
            stderr: req.stderrChunks ? Buffer.concat(req.stderrChunks) : Buffer.alloc(0),
          }
          req.resolve(result)
        } catch (err) {
          req.reject(new Fsh2Error('PROTOCOL_ERROR', `Malformed EXEC_EXIT: ${String(err)}`))
        }
        return
      }
    }

    // 普通单帧响应（PONG / RESP）
    this.pending.delete(reqId)
    if (req.timer) clearTimeout(req.timer)
    if (payload.length === 0) {
      req.resolve({})
      return
    }
    try {
      req.resolve(JSON.parse(payload.toString('utf-8')))
    } catch (err) {
      req.reject(new Fsh2Error('PROTOCOL_ERROR', `Malformed JSON response: ${String(err)}`))
    }
  }

  private allocReqId(): number {
    const id = this.nextReqId++
    if (this.nextReqId >= 0x7fff_ffff) {
      this.nextReqId = 1
    }
    return id
  }

  private writeFrame(reqId: number, msgType: number, payload: Buffer): void {
    if (this.closed) {
      throw new Fsh2Error('CLOSED', 'FSH2 client is closed')
    }
    const frame = encodeFsh2Frame(reqId, msgType, FSH2_FLAG_END, payload)
    this.stdin.write(frame)
  }

  async requestJson<T>(
    msgType: number,
    body: Record<string, unknown>,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    await this.ready()
    if (this.closed) {
      throw new Fsh2Error('CLOSED', 'FSH2 client is closed')
    }
    const reqId = this.allocReqId()
    const payload = Buffer.from(JSON.stringify(body), 'utf-8')
    const timeoutMs = options?.timeoutMs ?? this.requestTimeoutMs

    return new Promise<T>((resolve, reject) => {
      const cleanupAbort = () => {
        if (options?.signal) {
          options.signal.removeEventListener('abort', onAbort)
        }
      }
      const onAbort = () => {
        this.cancel(reqId).catch(() => {})
      }

      const timer = timeoutMs > 0
        ? setTimeout(() => {
            if (this.pending.delete(reqId)) {
              cleanupAbort()
              this.cancel(reqId).catch(() => {})
              reject(new Fsh2Error('TIMEOUT', `FSH2 request 0x${msgType.toString(16)} timed out`))
            }
          }, timeoutMs)
        : undefined

      this.pending.set(reqId, {
        kind: 'single',
        resolve: (val) => {
          cleanupAbort()
          resolve(val as T)
        },
        reject: (err) => {
          cleanupAbort()
          reject(err)
        },
        timer,
      })

      if (options?.signal) {
        if (options.signal.aborted) {
          onAbort()
        } else {
          options.signal.addEventListener('abort', onAbort, { once: true })
        }
      }

      try {
        this.writeFrame(reqId, msgType, payload)
      } catch (err) {
        if (timer) clearTimeout(timer)
        cleanupAbort()
        this.pending.delete(reqId)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  async ping(ts = Date.now()): Promise<{ ts: number }> {
    return this.requestJson<{ ts: number }>(FSH2_MSG.PING, { ts }, { timeoutMs: 5_000 })
  }

  async cancel(targetReqId: number): Promise<{ target_req_id: number; cancelled: boolean }> {
    return this.requestJson(FSH2_MSG.CANCEL, { target_req_id: targetReqId }, { timeoutMs: 5_000 })
  }

  async exec(
    req: Fsh2ExecRequest,
    options?: {
      onStdout?: (chunk: Buffer) => void
      onStderr?: (chunk: Buffer) => void
      signal?: AbortSignal
    },
  ): Promise<Fsh2ExecResult> {
    await this.ready()
    if (this.closed) {
      throw new Fsh2Error('CLOSED', 'FSH2 client is closed')
    }
    const reqId = this.allocReqId()
    const payload = Buffer.from(JSON.stringify(req), 'utf-8')
    // 外层看门狗比远端 timeout_ms 多 15s，避免正常超时回报前被误杀
    const outerTimeoutMs = req.timeout_ms && req.timeout_ms > 0
      ? req.timeout_ms + 15_000
      : 0

    return new Promise<Fsh2ExecResult>((resolve, reject) => {
      const cleanupAbort = () => {
        if (options?.signal) {
          options.signal.removeEventListener('abort', onAbort)
        }
      }
      const onAbort = () => {
        this.cancel(reqId).catch(() => {})
      }

      const timer = outerTimeoutMs > 0
        ? setTimeout(() => {
            if (this.pending.delete(reqId)) {
              cleanupAbort()
              this.cancel(reqId).catch(() => {})
              reject(new Fsh2Error('TIMEOUT', 'FSH2 exec watchdog timed out'))
            }
          }, outerTimeoutMs)
        : undefined

      this.pending.set(reqId, {
        kind: 'exec',
        resolve: (val) => {
          cleanupAbort()
          resolve(val as Fsh2ExecResult)
        },
        reject: (err) => {
          cleanupAbort()
          reject(err)
        },
        onStdout: options?.onStdout,
        onStderr: options?.onStderr,
        stdoutChunks: options?.onStdout ? undefined : [],
        stderrChunks: options?.onStderr ? undefined : [],
        timer,
      })

      if (options?.signal) {
        if (options.signal.aborted) {
          onAbort()
        } else {
          options.signal.addEventListener('abort', onAbort, { once: true })
        }
      }

      try {
        this.writeFrame(reqId, FSH2_MSG.EXEC_REQ, payload)
      } catch (err) {
        if (timer) clearTimeout(timer)
        cleanupAbort()
        this.pending.delete(reqId)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  // ---- File System ----

  fsStat(path: string): Promise<Fsh2FsStatResult> {
    return this.requestJson(FSH2_MSG.FS_STAT, { path })
  }

  fsList(path: string, includeHidden = true): Promise<Fsh2FsListResult> {
    return this.requestJson(FSH2_MSG.FS_LIST, { path, include_hidden: includeHidden })
  }

  fsRead(
    path: string,
    options?: { startLine?: number; maxLines?: number; maxBytes?: number; base64?: boolean },
  ): Promise<Fsh2FsReadResult> {
    return this.requestJson(FSH2_MSG.FS_READ, {
      path,
      ...(options?.startLine !== undefined ? { start_line: options.startLine } : {}),
      ...(options?.maxLines !== undefined ? { max_lines: options.maxLines } : {}),
      ...(options?.maxBytes !== undefined ? { max_bytes: options.maxBytes } : {}),
      ...(options?.base64 !== undefined ? { base64: options.base64 } : {}),
    })
  }

  fsWrite(path: string, content: string, base64 = false): Promise<Fsh2FsWriteResult> {
    return this.requestJson(FSH2_MSG.FS_WRITE, { path, content, base64 })
  }

  fsEdit(
    path: string,
    edits: Fsh2FsEditItem[],
    expectedSha256?: string,
  ): Promise<Fsh2FsEditResult> {
    return this.requestJson(FSH2_MSG.FS_EDIT, {
      path,
      edits,
      ...(expectedSha256 ? { expected_sha256: expectedSha256 } : {}),
    })
  }

  fsMkdir(path: string, recursive = true): Promise<{ path: string }> {
    return this.requestJson(FSH2_MSG.FS_MKDIR, { path, recursive })
  }

  fsMove(from: string, to: string): Promise<{ from: string; to: string }> {
    return this.requestJson(FSH2_MSG.FS_MOVE, { from, to })
  }

  fsDelete(path: string, recursive = false): Promise<{ path: string; deleted: boolean }> {
    return this.requestJson(FSH2_MSG.FS_DELETE, { path, recursive })
  }

  // ---- Search ----

  searchGrep(
    options: {
      root: string
      pattern: string
      regex?: boolean
      ignoreCase?: boolean
      glob?: string
      maxMatches?: number
      includeHidden?: boolean
    },
    signal?: AbortSignal,
  ): Promise<Fsh2SearchGrepResult> {
    return this.requestJson(
      FSH2_MSG.SEARCH_GREP,
      {
        root: options.root,
        pattern: options.pattern,
        ...(options.regex !== undefined ? { regex: options.regex } : {}),
        ...(options.ignoreCase !== undefined ? { ignore_case: options.ignoreCase } : {}),
        ...(options.glob ? { glob: options.glob } : {}),
        ...(options.maxMatches !== undefined ? { max_matches: options.maxMatches } : {}),
        ...(options.includeHidden !== undefined ? { include_hidden: options.includeHidden } : {}),
      },
      { timeoutMs: 60_000, signal },
    )
  }

  searchFind(
    options: {
      root: string
      pattern?: string
      type?: 'file' | 'dir' | 'all'
      maxDepth?: number
      maxResults?: number
      includeHidden?: boolean
    },
    signal?: AbortSignal,
  ): Promise<Fsh2SearchFindResult> {
    return this.requestJson(
      FSH2_MSG.SEARCH_FIND,
      {
        root: options.root,
        ...(options.pattern ? { pattern: options.pattern } : {}),
        ...(options.type ? { type: options.type } : {}),
        ...(options.maxDepth !== undefined ? { max_depth: options.maxDepth } : {}),
        ...(options.maxResults !== undefined ? { max_results: options.maxResults } : {}),
        ...(options.includeHidden !== undefined ? { include_hidden: options.includeHidden } : {}),
      },
      { timeoutMs: 60_000, signal },
    )
  }

  // ---- Background Jobs ----

  bgStart(options: {
    cmd: string
    cwd?: string
    jobId?: string
    logPath?: string
    env?: Record<string, string>
  }): Promise<Fsh2BgJob> {
    return this.requestJson(FSH2_MSG.BG_START, {
      cmd: options.cmd,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.jobId ? { job_id: options.jobId } : {}),
      ...(options.logPath ? { log_path: options.logPath } : {}),
      ...(options.env ? { env: options.env } : {}),
    })
  }

  bgList(): Promise<{ jobs: Fsh2BgJob[] }> {
    return this.requestJson(FSH2_MSG.BG_LIST, {})
  }

  bgStatus(jobId: string): Promise<Fsh2BgJob> {
    return this.requestJson(FSH2_MSG.BG_STATUS, { job_id: jobId })
  }

  bgLogs(
    jobId: string,
    options?: { offset?: number; maxBytes?: number; tailLines?: number },
  ): Promise<Fsh2BgLogsResult> {
    return this.requestJson(FSH2_MSG.BG_LOGS, {
      job_id: jobId,
      ...(options?.offset !== undefined ? { offset: options.offset } : {}),
      ...(options?.maxBytes !== undefined ? { max_bytes: options.maxBytes } : {}),
      ...(options?.tailLines !== undefined ? { tail_lines: options.tailLines } : {}),
    })
  }

  bgStop(jobId: string, force = false): Promise<Fsh2BgJob> {
    return this.requestJson(FSH2_MSG.BG_STOP, { job_id: jobId, force })
  }
}
