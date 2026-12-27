import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import { createStableDingTalkBotId } from './dingtalk-bot-identity'
import { electronMockState, reclaimEnvMocks, resetEnvMocks } from './test-support/env-mocks'

type DingTalkConfigModule = typeof import('./dingtalk-config')
type ConfigPathsModule = typeof import('./config-paths')

let dingtalkConfig: DingTalkConfigModule
let configPaths: ConfigPathsModule
let tempHome: string
const originalHome = process.env.HOME
// Windows 的 os.homedir() 优先读 USERPROFILE：只设 HOME 会让夹具落到真实用户目录。
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

// 钉钉配置读写走 safeStorage 明文回退分支，并依赖 config-paths 的数据根。
//
// electron / node:os 的 mock 统一由 ./test-support/env-mocks 注册（见该文件头部说明），
// 本文件不再自己 mock.module：safeStorage 行为在 beforeEach 显式声明为「不可用」，
// 不依赖 helper 注册时的默认值（默认可用，与这里要验证的明文回退分支相反）。
// 文件起始处抢回注册槽，beforeAll 里的动态 import 才会拿到统一形状。
reclaimEnvMocks()

beforeAll(async () => {
  tempHome = mkdtempSync(join(os.tmpdir(), 'proma-dingtalk-config-'))
  process.env.HOME = tempHome
  process.env.USERPROFILE = tempHome
  process.env.PROMA_DEV = '0'
  // 全量混跑时 config-paths 可能已被更早的文件加载并缓存真实数据根，必须先重置。
  const { resetConfigDirCacheForTests } = await import('./config-paths')
  resetConfigDirCacheForTests()
  configPaths = await import('./config-paths')
  dingtalkConfig = await import('./dingtalk-config')
})

beforeEach(() => {
  rmSync(join(tempHome, '.proma'), { recursive: true, force: true })
  mkdirSync(join(tempHome, '.proma'), { recursive: true })
  // 显式声明本文件需要的行为：safeStorage 不可用 → 明文回退；app 数据目录钉到临时目录。
  electronMockState.safeStorage.available = false
  electronMockState.safeStorage.throws = false
  electronMockState.app.appDataDir = join(tempHome, 'Library', 'Application Support')
})

afterAll(async () => {
  // 先复位 electron 行为，避免本文件的 safeStorage 设置泄漏给后续用例。
  resetEnvMocks()
  if (originalHome === undefined) {
    delete process.env.HOME
  } else {
    process.env.HOME = originalHome
  }
  if (originalUserProfile === undefined) {
    delete process.env.USERPROFILE
  } else {
    process.env.USERPROFILE = originalUserProfile
  }
  if (originalPromaDev === undefined) {
    delete process.env.PROMA_DEV
  } else {
    process.env.PROMA_DEV = originalPromaDev
  }
  // 先恢复环境再重置缓存，避免本文件的 tempHome 反向污染后续文件。
  const { resetConfigDirCacheForTests } = await import('./config-paths')
  resetConfigDirCacheForTests()
  rmSync(tempHome, { recursive: true, force: true })
})

