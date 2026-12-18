/**
 * 微信 Bridge 服务
 *
 * 基于微信 iLink Bot API（官方协议）实现：
 * - QR 码扫码登录
 * - HTTP 长轮询接收消息
 * - 发送消息/输入状态
 *
 * 消息路由到 Proma Agent，回复通过 iLink API 发送。
 */

import { BrowserWindow } from 'electron'
import type {
  WeChatBridgeState,
  WeChatCredentials,
  WeChatIncomingMessage,
  WeChatMessageItem,
} from '@proma/shared'
import { WECHAT_IPC_CHANNELS, WECHAT_ITEM_TYPE, WECHAT_MESSAGE_TYPE, WECHAT_MESSAGE_STATE } from '@proma/shared'
import { sleep } from '@proma/shared'
import { getDecryptedCredentials, saveWeChatCredentials, clearWeChatCredentials, getWeChatConfig, updateWeChatDefaultWorkspace } from './wechat-config'
import { getWeChatBindingsPath, getWeChatSyncPath } from './config-paths'
import { BridgeCommandHandler, type BridgeAttachment } from './bridge-command-handler'
import { resolveExternalWeChatTarget } from './wechat-external-target'
import { createJsonBridgeChatBindingStore } from './bridge-binding-store'
import { registerBridgeOutbound } from './bridge-outbound-registry'
import { onAbort } from './abort-utils'
import { inferImageMediaType, saveImageToSession, saveFileToSession, inferExtension, MAX_IMAGE_SIZE } from './bridge-attachment-utils'
import { getAgentWorkspace } from './agent-workspace-manager'
import * as crypto from 'node:crypto'
import QRCode from 'qrcode'

import { redactSensitiveLogText, redactSensitiveLogValue } from './bridge-log-redaction'
import { assertWeChatSendSucceeded } from './wechat-api-utils'
import { appendWeChatAgentSourceMarker } from './wechat-agent-input'
import { writeJsonFileAtomic, readJsonFileSafe } from './safe-file'

// ===== iLink API 常量 =====

const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com'
const QR_CODE_URL = `${DEFAULT_BASE_URL}/ilink/bot/get_bot_qrcode?bot_type=3`
const QR_STATUS_URL = `${DEFAULT_BASE_URL}/ilink/bot/get_qrcode_status?qrcode=`
const LONG_POLL_TIMEOUT_MS = 40_000
const SEND_TIMEOUT_MS = 15_000
const MAX_CONSECUTIVE_FAILURES = 5
const INITIAL_BACKOFF_MS = 3_000
const MAX_BACKOFF_MS = 60_000
const SESSION_EXPIRED_CODE = -14
const DOWNLOAD_MEDIA_TIMEOUT_MS = 30_000
const MAX_MEDIA_DOWNLOAD_SIZE = 20 * 1024 * 1024
const MAX_FILE_SIZE = 20 * 1024 * 1024
const HANDLE_MESSAGE_TIMEOUT_MS = 90_000
const PENDING_IMAGES_CLEANUP_INTERVAL = 7 * 60 * 1000

const ALLOWED_CDN_HOSTS = [
  '.weixin.qq.com',
  '.wechat.com',
  '.qpic.cn',
  '.qlogo.cn',
]

function isAllowedCdnUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:') return false
    return ALLOWED_CDN_HOSTS.some(suffix => parsed.hostname.endsWith(suffix))
  } catch {
    return false
  }
}

/**
 * 组合「下载超时」与「外部取消」的 AbortController。
 *
 * 任一来源触发都会中止下载；dispose 负责清理定时器与 abort 监听器。
 */
function createLinkedAbort(timeoutMs: number, signal?: AbortSignal): { controller: AbortController; dispose: () => void } {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  // onAbort 对已经中止的 signal 会同步执行 handler，下面的显式 abort 只是幂等兜底（重复 abort 不会再派发事件）。
  const detach = signal ? onAbort(signal, () => controller.abort()) : (): void => {}
  if (signal?.aborted) controller.abort()
  return {
    controller,
    dispose: () => {
      clearTimeout(timeout)
      detach()
    },
  }
}

/** 外部取消后不再继续后续步骤；错误名保持 AbortError，便于上层区分取消与失败。 */
function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  const error = new Error('处理已取消')
  error.name = 'AbortError'
  throw error
}

async function fetchMediaWithSizeGuard(url: string, ac: AbortController, label: string, signal?: AbortSignal): Promise<Buffer> {
  throwIfAborted(signal)
  const resp = await fetch(url, { signal: ac.signal })
  if (!resp.ok) {
    const body = await resp.text().catch(() => '')
    throw new Error(`${label} 失败: HTTP ${resp.status} ${body.slice(0, 200)}`)
  }
  const cl = resp.headers.get('content-length')
  if (cl && parseInt(cl, 10) > MAX_MEDIA_DOWNLOAD_SIZE) {
    ac.abort()
    throw new Error(`${label} 中止: Content-Length ${cl} 超过 ${MAX_MEDIA_DOWNLOAD_SIZE} 限制`)
  }
  const buf = Buffer.from(await resp.arrayBuffer())
  if (buf.length > MAX_MEDIA_DOWNLOAD_SIZE) {
    throw new Error(`${label} 中止: 实际大小 ${buf.length} 超过 ${MAX_MEDIA_DOWNLOAD_SIZE} 限制`)
  }
  return buf
}

// ===== iLink API 响应类型 =====

interface QRCodeResponse {
  qrcode: string
  qrcode_img_content: string
}

interface QRStatusResponse {
  status: string
  bot_token: string
  ilink_bot_id: string
  baseurl: string
  ilink_user_id: string
}

interface GetUpdatesResponse {
  ret: number
  errcode?: number
  errmsg?: string
  msgs: WeChatIncomingMessage[]
  get_updates_buf: string
}

interface SendMessageResponse {
  ret?: number
  errcode?: number
  errmsg?: string
}

interface GetConfigResponse {
  ret: number
  errmsg?: string
  typing_ticket?: string
}

// ===== 工具函数 =====

function generateWechatUIN(): string {
  const buf = crypto.randomBytes(4)
  const n = buf.readUInt32LE()
  return Buffer.from(String(n)).toString('base64')
}

/**
 * 解析 iLink aes_key 为 16 字节原始 AES key
 *
 * 参考官方 SDK @tencent-weixin/openclaw-weixin：
 * - 图片场景：base64(raw 16 bytes)
 * - 文件/语音/视频：base64(32-char hex string)
 * - 备选：直接 32-char hex string（无 base64 外层）
 *
 * 依次尝试：base64→16B / base64→hex→16B / hex→16B
 */
