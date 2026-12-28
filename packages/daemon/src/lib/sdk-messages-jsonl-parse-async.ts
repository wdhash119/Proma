/**
 * SDKMessage JSONL 行容错解析的异步执行器。
 *
 * 目标是把「UTF-8 解码 + 按行切分 + JSON.parse」这段重 CPU 工作从主进程主线程移走：
 * - 优先使用 node:worker_threads 内联 eval worker（不新增打包入口，Electron 主进程 bundle 与
 *   bun test 均可直接运行）；worker 只负责切行与容错 JSON.parse，返回原始记录与坏行信息，
 *   调用方仍在主线程用同一份 normalize/旧格式归一逻辑处理记录，保证解析规则只有一份。
 * - worker 不可用、启动失败、超时或显式禁用时，回退到「合作式分片异步解析」：按字节块解码、
 *   按行解析，并在块/批次之间用 setImmediate 让出事件循环，避免长时间阻塞主线程。
 *
 * 容错语义与同步 `split('\n').filter(line => line.trim())` + 逐行 JSON.parse 跳过坏行完全一致：
 * 坏行不中断其余记录，errors 里的 lineNumber 为过滤空行后的从 1 开始的行号。
 */

import { Worker } from 'node:worker_threads'

/** 单条坏行的解析失败信息。 */
export interface SdkMessagesJsonlParseIssue {
  lineNumber: number
  message: string
}

/** 容错解析结果：成功记录与坏行列表。 */
export interface SdkMessagesJsonlLenientParseResult {
  records: unknown[]
  errors: SdkMessagesJsonlParseIssue[]
}

export interface SdkMessagesJsonlParseAsyncOptions {
  /** 设为 false 时跳过 worker，直接走合作式分片解析（测试与排障用）。 */
  preferWorker?: boolean
}

/** 合作式分片解析的字节块大小（每块之间让出事件循环）。 */
const COOPERATIVE_CHUNK_BYTES = 1024 * 1024
/** 合作式解析每批处理的行数（批次之间让出事件循环）。 */
const COOPERATIVE_PARSE_BATCH_LINES = 1024
/** worker 单次请求超时时间；超时后回退合作式解析。 */
const WORKER_REQUEST_TIMEOUT_MS = 30_000

/**
 * 内联 worker 脚本（纯 JS，避免依赖打包产物中的模块路径）。
 * 与同步 `parseJsonlLines` 保持同一套规则：跳过空行、逐行 JSON.parse、坏行记录行号与 message。
 */
const WORKER_SOURCE = [
  "const { parentPort } = require('node:worker_threads')",
  "parentPort.on('message', (request) => {",
  '  try {',
  '    const bytes = Buffer.from(request.buffer)',
  "    const lines = bytes.toString('utf-8').split('\\n')",
  '    const records = []',
  '    const errors = []',
  '    let lineNumber = 0',
  '    for (let i = 0; i < lines.length; i += 1) {',
  '      const line = lines[i]',
  '      if (!line.trim()) continue',
  '      lineNumber += 1',
  '      try {',
  '        records.push(JSON.parse(line))',
  '      } catch (error) {',
  '        errors.push({',
  '          lineNumber,',
  '          message: error instanceof Error ? error.message : String(error),',
  '        })',
  '      }',
  '    }',
  '    parentPort.postMessage({ id: request.id, ok: true, records, errors })',
  '  } catch (error) {',
  '    parentPort.postMessage({',
  '      id: request.id,',
  '      ok: false,',
  '      error: error instanceof Error ? error.message : String(error),',
  '    })',
  '  }',
  '})',
].join('\n')

interface PendingWorkerRequest {
  resolve: (result: SdkMessagesJsonlLenientParseResult) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface WorkerState {
  worker: Worker
  pending: Map<number, PendingWorkerRequest>
}

/** 连续运行时失败达到该次数后进入冷却，避免坏环境下频繁重建 worker */ 
const WORKER_MAX_CONSECUTIVE_FAILURES = 3
const WORKER_RECOVERY_COOLDOWN_MS = 60_000

let workerState: WorkerState | null = null
let workerConstructUnavailable = false
let workerConsecutiveFailures = 0
let workerCooldownUntil = 0
let nextRequestId = 0

/** 让出事件循环一轮，供合作式分片解析与分片哈希使用。 */
export function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve)
  })
}

/**
 * 合作式切分 JSONL 字节为去空行后的文本行。
 * 按块流式解码（ignoreBOM 保持与 Buffer.toString('utf-8') 一致），块间让出事件循环。
 */
export async function splitJsonlLinesCooperatively(
  bytes: Buffer,
  chunkBytes: number = COOPERATIVE_CHUNK_BYTES,
): Promise<string[]> {
  const lines: string[] = []
  if (bytes.length === 0) return lines
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
  let pending = ''
  for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
    const end = Math.min(bytes.length, offset + chunkBytes)
    const isLast = end >= bytes.length
    pending += decoder.decode(bytes.subarray(offset, end), { stream: !isLast })
    let lineStart = 0
    let newlineIndex = pending.indexOf('\n', lineStart)
    while (newlineIndex !== -1) {
      const line = pending.slice(lineStart, newlineIndex)
      if (line.trim()) lines.push(line)
      lineStart = newlineIndex + 1
      newlineIndex = pending.indexOf('\n', lineStart)
    }
    pending = pending.slice(lineStart)
    if (!isLast) await yieldToEventLoop()
  }
  if (pending.trim()) lines.push(pending)
  return lines
}

