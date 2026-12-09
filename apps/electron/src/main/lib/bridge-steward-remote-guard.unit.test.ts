/**
 * 管家远程访问守卫 — 共享模块单元测试。
 *
 * 验证守卫的 fail-closed 语义：管家未启用、白名单为空、发送者无法识别时一律拒绝。
 *
 * 为什么需要 mock node:os：Bun 的 mock.module 在同一测试进程内跨文件持续生效。
 * agent-session-manager.test.ts 等文件会 mock node:os 的 homedir() 到固定临时目录，
 * 该 mock 会污染后续所有依赖 homedir() 的模块（config-paths → getConfigDir）。
 * 这里重新 mock node:os，让 homedir() 跟随当前 process.env.HOME/USERPROFILE，
 * 使本文件的夹具不受其他文件残留 mock 的影响。
 *
 * 为什么用动态 import：静态 import 会被提升到 mock.module 之前，导致 config-paths
 * 在 mock 生效前就已加载（绑定到旧的 homedir）。必须在 mock 注册后动态加载。
 */

import { describe, expect, test, beforeEach, afterEach, mock } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import * as osFallback from 'node:os'
import { join } from 'node:path'

// mock electron，避免导入 steward-service 时触发真实 electron 依赖
mock.module('electron', () => ({
  app: { isPackaged: true, getPath: () => '/tmp', getName: () => 'Proma' },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null },
  ipcMain: { handle: () => {} },
  dialog: {}, clipboard: {}, screen: {}, shell: {},
  nativeTheme: {}, powerMonitor: {}, powerSaveBlocker: {},
  nativeImage: { createFromPath: () => ({}) },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (v: string) => Buffer.from(v),
    decryptString: (v: Buffer) => v.toString('utf-8'),
  },
}))

// 重新 mock node:os，让 homedir() 跟随当前 env，避免其他文件残留的固定 homedir mock。
mock.module('node:os', () => ({
  ...osFallback,
  homedir: () => process.env.HOME || process.env.USERPROFILE || osFallback.homedir(),
}))

// 动态 import config-paths：必须在 node:os mock 注册后加载，确保绑定到新的 homedir。
const { resetConfigDirCacheForTests } = await import('./config-paths')

// 每个用例使用独立临时目录，不触碰真实 ~/.proma
let home: string
const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

beforeEach(() => {
  home = mkdtempSync(join(osFallback.tmpdir(), 'proma-guard-unit-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.PROMA_DEV = '1'
  resetConfigDirCacheForTests()
})

afterEach(() => {
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = originalUserProfile
  if (originalPromaDev === undefined) delete process.env.PROMA_DEV
  else process.env.PROMA_DEV = originalPromaDev
  resetConfigDirCacheForTests()
})

describe('bridge-steward-remote-guard > Given 管家未启用 When 检查来源 Then 拒绝', () => {
  test('isStewardRemoteAllowed 返回 false', async () => {
    const { isStewardRemoteAllowed } = await import('./bridge-steward-remote-guard')
    expect(isStewardRemoteAllowed({ senderId: 'owner-1', directMessage: true })).toBe(false)
  })
})

describe('bridge-steward-remote-guard > Given 管家已启用但白名单为空 When 检查来源 Then 拒绝', () => {
  test('isStewardRemoteAllowed 返回 false', async () => {
    const { enableSteward, updateStewardConfig } = await import('./steward-service')
    const { isStewardRemoteAllowed } = await import('./bridge-steward-remote-guard')
    await enableSteward()
    updateStewardConfig({ remote: { directMessageOnly: true, allowedSenderIds: [] } })
    expect(isStewardRemoteAllowed({ senderId: 'owner-1', directMessage: true })).toBe(false)
  })
})

describe('bridge-steward-remote-guard > Given 白名单发送者私聊 When 检查来源 Then 放行', () => {
  test('isStewardRemoteAllowed 返回 true', async () => {
    const { enableSteward, updateStewardConfig } = await import('./steward-service')
    const { isStewardRemoteAllowed } = await import('./bridge-steward-remote-guard')
    await enableSteward()
    updateStewardConfig({ remote: { directMessageOnly: true, allowedSenderIds: ['owner-1'] } })
    expect(isStewardRemoteAllowed({ senderId: 'owner-1', directMessage: true })).toBe(true)
  })
})

describe('bridge-steward-remote-guard > Given 群聊 When directMessageOnly=true Then 拒绝', () => {
  test('isStewardRemoteAllowed 返回 false', async () => {
    const { enableSteward, updateStewardConfig } = await import('./steward-service')
    const { isStewardRemoteAllowed } = await import('./bridge-steward-remote-guard')
    await enableSteward()
    updateStewardConfig({ remote: { directMessageOnly: true, allowedSenderIds: ['owner-1'] } })
    expect(isStewardRemoteAllowed({ senderId: 'owner-1', directMessage: false })).toBe(false)
  })
})

describe('bridge-steward-remote-guard > Given 无 senderId When 检查来源 Then 拒绝', () => {
  test('isStewardRemoteAllowed 返回 false', async () => {
    const { enableSteward } = await import('./steward-service')
    const { isStewardRemoteAllowed } = await import('./bridge-steward-remote-guard')
    await enableSteward()
    expect(isStewardRemoteAllowed({ directMessage: true })).toBe(false)
    expect(isStewardRemoteAllowed(undefined)).toBe(false)
  })
})

describe('bridge-steward-remote-guard > Given 前缀匹配 When 检查来源 Then 拒绝', () => {
  test('owner-10 不匹配 owner-1', async () => {
    const { enableSteward, updateStewardConfig } = await import('./steward-service')
    const { isStewardRemoteAllowed } = await import('./bridge-steward-remote-guard')
    await enableSteward()
    updateStewardConfig({ remote: { directMessageOnly: true, allowedSenderIds: ['owner-1'] } })
    expect(isStewardRemoteAllowed({ senderId: 'owner-10', directMessage: true })).toBe(false)
  })
})

describe('bridge-steward-remote-guard > Given stewardRemoteDeniedReply When 有 senderId Then 回显 ID', () => {
  test('回复包含发送者 ID 与授权入口', async () => {
    const { stewardRemoteDeniedReply } = await import('./bridge-steward-remote-guard')
    const reply = stewardRemoteDeniedReply({ senderId: 'user-123', directMessage: true })
    expect(reply).toContain('⛔')
    expect(reply).toContain('user-123')
    expect(reply).toContain('智能会话远程设置')
  })
})

describe('bridge-steward-remote-guard > Given stewardRemoteDeniedReply When 无 senderId Then 提示无法识别', () => {
  test('回复提示无法识别发送者 ID', async () => {
    const { stewardRemoteDeniedReply } = await import('./bridge-steward-remote-guard')
    const reply = stewardRemoteDeniedReply(undefined)
    expect(reply).toContain('⛔')
    expect(reply).toContain('无法识别')
  })
})