function parseAesKey(aesKeyBase64: string): Buffer {
  const decoded = Buffer.from(aesKeyBase64, 'base64')
  if (decoded.length === 16) return decoded
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString('ascii'))) {
    return Buffer.from(decoded.toString('ascii'), 'hex')
  }
  // 备选：输入本身就是 32-char hex（未经 base64 编码）
  if (aesKeyBase64.length === 32 && /^[0-9a-fA-F]{32}$/.test(aesKeyBase64)) {
    return Buffer.from(aesKeyBase64, 'hex')
  }
  throw new Error(`aes_key 解析失败：期望 16 字节或 32 字符 hex，实际 base64 解码后 ${decoded.length} 字节`)
}

function decryptAesEcbWithKey(ciphertext: Buffer, key: Buffer): Buffer {
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
    throw new Error(`AES-ECB 密文长度非法: ${ciphertext.length}`)
  }
  const decipher = crypto.createDecipheriv('aes-128-ecb', key, null)
  decipher.setAutoPadding(true)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

// ===== 批处理与游标推进 =====

/**
 * 游标文件同时保存「当前游标」与「最近成功处理的 message_id」。
 *
 * 只靠游标无法应对崩溃重放：服务端会从旧游标重新下发已处理过的消息，
 * 没有幂等记录就会被二次送进 Agent、二次回复用户。
 */
export interface WeChatSyncState {
  /** iLink get_updates_buf 游标 */
  get_updates_buf: string
  /** 最近成功处理的 message_id，最旧在前；旧格式文件没有该字段时为空数组 */
  recentProcessedIds: string[]
}

/** 已处理 message_id 环形缓冲容量：足够覆盖崩溃重放窗口，又不让游标文件无限增长。 */
export const WECHAT_PROCESSED_ID_LIMIT = 200

export interface WeChatDeadLetterRecord {
  /** 服务端 message_id；缺失时标记为 (无 message_id) */
  messageId: string
  /** 实际尝试次数 */
  attempts: number
  /** 脱敏后的错误描述 */
  error: string
}

export interface WeChatBatchLogger {
  warn: (message: string, detail?: unknown) => void
  error: (message: string, detail?: unknown) => void
}

export interface WeChatBatchOptions {
  /** 本批待处理消息（服务端下发顺序） */
  messages: WeChatIncomingMessage[]
  /** 本批处理完后要推进到的新游标；空字符串表示不推进 */
  pendingCursor: string
  /** 当前已持久化的游标状态 */
  state: WeChatSyncState
  /** 单条消息处理函数；signal 在超时或外层取消时触发，用于尽量真正中止处理 */
  handleMessage: (msg: WeChatIncomingMessage, signal: AbortSignal) => Promise<void>
  /** 外层取消信号（Bridge 停止/登出） */
  signal?: AbortSignal
  /** 单条处理超时，默认沿用历史 90s */
  timeoutMs?: number
  /** 单条失败后的重试次数，默认 1（总尝试 2 次） */
  maxRetries?: number
  logger?: WeChatBatchLogger
  /** 落盘回调；由调用方决定写哪个文件，便于测试注入 */
  save?: (state: WeChatSyncState) => void
}

export interface WeChatBatchResult {
  /**
   * 处理后的游标状态。
   * 中止时游标保持入参 state 的值，但 recentProcessedIds 可能已包含本批已处理的消息。
   */
  state: WeChatSyncState
  /** 成功处理条数 */
  processed: number
  /** 被幂等记录跳过的条数 */
  skippedDuplicates: number
  /** 最终失败并记入死信的消息 */
  deadLetters: WeChatDeadLetterRecord[]
  /** 是否因外层取消而提前退出 */
  aborted: boolean
  /** 是否执行了落盘 */
  saved: boolean
}

/** 单条处理超时的哨兵错误，用来和业务错误区分。 */
class WeChatHandlingTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`处理超时（${timeoutMs}ms）`)
    this.name = 'WeChatHandlingTimeoutError'
  }
}

type WeChatAttemptResult =
  | { kind: 'ok' }
  | { kind: 'aborted' }
  | { kind: 'failed'; error: unknown }

/**
 * 单次尝试：超时或外层取消都会 abort 传入的 signal，让可取消阶段（如下载）真正停下来。
 *
 * 注意：timeout 触发后底层任务可能仍在收尾（Agent 运行无法从 Bridge 侧强行终止），
 * 这里不再等待它，只保证不再阻塞队列。
 */
async function attemptHandleMessage(
  handleMessage: (msg: WeChatIncomingMessage, signal: AbortSignal) => Promise<void>,
  msg: WeChatIncomingMessage,
  timeoutMs: number,
  outerSignal?: AbortSignal,
): Promise<WeChatAttemptResult> {
  const controller = new AbortController()
  const detach = outerSignal ? onAbort(outerSignal, () => controller.abort()) : (): void => {}
  if (outerSignal?.aborted) controller.abort()

  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new WeChatHandlingTimeoutError(timeoutMs))
    }, timeoutMs)
  })

  const task = handleMessage(msg, controller.signal)
  // 超时后底层任务可能稍后才 reject，先挂空 catch 避免未处理的 rejection
  task.catch(() => {})

  try {
    await Promise.race([task, timeoutPromise])
    return { kind: 'ok' }
  } catch (error) {
    if (outerSignal?.aborted) return { kind: 'aborted' }
    return { kind: 'failed', error }
  } finally {
    clearTimeout(timer)
    detach()
  }
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * 处理一批微信消息并按语义推进游标。
 *
 * 语义：
 * 1. 每条处理前检查取消信号，abort 立即退出且游标不前进；
 * 2. 已处理 message_id 命中环形缓冲时跳过处理但继续推进游标，避免崩溃重放二次回复；
 * 3. 单条失败重试 maxRetries 次，仍失败则落一条含 message_id 的死信日志后继续，不阻塞队列，
 *    也不静默吞掉；
 * 4. 未 abort 且（有新游标 或 幂等记录发生变化）时落盘一次，游标与已处理记录原子写在一起；
 * 5. abort 时游标保持旧值（未处理消息重启后可重新拉到），但如果本批已处理过消息，
 *    只把幂等环落盘——否则重启重放会把已回复的消息再回一遍。
 */
