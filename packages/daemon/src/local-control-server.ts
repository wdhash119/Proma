/**
 * LocalControlServer — Proma 本机控制面服务（M7）。
 *
 * 与 `external-api-server.ts`（Scoped Token、可远程暴露）物理隔离：
 * - 监听方式：Unix Domain Socket（macOS/Linux `0600`）、Windows Named Pipe 或回环随机端口调试模式；
 * - 鉴权方式：常量时间校验 `daemon-control.json` 中每次启动生成的 256-bit 随机 Bearer/Cookie Token；
 * - RPC 协议：`POST /control/v1/rpc`（JSON-RPC 2.0）；
 * - 实时事件流：`GET /control/v1/events`（WebSocket 升级，支持按 topic 订阅、`lastSeq` 断线补发、双向 RPC 与心跳）。
 *
 * 零外部依赖：基于 `node:http` + 标准 RFC 6455 WebSocket 帧实现，
 * 原生兼容 Bun / Node 以及 UDS / Named Pipe / TCP loopback。
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, statSync, unlinkSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import type { HostEventSink } from '@proma/host-platform'
import {
  CONTROL_EVENTS_PATH,
  CONTROL_PROTOCOL_VERSION,
  CONTROL_RPC_ERROR_CODES,
  CONTROL_RPC_PATH,
  createMethodNotFoundError,
  createRpcError,
  createRpcSuccess,
  isControlRpcNotImplementedError,
  isControlRpcRequest,
  resolveControlEventTopic,
  type ControlEventFrame,
  type ControlRpcResponse,
  type ControlWsClientMessage,
  type ControlWsServerMessage,
  type DaemonHealthResult,
  type DaemonInfoResult,
} from '@proma/shared'
import type { ControlTransport } from './daemon-bootstrap'
import type { DaemonRunMode } from './daemon-lock'

const WS_MAGIC_GUID = '258EAFA5-E914-47AA-95CA-C5AB0DC85B11'
const DEFAULT_EVENT_BUFFER_SIZE = 500
const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024 // 10 MiB
const DEFAULT_MAX_WS_MESSAGE_BYTES = 10 * 1024 * 1024 // 10 MiB

export type ControlRpcHandler<P = unknown, R = unknown> = (params: P) => Promise<R> | R

export interface LocalControlServerOptions {
  /** 监听传输类型 */
  transport: ControlTransport
  /** UDS 文件路径 / Named Pipe 路径 / TCP host */
  endpoint: string
  /** tcp-loopback 模式下的监听端口（传 0 自动分配随机端口） */
  port?: number
  /** 鉴权 Cookie Token（256-bit hex） */
  token: string
  /** 运行模式 */
  mode: DaemonRunMode
  /** 应用版本 */
  appVersion?: string
  /** 启动时间戳 */
  startedAt?: number
  /** 绑定的宿主事件总线；传入后自动订阅，将宿主 IPC channel 映射为协议 topic 后转发至 WS 客户端 */
  eventSink?: HostEventSink
  /** 事件环形缓冲区大小（用于断线重连 lastSeq 补发） */
  eventBufferSize?: number
  /** 可选：返回后台服务是否已完成异步初始化，供 `daemon.health` 暴露就绪度 */
  getBackgroundReady?: () => boolean
  /** `daemon.shutdown` 回调 */
  onShutdownRequest?: () => Promise<void> | void
}

interface WsFragmentState {
  active: boolean
  chunks: Buffer[]
  totalBytes: number
}

interface WsClientConnection {
  readonly socket: Duplex
  topics: Set<string> | null // null 表示订阅全部 topic
  buffer: Buffer
  fragments: WsFragmentState
  closed: boolean
}

function constantTimeTokenMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(actual, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function parseRequestTarget(rawUrl: string | undefined): { pathname: string; queryToken: string | null } {
  const value = rawUrl ?? '/'
  const qIndex = value.indexOf('?')
  const pathname = qIndex === -1 ? value : value.slice(0, qIndex)
  if (qIndex === -1) return { pathname, queryToken: null }
  const params = new URLSearchParams(value.slice(qIndex + 1))
  const token = params.get('token')
  return { pathname, queryToken: token ? token.trim() : null }
}

function extractBearerToken(req: IncomingMessage): string | null {
  const authHeader = req.headers.authorization
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return authHeader.slice('Bearer '.length).trim()
  }
  return parseRequestTarget(req.url).queryToken
}

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  const len = payload.length
  if (len < 126) {
    const frame = Buffer.allocUnsafe(2 + len)
    frame[0] = 0x81 // FIN + text frame
    frame[1] = len
    payload.copy(frame, 2)
    return frame
  }
  if (len < 65536) {
    const frame = Buffer.allocUnsafe(4 + len)
    frame[0] = 0x81
    frame[1] = 126
    frame.writeUInt16BE(len, 2)
    payload.copy(frame, 4)
    return frame
  }
  const frame = Buffer.allocUnsafe(10 + len)
  frame[0] = 0x81
  frame[1] = 127
  frame.writeBigUInt64BE(BigInt(len), 2)
  payload.copy(frame, 10)
  return frame
}

