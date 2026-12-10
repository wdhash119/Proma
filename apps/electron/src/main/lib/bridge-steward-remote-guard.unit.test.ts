/**
 * 管家远程访问守卫 — 共享模块单元测试。
 *
 * 验证守卫的 fail-closed 语义：管家未启用、白名单为空、发送者无法识别时一律拒绝。
 *
 * electron / node:os 的 mock 统一由 ./test-support/env-mocks 注册：此前本文件自行 mock
 * 这两个模块，让 homedir() 跟随 env，用来对抗其他文件残留的固定 homedir mock。现在
 * `reclaimEnvMocks()` 把注册槽抢回统一形状，效果相同但不再往注册表里加第二种形状。
 *
 * 为什么仍用动态 import：`reclaimEnvMocks()` 必须在业务模块加载前执行，静态 import 会被
 * 提升到它之前，导致 config-paths 绑定到旧的 homedir。
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import * as osFallback from 'node:os'
import { join } from 'node:path'
import { electronMockState, reclaimEnvMocks, resetEnvMocks } from './test-support/env-mocks'

// 抢回统一形状：不依赖其他文件先前注册的 electron / node:os mock。
reclaimEnvMocks()

// 动态 import config-paths：必须在统一 mock 注册后加载，确保绑定到新的 homedir。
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
  // 保持迁移前语义：本文件不依赖加密。
  electronMockState.safeStorage.available = false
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
  // 复位共享行为，防止状态泄漏给同进程后续文件。
  resetEnvMocks()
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