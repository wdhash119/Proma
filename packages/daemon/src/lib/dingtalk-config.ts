/**
 * 钉钉配置管理（多 Bot 版本）
 *
 * 支持多个钉钉 Bot 的 CRUD 操作、Client Secret 加密/解密。
 * 通用的多 Bot 集合读写、加解密与迁移管线抽在 bot-config-store；
 * 本文件只保留钉钉专有语义（稳定 Bot ID、绑定文件迁移、v1 迁移字段映射、向后兼容 API）。
 * 数据持久化到 ~/.proma/dingtalk.json（v2 格式：{ version: 2, bots: [...] }）。
 *
 * 向后兼容：自动检测并迁移旧格式（v1 单 Bot）。
 */

import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, unlinkSync } from 'node:fs'
import { getDingTalkConfigPath, getDingTalkBotBindingsPath } from './config-paths'
import { writeJsonFileAtomic } from './safe-file'
import { createStableDingTalkBotId } from './dingtalk-bot-identity'
import { redactSensitiveLogValue } from './bridge-log-redaction'
import { createBotConfigStore, createSecretCipher } from './bot-config-store'
import type {
  DingTalkConfig,
  DingTalkBotConfig,
  DingTalkMultiBotConfig,
  DingTalkBotConfigInput,
} from '@proma/shared'

const cipher = createSecretCipher({ label: '钉钉配置', secretLabel: 'Client Secret', plaintextFallback: true })

// ===== 钉钉专有：稳定 Bot ID 与绑定文件 =====

function resolveBotId(clientId: string, fallbackId?: string): string {
  return createStableDingTalkBotId(clientId) ?? fallbackId ?? randomUUID()
}

