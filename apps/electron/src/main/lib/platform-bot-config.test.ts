/**
 * 三平台 Bot 配置装配基线测试（飞书 / 钉钉 / Slack）
 *
 * 公共层（bot-config-store）已有 40 例基线，但没有覆盖各平台把钩子装配起来之后的实际行为。
 * 这里按平台各补最小一例到数例：v1 旧文件迁移后的字段完整性、飞书 domain 归一化、
 * 保存更新时密文留空保留旧值、Slack 名称校验与无效条目过滤、以及主文件缺失时从 .bak 恢复。
 *
 * 注意：mock.module 会跨文件泄漏（见 scripts/check-mock-module-conflicts.ts），
 * 全量跑时本文件的 electron mock 可能被其它测试文件覆盖。因此本文件一律不对
 * safeStorage 的具体密文/明文做绝对断言，只用「首次落盘值 → 再次回读/更新后仍相等」的
 * 相对断言验证「留空保留旧值」语义；临时 HOME 保证夹具隔离。
 */

import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import { createStableDingTalkBotId } from './dingtalk-bot-identity'

type FeishuConfigModule = typeof import('./feishu-config')
type DingTalkConfigModule = typeof import('./dingtalk-config')
type SlackConfigModule = typeof import('./slack-config')
type ConfigPathsModule = typeof import('./config-paths')

let feishuConfig: FeishuConfigModule
let dingtalkConfig: DingTalkConfigModule
let slackConfig: SlackConfigModule
let configPaths: ConfigPathsModule
let tempHome = ''
const ENCRYPT_PREFIX = 'enc:'
const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

// 假 safeStorage：密文 = base64('enc:' + 明文)，可逆，便于断言「密文留空保留旧值」。
// 形状对齐仓内其他测试的 electron mock，缺导出会让后加载的文件整文件报错。
mock.module('electron', () => ({
  app: {
    isPackaged: true,
    getPath: () => join(tempHome, 'app-data'),
    getName: () => 'Proma',
  },
  ipcMain: { handle: () => {} },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(`${ENCRYPT_PREFIX}${value}`, 'utf-8'),
    decryptString: (buffer: Buffer) => {
      const text = buffer.toString('utf-8')
      if (!text.startsWith(ENCRYPT_PREFIX)) throw new Error('mock safeStorage 解密失败')
      return text.slice(ENCRYPT_PREFIX.length)
    },
  },
}))

// Windows 的 os.homedir() 优先读 USERPROFILE：只设 HOME 会让夹具落到真实用户目录。
mock.module('node:os', () => ({
  ...os,
  homedir: () => tempHome,
}))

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
    // 全量跑时其它测试文件的 electron mock 会覆盖 safeStorage 形状，密文/明文都不可假设；
    // 只记首次实际落盘的值，后续做相对断言（语义：留空不修改）。
    const firstStoredSecret = created.appSecret
    expect(firstStoredSecret.length).toBeGreaterThan(0)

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
    // 同理不做密文/明文的绝对断言：只记录首次落盘值后做相对比较
    const firstStoredSecret = created.clientSecret
    expect(firstStoredSecret.length).toBeGreaterThan(0)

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
    // 密文形状同样不可假设（全量跑时 safeStorage mock 会被改），改为记录首次落盘值
    const firstStoredBotToken = created.botToken
    const firstStoredAppToken = created.appToken
    expect(firstStoredBotToken.length).toBeGreaterThan(0)
    expect(firstStoredAppToken.length).toBeGreaterThan(0)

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
