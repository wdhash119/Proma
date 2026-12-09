/**
 * 飞书配置管理（多 Bot 版本）
 *
 * 支持多个飞书 Bot 的 CRUD 操作、App Secret 加密/解密。
 * 通用的多 Bot 集合读写、加解密与迁移管线抽在 bot-config-store；
 * 本文件只保留飞书专有语义（appId/domain 字段、v1 迁移字段映射、向后兼容 API）。
 * 数据持久化到 ~/.proma/feishu.json（v2 格式：{ version: 2, bots: [...] }）。
 *
 * 向后兼容：自动检测并迁移旧格式（v1 单 Bot）。
 */

import { randomUUID } from 'node:crypto'
import { getFeishuConfigPath } from './config-paths'
import { normalizeFeishuDomain } from './feishu-domain'
import { createBotConfigStore, createSecretCipher } from './bot-config-store'
import type {
  FeishuConfig,
  FeishuBotConfig,
  FeishuMultiBotConfig,
  FeishuBotConfigInput,
} from '@proma/shared'

const cipher = createSecretCipher({ label: '飞书配置', secretLabel: 'App Secret', plaintextFallback: true })

const store = createBotConfigStore<FeishuBotConfig, FeishuBotConfigInput, FeishuMultiBotConfig>({
  label: '飞书配置',
  configPath: getFeishuConfigPath,
  emptyConfig: () => ({ version: 2, bots: [] }),

  parseStored(data): FeishuMultiBotConfig | null {
    if (!data || typeof data !== 'object') return null
    const candidate = data as FeishuMultiBotConfig
    if (candidate.version === 2 && Array.isArray(candidate.bots)) return candidate
    return null
  },

  /** 从旧单 Bot 格式迁移到多 Bot 格式 */
  migrate(data): FeishuMultiBotConfig {
    const v1 = data as FeishuConfig
    if (!v1.appId) return { version: 2, bots: [] }
    const bot: FeishuBotConfig = {
      id: randomUUID(),
      name: '飞书助手',
      enabled: v1.enabled,
      appId: v1.appId,
      appSecret: v1.appSecret,
      defaultWorkspaceId: v1.defaultWorkspaceId,
      domain: normalizeFeishuDomain(v1.domain),
    }
    return { version: 2, bots: [bot] }
  },

  buildUpdated(existing, input) {
    return {
      id: existing.id,
      name: input.name,
      enabled: input.enabled,
      appId: input.appId.trim(),
      appSecret: input.appSecret ? cipher.encrypt(input.appSecret) : existing.appSecret,
      domain: normalizeFeishuDomain(input.domain ?? existing.domain),
      defaultWorkspaceId: input.defaultWorkspaceId ?? existing.defaultWorkspaceId,
      defaultChannelId: input.defaultChannelId ?? existing.defaultChannelId,
      defaultModelId: input.defaultModelId ?? existing.defaultModelId,
    }
  },

  buildNew(input) {
    return {
      id: randomUUID(),
      name: input.name,
      enabled: input.enabled,
      appId: input.appId.trim(),
      appSecret: input.appSecret ? cipher.encrypt(input.appSecret) : '',
      domain: normalizeFeishuDomain(input.domain),
      defaultWorkspaceId: input.defaultWorkspaceId,
      defaultChannelId: input.defaultChannelId,
      defaultModelId: input.defaultModelId,
    }
  },
})

// ===== 多 Bot API =====

/** 读取多 Bot 配置 */
export function getFeishuMultiBotConfig(): FeishuMultiBotConfig {
  return store.load()
}

/** 根据 ID 获取单个 Bot 配置 */
export function getFeishuBotById(botId: string): FeishuBotConfig | undefined {
  return store.getById(botId)
}

/** 保存单个 Bot 配置（新建或更新），返回保存后的 Bot 配置 */
export function saveFeishuBotConfig(input: FeishuBotConfigInput): FeishuBotConfig {
  return store.save(input)
}

/** 删除 Bot */
export function removeFeishuBot(botId: string): boolean {
  return store.remove(botId)
}

/** 获取某个 Bot 解密后的 App Secret */
export function getDecryptedBotAppSecret(botId: string): string {
  const bot = getFeishuBotById(botId)
  if (!bot) throw new Error(`Bot ${botId} 不存在`)
  return cipher.decrypt(bot.appSecret)
}

// ===== 向后兼容 API（委托到多 Bot API，操作 bots[0]） =====

/** @deprecated 使用 getFeishuMultiBotConfig() */
export function getFeishuConfig(): FeishuConfig {
  const first = store.load().bots[0]
  if (!first) {
    return { enabled: false, appId: '', appSecret: '' }
  }
  return {
    enabled: first.enabled,
    appId: first.appId,
    appSecret: first.appSecret,
    domain: first.domain,
    defaultWorkspaceId: first.defaultWorkspaceId,
  }
}

/** @deprecated 使用 getDecryptedBotAppSecret(botId) */
export function getDecryptedAppSecret(): string {
  const first = store.load().bots[0]
  if (!first) return ''
  return cipher.decrypt(first.appSecret)
}