function decodeWsFrames(
  buffer: Buffer,
  fragments: WsFragmentState,
): {
  messages: string[]
  closeReceived: boolean
  protocolError: boolean
  pingPayloads: Buffer[]
  remaining: Buffer
} {
  const messages: string[] = []
  const pingPayloads: Buffer[] = []
  let closeReceived = false
  let protocolError = false
  let offset = 0

  while (offset + 2 <= buffer.length) {
    const first = buffer[offset]!
    const second = buffer[offset + 1]!
    const fin = (first & 0x80) !== 0
    const opcode = first & 0x0f
    const masked = (second & 0x80) !== 0
    let payloadLen = second & 0x7f
    let headerLen = 2

    if (payloadLen === 126) {
      if (offset + 4 > buffer.length) break
      payloadLen = buffer.readUInt16BE(offset + 2)
      headerLen = 4
    } else if (payloadLen === 127) {
      if (offset + 10 > buffer.length) break
      const bigLen = buffer.readBigUInt64BE(offset + 2)
      if (bigLen > BigInt(DEFAULT_MAX_WS_MESSAGE_BYTES)) {
        protocolError = true
        break
      }
      payloadLen = Number(bigLen)
      headerLen = 10
    }

    if (payloadLen > DEFAULT_MAX_WS_MESSAGE_BYTES) {
      protocolError = true
      break
    }

    const maskLen = masked ? 4 : 0
    const frameLen = headerLen + maskLen + payloadLen
    if (offset + frameLen > buffer.length) break

    const maskStart = offset + headerLen
    const payloadStart = maskStart + maskLen
    const payload = Buffer.from(buffer.subarray(payloadStart, payloadStart + payloadLen))

    if (masked) {
      for (let i = 0; i < payload.length; i += 1) {
        payload[i] = payload[i]! ^ buffer[maskStart + (i % 4)]!
      }
    }

    if (opcode === 0x08) {
      closeReceived = true
    } else if (opcode === 0x09) {
      pingPayloads.push(payload)
    } else if (opcode === 0x0a) {
      // Pong 控制帧，忽略
    } else if (opcode === 0x01) {
      if (fin) {
        fragments.active = false
        fragments.chunks = []
        fragments.totalBytes = 0
        messages.push(payload.toString('utf8'))
      } else {
        fragments.active = true
        fragments.chunks = [payload]
        fragments.totalBytes = payload.length
      }
    } else if (opcode === 0x00) {
      // RFC 6455 分片续帧
      if (fragments.active) {
        fragments.totalBytes += payload.length
        if (fragments.totalBytes > DEFAULT_MAX_WS_MESSAGE_BYTES) {
          fragments.active = false
          fragments.chunks = []
          fragments.totalBytes = 0
          protocolError = true
          break
        }
        fragments.chunks.push(payload)
        if (fin) {
          messages.push(Buffer.concat(fragments.chunks).toString('utf8'))
          fragments.active = false
          fragments.chunks = []
          fragments.totalBytes = 0
        }
      }
    }

    offset += frameLen
  }

  return {
    messages,
    closeReceived,
    protocolError,
    pingPayloads,
    remaining: buffer.subarray(offset),
  }
}

function encodeWsPongFrame(payload: Buffer): Buffer {
  // RFC 6455 规定控制帧负载不得超过 125 字节
  const safePayload = payload.length > 125 ? payload.subarray(0, 125) : payload
  const frame = Buffer.allocUnsafe(2 + safePayload.length)
  frame[0] = 0x8a // FIN + pong
  frame[1] = safePayload.length
  safePayload.copy(frame, 2)
  return frame
}

function topicMatches(clientTopics: Set<string> | null, topic: string): boolean {
  if (clientTopics === null) return true
  if (clientTopics.has('*')) return true
  return clientTopics.has(topic)
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const encoded = JSON.stringify(body)
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(encoded, 'utf8'),
  })
  res.end(encoded)
}

