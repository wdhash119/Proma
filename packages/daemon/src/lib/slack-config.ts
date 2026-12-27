import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { isSecretEncryptionAvailable } from './host-secret-codec'
import type { SlackBotConfig, SlackBotConfigInput, SlackConfig, SlackBotSettingsConfig, SlackSettingsConfig } from '@proma/shared'
import { getSlackConfigPath } from './config-paths'
import { readJsonFileSafe } from './safe-file'
import { createBotConfigStore, createSecretCipher } from './bot-config-store'

const CHINESE_CHARACTER_PATTERN = /[\u3400-\u9FFF\uF900-\uFAFF]/u
const SAFE_STORAGE_PREFIX = 'safeStorage:v1:'

const cipher = createSecretCipher({
  label: 'Slack 配置',
  secretLabel: 'token',
  tag: SAFE_STORAGE_PREFIX,
  unavailableMessage: '系统安全存储不可用，无法保存或使用 Slack Token。请恢复系统 Keychain/Secret Service 后重试。',
  decryptFailMessage: 'Slack token 解密失败，请重新粘贴并保存配置',
})

function assertSafeStorageAvailable(): void {
  if (!isSecretEncryptionAvailable()) {
    throw new Error('系统安全存储不可用，无法保存或使用 Slack Token。请恢复系统 Keychain/Secret Service 后重试。')
  }
}

function isSlackBotConfig(value: unknown): value is SlackBotConfig {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<SlackBotConfig>
  return typeof candidate.id === 'string'
    && typeof candidate.name === 'string'
    && typeof candidate.enabled === 'boolean'
    && typeof candidate.botToken === 'string'
    && typeof candidate.appToken === 'string'
}

function normalizeBotConfig(value: SlackBotConfig): SlackBotConfig {
  // Explicitly whitelist supported fields so a read migrates away legacy DM metadata.
  const candidate = value as SlackBotConfig & Record<string, unknown>
  return {
    id: candidate.id,
    name: candidate.name,
    enabled: candidate.enabled,
    botToken: candidate.botToken,
    appToken: candidate.appToken,
    defaultChannelId: candidate.defaultChannelId?.trim() || undefined,
    defaultModelId: candidate.defaultModelId?.trim() || undefined,
    homeChannelId: candidate.homeChannelId?.trim() || undefined,
  }
}

function resolveSlackBotName(rawName: string): string {
  const name = rawName.trim() || 'Proma'
  if (CHINESE_CHARACTER_PATTERN.test(name)) {
    throw new Error('Slack App 名称不能包含中文，请使用英文名称')
  }
  return name
}

const store = createBotConfigStore<SlackBotConfig, SlackBotConfigInput, SlackConfig>({
  label: 'Slack 配置',
  botNotFound: (id) => `Slack Bot ${id} 不存在`,
  configPath: getSlackConfigPath,
  emptyConfig: () => ({ version: 1, bots: [] }),
  readFile: (path) => {
    const data = readJsonFileSafe<unknown>(path)
    // readJsonFileSafe 覆盖主文件/.tmp/.bak 三层，仍返回 null 说明这些来源全都不可用。
    // 显式记日志，避免用户在无提示的情况下拿到空配置并随后保存覆盖旧文件。
    if (data === null && existsSync(path)) {
      console.warn('[Slack 配置] 配置文件存在但无法解析，本次按空配置处理；未写盘以免覆盖原文件')
    }
    return data
  },

  parseStored(data): SlackConfig | null {
    if (!data || typeof data !== 'object') return null
    const candidate = data as Partial<SlackConfig>
    if (candidate.version !== 1 || !Array.isArray(candidate.bots)) return null
    return { version: 1, bots: candidate.bots.filter(isSlackBotConfig) }
  },

  normalize(config, data) {
    // 与磁盘原始内容（含被过滤的无效条目）比较，保证过滤无效条目也会触发写盘
    const rawBots = (data as Partial<SlackConfig>).bots ?? []
    const bots = config.bots.map(normalizeBotConfig)
    if (JSON.stringify(rawBots) === JSON.stringify(bots)) return false
    config.bots = bots
    return true
  },

  buildUpdated(existing, input) {
    // name 已由 saveSlackBotConfig 统一校验/解析（保持先校验后读盘的错误优先级）
    if ((existing.botToken || existing.appToken || input.botToken.trim() || input.appToken.trim()) && !isSecretEncryptionAvailable()) {
      assertSafeStorageAvailable()
    }
    return normalizeBotConfig({
      ...existing,
      name: input.name,
      enabled: input.enabled,
      botToken: input.botToken.trim() ? cipher.encrypt(input.botToken.trim()) : existing.botToken,
      appToken: input.appToken.trim() ? cipher.encrypt(input.appToken.trim()) : existing.appToken,
      defaultChannelId: input.defaultChannelId,
      defaultModelId: input.defaultModelId,
      homeChannelId: input.homeChannelId,
    })
  },

  buildNew(input) {
    return normalizeBotConfig({
      id: randomUUID(),
      name: input.name,
      enabled: input.enabled,
      botToken: input.botToken.trim() ? cipher.encrypt(input.botToken.trim()) : '',
      appToken: input.appToken.trim() ? cipher.encrypt(input.appToken.trim()) : '',
      defaultChannelId: input.defaultChannelId,
      defaultModelId: input.defaultModelId,
      homeChannelId: input.homeChannelId,
    })
  },
})

export function getSlackConfig(): SlackConfig {
  return store.load()
}

export function toSlackBotSettingsConfig(bot: SlackBotConfig): SlackBotSettingsConfig {
  return {
    id: bot.id,
    name: bot.name,
    enabled: bot.enabled,
    hasBotToken: Boolean(bot.botToken),
    hasAppToken: Boolean(bot.appToken),
    defaultChannelId: bot.defaultChannelId,
    defaultModelId: bot.defaultModelId,
    homeChannelId: bot.homeChannelId,
  }
}

export function getSlackSettingsConfig(): SlackSettingsConfig {
  const config = store.load()
  return { version: config.version, bots: config.bots.map(toSlackBotSettingsConfig) }
}

export function getSlackBotById(botId: string): SlackBotConfig | undefined {
  return store.getById(botId)
}

export function saveSlackBotConfig(input: SlackBotConfigInput): SlackBotConfig {
  // 名称校验先于读盘与分支，与旧实现的错误优先级一致
  return store.save({ ...input, name: resolveSlackBotName(input.name) })
}

export function removeSlackBot(botId: string): boolean {
  return store.remove(botId)
}

export function getDecryptedSlackBotToken(botId: string): string {
  const bot = getSlackBotById(botId)
  if (!bot) throw new Error(`Slack Bot ${botId} 不存在`)
  return cipher.decrypt(bot.botToken)
}

export function getDecryptedSlackAppToken(botId: string): string {
  const bot = getSlackBotById(botId)
  if (!bot) throw new Error(`Slack Bot ${botId} 不存在`)
  return cipher.decrypt(bot.appToken)
}