describe('钉钉 Bot 配置迁移', () => {
  test('Given 相同 Client ID When 生成 Bot ID Then 返回稳定值', () => {
    const first = createStableDingTalkBotId('ding-app-key')
    const second = createStableDingTalkBotId('  ding-app-key  ')

    expect(first).toBe(second)
    expect(first).toStartWith('dingtalk-bot-')
  })

  test('Given v2 配置仍使用旧随机 Bot ID When 读取配置 Then 稳定 Bot ID 并迁移绑定文件', () => {
    const legacyBotId = 'legacy-random-bot-id'
    const clientId = 'ding-app-key'
    const stableBotId = createStableDingTalkBotId(clientId)!
    const bindings = [
      {
        chatId: 'ding-conversation-1',
        sessionId: 'session-1',
        workspaceId: 'workspace-1',
        channelId: 'channel-1',
      },
    ]

    writeFileSync(configPaths.getDingTalkConfigPath(), JSON.stringify({
      version: 2,
      bots: [
        {
          id: legacyBotId,
          name: '钉钉助手',
          enabled: true,
          clientId,
          clientSecret: 'secret',
          defaultWorkspaceId: 'workspace-1',
        },
      ],
    }, null, 2), 'utf-8')
    writeFileSync(configPaths.getDingTalkBotBindingsPath(legacyBotId), JSON.stringify(bindings, null, 2), 'utf-8')

    const config = dingtalkConfig.getDingTalkMultiBotConfig()

    expect(config.bots[0]?.id).toBe(stableBotId)
    expect(existsSync(configPaths.getDingTalkBotBindingsPath(legacyBotId))).toBe(false)
    expect(JSON.parse(readFileSync(configPaths.getDingTalkBotBindingsPath(stableBotId), 'utf-8'))).toEqual(bindings)
  })

  test('Given 旧绑定文件与稳定路径绑定文件同时存在 When 迁移 Then 按 chatId 去重合并', () => {
    const legacyBotId = 'legacy-random-bot-id-2'
    const clientId = 'ding-app-key-2'
    const stableBotId = createStableDingTalkBotId(clientId)!

    const oldBindings = [
      { chatId: 'chat-shared', sessionId: 'old-session', workspaceId: 'ws-1', channelId: 'ch-1' },
      { chatId: 'chat-only-old', sessionId: 'session-old', workspaceId: 'ws-1', channelId: 'ch-2' },
    ]
    const existingBindings = [
      { chatId: 'chat-shared', sessionId: 'new-session', workspaceId: 'ws-1', channelId: 'ch-1' },
      { chatId: 'chat-only-new', sessionId: 'session-new', workspaceId: 'ws-1', channelId: 'ch-3' },
    ]

    writeFileSync(configPaths.getDingTalkConfigPath(), JSON.stringify({
      version: 2,
      bots: [
        {
          id: legacyBotId,
          name: '钉钉助手',
          enabled: true,
          clientId,
          clientSecret: 'secret',
          defaultWorkspaceId: 'ws-1',
        },
      ],
    }, null, 2), 'utf-8')
    writeFileSync(configPaths.getDingTalkBotBindingsPath(legacyBotId), JSON.stringify(oldBindings, null, 2), 'utf-8')
    writeFileSync(configPaths.getDingTalkBotBindingsPath(stableBotId), JSON.stringify(existingBindings, null, 2), 'utf-8')

    const config = dingtalkConfig.getDingTalkMultiBotConfig()

    expect(config.bots[0]?.id).toBe(stableBotId)
    expect(existsSync(configPaths.getDingTalkBotBindingsPath(legacyBotId))).toBe(false)

    const merged = JSON.parse(readFileSync(configPaths.getDingTalkBotBindingsPath(stableBotId), 'utf-8'))
    const chatIds = merged.map((b: { chatId: string }) => b.chatId).sort()
    expect(chatIds).toEqual(['chat-only-new', 'chat-only-old', 'chat-shared'])
    // target（稳定路径）的条目优先
    const shared = merged.find((b: { chatId: string }) => b.chatId === 'chat-shared')
    expect(shared.sessionId).toBe('new-session')
  })

  test('Given 已有 Bot 修改 Client ID When 保存配置 Then 立即返回新稳定 Bot ID 并迁移绑定文件', () => {
    const oldClientId = 'ding-old-app-key'
    const nextClientId = 'ding-next-app-key'
    const oldBotId = createStableDingTalkBotId(oldClientId)!
    const nextBotId = createStableDingTalkBotId(nextClientId)!
    const bindings = [
      { chatId: 'chat-existing', sessionId: 'session-existing', workspaceId: 'ws-1', channelId: 'ch-1' },
    ]

    writeFileSync(configPaths.getDingTalkConfigPath(), JSON.stringify({
      version: 2,
      bots: [
        {
          id: oldBotId,
          name: '钉钉助手',
          enabled: true,
          clientId: oldClientId,
          clientSecret: 'secret',
          defaultWorkspaceId: 'ws-1',
        },
      ],
    }, null, 2), 'utf-8')
    writeFileSync(configPaths.getDingTalkBotBindingsPath(oldBotId), JSON.stringify(bindings, null, 2), 'utf-8')

    const saved = dingtalkConfig.saveDingTalkBotConfig({
      id: oldBotId,
      name: '钉钉助手',
      enabled: true,
      clientId: nextClientId,
      clientSecret: '',
      defaultWorkspaceId: 'ws-1',
    })

    expect(saved.id).toBe(nextBotId)
    expect(dingtalkConfig.getDingTalkBotById(nextBotId)?.clientId).toBe(nextClientId)
    expect(dingtalkConfig.getDingTalkBotById(oldBotId)).toBeUndefined()
    expect(existsSync(configPaths.getDingTalkBotBindingsPath(oldBotId))).toBe(false)
    expect(JSON.parse(readFileSync(configPaths.getDingTalkBotBindingsPath(nextBotId), 'utf-8'))).toEqual(bindings)
  })
})