export class LocalControlServer {
  private readonly options: LocalControlServerOptions
  private readonly startedAt: number
  private readonly handlers = new Map<string, ControlRpcHandler>()
  private readonly wsClients = new Set<WsClientConnection>()
  private readonly eventBuffer: ControlEventFrame[] = []
  private readonly maxBufferSize: number
  private server: Server | null = null
  private unsubEventSink: (() => void) | null = null
  private seq = 0
  private activeTransport: ControlTransport
  private boundEndpoint: string
  private boundUdsIno: number | null = null

  constructor(options: LocalControlServerOptions) {
    this.options = options
    this.startedAt = options.startedAt ?? Date.now()
    this.maxBufferSize = options.eventBufferSize ?? DEFAULT_EVENT_BUFFER_SIZE
    this.activeTransport = options.transport
    this.boundEndpoint = options.endpoint
    this.registerBuiltinHandlers()
  }

  get currentTransport(): ControlTransport {
    return this.activeTransport
  }

  get currentEndpoint(): string {
    return this.boundEndpoint
  }

  get currentSeq(): number {
    return this.seq
  }

  get activeWsClientCount(): number {
    return this.wsClients.size
  }

  registerHandler<P = unknown, R = unknown>(method: string, handler: ControlRpcHandler<P, R>): void {
    this.handlers.set(method, handler as ControlRpcHandler)
  }

  unregisterHandler(method: string): void {
    this.handlers.delete(method)
  }

  /** 发布一条实时事件至环形缓冲区与所有匹配的 WS 订阅者 */
  publishEvent<T = unknown>(topic: string, payload: T): ControlEventFrame<T> {
    const frame: ControlEventFrame<T> = {
      seq: ++this.seq,
      topic,
      payload,
      timestamp: Date.now(),
    }
    this.eventBuffer.push(frame)
    if (this.eventBuffer.length > this.maxBufferSize) {
      this.eventBuffer.shift()
    }
    const wire: ControlWsServerMessage = { type: 'event', event: frame }
    const encoded = encodeWsTextFrame(JSON.stringify(wire))
    for (const client of Array.from(this.wsClients)) {
      if (client.closed) continue
      if (topicMatches(client.topics, topic)) {
        try {
          client.socket.write(encoded)
        } catch {
          this.closeWsClient(client)
        }
      }
    }
    return frame
  }

  /** 查询序号严格大于 `lastSeq` 的历史事件（供断线重连补发） */
  getEventsSince(lastSeq: number, topics?: string[] | null): ControlEventFrame[] {
    const topicSet = topics && topics.length > 0 ? new Set(topics) : null
    return this.eventBuffer.filter(
      (event) => event.seq > lastSeq && topicMatches(topicSet, event.topic),
    )
  }