/** 对已切分的非空行做容错 JSON.parse（与同步 parseJsonlLines 语义一致）。 */
export async function parseJsonlLinesLenientCooperatively(
  lines: string[],
): Promise<SdkMessagesJsonlLenientParseResult> {
  const records: unknown[] = []
  const errors: SdkMessagesJsonlParseIssue[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    try {
      records.push(JSON.parse(line))
    } catch (error) {
      errors.push({
        lineNumber: i + 1,
        message: error instanceof Error ? error.message : String(error),
      })
    }
    if ((i + 1) % COOPERATIVE_PARSE_BATCH_LINES === 0) await yieldToEventLoop()
  }
  return { records, errors }
}

/** 完整合作式回退解析：切行 + 逐行 JSON.parse，全程分片让出事件循环。 */
export async function parseJsonlBytesLenientCooperatively(
  bytes: Buffer,
): Promise<SdkMessagesJsonlLenientParseResult> {
  const lines = await splitJsonlLinesCooperatively(bytes)
  return parseJsonlLinesLenientCooperatively(lines)
}

function handleWorkerFailure(state: WorkerState, error: Error): void {
  if (workerState === state) {
    workerState = null
    workerConsecutiveFailures += 1
    if (workerConsecutiveFailures >= WORKER_MAX_CONSECUTIVE_FAILURES) {
      workerCooldownUntil = Date.now() + WORKER_RECOVERY_COOLDOWN_MS
      workerConsecutiveFailures = 0
    }
  }
  try {
    void state.worker.terminate()
  } catch {
    // 忽略终止失败。
  }
  for (const pending of state.pending.values()) {
    clearTimeout(pending.timer)
    pending.reject(error)
  }
  state.pending.clear()
}

function setWorkerRef(state: WorkerState, referenced: boolean): void {
  if (referenced) {
    if (typeof state.worker.ref === 'function') state.worker.ref()
  } else if (typeof state.worker.unref === 'function') {
    state.worker.unref()
  }
}

function ensureWorker(): WorkerState | null {
  if (workerState) return workerState
  if (workerConstructUnavailable) return null
  if (workerCooldownUntil > Date.now()) return null
  try {
    const worker = new Worker(WORKER_SOURCE, { eval: true })
    const state: WorkerState = { worker, pending: new Map() }
    worker.on('message', (message: unknown) => {
      if (!message || typeof message !== 'object') return
      const response = message as {
        id?: number
        ok?: boolean
        records?: unknown[]
        errors?: SdkMessagesJsonlParseIssue[]
        error?: string
      }
      if (typeof response.id !== 'number') return
      const pending = state.pending.get(response.id)
      if (!pending) return
      state.pending.delete(response.id)
      clearTimeout(pending.timer)
      setWorkerRef(state, state.pending.size > 0)
      if (response.ok) {
        workerConsecutiveFailures = 0
        workerCooldownUntil = 0
        pending.resolve({ records: response.records ?? [], errors: response.errors ?? [] })
      } else {
        pending.reject(new Error(response.error ?? 'worker 解析失败'))
      }
    })
    worker.on('error', (error: Error) => {
      handleWorkerFailure(state, error)
    })
    worker.on('exit', (code: number) => {
      if (workerState === state) {
        handleWorkerFailure(state, new Error(`worker 意外退出 (code=${code})`))
      }
    })
    // 空闲时不阻止进程退出；有未完成请求时再 ref。
    setWorkerRef(state, false)
    workerState = state
    return state
  } catch (error) {
    workerConstructUnavailable = true
    console.warn('[SdkMessagesJsonl] 创建解析 worker 失败，回退合作式分片解析:', error)
    return null
  }
}

async function parseWithWorker(
  state: WorkerState,
  bytes: Buffer,
): Promise<SdkMessagesJsonlLenientParseResult> {
  // 复制一份独立 ArrayBuffer 并转移给 worker，避免 detach 调用方持有的 Buffer。
  const transferable = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer
  const id = (nextRequestId += 1)
  return await new Promise<SdkMessagesJsonlLenientParseResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!state.pending.has(id)) return
      // 超时立即终止卡死 worker 并重建，避免后台继续占 CPU 且阻塞后续队列请求
      handleWorkerFailure(state, new Error(`worker 解析超时（${WORKER_REQUEST_TIMEOUT_MS}ms）`))
    }, WORKER_REQUEST_TIMEOUT_MS)
    state.pending.set(id, { resolve, reject, timer })
    setWorkerRef(state, true)
    try {
      state.worker.postMessage({ id, buffer: transferable }, [transferable])
    } catch (error) {
      state.pending.delete(id)
      clearTimeout(timer)
      setWorkerRef(state, state.pending.size > 0)
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

/**
 * 容错解析 JSONL 字节为原始 JSON 记录与坏行信息。
 *
 * 默认优先 worker；worker 不可用/失败/超时时自动回退合作式分片解析，不向调用方抛错。
 */
export async function parseJsonlBytesLenientAsync(
  bytes: Buffer,
  options: SdkMessagesJsonlParseAsyncOptions = {},
): Promise<SdkMessagesJsonlLenientParseResult> {
  if (options.preferWorker !== false) {
    const state = ensureWorker()
    if (state) {
      try {
        return await parseWithWorker(state, bytes)
      } catch (error) {
        console.warn('[SdkMessagesJsonl] worker 解析失败，回退合作式分片解析:', error)
      }
    }
  }
  return parseJsonlBytesLenientCooperatively(bytes)
}