export async function runWeChatMessageBatch(options: WeChatBatchOptions): Promise<WeChatBatchResult> {
  const {
    messages,
    pendingCursor,
    state,
    handleMessage,
    signal,
    timeoutMs = HANDLE_MESSAGE_TIMEOUT_MS,
    maxRetries = 1,
    logger = console,
    save,
  } = options

  const processedIds = [...state.recentProcessedIds]
  const known = new Set(processedIds)
  const deadLetters: WeChatDeadLetterRecord[] = []
  const attemptsPerMessage = Math.max(0, maxRetries) + 1
  let processed = 0
  let skippedDuplicates = 0

  const isRingChanged = (): boolean => processedIds.length !== state.recentProcessedIds.length
    || processedIds.some((id, index) => id !== state.recentProcessedIds[index])

  /**
   * 中止收尾：游标保持旧值，只在幂等环确实变化时单独落盘。
   * 存盘失败只告警，不能把取消流程变成异常。
   */
  const finishAborted = (): WeChatBatchResult => {
    const abortedState: WeChatSyncState = {
      get_updates_buf: state.get_updates_buf,
      recentProcessedIds: processedIds,
    }
    let saved = false
    if (save && isRingChanged()) {
      try {
        save(abortedState)
        saved = true
      } catch (error) {
        logger.warn('[微信 Bridge] 中止时保存已处理记录失败:', redactSensitiveLogValue(error))
      }
    }
    return { state: abortedState, processed, skippedDuplicates, deadLetters, aborted: true, saved }
  }

  for (const msg of messages) {
    if (signal?.aborted) {
      return finishAborted()
    }

    const messageId = msg.message_id === undefined ? undefined : String(msg.message_id)
    if (messageId !== undefined && known.has(messageId)) {
      skippedDuplicates++
      logger.warn('[微信 Bridge] 跳过重放的已处理消息:', { messageId })
      continue
    }

    let lastError: unknown
    let succeeded = false
    for (let attempt = 1; attempt <= attemptsPerMessage; attempt++) {
      const outcome = await attemptHandleMessage(handleMessage, msg, timeoutMs, signal)
      if (outcome.kind === 'ok') {
        succeeded = true
        break
      }
      if (outcome.kind === 'aborted') {
        return finishAborted()
      }
      lastError = outcome.error
      if (attempt < attemptsPerMessage) {
        logger.warn('[微信 Bridge] 消息处理失败，准备重试:', {
          messageId: messageId ?? '(无 message_id)',
          attempt,
          error: redactSensitiveLogValue(outcome.error),
        })
      }
    }

    if (succeeded) {
      processed++
      if (messageId !== undefined && !known.has(messageId)) {
        known.add(messageId)
        processedIds.push(messageId)
        if (processedIds.length > WECHAT_PROCESSED_ID_LIMIT) {
          processedIds.splice(0, processedIds.length - WECHAT_PROCESSED_ID_LIMIT)
        }
      }
      continue
    }

    const deadLetter: WeChatDeadLetterRecord = {
      messageId: messageId ?? '(无 message_id)',
      attempts: attemptsPerMessage,
      error: redactSensitiveLogText(describeError(lastError)),
    }
    deadLetters.push(deadLetter)
    logger.error('[微信 Bridge] 消息处理最终失败，记入死信并继续推进游标:', deadLetter)
  }

  const ringChanged = isRingChanged()
  const nextState: WeChatSyncState = {
    get_updates_buf: pendingCursor || state.get_updates_buf,
    recentProcessedIds: processedIds,
  }
  const shouldSave = Boolean(save) && (pendingCursor !== '' || ringChanged)
  if (shouldSave) save!(nextState)
  return {
    state: nextState,
    processed,
    skippedDuplicates,
    deadLetters,
    aborted: false,
    saved: shouldSave,
  }
}

/**
 * 解析游标文件内容，兼容只有 get_updates_buf 的旧格式。
 *
 * 字段缺失、类型不符或内容被写坏时都回退到安全默认值，不抛错——
 * 否则一个坏字段会让 Bridge 无法启动长轮询。
 */
export function parseWeChatSyncState(raw: unknown): WeChatSyncState {
  if (!raw || typeof raw !== 'object') return { get_updates_buf: '', recentProcessedIds: [] }
  const record = raw as Record<string, unknown>
  const cursor = typeof record.get_updates_buf === 'string' ? record.get_updates_buf : ''
  const ids: string[] = []
  const rawIds = record.recentProcessedIds
  if (Array.isArray(rawIds)) {
    for (const item of rawIds) {
      if (typeof item !== 'string' || item.length === 0 || ids.includes(item)) continue
      ids.push(item)
    }
  }
  return {
    get_updates_buf: cursor,
    recentProcessedIds: ids.slice(-WECHAT_PROCESSED_ID_LIMIT),
  }
}

// ===== iLink HTTP 客户端 =====

class ILinkClient {
  private baseURL: string
  private botToken: string
  private botId: string
  private wechatUIN: string

  constructor(creds: WeChatCredentials) {
    this.baseURL = creds.baseUrl || DEFAULT_BASE_URL
    this.botToken = creds.botToken
    this.botId = creds.ilinkBotId
    this.wechatUIN = generateWechatUIN()
  }

  get botID(): string {
    return this.botId
  }

  /** 长轮询获取消息 */
  async getUpdates(buf: string, signal?: AbortSignal): Promise<GetUpdatesResponse> {
    return this.post<GetUpdatesResponse>('/ilink/bot/getupdates', {
      get_updates_buf: buf,
      base_info: { channel_version: '1.0.0' },
    }, LONG_POLL_TIMEOUT_MS + 5000, signal)
  }

  /** 发送消息 */
  async sendMessage(toUserId: string, items: WeChatMessageItem[], contextToken: string): Promise<SendMessageResponse> {
    const response = await this.post<SendMessageResponse>('/ilink/bot/sendmessage', {
      msg: {
        from_user_id: this.botId,
        to_user_id: toUserId,
        client_id: `proma_${Date.now()}`,
        message_type: WECHAT_MESSAGE_TYPE.BOT,
        message_state: WECHAT_MESSAGE_STATE.FINISH,
        item_list: items,
        context_token: contextToken,
      },
      base_info: {},
    }, SEND_TIMEOUT_MS)
    assertWeChatSendSucceeded(response)
    return response
  }

  /** 发送文本消息（便捷方法） */
  async sendText(toUserId: string, text: string, contextToken: string): Promise<SendMessageResponse> {
    return this.sendMessage(toUserId, [{
      type: WECHAT_ITEM_TYPE.TEXT,
      text_item: { text },
    }], contextToken)
  }