  async start(): Promise<string> {
    if (this.server) return this.boundEndpoint

    // UDS 启动前清理残留 socket 文件
    if (this.options.transport === 'uds' && existsSync(this.options.endpoint)) {
      try {
        unlinkSync(this.options.endpoint)
      } catch {
        // 忽略
      }
    }

    const server = createServer((req, res) => {
      void this.handleHttpRequest(req, res)
    })

    server.on('upgrade', (req, socket, head) => {
      this.handleUpgradeRequest(req, socket, head)
    })

    const listenTcpLoopback = (port: number): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject)
          const addr = server.address()
          if (addr && typeof addr === 'object') {
            this.boundEndpoint = ['http:', '', `127.0.0.1:${addr.port}`].join('/')
          }
          this.activeTransport = 'tcp-loopback'
          resolve()
        })
      })

    if (this.options.transport === 'tcp-loopback') {
      await listenTcpLoopback(this.options.port ?? 0)
    } else {
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject)
          server.listen(this.options.endpoint, () => {
            server.off('error', reject)
            if (this.options.transport === 'uds') {
              try {
                chmodSync(this.options.endpoint, 0o600)
              } catch {
                // 某些文件系统不支持 chmod
              }
              try {
                this.boundUdsIno = statSync(this.options.endpoint).ino
              } catch {
                this.boundUdsIno = null
              }
            }
            this.activeTransport = this.options.transport
            resolve()
          })
        })
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code
        const canFallback =
          this.options.transport === 'named-pipe' &&
          (code === 'ENOENT' || code === 'EACCES' || code === 'EINVAL')
        if (!canFallback) {
          throw err
        }
        console.warn(
          `[local-control-server] Named Pipe 监听失败（${code}），自动回退至 tcp-loopback（127.0.0.1:0）`,
        )
        await listenTcpLoopback(0)
      }
    }

    this.server = server

    if (this.options.eventSink) {
      this.unsubEventSink = this.options.eventSink.subscribe((channel, payload) => {
        const topic = resolveControlEventTopic(channel)
        if (!topic) {
          // 桌面端私有 IPC channel 不进入控制面事件流。
          console.debug(`[local-control-server] 未映射的宿主事件 channel，已丢弃: ${channel}`)
          return
        }
        this.publishEvent(topic, payload)
      })
    }

    return this.boundEndpoint
  }

  async stop(): Promise<void> {
    this.unsubEventSink?.()
    this.unsubEventSink = null

    for (const client of Array.from(this.wsClients)) {
      this.closeWsClient(client)
    }

    const server = this.server
    this.server = null
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    }

    const udsIno = this.boundUdsIno
    this.boundUdsIno = null
    if (this.options.transport === 'uds' && existsSync(this.options.endpoint)) {
      try {
        // 仅当磁盘上的 UDS 文件仍属于本次 server（inode 一致）时才清理，避免异步 stop 误删新实例 socket
        if (udsIno === null || statSync(this.options.endpoint).ino === udsIno) {
          unlinkSync(this.options.endpoint)
        }
      } catch {
        // 忽略
      }
    }
  }

  async dispatchRpc(raw: unknown): Promise<ControlRpcResponse> {
    if (!isControlRpcRequest(raw)) {
      return createRpcError(null, CONTROL_RPC_ERROR_CODES.INVALID_REQUEST, '无效的 JSON-RPC 2.0 请求')
    }
    const handler = this.handlers.get(raw.method)
    if (!handler) {
      return createMethodNotFoundError(raw.id, raw.method)
    }
    try {
      const result = await handler(raw.params)
      return createRpcSuccess(raw.id, result)
    } catch (error) {
      if (isControlRpcNotImplementedError(error)) {
        return createRpcError(
          raw.id,
          CONTROL_RPC_ERROR_CODES.NOT_IMPLEMENTED,
          error.message,
        )
      }
      return createRpcError(
        raw.id,
        CONTROL_RPC_ERROR_CODES.INTERNAL_ERROR,
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  private registerBuiltinHandlers(): void {
    this.registerHandler<undefined, DaemonHealthResult>('daemon.health', () => ({
      ok: true,
      pid: process.pid,
      uptimeMs: Date.now() - this.startedAt,
      mode: this.options.mode,
      protocolVersion: CONTROL_PROTOCOL_VERSION,
      currentSeq: this.seq,
      ...(this.options.getBackgroundReady
        ? { backgroundReady: this.options.getBackgroundReady() }
        : {}),
    }))

    this.registerHandler<undefined, DaemonInfoResult>('daemon.info', () => ({
      pid: process.pid,
      mode: this.options.mode,
      appVersion: this.options.appVersion ?? '0.1.0',
      platform: process.platform,
      nodeVersion: process.version,
      protocolVersion: CONTROL_PROTOCOL_VERSION,
      startedAt: this.startedAt,
      registeredMethods: Array.from(this.handlers.keys()).sort(),
      activeWsClients: this.wsClients.size,
    }))

    this.registerHandler('daemon.shutdown', async () => {
      if (this.options.onShutdownRequest) {
        setTimeout(() => {
          void this.options.onShutdownRequest?.()
        }, 10)
      }
      return { accepted: true }
    })
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const token = extractBearerToken(req)
    if (!token || !constantTimeTokenMatch(this.options.token, token)) {
      sendJson(
        res,
        401,
        createRpcError(null, CONTROL_RPC_ERROR_CODES.UNAUTHORIZED, '控制面鉴权失败：Token 缺失或无效'),
      )
      return
    }

    const { pathname } = parseRequestTarget(req.url)
    if (req.method !== 'POST' || pathname !== CONTROL_RPC_PATH) {
      sendJson(res, 404, { error: 'Not Found' })
      return
    }

    let bodyText: string
    try {
      bodyText = await this.readBody(req)
    } catch (error) {
      sendJson(
        res,
        413,
        createRpcError(
          null,
          CONTROL_RPC_ERROR_CODES.INVALID_REQUEST,
          error instanceof Error ? error.message : '请求体异常',
        ),
      )
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(bodyText)
    } catch {
      sendJson(res, 400, createRpcError(null, CONTROL_RPC_ERROR_CODES.PARSE_ERROR, 'JSON 解析失败'))
      return
    }

    const response = await this.dispatchRpc(parsed)
    sendJson(res, 200, response)
  }

  private readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      let total = 0
      req.on('data', (chunk: Buffer) => {
        total += chunk.length
        if (total > DEFAULT_MAX_BODY_BYTES) {
          reject(new Error('请求体超过 10 MiB 限制'))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      req.once('error', reject)
    })
  }

  private handleUpgradeRequest(req: IncomingMessage, socket: Duplex, head: Buffer = Buffer.alloc(0)): void {
    const { pathname } = parseRequestTarget(req.url)
    if (pathname !== CONTROL_EVENTS_PATH) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
      socket.destroy()
      return
    }

    const token = extractBearerToken(req)
    if (!token || !constantTimeTokenMatch(this.options.token, token)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
      socket.destroy()
      return
    }

    const key = req.headers['sec-websocket-key']
    if (typeof key !== 'string' || !key) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n')
      socket.destroy()
      return
    }

    const accept = createHash('sha1').update(`${key}${WS_MAGIC_GUID}`).digest('base64')
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n',
      ].join('\r\n'),
    )

    const client: WsClientConnection = {
      socket,
      topics: null,
      buffer: Buffer.alloc(0),
      fragments: { active: false, chunks: [], totalBytes: 0 },
      closed: false,
    }
    this.wsClients.add(client)

    const processChunk = (chunk: Buffer): void => {
      if (client.closed || chunk.length === 0) return
      client.buffer = Buffer.concat([client.buffer, chunk])
      const decoded = decodeWsFrames(client.buffer, client.fragments)
      client.buffer = Buffer.from(decoded.remaining)

      if (decoded.protocolError) {
        this.closeWsClient(client)
        return
      }

      for (const pingPayload of decoded.pingPayloads) {
        if (!client.closed) socket.write(encodeWsPongFrame(pingPayload))
      }

      for (const msg of decoded.messages) {
        void this.handleWsMessage(client, msg)
      }

      if (decoded.closeReceived) {
        this.closeWsClient(client)
      }
    }

    socket.on('data', processChunk)

    socket.once('end', () => this.closeWsClient(client))
    socket.once('close', () => this.closeWsClient(client))
    socket.once('error', () => this.closeWsClient(client))

    // 若客户端将首个 WebSocket 帧（如 subscribe）与 HTTP Upgrade 合包发送，立即解析 head
    if (head.length > 0) {
      processChunk(head)
    }
  }

  private async handleWsMessage(client: WsClientConnection, text: string): Promise<void> {
    let message: ControlWsClientMessage
    try {
      message = JSON.parse(text) as ControlWsClientMessage
    } catch {
      this.sendWsMessage(client, { type: 'error', message: '无效的 JSON 消息' })
      return
    }

    if (message.type === 'ping') {
      this.sendWsMessage(client, { type: 'pong', timestamp: Date.now() })
      return
    }

    if (message.type === 'subscribe') {
      if (message.topics && message.topics.length > 0) {
        client.topics = new Set(message.topics)
      } else {
        client.topics = null
      }
      let replayedCount = 0
      if (typeof message.lastSeq === 'number' && message.lastSeq >= 0) {
        const missed = this.getEventsSince(message.lastSeq, message.topics)
        for (const event of missed) {
          this.sendWsMessage(client, { type: 'event', event })
          replayedCount += 1
        }
      }
      this.sendWsMessage(client, {
        type: 'subscribed',
        topics: client.topics ? Array.from(client.topics) : ['*'],
        currentSeq: this.seq,
        replayedCount,
      })
      return
    }

    if (message.type === 'unsubscribe') {
      if (client.topics) {
        for (const topic of message.topics) client.topics.delete(topic)
      }
      return
    }

    if (message.type === 'rpc') {
      const response = await this.dispatchRpc(message.request)
      this.sendWsMessage(client, { type: 'rpc_response', response })
    }
  }

  private sendWsMessage(client: WsClientConnection, message: ControlWsServerMessage): void {
    if (client.closed) return
    try {
      client.socket.write(encodeWsTextFrame(JSON.stringify(message)))
    } catch {
      this.closeWsClient(client)
    }
  }

  private closeWsClient(client: WsClientConnection): void {
    if (client.closed) return
    client.closed = true
    this.wsClients.delete(client)
    try {
      client.socket.end()
      client.socket.destroy()
    } catch {
      // 忽略
    }
  }
}
