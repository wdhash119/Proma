/**
 * 三平台 Bot 配置装配基线测试（飞书 / 钉钉 / Slack）
 *
 * 公共层（bot-config-store）已有 40 例基线，但没有覆盖各平台把钩子装配起来之后的实际行为。
 * 这里按平台各补最小一例到数例：v1 旧文件迁移后的字段完整性、飞书 domain 归一化、
 * 保存更新时密文留空保留旧值、Slack 名称校验与无效条目过滤、以及主文件缺失时从 .bak 恢复。
 *
 * electron / node:os 的 mock 统一由 ./test-support/env-mocks 注册（见该文件头部说明），
 * 本文件不再自己 mock.module：注册形状单点可控，因此可以恢复「密文可解密回原文」的
 * 绝对断言（encodeMockCipherText / decodeMockCipherText），比相对断言更能验证语义。
 * 临时 HOME 仍由每个用例自己的 env 指向，保证夹具隔离。
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import { createStableDingTalkBotId } from './dingtalk-bot-identity'
import {
  decodeMockCipherText,
  electronMockState,
  encodeMockCipherText,
  reclaimEnvMocks,
  resetEnvMocks,
} from './test-support/env-mocks'

type FeishuConfigModule = typeof import('./feishu-config')
type DingTalkConfigModule = typeof import('./dingtalk-config')
type SlackConfigModule = typeof import('./slack-config')
type ConfigPathsModule = typeof import('./config-paths')

let feishuConfig: FeishuConfigModule
let dingtalkConfig: DingTalkConfigModule
let slackConfig: SlackConfigModule
let configPaths: ConfigPathsModule
let tempHome = ''
/** Slack 密文在基础 base64 前带 tag（见 slack-config 的 SAFE_STORAGE_PREFIX）。 */
const SLACK_CIPHER_TAG = 'safeStorage:v1:'
const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

// 先抢占注册槽：更早的文件可能注册过自己的 electron/os mock，这里换回统一形状，
// 下面动态加载的平台配置模块才会拿到完整且可预期的 safeStorage。
reclaimEnvMocks()

function readJsonFile(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>
}

beforeAll(async () => {
  tempHome = mkdtempSync(join(os.tmpdir(), 'proma-platform-config-'))
  process.env.HOME = tempHome
  process.env.USERPROFILE = tempHome
  process.env.PROMA_DEV = '0'
  // 全量混跑时 config-paths 可能已被更早的文件加载并缓存真实数据根，必须先重置。
  const { resetConfigDirCacheForTests } = await import('./config-paths')
  resetConfigDirCacheForTests()
  configPaths = await import('./config-paths')
  feishuConfig = await import('./feishu-config')
  dingtalkConfig = await import('./dingtalk-config')
  slackConfig = await import('./slack-config')
})

beforeEach(() => {
  rmSync(join(tempHome, '.proma'), { recursive: true, force: true })
  mkdirSync(join(tempHome, '.proma'), { recursive: true })
  // 每例显式固定 safeStorage 行为与 app 数据目录：不依赖 helper 注册时的默认值，
  // afterEach 的 resetEnvMocks() 会把它们恢复成默认（appDataDir = null）。
  electronMockState.safeStorage.available = true
  electronMockState.safeStorage.throws = false
  electronMockState.app.appDataDir = join(tempHome, 'app-data')
})

afterEach(() => {
  resetEnvMocks()
})

