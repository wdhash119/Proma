/**
 * 微信 Bridge 出站注册 BDD 测试。
 *
 * 复现的是审查发现的问题：扫码登录路径只启动长轮询、不注册出站发送能力，
 * 管家扫码登录后中继结果无处可发；发送失败也被静默吞掉，中继会记成已送达。
 *
 * 用假 fetch 走完「扫码 → confirmed → 长轮询」全流程，不触碰真实微信服务。
 */

import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

let home = mkdtempSync(join(os.tmpdir(), 'proma-wechat-outbound-'))

mock.module('electron', () => {
  class FakeBrowserWindow {
    static getAllWindows(): unknown[] { return [] }
    static fromWebContents(): unknown { return null }
    webContents = { isDestroyed: () => true, send: () => {} }
    isDestroyed(): boolean { return true }
  }
  return {
    app: {
      isPackaged: true,
      getPath: () => join(home, 'app-data'),
      getName: () => 'Proma',
    },
    BrowserWindow: FakeBrowserWindow,
    ipcMain: { handle: () => {} },
    dialog: {},
    clipboard: {},
    screen: {},
    shell: {},
    nativeTheme: {},
    powerMonitor: {},
    powerSaveBlocker: {},
    nativeImage: { createFromPath: () => ({}) },
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: (value: string) => Buffer.from(value),
      decryptString: (value: Buffer) => value.toString('utf-8'),
    },
  }
})

mock.module('qrcode', () => ({
  default: { toDataURL: async () => 'data:image/png;base64,fake-qr' },
}))

mock.module('./agent-service', () => ({
  // 本文件只验证出站通道；真实 agent-service 会拉起 Pi 适配器与 Electron 运行时。
  agentEventBus: { on: () => () => {} },
  runAgentHeadless: async () => {},
  stopAgent: () => {},
  isAgentSessionActive: () => false,
}))

type OutboundRegistry = typeof import('./bridge-outbound-registry')
type WeChatModule = typeof import('./wechat-bridge')
type ConfigPaths = typeof import('./config-paths')

let outbound: OutboundRegistry
let wechatModule: WeChatModule
let configPaths: ConfigPaths

interface FetchCall {
  url: string
  init?: RequestInit
}

let fetchCalls: FetchCall[] = []
/** sendmessage 的响应体，用异常 ret 复现发送失败。 */
let sendMessageResponse: Record<string, unknown> = { ret: 0, errcode: 0 }
const realFetch = globalThis.fetch

function okJson(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

function abortError(): Error {
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

/** 长轮询请求挂起直到被 abort，避免测试期间空转。 */
function pendingUntilAbort(init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const signal = init?.signal
    if (!signal) {
      reject(new Error('长轮询测试桩需要 AbortSignal'))
      return
    }
    if (signal.aborted) {
      reject(abortError())
      return
    }
    signal.addEventListener('abort', () => reject(abortError()), { once: true })
  })
}

beforeAll(async () => {
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.PROMA_DEV = '1'
  configPaths = await import('./config-paths')
  configPaths.resetConfigDirCacheForTests()
  wechatModule = await import('./wechat-bridge')
  outbound = await import('./bridge-outbound-registry')
})

beforeEach(() => {
  home = mkdtempSync(join(os.tmpdir(), 'proma-wechat-outbound-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.PROMA_DEV = '1'
  configPaths.resetConfigDirCacheForTests()
  fetchCalls = []
  sendMessageResponse = { ret: 0, errcode: 0 }
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    fetchCalls.push({ url, init })
    if (url.includes('/ilink/bot/getupdates')) return pendingUntilAbort(init)
    if (url.includes('/ilink/bot/sendmessage')) return okJson(sendMessageResponse)
    if (url.includes('/ilink/bot/get_bot_qrcode')) {
      return okJson({ qrcode: 'qr-1', qrcode_img_content: 'https://login.example/qr-1' })
    }
    if (url.includes('/ilink/bot/get_qrcode_status')) {
      return okJson({
        status: 'confirmed',
        bot_token: 'bot-token',
        ilink_bot_id: 'bot-id',
        ilink_user_id: 'bot-user',
      })
    }
    throw new Error(`未预期的 fetch 请求: ${url}`)
  }) as typeof fetch
})

afterAll(() => {
  globalThis.fetch = realFetch
  rmSync(home, { recursive: true, force: true })
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = originalUserProfile
  if (originalPromaDev === undefined) delete process.env.PROMA_DEV
  else process.env.PROMA_DEV = originalPromaDev
  configPaths.resetConfigDirCacheForTests()
})

describe('微信出站通道：扫码登录路径', () => {
  test('扫码登录完成后，中继回复通过 iLink sendmessage 发出', async () => {
    await wechatModule.wechatBridge.startLogin()

    try {
      const delivered = await outbound.sendBridgeText('wechat', 'wx-user-1', '管家回复', {
        contextToken: 'ctx-1',
      })

      expect(delivered).toBe(true)
      const sendCall = fetchCalls.find((call) => call.url.includes('/ilink/bot/sendmessage'))
      expect(sendCall).toBeDefined()
      const body = JSON.parse(String(sendCall?.init?.body)) as {
        msg: { to_user_id: string; context_token: string; item_list: Array<{ text_item: { text: string } }> }
      }
      expect(body.msg.to_user_id).toBe('wx-user-1')
      expect(body.msg.context_token).toBe('ctx-1')
      expect(body.msg.item_list[0]?.text_item.text).toBe('管家回复')
    } finally {
      wechatModule.wechatBridge.stop()
    }
  })

  test('发送失败会抛给调用方，不会被当成已送达', async () => {
    await wechatModule.wechatBridge.startLogin()

    try {
      sendMessageResponse = { ret: 40001, errmsg: 'invalid token' }
      await expect(
        outbound.sendBridgeText('wechat', 'wx-user-2', '管家回复', { contextToken: 'ctx-2' }),
      ).rejects.toThrow(/sendmessage 失败/)
    } finally {
      wechatModule.wechatBridge.stop()
    }
  })
})