  /** 获取配置（typing_ticket） */
  async getConfig(userId: string, contextToken: string): Promise<GetConfigResponse> {
    return this.post<GetConfigResponse>('/ilink/bot/getconfig', {
      ilink_user_id: userId,
      context_token: contextToken,
      base_info: {},
    }, 10_000)
  }

  /** 发送"正在输入"状态 */
  async sendTyping(userId: string, typingTicket: string, status: number): Promise<void> {
    await this.post('/ilink/bot/sendtyping', {
      ilink_user_id: userId,
      typing_ticket: typingTicket,
      status,
      base_info: {},
    }, 10_000)
  }

  /**
   * 下载图片
   *
   * 策略：
   * 1. 如果 image_item.url 存在，直接 fetch（部分图片服务端已解密）
   * 2. 否则通过 media.encrypt_query_param 构建 CDN URL，fetch 加密字节后用 AES-128-ECB 解密
   *
   * aes_key 格式不确定，依次尝试 base64→16B / base64→hex→16B / hex→16B。
   */
  async downloadImage(item: WeChatMessageItem, signal?: AbortSignal): Promise<Buffer> {
    const img = item.image_item
    if (!img) throw new Error('缺少 image_item')

    // 路径 1: 直接使用 url（须校验域名白名单）
    if (img.url) {
      if (!isAllowedCdnUrl(img.url)) throw new Error(`图片 URL 域名不在白名单: ${img.url}`)
      const linked = createLinkedAbort(DOWNLOAD_MEDIA_TIMEOUT_MS, signal)
      try {
        return await fetchMediaWithSizeGuard(img.url, linked.controller, '图片直连下载', signal)
      } finally {
        linked.dispose()
      }
    }

    if (!img.media) throw new Error('image_item 既无 url 也无 media')
    const encryptQueryParam = img.media.encrypt_query_param
    const fullUrl = img.media.full_url

    // aeskey: image_item.aeskey (hex) 或 media.aes_key (base64)
    let aesKeyBase64: string | undefined
    if (img.aeskey) {
      aesKeyBase64 = Buffer.from(img.aeskey, 'hex').toString('base64')
    } else if (img.media.aes_key) {
      aesKeyBase64 = img.media.aes_key
    }

    if (!encryptQueryParam && !fullUrl) throw new Error('缺少 encrypt_query_param 和 full_url')

    const cdnBaseUrl = 'https://novac2c.cdn.weixin.qq.com/c2c'
    const url = fullUrl ?? `${cdnBaseUrl}/download?encrypted_query_param=${encodeURIComponent(encryptQueryParam!)}`
    if (!isAllowedCdnUrl(url)) throw new Error(`图片 CDN URL 域名不在白名单: ${url}`)

    const linked = createLinkedAbort(DOWNLOAD_MEDIA_TIMEOUT_MS, signal)
    let encrypted: Buffer
    try {
      encrypted = await fetchMediaWithSizeGuard(url, linked.controller, 'CDN 图片下载', signal)
    } finally {
      linked.dispose()
    }

    if (!aesKeyBase64) return encrypted

    const key = parseAesKey(aesKeyBase64)
    return decryptAesEcbWithKey(encrypted, key)
  }

  /**
   * 下载文件
   *
   * 通过 file_item.media 的 CDN 参数下载并 AES-128-ECB 解密。
   */
  async downloadFile(item: WeChatMessageItem, signal?: AbortSignal): Promise<Buffer> {
    const file = item.file_item
    if (!file) throw new Error('缺少 file_item')
    if (!file.media) throw new Error('file_item 缺少 media')

    const encryptQueryParam = file.media.encrypt_query_param
    const fullUrl = file.media.full_url
    const aesKeyBase64 = file.media.aes_key

    if (!encryptQueryParam && !fullUrl) throw new Error('缺少 encrypt_query_param 和 full_url')

    const cdnBaseUrl = 'https://novac2c.cdn.weixin.qq.com/c2c'
    const url = fullUrl ?? `${cdnBaseUrl}/download?encrypted_query_param=${encodeURIComponent(encryptQueryParam!)}`
    if (!isAllowedCdnUrl(url)) throw new Error(`文件 CDN URL 域名不在白名单: ${url}`)

    const linked = createLinkedAbort(DOWNLOAD_MEDIA_TIMEOUT_MS, signal)
    let encrypted: Buffer
    try {
      encrypted = await fetchMediaWithSizeGuard(url, linked.controller, 'CDN 文件下载', signal)
    } finally {
      linked.dispose()
    }

    if (!aesKeyBase64) return encrypted

    const key = parseAesKey(aesKeyBase64)
    return decryptAesEcbWithKey(encrypted, key)
  }

  private async post<T>(path: string, body: unknown, timeoutMs: number, signal?: AbortSignal): Promise<T> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), timeoutMs)

    // 合并外部 signal，并确保清理监听器
    let detachAbort: (() => void) | null = null
    if (signal && !signal.aborted) {
      detachAbort = onAbort(signal, () => controller.abort())
    } else if (signal?.aborted) {
      clearTimeout(timeout)
      throw new Error('Request aborted')
    }

    try {
      const resp = await fetch(this.baseURL + path, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'AuthorizationType': 'ilink_bot_token',
          'Authorization': `Bearer ${this.botToken}`,
          'X-WECHAT-UIN': this.wechatUIN,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      })

      if (!resp.ok) {
        const text = await resp.text()
        throw new Error(`HTTP ${resp.status}: ${text}`)
      }

      return await resp.json() as T
    } finally {
      clearTimeout(timeout)
      detachAbort?.()
    }
  }
}

// ===== 单例 Bridge =====

interface WeChatImageAttachment {
  id: string
  data: Buffer
  mediaType: string
}

interface WeChatFileAttachment {
  id: string
  data: Buffer
  fileName: string
}

class WeChatBridge {
  private client: ILinkClient | null = null
  private state: WeChatBridgeState = { status: 'disconnected' }
  private pollAbortController: AbortController | null = null
  private loginAbortController: AbortController | null = null
  private getUpdatesBuf = ''
  /** 最近成功处理的 message_id（与游标一同落盘，用于重启后跳过重放消息） */
  private recentProcessedIds: string[] = []
  private polling = false
  private pendingImages = new Map<string, { images: WeChatImageAttachment[]; createdAt: number }>()
  private pendingFiles = new Map<string, { files: WeChatFileAttachment[]; createdAt: number }>()
  /** 记录每个微信 chatId 最近收到的 contextToken，供外部 API 主动推送消息时复用（有容量与过期上限） */
  private lastContextTokens = new Map<string, { token: string; updatedAt: number }>()
  private static readonly CONTEXT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000
  private static readonly CONTEXT_TOKENS_MAX = 200
  private static readonly PENDING_IMAGES_TTL = 10 * 60 * 1000 // 10 minutes
  private static readonly PENDING_IMAGES_MAX = 15
  private static readonly PENDING_FILES_MAX = 15
  private pendingImagesCleanupTimer: ReturnType<typeof setInterval> | null = null