afterAll(async () => {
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

describe('飞书配置装配', () => {
  test('Given v1 单 Bot 文件 When 读取 Then 迁移出字段齐全的 Bot 并保留 lark 域名', () => {
    writeFileSync(configPaths.getFeishuConfigPath(), JSON.stringify({
      enabled: true,
      appId: 'cli_a',
      appSecret: 'cipher-secret',
      domain: 'lark',
      defaultWorkspaceId: 'ws-1',
    }, null, 2), 'utf-8')

    const config = feishuConfig.getFeishuMultiBotConfig()

    expect(config.version).toBe(2)
    expect(config.bots).toHaveLength(1)
    const bot = config.bots[0]!
    expect(bot.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(bot.name).toBe('飞书助手')
    expect(bot.enabled).toBe(true)
    expect(bot.appId).toBe('cli_a')
    // 迁移不重新加密，原样搬运磁盘上的密文
    expect(bot.appSecret).toBe('cipher-secret')
    expect(bot.domain).toBe('lark')
    expect(bot.defaultWorkspaceId).toBe('ws-1')
    // v1 没有渠道/模型字段，迁移后保持未设置而不是补默认值
    expect(bot.defaultChannelId).toBeUndefined()
    expect(bot.defaultModelId).toBeUndefined()
    // 迁移写盘不可逆：文件已是 v2
    expect(readJsonFile(configPaths.getFeishuConfigPath()).version).toBe(2)
  })

  test('Given v1 文件 domain 非法 When 读取 Then 归一化为 feishu', () => {
    writeFileSync(configPaths.getFeishuConfigPath(), JSON.stringify({
      enabled: false,
      appId: 'cli_b',
      appSecret: 'cipher-secret',
      domain: 'weird-domain',
    }), 'utf-8')

    expect(feishuConfig.getFeishuMultiBotConfig().bots[0]!.domain).toBe('feishu')
  })

  test('Given 已有 Bot When 保存更新且 appSecret 留空 Then 保留旧密文并透传工作区/渠道/模型', () => {
    const created = feishuConfig.saveFeishuBotConfig({
      name: '研发助手',
      enabled: true,
      appId: 'cli_a',
      appSecret: 'feishu-secret',
      domain: 'feishu',
      defaultWorkspaceId: 'ws-1',
      defaultChannelId: 'ch-1',
      defaultModelId: 'model-1',
    })
    // 密文形状由单点 mock 固定：base64('enc:' + 明文)，因此可以做绝对断言
    const firstStoredSecret = created.appSecret
    expect(firstStoredSecret).toBe(encodeMockCipherText('feishu-secret'))
    expect(decodeMockCipherText(firstStoredSecret)).toBe('feishu-secret')

    const updated = feishuConfig.saveFeishuBotConfig({
      id: created.id,
      name: '研发助手',
      enabled: false,
      appId: 'cli_b',
      appSecret: '',
      defaultWorkspaceId: 'ws-2',
      defaultChannelId: 'ch-2',
      defaultModelId: 'model-2',
    })

    expect(updated.id).toBe(created.id)
    expect(updated.enabled).toBe(false)
    expect(updated.appId).toBe('cli_b')
    // 空 appSecret 表示不修改：落盘值与回读值都保持首次保存的结果
    expect(updated.appSecret).toBe(firstStoredSecret)
    expect(feishuConfig.getFeishuBotById(created.id)?.appSecret).toBe(firstStoredSecret)
    expect(updated.defaultWorkspaceId).toBe('ws-2')
    expect(updated.defaultChannelId).toBe('ch-2')
    expect(updated.defaultModelId).toBe('model-2')
  })
})

describe('钉钉配置装配', () => {
  test('Given v1 单 Bot 文件 When 读取 Then 生成稳定 Bot ID 并迁移字段', () => {
    writeFileSync(configPaths.getDingTalkConfigPath(), JSON.stringify({
      enabled: true,
      clientId: 'ding-app-key',
      clientSecret: 'cipher-secret',
      defaultWorkspaceId: 'ws-1',
    }, null, 2), 'utf-8')

    const config = dingtalkConfig.getDingTalkMultiBotConfig()

    expect(config.version).toBe(2)
    expect(config.bots).toHaveLength(1)
    const bot = config.bots[0]!
    // 稳定 ID 参与绑定文件路径，迁移后必须可由 clientId 复算
    expect(bot.id).toBe(createStableDingTalkBotId('ding-app-key')!)
    expect(bot.name).toBe('钉钉助手')
    expect(bot.enabled).toBe(true)
    expect(bot.clientId).toBe('ding-app-key')
    expect(bot.clientSecret).toBe('cipher-secret')
    expect(bot.defaultWorkspaceId).toBe('ws-1')
    expect(readJsonFile(configPaths.getDingTalkConfigPath()).version).toBe(2)
  })

  test('Given 已有 Bot When 保存更新且 clientSecret 留空 Then 保留旧密文并透传工作区/渠道/模型', () => {
    const created = dingtalkConfig.saveDingTalkBotConfig({
      name: '钉钉助手',
      enabled: true,
      clientId: 'ding-app-key',
      clientSecret: 'ding-secret',
      defaultWorkspaceId: 'ws-1',
      defaultChannelId: 'ch-1',
      defaultModelId: 'model-1',
    })
    // 同理：钉钉也走同一个 cipher，密文可解密回原文
    const firstStoredSecret = created.clientSecret
    expect(firstStoredSecret).toBe(encodeMockCipherText('ding-secret'))
    expect(decodeMockCipherText(firstStoredSecret)).toBe('ding-secret')

    const updated = dingtalkConfig.saveDingTalkBotConfig({
      id: created.id,
      name: '钉钉助手',
      enabled: true,
      clientId: 'ding-app-key',
      clientSecret: '',
      defaultWorkspaceId: 'ws-2',
      defaultChannelId: 'ch-2',
      defaultModelId: 'model-2',
    })

    expect(updated.id).toBe(created.id)
    expect(updated.clientSecret).toBe(firstStoredSecret)
    expect(dingtalkConfig.getDingTalkBotById(created.id)?.clientSecret).toBe(firstStoredSecret)
    expect(updated.defaultWorkspaceId).toBe('ws-2')
    expect(updated.defaultChannelId).toBe('ch-2')
    expect(updated.defaultModelId).toBe('model-2')
  })
})

describe('Slack 配置装配', () => {
  test('Given 中文名称 When 保存 Then 拒绝且不写盘（不覆盖旧配置）', () => {
    expect(() => slackConfig.saveSlackBotConfig({
      name: '研发助手',
      enabled: true,
      botToken: 'xoxb-1',
      appToken: 'xapp-1',
    })).toThrow('不能包含中文')

    expect(existsSync(configPaths.getSlackConfigPath())).toBe(false)
  })

  test('Given 名称为空白 When 保存 Then 回落为 Proma', () => {
    const created = slackConfig.saveSlackBotConfig({
      name: '   ',
      enabled: true,
      botToken: 'xoxb-1',
      appToken: 'xapp-1',
    })

    expect(created.name).toBe('Proma')
  })

  test('Given 文件含无效条目 When 读取 Then 过滤无效条目并写回磁盘', () => {
    writeFileSync(configPaths.getSlackConfigPath(), JSON.stringify({
      version: 1,
      bots: [
        { id: 'slack-valid', name: 'Ops', enabled: true, botToken: 'c1', appToken: 'c2' },
        // 缺 token 字段：应被字段校验过滤
        { id: 'slack-broken', name: 'Broken', enabled: true },
        'not-an-object',
      ],
    }, null, 2), 'utf-8')

    const config = slackConfig.getSlackConfig()

    expect(config.bots).toHaveLength(1)
    expect(config.bots[0]!.id).toBe('slack-valid')
    // 过滤结果会立即回写，避免每次读取都重扫无效条目
    const onDisk = readJsonFile(configPaths.getSlackConfigPath()) as { bots: unknown[] }
    expect(onDisk.bots).toHaveLength(1)
  })

  test('Given 已有 Bot When 保存更新且 token 留空 Then 保留旧密文并清空未传的可选字段', () => {
    const created = slackConfig.saveSlackBotConfig({
      name: 'Ops',
      enabled: true,
      botToken: 'xoxb-1',
      appToken: 'xapp-1',
      defaultChannelId: 'C-1',
      defaultModelId: 'model-1',
    })
    // Slack 的密文额外带 'safeStorage:v1:' tag，同样可解密回原文
    const firstStoredBotToken = created.botToken
    const firstStoredAppToken = created.appToken
    expect(firstStoredBotToken).toBe(`${SLACK_CIPHER_TAG}${encodeMockCipherText('xoxb-1')}`)
    expect(firstStoredAppToken).toBe(`${SLACK_CIPHER_TAG}${encodeMockCipherText('xapp-1')}`)
    expect(decodeMockCipherText(firstStoredBotToken.slice(SLACK_CIPHER_TAG.length))).toBe('xoxb-1')
    expect(decodeMockCipherText(firstStoredAppToken.slice(SLACK_CIPHER_TAG.length))).toBe('xapp-1')

    const updated = slackConfig.saveSlackBotConfig({
      id: created.id,
      name: 'Ops',
      enabled: true,
      botToken: '',
      appToken: '',
    })

    expect(updated.id).toBe(created.id)
    // 空 token 表示不修改：两个密文都保持首次落盘值
    expect(updated.botToken).toBe(firstStoredBotToken)
    expect(updated.appToken).toBe(firstStoredAppToken)
    const reloaded = slackConfig.getSlackBotById(created.id)!
    expect(reloaded.botToken).toBe(firstStoredBotToken)
    expect(reloaded.appToken).toBe(firstStoredAppToken)
    // 未传的可选字段按白名单归一化结果落为 undefined
    expect(updated.defaultChannelId).toBeUndefined()
    expect(updated.defaultModelId).toBeUndefined()
  })

  test('Given 主文件缺失但 .bak 存在 When 读取 Then 从备份恢复旧 Bot', () => {
    // 回归点：公共层旧实现先做 existsSync 早退，会吞掉 readJsonFileSafe 的 .bak 恢复链。
    const backup = {
      version: 1,
      bots: [{ id: 'slack-bak', name: 'Bak', enabled: true, botToken: 'c1', appToken: 'c2' }],
    }
    writeFileSync(`${configPaths.getSlackConfigPath()}.bak`, JSON.stringify(backup, null, 2), 'utf-8')

    const config = slackConfig.getSlackConfig()

    expect(config.bots).toHaveLength(1)
    expect(config.bots[0]!.id).toBe('slack-bak')
    // .bak 恢复会顺带回填主文件
    expect(existsSync(configPaths.getSlackConfigPath())).toBe(true)
  })
})