function readJsonArrayFile(filePath: string): unknown[] {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8')) as unknown
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function mergeJsonArrayFiles(sourcePath: string, targetPath: string): void {
  const source = readJsonArrayFile(sourcePath)
  const target = existsSync(targetPath) ? readJsonArrayFile(targetPath) : []

  const byChatId = new Map<string, unknown>()
  for (const item of [...source, ...target]) {
    if (!item || typeof item !== 'object') continue
    const chatId = (item as Record<string, unknown>).chatId
    if (typeof chatId !== 'string') continue
    byChatId.set(chatId, item)
  }

  writeJsonFileAtomic(targetPath, Array.from(byChatId.values()))
}

function migrateDingTalkBindingFile(oldBotId: string, nextBotId: string): void {
  if (oldBotId === nextBotId) return

  const oldPath = getDingTalkBotBindingsPath(oldBotId)
  if (!existsSync(oldPath)) return

  const nextPath = getDingTalkBotBindingsPath(nextBotId)
  try {
    if (existsSync(nextPath)) {
      mergeJsonArrayFiles(oldPath, nextPath)
      unlinkSync(oldPath)
    } else {
      renameSync(oldPath, nextPath)
    }
    console.log(`[钉钉配置] 已迁移 Bot 绑定文件: ${oldBotId} → ${nextBotId}`)
  } catch (error) {
    console.warn(`[钉钉配置] 迁移 Bot 绑定文件失败:`, redactSensitiveLogValue(error))
  }
}

function normalizeBotIds(config: DingTalkMultiBotConfig): boolean {
  let changed = false
  const usedIds = new Set<string>()

  for (const bot of config.bots) {
    const nextId = resolveBotId(bot.clientId, bot.id)
    if (usedIds.has(nextId)) {
      usedIds.add(bot.id)
      continue
    }

    usedIds.add(nextId)
    if (bot.id !== nextId) {
      migrateDingTalkBindingFile(bot.id, nextId)
      bot.id = nextId
      changed = true
    }
  }

  return changed
}

// ===== 配置存储 =====

const store = createBotConfigStore<DingTalkBotConfig, DingTalkBotConfigInput, DingTalkMultiBotConfig>({
  label: '钉钉配置',
  configPath: getDingTalkConfigPath,
  emptyConfig: () => ({ version: 2, bots: [] }),

  parseStored(data): DingTalkMultiBotConfig | null {
    if (!data || typeof data !== 'object') return null
    const candidate = data as DingTalkMultiBotConfig
    if (candidate.version === 2 && Array.isArray(candidate.bots)) return candidate
    return null
  },

  /** 读取时把旧随机 Bot ID 规范为稳定 ID，并迁移对应绑定文件 */
  normalize(config) {
    return normalizeBotIds(config) ? '已稳定 Bot ID 并迁移绑定文件' : false
  },

  /** 从旧单 Bot 格式迁移到多 Bot 格式 */
  migrate(data): DingTalkMultiBotConfig {
    const v1 = data as DingTalkConfig
    if (!v1.clientId) return { version: 2, bots: [] }
    const bot: DingTalkBotConfig = {
      id: resolveBotId(v1.clientId),
      name: '钉钉助手',
      enabled: v1.enabled,
      clientId: v1.clientId,
      clientSecret: v1.clientSecret,
      defaultWorkspaceId: v1.defaultWorkspaceId,
    }
    return { version: 2, bots: [bot] }
  },

  buildUpdated(existing, input, config) {
    const clientId = input.clientId.trim()
    const idx = config.bots.findIndex((bot) => bot.id === existing.id)
    const resolvedId = resolveBotId(clientId, existing.id)
    // 新稳定 ID 与其他 Bot 冲突时保留原 ID
    const nextId = config.bots.some((bot, i) => i !== idx && bot.id === resolvedId)
      ? existing.id
      : resolvedId
    if (nextId !== existing.id) {
      migrateDingTalkBindingFile(existing.id, nextId)
    }
    return {
      id: nextId,
      name: input.name,
      enabled: input.enabled,
      clientId,
      clientSecret: input.clientSecret ? cipher.encrypt(input.clientSecret) : existing.clientSecret,
      defaultWorkspaceId: input.defaultWorkspaceId,
      defaultChannelId: input.defaultChannelId,
      defaultModelId: input.defaultModelId,
    }
  },

  buildNew(input) {
    return {
      id: resolveBotId(input.clientId),
      name: input.name,
      enabled: input.enabled,
      clientId: input.clientId.trim(),
      clientSecret: input.clientSecret ? cipher.encrypt(input.clientSecret) : '',
      defaultWorkspaceId: input.defaultWorkspaceId,
      defaultChannelId: input.defaultChannelId,
      defaultModelId: input.defaultModelId,
    }
  },
})

// ===== 多 Bot API =====

/** 读取多 Bot 配置 */
export function getDingTalkMultiBotConfig(): DingTalkMultiBotConfig {
  return store.load()
}

/** 根据 ID 获取单个 Bot 配置 */
export function getDingTalkBotById(botId: string): DingTalkBotConfig | undefined {
  return store.getById(botId)
}

/** 保存单个 Bot 配置（新建或更新），返回保存后的 Bot 配置 */
export function saveDingTalkBotConfig(input: DingTalkBotConfigInput): DingTalkBotConfig {
  return store.save(input)
}

/** 删除 Bot */
export function removeDingTalkBot(botId: string): boolean {
  return store.remove(botId)
}

/** 获取某个 Bot 解密后的 Client Secret */
export function getDecryptedBotClientSecret(botId: string): string {
  const bot = getDingTalkBotById(botId)
  if (!bot) throw new Error(`Bot ${botId} 不存在`)
  return cipher.decrypt(bot.clientSecret)
}

// ===== 向后兼容 API（委托到多 Bot API，操作 bots[0]） =====

/** @deprecated 使用 getDingTalkMultiBotConfig() */
export function getDingTalkConfig(): DingTalkConfig {
  const first = store.load().bots[0]
  if (!first) {
    return { enabled: false, clientId: '', clientSecret: '' }
  }
  return {
    enabled: first.enabled,
    clientId: first.clientId,
    clientSecret: first.clientSecret,
    defaultWorkspaceId: first.defaultWorkspaceId,
  }
}

/** @deprecated 使用 getDecryptedBotClientSecret(botId) */
export function getDecryptedClientSecret(): string {
  const first = store.load().bots[0]
  if (!first) return ''
  return cipher.decrypt(first.clientSecret)
}