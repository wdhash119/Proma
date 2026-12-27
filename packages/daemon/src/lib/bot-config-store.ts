/**
 * 多 Bot 平台配置公共层（飞书 / 钉钉 / Slack）
 *
 * 三个平台的配置服务同构：多 Bot 集合的 JSON 读写、按 id 的增删改查、
 * secret/token 字段加解密、旧单账号格式 → 多 Bot 格式的迁移。
 * 本模块只抽取这些通用实现；平台专有语义（Slack 双 token 与名称校验、
 * 飞书 domain、钉钉稳定 Bot ID 等）留在各平台文件里，
 * 通过 createSecretCipher / createBotConfigStore 的选项与钩子注入。
 *
 * 行为契约：
 * - 写盘一律走 safe-file 的 writeJsonFileAtomic（原子写 + .bak 备份）；
 * - 默认读盘为 readFileSync + JSON.parse，坏数据抛错后由 store 捕获回落空配置；
 *   需要 .tmp/.bak 容错链的平台可覆盖 readFile（如 Slack 用 readJsonFileSafe）；
 *   覆盖 readFile 后由它自己表达「文件不存在」（返回 null/undefined），
 *   store 不再用 existsSync 提前拦截，否则 .bak/.tmp 恢复链会被跳过；
 * - 迁移写盘不可逆：一旦写盘，文件即为新版格式。
 */

import { existsSync, readFileSync } from 'node:fs'
import { decodeSecretString, encodeSecretString, isPromaEncV2, isSecretEncryptionAvailable } from './host-secret-codec'
import { redactSensitiveLogValue } from './bridge-log-redaction'
import { writeJsonFileAtomic } from './safe-file'

// ===== secret/token 加解密 =====

interface SecretCipher {
  /** 明文 → 密文（设置了 tag 时附加 tag 前缀） */
  encrypt(plain: string): string
  /** 密文 → 明文；空字符串直通；兼容无 tag 前缀的旧密文 */
  decrypt(cipherText: string): string
}

interface SecretCipherOptions {
  /** 日志前缀，如 '飞书配置' */
  label: string
  /** 解密失败文案中的字段名，如 'App Secret' / 'Client Secret' / 'token' */
  secretLabel: string
  /** 密文前缀标签（Slack 用 'safeStorage:v1:'）；缺省为纯 base64 */
  tag?: string
  /**
   * safeStorage 不可用时是否明文回退：
   * - true（飞书/钉钉）：加密打警告日志并原样存储；解密原样返回密文；
   * - false（Slack，默认）：抛出 unavailableMessage。
   */
  plaintextFallback?: boolean
  /** plaintextFallback 为 false 且不可用时抛出的错误文案 */
  unavailableMessage?: string
  /** 解密失败抛出的错误文案；默认 `解密 ${secretLabel} 失败` */
  decryptFailMessage?: string
}

/** 创建基于 host-secret-codec 的加解密器（兼容 proma-enc:v2 与旧版 safeStorage base64，可选 tag 前缀） */
export function createSecretCipher(options: SecretCipherOptions): SecretCipher {
  const { label, secretLabel, tag, plaintextFallback = false, unavailableMessage, decryptFailMessage } = options

  function assertAvailable(): void {
    if (!isSecretEncryptionAvailable()) {
      throw new Error(unavailableMessage ?? `${label}：safeStorage 加密不可用`)
    }
  }

  return {
    encrypt(plain: string): string {
      if (!isSecretEncryptionAvailable()) {
        if (plaintextFallback) {
          console.warn(`[${label}] safeStorage 加密不可用，将以明文存储`)
          return plain
        }
        assertAvailable()
      }
      const encoded = encodeSecretString(plain)
      if (isPromaEncV2(encoded)) {
        return encoded
      }
      return tag ? `${tag}${encoded}` : encoded
    },

    decrypt(cipherText: string): string {
      if (!cipherText) return ''
      if (isPromaEncV2(cipherText)) {
        try {
          return decodeSecretString(cipherText)
        } catch (error) {
          console.error(`[${label}] 解密 ${secretLabel} 失败:`, redactSensitiveLogValue(error))
          throw new Error(decryptFailMessage ?? `解密 ${secretLabel} 失败`)
        }
      }
      if (!isSecretEncryptionAvailable()) {
        if (plaintextFallback) return cipherText
        assertAvailable()
      }
      // 兼容引入 tag 之前写入的旧密文
      const encoded = tag && cipherText.startsWith(tag) ? cipherText.slice(tag.length) : cipherText
      try {
        return decodeSecretString(encoded)
      } catch (error) {
        console.error(`[${label}] 解密 ${secretLabel} 失败:`, redactSensitiveLogValue(error))
        throw new Error(decryptFailMessage ?? `解密 ${secretLabel} 失败`)
      }
    },
  }
}

// ===== 多 Bot 集合存储 =====

export interface BotLike {
  id: string
  name: string
}

export interface BotInputLike {
  id?: string
  name: string
}

export interface BotConfigStoreOptions<
  TBot extends BotLike,
  TInput extends BotInputLike,
  TStored extends { bots: TBot[] },
