/**
 * DaemonControlClient — Proma 本机控制面零依赖客户端 SDK（M8）。
 *
 * 支持：
 * - 自动发现 `<configDir>/daemon-control.json`；
 * - UDS / Windows Named Pipe / TCP loopback 三种传输（基于 `node:http`）；
 * - Bearer Cookie Token 鉴权；
 * - 类型安全 JSON-RPC 2.0 `rpc(method, params)`；
 * - WebSocket 事件订阅、自动追踪 `lastSeq` 与断线重连序号补发。
 */

import { randomBytes } from 'node:crypto'
import { request as httpRequest, type RequestOptions } from 'node:http'
import type { Duplex } from 'node:stream'
import {
  CONTROL_EVENTS_PATH,
  CONTROL_RPC_PATH,
  type ControlEventFrame,
  type ControlRpcRequest,
  type ControlRpcResponse,
  type ControlWsClientMessage,
  type ControlWsServerMessage,
} from '@proma/shared'
import { discoverDaemonControl, type DaemonClientDiscovery, type DaemonClientTransport } from './discovery'

export class DaemonRpcError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message)
    this.name = 'DaemonRpcError'
  }
}

export interface DaemonControlClientOptions {
  readonly transport: DaemonClientTransport
  readonly endpoint: string
  readonly token: string
  /** 单次 RPC 超时（ms），默认 30s */
  readonly requestTimeoutMs?: number
  /** WS 断线自动重连基础退避（ms），默认 300ms */
  readonly reconnectBaseMs?: number
  /** WS 断线自动重连最大退避（ms），默认 5000ms */
  readonly reconnectMaxMs?: number
}

export interface SubscribeEventsOptions {
  readonly topics?: string[]
  readonly lastSeq?: number
  readonly autoReconnect?: boolean
  readonly onEvent?: (event: ControlEventFrame) => void
  readonly onConnected?: (info: { currentSeq: number; replayedCount: number }) => void
  readonly onDisconnect?: () => void
}

function encodeMaskedWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  const mask = randomBytes(4)
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.allocUnsafe(2 + 4)
    header[0] = 0x81 // FIN + text
    header[1] = 0x80 | len // MASK bit + len
    mask.copy(header, 2)
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4 + 4)
    header[0] = 0x81
    header[1] = 0x80 | 126
    header.writeUInt16BE(len, 2)
    mask.copy(header, 4)
  } else {
    header = Buffer.allocUnsafe(10 + 4)
    header[0] = 0x81
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(len), 2)
    mask.copy(header, 10)
  }
  const masked = Buffer.allocUnsafe(len)
  for (let i = 0; i < len; i += 1) {
    masked[i] = payload[i]! ^ mask[i % 4]!
  }
  return Buffer.concat([header, masked])
}

function decodeServerWsFrames(buffer: Buffer): {
  messages: string[]
  closeReceived: boolean
  remaining: Buffer
} {
  const messages: string[] = []
  let closeReceived = false
  let offset = 0

  while (offset + 2 <= buffer.length) {
    const first = buffer[offset]!
    const second = buffer[offset + 1]!
    const opcode = first & 0x0f
    let payloadLen = second & 0x7f
    let headerLen = 2

    if (payloadLen === 126) {
      if (offset + 4 > buffer.length) break
      payloadLen = buffer.readUInt16BE(offset + 2)
      headerLen = 4
    } else if (payloadLen === 127) {
      if (offset + 10 > buffer.length) break
      payloadLen = Number(buffer.readBigUInt64BE(offset + 2))
      headerLen = 10
    }

    const frameLen = headerLen + payloadLen
    if (offset + frameLen > buffer.length) break

    const payload = buffer.subarray(offset + headerLen, offset + frameLen)
    if (opcode === 0x08) {
      closeReceived = true
    } else if (opcode === 0x01) {
      messages.push(payload.toString('utf8'))
    }
    offset += frameLen
  }

  return {
    messages,
    closeReceived,
    remaining: buffer.subarray(offset),
  }
}

export class DaemonControlClient {
  private readonly options: DaemonControlClientOptions
  private readonly requestTimeoutMs: number
  private readonly reconnectBaseMs: number
  private readonly reconnectMaxMs: number
  private nextId = 1
  private wsSocket: Duplex | null = null
  private wsBuffer: Buffer = Buffer.alloc(0)
  private lastSeq = 0
  private closed = false
  private reconnectAttempt = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private subscribeOptions: SubscribeEventsOptions | null = null
  private readonly eventListeners = new Set<(event: ControlEventFrame) => void>()

  constructor(options: DaemonControlClientOptions) {
    this.options = options
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000
    this.reconnectBaseMs = options.reconnectBaseMs ?? 300
    this.reconnectMaxMs = options.reconnectMaxMs ?? 5_000
  }

  /** 从 `<configDir>/daemon-control.json` 自动发现并创建客户端 */
  static fromDiscovery(configDir?: string): DaemonControlClient {
    const discovered = discoverDaemonControl(configDir)
    if (!discovered) {
      throw new Error('未找到运行中的 Proma 控制面（daemon-control.json 不存在或无效）')
    }
    return DaemonControlClient.fromDiscoveryRecord(discovered)
  }

  static fromDiscoveryRecord(record: DaemonClientDiscovery): DaemonControlClient {
    return new DaemonControlClient({
      transport: record.transport,
      endpoint: record.endpoint,
      token: record.token,
    })
  }

  get currentLastSeq(): number {
    return this.lastSeq
  }

  onEvent(listener: (event: ControlEventFrame) => void): () => void {
    this.eventListeners.add(listener)
    return () => {
      this.eventListeners.delete(listener)
    }
  }