  /** 通用命令处理器（命令路由 + Agent 消息路由 + EventBus 监听） */
  private commandHandler = new BridgeCommandHandler({
    platformName: '微信',
    platformId: 'wechat',
    adapter: {
      sendText: async (chatId: string, text: string, meta?: unknown) => {
        if (!this.client) return
        const ctx = meta as { contextToken?: string } | undefined
        await this.sendTextChunked(chatId, text, ctx?.contextToken ?? '')
      },
    },
    getDefaultWorkspaceId: () => getWeChatConfig().defaultWorkspaceId,
    bindingStore: createJsonBridgeChatBindingStore(getWeChatBindingsPath(), '微信 Bridge'),
    transformAgentInput: appendWeChatAgentSourceMarker,
    onWorkspaceSwitched: (workspaceId) => updateWeChatDefaultWorkspace(workspaceId),
  })

  /** 统一的微信文本发送：超长分段；供命令回复与管家中继共用。 */
  private async sendTextChunked(chatId: string, text: string, contextToken: string): Promise<void> {
    if (!this.client) throw new Error('微信未连接')
    const MAX_LEN = 4000
    const chunks = text.length <= MAX_LEN
      ? [text]
      : text.match(new RegExp(`.{1,${MAX_LEN}}`, 'gs')) ?? [text]
    for (const chunk of chunks) {
      await this.client.sendText(chatId, chunk, contextToken)
    }
  }

  /** 获取当前状态 */
  getStatus(): WeChatBridgeState {
    return { ...this.state }
  }

  private pruneLastContextTokens(now = Date.now()): void {
    for (const [chatId, entry] of this.lastContextTokens) {
      if (now - entry.updatedAt > WeChatBridge.CONTEXT_TOKEN_TTL_MS) {
        this.lastContextTokens.delete(chatId)
      }
    }
    while (this.lastContextTokens.size > WeChatBridge.CONTEXT_TOKENS_MAX) {
      const oldest = this.lastContextTokens.keys().next().value
      if (oldest === undefined) break
      this.lastContextTokens.delete(oldest)
    }
  }

  private rememberContextToken(chatId: string, contextToken: string): void {
    if (!chatId || !contextToken) return
    this.lastContextTokens.delete(chatId)
    this.lastContextTokens.set(chatId, { token: contextToken, updatedAt: Date.now() })
    this.pruneLastContextTokens()
  }

  private getCachedContextToken(chatId: string): string {
    const entry = this.lastContextTokens.get(chatId)
    if (!entry) return ''
    if (Date.now() - entry.updatedAt > WeChatBridge.CONTEXT_TOKEN_TTL_MS) {
      this.lastContextTokens.delete(chatId)
      return ''
    }
    return entry.token
  }

  /** 列出微信聊天与 Proma 会话的当前绑定关系 */
  listBindings(): Array<{
    chatId: string
    sessionId: string
    workspaceId: string
    channelId: string
    modelId?: string
    hasContextToken: boolean
  }> {
    this.pruneLastContextTokens()
    return this.commandHandler.listBindings().map((binding) => ({
      ...binding,
      hasContextToken: Boolean(this.getCachedContextToken(binding.chatId)),
    }))
  }

  /** 将微信 chatId 绑定到指定 Proma 会话 */
  bindChatToSession(chatId: string, sessionId: string): {
    chatId: string
    sessionId: string
    workspaceId: string
  } {
    const binding = this.commandHandler.bindChatToSession(chatId, sessionId)
    return {
      chatId: binding.chatId,
      sessionId: binding.sessionId,
      workspaceId: binding.workspaceId,
    }
  }

  /** 通过外部 API 主动向微信发送文本消息 */
  async sendExternalText(params: {
    chatId?: string
    sessionId?: string
    text: string
    contextToken?: string
  }): Promise<{ chatId: string; sessionId?: string }> {
    if (!this.client || this.state.status !== 'connected') {
      throw new Error('微信 Bridge 未连接，请先在 Proma 连接微信')
    }
    const text = params.text.trim()
    if (!text) {
      throw new Error('发送内容不能为空')
    }

    const target = resolveExternalWeChatTarget({
      chatId: params.chatId,
      sessionId: params.sessionId,
      getBindingBySessionId: (sessionId) => this.commandHandler.getBindingBySessionId(sessionId),
      listBindings: () => this.commandHandler.listBindings(),
      getFallbackUserId: () => getDecryptedCredentials()?.ilinkUserId,
    })
    const targetChatId = target.chatId
    const resolvedSessionId = target.sessionId

    const contextToken = params.contextToken?.trim() || this.getCachedContextToken(targetChatId) || ''
    await this.sendTextChunked(targetChatId, text, contextToken)
    return {
      chatId: targetChatId,
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
    }
  }

  /** 在删除项目时清理指向其会话的聊天绑定。 */
  removeBindingsForDeletedWorkspace(workspaceId: string, sessionIds: Iterable<string>): number {
    return this.commandHandler.removeBindingsForDeletedWorkspace(workspaceId, sessionIds)
  }

  /** 开始扫码登录流程 */
  async startLogin(): Promise<void> {
    // 清理现有连接，但不推送 'disconnected' 状态，避免 UI 闪烁导致重复触发
    this.loginAbortController?.abort()
    this.pollAbortController?.abort()
    this.pollAbortController = null
    this.client = null
    this.polling = false
    // 换号登录前丢弃旧账号上下文令牌，避免串号复用
    this.lastContextTokens.clear()

    this.loginAbortController = new AbortController()

    try {
      // 1. 获取二维码（立即设置 waiting_scan，不经过 disconnected）
      this.updateStatus({ status: 'waiting_scan' })
      const qrResp = await this.fetchQRCode()
      // qrcode_img_content 是扫码 URL，用 qrcode 库在 main 进程中生成二维码 data URL
      const scanUrl = qrResp.qrcode_img_content
      const qrDataUrl = await QRCode.toDataURL(scanUrl, { width: 280, margin: 2 })
      this.updateStatus({
        status: 'waiting_scan',
        qrCodeData: qrDataUrl,
      })
      console.log('[微信 Bridge] QR 码已获取，等待扫码...')

      // 2. 轮询扫码状态
      const creds = await this.pollQRStatus(qrResp.qrcode)

      // 3. 保存凭证
      saveWeChatCredentials(creds)
      console.log('[微信 Bridge] 登录成功，凭证已保存')

      // 4. 启动长轮询
      await this.startPolling(creds)
    } catch (error) {
      if (this.loginAbortController?.signal.aborted) return
      const msg = redactSensitiveLogText(error instanceof Error ? error.message : String(error))
      this.updateStatus({ status: 'error', errorMessage: msg, qrCodeData: undefined })
      console.error('[微信 Bridge] 登录失败:', msg)
      throw error
    }
  }