> {
  /** 日志前缀（如 '飞书配置'）；缺省时 store 静默（Slack） */
  label?: string
  /** 配置文件路径 */
  configPath: () => string
  /** 空配置：文件不存在、JSON 损坏或数据无效时的回落 */
  emptyConfig: () => TStored
  /**
   * 磁盘 JSON → 当前版本配置。
   * 返回 null 表示「不是当前版本」：有 migrate 时走迁移，否则直接回落 emptyConfig。
   */
  parseStored: (data: unknown) => TStored | null
  /** 旧版本 → 当前版本；store 负责迁移后的原子写盘与迁移日志。缺省表示无迁移。 */
  migrate?: (data: unknown) => TStored
  /**
   * 读取后的规范化钩子（如钉钉稳定 Bot ID、Slack 字段白名单）。
   * 只有 false / undefined 表示未变更；其余返回值（含 true、空字符串）都触发写盘，
   * 字符串且非空时作为写盘日志消息（附加 label 前缀），否则用默认文案。
   * data 为磁盘原始 JSON，供与规范化前内容比较。
   */
  normalize?: (config: TStored, data: unknown) => boolean | string
  /** Bot 未找到的错误文案；默认 `Bot ${id} 不存在` */
  botNotFound?: (id: string) => string
  /**
   * 自定义读盘；默认 readFileSync + JSON.parse（损坏抛错，由 store 捕获回落）。
   * 提供后由实现表达「文件不存在」：返回 null/undefined 即视作无配置，
   * store 不会再先用 existsSync 拦截（否则 .bak/.tmp 恢复链失效）。
   */
  readFile?: (path: string) => unknown
  /** 更新时由 existing 与 input 合成下一个 Bot；config 为内存中的完整集合（供 id 冲突判断等） */
  buildUpdated: (existing: TBot, input: TInput, config: TStored) => TBot
  /** 新建时由 input 合成 Bot（含 id 生成） */
  buildNew: (input: TInput) => TBot
}

export interface BotConfigStore<
  TBot extends BotLike,
  TInput extends BotInputLike,
  TStored extends { bots: TBot[] },
> {
  /** 读取整个集合（含默认回落、旧版迁移与规范化写盘） */
  load(): TStored
  /** 按 id 获取单个 Bot */
  getById(botId: string): TBot | undefined
  /** 保存单个 Bot（input.id 存在则更新，否则新建），返回保存后的配置 */
  save(input: TInput): TBot
  /** 删除 Bot；不存在时返回 false */
  remove(botId: string): boolean
}

function defaultReadFile(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf-8')) as unknown
}

/** 创建多 Bot 集合存储：封装 load/save/getById/remove 与迁移、规范化、日志 */
export function createBotConfigStore<
  TBot extends BotLike,
  TInput extends BotInputLike,
  TStored extends { bots: TBot[] },
>(options: BotConfigStoreOptions<TBot, TInput, TStored>): BotConfigStore<TBot, TInput, TStored> {
  function read(): TStored {
    const configPath = options.configPath()
    const readFile = options.readFile
    // existsSync 守卫只在默认读盘时生效：自定义 readFile（如 readJsonFileSafe）本身具备
    // .tmp/.bak 恢复能力，主文件缺失时仍可恢复，提前 return 会把整条恢复链挡掉。
    if (!readFile && !existsSync(configPath)) return options.emptyConfig()

    try {
      const data = readFile ? readFile(configPath) : defaultReadFile(configPath)
      // null/undefined 表示「没有可用配置」：回落空配置，不做迁移或规范化写盘
      if (data === null || data === undefined) return options.emptyConfig()

      const stored = options.parseStored(data)

      if (stored !== null) {
        const note = options.normalize?.(stored, data)
        // 只有 false / undefined 表示未变更：空字符串等真值以外的返回值仍视为「已规范化」
        if (note !== false && note !== undefined) {
          writeJsonFileAtomic(configPath, stored)
          if (options.label) {
            const message = typeof note === 'string' && note ? note : '配置已规范化'
            console.log(`[${options.label}] ${message}`)
          }
        }
        return stored
      }

      if (options.migrate) {
        const migrated = options.migrate(data)
        // 迁移写盘不可逆：写入后文件即为新版格式
        writeJsonFileAtomic(configPath, migrated)
        if (options.label) console.log(`[${options.label}] 已从 v1 迁移到 v2 多 Bot 格式`)
        return migrated
      }

      return options.emptyConfig()
    } catch (error) {
      if (options.label) {
        console.error(`[${options.label}] 读取配置文件失败:`, redactSensitiveLogValue(error))
      }
      return options.emptyConfig()
    }
  }

  function write(config: TStored): void {
    writeJsonFileAtomic(options.configPath(), config)
  }

  return {
    load: read,

    getById(botId: string): TBot | undefined {
      return read().bots.find((bot) => bot.id === botId)
    },

    save(input: TInput): TBot {
      const config = read()

      if (input.id) {
        // 更新现有 Bot
        const idx = config.bots.findIndex((bot) => bot.id === input.id)
        if (idx === -1) {
          const notFound = options.botNotFound ?? ((id: string) => `Bot ${id} 不存在`)
          throw new Error(notFound(input.id))
        }
        const next = options.buildUpdated(config.bots[idx]!, input, config)
        config.bots[idx] = next
        write(config)
        if (options.label) console.log(`[${options.label}] Bot "${next.name}" 已更新`)
        return next
      }

      // 新建 Bot
      const bot = options.buildNew(input)
      config.bots.push(bot)
      write(config)
      if (options.label) console.log(`[${options.label}] 新 Bot "${bot.name}" 已创建 (${bot.id})`)
      return bot
    },

    remove(botId: string): boolean {
      const config = read()
      const idx = config.bots.findIndex((bot) => bot.id === botId)
      if (idx === -1) return false
      const removed = config.bots.splice(idx, 1)[0]
      write(config)
      if (options.label) console.log(`[${options.label}] Bot "${removed?.name}" 已删除`)
      return true
    },
  }
}