  async rpc<R = unknown, P = unknown>(method: string, params?: P): Promise<R> {
    const id = this.nextId++
    const bodyObj: ControlRpcRequest<string, P> =
      params === undefined
        ? { jsonrpc: '2.0', id, method }
        : { jsonrpc: '2.0', id, method, params }
    const body = JSON.stringify(bodyObj)

    const reqOpts = this.buildHttpRequestOptions('POST', CONTROL_RPC_PATH, {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(body, 'utf8')),
      authorization: `Bearer ${this.options.token}`,
    })

    const rawResponse = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = httpRequest(reqOpts, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.once('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8'),
          })
        })
      })
      req.setTimeout(this.requestTimeoutMs, () => {
        req.destroy(new Error(`控制面 RPC 请求超时：${method}`))
      })
      req.once('error', reject)
      req.write(body)
      req.end()
    })

    let parsed: ControlRpcResponse<R>
    try {
      parsed = JSON.parse(rawResponse.text) as ControlRpcResponse<R>
    } catch {
      throw new Error(`控制面返回非 JSON 响应（HTTP ${rawResponse.status}）`)
    }

    if ('error' in parsed) {
      throw new DaemonRpcError(parsed.error.code, parsed.error.message, parsed.error.data)
    }
    return parsed.result
  }

  /** 建立 WebSocket 事件订阅连接，自动追踪 lastSeq 并在断线后按指数退避重连补发 */
  async connectEvents(options: SubscribeEventsOptions = {}): Promise<{ currentSeq: number; replayedCount: number }> {
    this.closed = false
    this.subscribeOptions = options
    if (typeof options.lastSeq === 'number' && options.lastSeq > this.lastSeq) {
      this.lastSeq = options.lastSeq
    }
    if (options.onEvent) {
      this.eventListeners.add(options.onEvent)
    }
    return this.openWsConnection()
  }

  close(): void {
    this.closed = true
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    const socket = this.wsSocket
    this.wsSocket = null
    if (socket) {
      try {
        socket.end()
        socket.destroy()
      } catch {
        // 忽略
      }
    }
    this.eventListeners.clear()
  }

  private buildHttpRequestOptions(
    method: string,
    path: string,
    headers: Record<string, string>,
  ): RequestOptions {
    if (this.options.transport === 'tcp-loopback') {
      const parsed = new URL(this.options.endpoint)
      return {
        method,
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 80,
        path,
        headers,
      }
    }
    return {
      method,
      socketPath: this.options.endpoint,
      path,
      headers,
    }
  }

  private openWsConnection(): Promise<{ currentSeq: number; replayedCount: number }> {
    return new Promise((resolve, reject) => {
      let settled = false
      const wsKey = randomBytes(16).toString('base64')
      const reqOpts = this.buildHttpRequestOptions('GET', CONTROL_EVENTS_PATH, {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': wsKey,
        authorization: `Bearer ${this.options.token}`,
      })

      const req = httpRequest(reqOpts)
      req.once('error', (err) => {
        if (!settled) {
          settled = true
          reject(err)
        }
      })

      req.once('response', (res) => {
        if (!settled) {
          settled = true
          reject(new Error(`控制面 WebSocket 握手被拒绝（HTTP ${res.statusCode ?? 0}）`))
        }
        res.resume()
      })

      req.once('upgrade', (_res, socket, head) => {
        this.wsSocket = socket
        this.wsBuffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0)
        this.reconnectAttempt = 0

        const handleDisconnect = (): void => {
          if (this.wsSocket !== socket) return
          this.wsSocket = null
          this.subscribeOptions?.onDisconnect?.()
          if (!this.closed && this.subscribeOptions?.autoReconnect !== false) {
            this.scheduleReconnect()
          }
        }

        socket.on('data', (chunk: Buffer) => {
          this.wsBuffer = Buffer.concat([this.wsBuffer, chunk])
          const decoded = decodeServerWsFrames(this.wsBuffer)
          this.wsBuffer = Buffer.from(decoded.remaining)

          for (const raw of decoded.messages) {
            let msg: ControlWsServerMessage
            try {
              msg = JSON.parse(raw) as ControlWsServerMessage
            } catch {
              continue
            }
            if (msg.type === 'event') {
              if (msg.event.seq > this.lastSeq) {
                this.lastSeq = msg.event.seq
              }
              for (const listener of Array.from(this.eventListeners)) {
                listener(msg.event)
              }
            } else if (msg.type === 'subscribed') {
              if (msg.currentSeq > this.lastSeq && msg.replayedCount === 0) {
                this.lastSeq = msg.currentSeq
              }
              const info = { currentSeq: msg.currentSeq, replayedCount: msg.replayedCount }
              this.subscribeOptions?.onConnected?.(info)
              if (!settled) {
                settled = true
                resolve(info)
              }
            }
          }

          if (decoded.closeReceived) {
            socket.destroy()
            handleDisconnect()
          }
        })

        socket.once('close', handleDisconnect)
        socket.once('error', handleDisconnect)

        const subMsg: ControlWsClientMessage = {
          type: 'subscribe',
          topics: this.subscribeOptions?.topics,
          lastSeq: this.lastSeq,
        }
        socket.write(encodeMaskedWsTextFrame(JSON.stringify(subMsg)))
      })

      req.end()
    })
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.closed) return
    const delay = Math.min(
      this.reconnectBaseMs * Math.pow(2, this.reconnectAttempt),
      this.reconnectMaxMs,
    )
    this.reconnectAttempt += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.closed) return
      void this.openWsConnection().catch(() => {
        if (!this.closed) this.scheduleReconnect()
      })
    }, delay)
  }
}