  /** 用已有凭证启动长轮询（已连接时幂等返回，不重复重启） */
  async start(): Promise<void> {
    if (this.polling && this.client && this.state.status === 'connected') return
    const creds = getDecryptedCredentials()
    if (!creds) {
      throw new Error('没有已保存的微信凭证，请先扫码登录')
    }
    await this.startPolling(creds)
  }

  /** 停止所有连接 */
  stop(): void {
    this.loginAbortController?.abort()
    this.loginAbortController = null
    this.pollAbortController?.abort()
    this.pollAbortController = null
    this.client = null
    this.polling = false
    this.commandHandler.unsubscribe()
    if (this.pendingImagesCleanupTimer) {
      clearInterval(this.pendingImagesCleanupTimer)
      this.pendingImagesCleanupTimer = null
    }
    this.pendingImages.clear()
    this.pendingFiles.clear()
    this.lastContextTokens.clear()
    this.updateStatus({ status: 'disconnected', qrCodeData: undefined })
    console.log('[微信 Bridge] 已停止')
  }

  /** 登出（停止连接 + 清除凭证） */
  logout(): void {
    this.stop()
    clearWeChatCredentials()
    this.lastContextTokens.clear()
    this.getUpdatesBuf = ''
    this.saveSyncBuf()
    console.log('[微信 Bridge] 已登出')
  }

  // ===== 内部方法 =====

  private async fetchQRCode(): Promise<QRCodeResponse> {
    const resp = await fetch(QR_CODE_URL)
    if (!resp.ok) throw new Error(`获取二维码失败: HTTP ${resp.status}`)
    return await resp.json() as QRCodeResponse
  }

  private async pollQRStatus(qrcode: string): Promise<WeChatCredentials> {
    const signal = this.loginAbortController!.signal

    while (!signal.aborted) {
      try {
        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), 40_000)
        const detachAbort = onAbort(signal, () => controller.abort())

        let resp: Response
        try {
          resp = await fetch(QR_STATUS_URL + qrcode, { signal: controller.signal })
        } finally {
          clearTimeout(timeout)
          detachAbort()
        }

        if (!resp.ok) {
          if (signal.aborted) break
          continue
        }

        const data = await resp.json() as QRStatusResponse

        switch (data.status) {
          case 'confirmed': {
            if (!data.bot_token || !data.ilink_bot_id) {
              throw new Error('扫码成功但未获取到有效凭证')
            }
            this.updateStatus({ status: 'connecting', qrCodeData: undefined })
            return {
              botToken: data.bot_token,
              ilinkBotId: data.ilink_bot_id,
              baseUrl: data.baseurl,
              ilinkUserId: data.ilink_user_id,
            }
          }
          case 'scaned':
            this.updateStatus({ status: 'scanned' })
            break
          case 'expired':
            throw new Error('二维码已过期，请重新获取')
          case 'wait':
          default:
            break
        }
      } catch (error) {
        if (signal.aborted) break
        // 超时是正常的，继续轮询
        if (error instanceof Error && error.name === 'AbortError') continue
        throw error
      }
    }

    throw new Error('登录已取消')
  }

  private async startPolling(creds: WeChatCredentials): Promise<void> {
    // 防止并发启动
    if (this.polling) {
      this.stop()
    }

    // 扫码登录与已有凭证两条路径都经过这里，统一在此注册出站发送能力，
    // 否则管家扫码登录后无法把中继结果回传到微信。
    registerBridgeOutbound('wechat', async (chatId, text, meta) => {
      const ctx = meta as { contextToken?: string } | undefined
      await this.sendTextChunked(chatId, text, ctx?.contextToken ?? '')
    })

    this.polling = true // 先设标志，防止并发
    this.client = new ILinkClient(creds)
    this.pollAbortController = new AbortController()
    this.loadSyncBuf()

    // 订阅 Agent EventBus 接收 Agent 回复
    this.commandHandler.subscribe()

    // 定期清理过期的图片缓冲
    this.pendingImagesCleanupTimer = setInterval(() => this.cleanExpiredPendingImages(), PENDING_IMAGES_CLEANUP_INTERVAL)

    this.updateStatus({ status: 'connected', connectedAt: Date.now(), qrCodeData: undefined })
    console.log('[微信 Bridge] 长轮询已启动')

    // 后台运行长轮询循环
    this.pollLoop().catch((error) => {
      if (!this.pollAbortController?.signal.aborted) {
        const msg = redactSensitiveLogText(error instanceof Error ? error.message : String(error))
        this.updateStatus({ status: 'error', errorMessage: msg })
        console.error('[微信 Bridge] 长轮询异常退出:', msg)
      }
    })
  }

  private async pollLoop(): Promise<void> {
    const signal = this.pollAbortController!.signal
    let failures = 0

    while (!signal.aborted) {
      try {
        const resp = await this.client!.getUpdates(this.getUpdatesBuf, signal)
        failures = 0

        // Session 过期
        if (resp.errcode === SESSION_EXPIRED_CODE) {
          if (this.getUpdatesBuf) {
            console.log('[微信 Bridge] session 过期，重置同步游标')
            this.getUpdatesBuf = ''
            this.saveSyncBuf()
          } else {
            // Bot token 本身过期，需要重新登录
            this.updateStatus({ status: 'error', errorMessage: '微信会话已过期，请重新扫码登录' })
            return
          }
          await sleep(5000)
          continue
        }

        // 其他服务端错误
        if (resp.ret !== 0 && resp.errcode) {
          console.warn('[微信 Bridge] 服务端错误:', resp.ret, resp.errcode, redactSensitiveLogText(resp.errmsg ?? ''))
          continue
        }

        // 先暂存新游标，整批消息处理完再落盘：崩溃、重启或单条超时时，未处理的
        // 消息还能靠旧游标重新拉到，不会因游标提前推进而永久丢失。
        const pendingCursor = resp.get_updates_buf

        // 串行处理避免同一 chatId 并发创建 session；每条前检查取消、重放幂等、
        // 单条有限重试与死信记录都在 runWeChatMessageBatch 里。
        const batch = await runWeChatMessageBatch({
          messages: resp.msgs ?? [],
          pendingCursor,
          state: {
            get_updates_buf: this.getUpdatesBuf,
            recentProcessedIds: [...this.recentProcessedIds],
          },
          signal,
          handleMessage: (msg, msgSignal) => this.handleMessage(msg, msgSignal),
          save: (state) => {
            this.getUpdatesBuf = state.get_updates_buf
            this.recentProcessedIds = [...state.recentProcessedIds]
            this.saveSyncBuf()
          },
        })

        // abort 时立即停止轮询，游标保持旧值，重启后仍能重新拉到未处理消息。
        if (batch.aborted) return
      } catch (error) {
        if (signal.aborted) return

        failures++
        const backoff = Math.min(INITIAL_BACKOFF_MS * Math.pow(2, failures - 1), MAX_BACKOFF_MS)
        console.warn(`[微信 Bridge] 轮询失败 (${failures}/${MAX_CONSECUTIVE_FAILURES}, backoff=${backoff}ms):`, redactSensitiveLogValue(error))

        if (failures >= MAX_CONSECUTIVE_FAILURES) {
          console.warn('[微信 Bridge] 连续失败过多，可能需要重新登录')
        }

        await sleep(backoff)
      }
    }
  }

  private cleanExpiredPendingImages(): void {
    const now = Date.now()
    for (const [chatId, entry] of this.pendingImages) {
      if (now - entry.createdAt > WeChatBridge.PENDING_IMAGES_TTL) {
        console.log(`[微信 Bridge] 清理过期图片缓冲: ${chatId.slice(0, 8)}... (${entry.images.length} 张)`)
        this.pendingImages.delete(chatId)
      }
    }
    for (const [chatId, entry] of this.pendingFiles) {
      if (now - entry.createdAt > WeChatBridge.PENDING_IMAGES_TTL) {
        console.log(`[微信 Bridge] 清理过期文件缓冲: ${chatId.slice(0, 8)}... (${entry.files.length} 个)`)
        this.pendingFiles.delete(chatId)
      }
    }
  }

  /** 处理收到的消息，委托给通用命令处理器 */
  private async handleMessage(msg: WeChatIncomingMessage, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal)

    // 只处理已完成的用户消息
    if (msg.message_type !== WECHAT_MESSAGE_TYPE.USER) return
    if (msg.message_state !== WECHAT_MESSAGE_STATE.FINISH) return
    if (!this.client) return

    const text = msg.item_list
      .filter((item) => item.type === WECHAT_ITEM_TYPE.TEXT && item.text_item)
      .map((item) => item.text_item!.text)
      .join('')

    const imageItems = msg.item_list.filter(
      (item) => item.type === WECHAT_ITEM_TYPE.IMAGE && item.image_item,
    )

    const fileItems = msg.item_list.filter(
      (item) => item.type === WECHAT_ITEM_TYPE.FILE && item.file_item,
    )

    const chatId = msg.from_user_id
    const contextToken = msg.context_token
    if (chatId && contextToken) {
      this.rememberContextToken(chatId, contextToken)
    }
    // iLink 机器人收到的消息都是一对一聊天，发送者就是会话 ID。
    const source = { senderId: msg.from_user_id, directMessage: true }

    // 纯粹的空消息
    if (!text.trim() && imageItems.length === 0 && fileItems.length === 0) return

    console.log('[微信 Bridge] 收到消息:', redactSensitiveLogValue({
      from: chatId,
      messageId: msg.message_id,
      text: text.length > 100 ? text.slice(0, 100) + '...' : text,
      imageCount: imageItems.length,
      fileCount: fileItems.length,
    }))

    // 下载图片
    const imageDownloads: WeChatImageAttachment[] = []
    const msgId = msg.message_id ?? `msg-${Date.now()}`
    for (let idx = 0; idx < imageItems.length; idx++) {
      // 超时/取消后不再继续下载后续图片
      throwIfAborted(signal)
      try {
        const buf = await this.client.downloadImage(imageItems[idx]!, signal)
        const mediaType = inferImageMediaType(buf)
        if (buf.length > MAX_IMAGE_SIZE) {
          console.warn(`[微信 Bridge] 图片超过大小限制: ${(buf.length / 1024 / 1024).toFixed(1)}MB`)
          await this.client.sendText(chatId, `⚠️ 一张图片超过 ${MAX_IMAGE_SIZE / 1024 / 1024}MB 限制，已跳过`, contextToken)
          continue
        }
        imageDownloads.push({ id: `${msgId}-img-${idx}`, data: buf, mediaType })
      } catch (error) {
        // 取消/超时不是「下载失败」，不能因此给用户发误导消息
        if (signal?.aborted) throw error
        console.error('[微信 Bridge] 图片下载失败:', redactSensitiveLogValue(error))
        await this.client.sendText(chatId, '⚠️ 一张图片下载失败，已跳过', contextToken)
      }
    }

    // 下载文件
    const fileDownloads: WeChatFileAttachment[] = []
    for (let idx = 0; idx < fileItems.length; idx++) {
      throwIfAborted(signal)
      const fileItem = fileItems[idx]!
      const fileName = fileItem.file_item!.file_name || `file_${msgId}_${idx}`
      // 预检文件大小（len 字段为字符串形式的字节数）
      const declaredSize = fileItem.file_item!.len ? parseInt(fileItem.file_item!.len, 10) : 0
      if (declaredSize > MAX_FILE_SIZE) {
        console.warn(`[微信 Bridge] 文件超过大小限制: ${(declaredSize / 1024 / 1024).toFixed(1)}MB, 文件名: ${fileName}`)
        await this.client.sendText(chatId, `⚠️ 文件「${fileName}」超过 20MB 限制，已跳过`, contextToken)
        continue
      }
      try {
        const buf = await this.client.downloadFile(fileItem, signal)
        if (buf.length > MAX_FILE_SIZE) {
          console.warn(`[微信 Bridge] 文件实际大小超限: ${(buf.length / 1024 / 1024).toFixed(1)}MB, 文件名: ${fileName}`)
          await this.client.sendText(chatId, `⚠️ 文件「${fileName}」超过 20MB 限制，已跳过`, contextToken)
          continue
        }
        fileDownloads.push({ id: `${msgId}-file-${idx}`, data: buf, fileName })
      } catch (error) {
        if (signal?.aborted) throw error
        console.error(`[微信 Bridge] 文件下载失败 (${fileName}):`, redactSensitiveLogValue(error))
        await this.client.sendText(chatId, `⚠️ 文件「${fileName}」下载失败，已跳过`, contextToken)
      }
    }

    const hasMedia = imageDownloads.length > 0 || fileDownloads.length > 0

    // 清理过期缓冲
    this.cleanExpiredPendingImages()

    // 纯媒体消息（无文字）→ 缓冲，等待文字触发
    if (!text.trim() && hasMedia) {
      // 缓冲图片
      if (imageDownloads.length > 0) {
        const entry = this.pendingImages.get(chatId)
        const existing = entry ? entry.images : []
        const merged = [...existing, ...imageDownloads].slice(-WeChatBridge.PENDING_IMAGES_MAX)
        this.pendingImages.set(chatId, { images: merged, createdAt: entry?.createdAt ?? Date.now() })
      }
      // 缓冲文件
      if (fileDownloads.length > 0) {
        const entry = this.pendingFiles.get(chatId)
        const existing = entry ? entry.files : []
        const merged = [...existing, ...fileDownloads].slice(-WeChatBridge.PENDING_FILES_MAX)
        this.pendingFiles.set(chatId, { files: merged, createdAt: entry?.createdAt ?? Date.now() })
      }
      const imgCount = (this.pendingImages.get(chatId)?.images.length ?? 0)
      const fileCount = (this.pendingFiles.get(chatId)?.files.length ?? 0)
      const parts: string[] = []
      if (imgCount > 0) parts.push(`${imgCount} 张图片`)
      if (fileCount > 0) parts.push(`${fileCount} 个文件`)
      await this.client.sendText(
        chatId,
        `📎 已收到 ${parts.join('和 ')}，请继续发送文字消息以触发处理。`,
        contextToken,
      )
      return
    }

    // 文字消息（可能携带或触发缓冲的媒体）
    if (!text.trim()) return

    // 合并缓冲图片
    const pendingImgEntry = this.pendingImages.get(chatId)
    const pendingImgs = pendingImgEntry ? pendingImgEntry.images : []
    const allImages = [...pendingImgs, ...imageDownloads]
    this.pendingImages.delete(chatId)

    // 合并缓冲文件
    const pendingFileEntry = this.pendingFiles.get(chatId)
    const pendingFls = pendingFileEntry ? pendingFileEntry.files : []
    const allFiles = [...pendingFls, ...fileDownloads]
    this.pendingFiles.delete(chatId)

    // 即将交给 Agent 之前最后一次检查取消：避免用户停掉 Bridge 后还新开一轮运行
    throwIfAborted(signal)

    // 无媒体 → 原有纯文本路径
    if (allImages.length === 0 && allFiles.length === 0) {
      await this.commandHandler.handleIncomingMessage(chatId, text, { contextToken }, undefined, source)
      return
    }

    // 命令消息携带媒体（极少见）：把媒体放回缓冲，仅处理命令
    if (text.trimStart().startsWith('/')) {
      if (allImages.length > 0) {
        this.pendingImages.set(chatId, { images: allImages, createdAt: Date.now() })
      }
      if (allFiles.length > 0) {
        this.pendingFiles.set(chatId, { files: allFiles, createdAt: Date.now() })
      }
      await this.commandHandler.handleIncomingMessage(chatId, text, { contextToken }, undefined, source)
      return
    }

    // 有媒体：先检查 session 是否正在运行
    if (this.commandHandler.isSessionActive(chatId)) {
      if (allImages.length > 0) {
        this.pendingImages.set(chatId, { images: allImages, createdAt: Date.now() })
      }
      if (allFiles.length > 0) {
        this.pendingFiles.set(chatId, { files: allFiles, createdAt: Date.now() })
      }
      await this.client.sendText(chatId, '❌ 上一条消息仍在处理中，附件已暂存，请稍候再试', contextToken)
      return
    }

    // 确保 binding 存在，保存媒体到会话目录
    const binding = this.commandHandler.ensureBinding(chatId)
    if (!binding) {
      await this.client.sendText(chatId, '请先在 Proma 设置中选择 Agent 渠道。', contextToken)
      return
    }
    const workspace = binding.workspaceId ? getAgentWorkspace(binding.workspaceId) : undefined
    if (!workspace) {
      await this.client.sendText(chatId, '⚠️ 当前未设置项目，无法保存附件', contextToken)
      return
    }

    const attachments: BridgeAttachment[] = []

    // 保存图片
    for (const img of allImages) {
      const hint = `wechat-${img.id}`
      const absolutePath = saveImageToSession(
        workspace.slug,
        binding.sessionId,
        hint,
        img.mediaType,
        img.data,
      )
      const label = `${hint}.${inferExtension(img.mediaType)}`
      attachments.push({ absolutePath, label, kind: 'image' as const })
    }

    // 保存文件
    for (const file of allFiles) {
      const absolutePath = saveFileToSession(
        workspace.slug,
        binding.sessionId,
        file.fileName,
        file.data,
      )
      attachments.push({ absolutePath, label: file.fileName, kind: 'file' as const })
    }

    await this.commandHandler.handleIncomingMessage(chatId, text, { contextToken }, attachments, source)
  }

  // ===== 同步游标持久化 =====

  private loadSyncBuf(): void {
    const syncPath = getWeChatSyncPath()
    // 兼容旧格式：早期文件只有 get_updates_buf，没有已处理记录，此时幂等环为空
    const state = parseWeChatSyncState(readJsonFileSafe<unknown>(syncPath))
    this.getUpdatesBuf = state.get_updates_buf
    this.recentProcessedIds = state.recentProcessedIds
    if (this.getUpdatesBuf) {
      console.log('[微信 Bridge] 已加载同步游标')
    }
  }

  private saveSyncBuf(): void {
    const syncPath = getWeChatSyncPath()
    try {
      const state: WeChatSyncState = {
        get_updates_buf: this.getUpdatesBuf,
        recentProcessedIds: this.recentProcessedIds,
      }
      writeJsonFileAtomic(syncPath, state)
    } catch (error) {
      console.warn('[微信 Bridge] 保存同步游标失败:', redactSensitiveLogValue(error))
    }
  }

  // ===== 状态推送 =====

  private updateStatus(partial: Partial<WeChatBridgeState>): void {
    this.state = { ...this.state, ...partial }
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(WECHAT_IPC_CHANNELS.STATUS_CHANGED, this.state)
      }
    }
  }
}

export const wechatBridge = new WeChatBridge()
