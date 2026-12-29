/**
 * 统一的跨运行时密钥信封编解码（proma-enc:v2:）。
 *
 * 设计目标：
 * - Electron `safeStorage` 使用 Chromium os_crypt 格式，独立 Bun/Node Daemon 无法直接解密；
 * - 引入 `proma-enc:v2:<base64(iv[12] | tag[16] | ciphertext)>`（AES-256-GCM），
 *   由主密钥提供者（OS Keychain / Windows Credential Manager / 0600 密钥文件回退）提供 32B 主密钥，
 *   实现 Electron 与 Headless Daemon 100% 互通；
 * - 遇到未带 `proma-enc:v2:` 前缀的旧密文（Electron safeStorage v1）时，
 *   在 Electron 环境下自动透明解密，写入时可按配置升级为 v2；
 *   在 Headless 环境下抛出明确的可读迁移指引错误。
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import type { SecretStore } from './types'

export const PROMA_ENC_V2_PREFIX = 'proma-enc:v2:'
const V2_IV_LENGTH = 12
const V2_TAG_LENGTH = 16
const V2_KEY_LENGTH = 32

export interface MasterKeyProvider {
  /** 获取（或首次生成并持久化）32 字节主密钥；不可用时返回 null */
  getOrCreateKey(): Buffer | null
  /** 仅读取已存在的 32 字节主密钥（解密时不主动创建） */
  getKey(): Buffer | null
  /** 只读探测当前提供者是否可用（不得触发密钥生成或磁盘/钥匙串写入） */
  isAvailable?(): boolean
}

/** 判断 base64 / UTF-8 文本是否为 proma-enc:v2 信封格式 */
export function isPromaEncV2(envelope: string): boolean {
  return envelope.startsWith(PROMA_ENC_V2_PREFIX)
}

/** 使用 32B 主密钥进行 AES-256-GCM 加密，返回带前缀字符串 */
export function encryptPromaEncV2(plain: string, key: Buffer): string {
  if (key.length !== V2_KEY_LENGTH) {
    throw new Error(`proma-enc:v2 主密钥长度非法: 期望 ${V2_KEY_LENGTH} 字节，实际 ${key.length} 字节`)
  }
  const iv = randomBytes(V2_IV_LENGTH)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  const payload = Buffer.concat([iv, tag, encrypted])
  return `${PROMA_ENC_V2_PREFIX}${payload.toString('base64')}`
}

/** 使用 32B 主密钥解密 proma-enc:v2 信封 */
export function decryptPromaEncV2(envelope: string, key: Buffer): string {
  if (!isPromaEncV2(envelope)) {
    throw new Error('非 proma-enc:v2 密文信封')
  }
  if (key.length !== V2_KEY_LENGTH) {
    throw new Error(`proma-enc:v2 主密钥长度非法: 期望 ${V2_KEY_LENGTH} 字节，实际 ${key.length} 字节`)
  }
  const raw = Buffer.from(envelope.slice(PROMA_ENC_V2_PREFIX.length), 'base64')
  if (raw.length < V2_IV_LENGTH + V2_TAG_LENGTH) {
    throw new Error('proma-enc:v2 密文长度不足，数据可能已损坏')
  }
  const iv = raw.subarray(0, V2_IV_LENGTH)
  const tag = raw.subarray(V2_IV_LENGTH, V2_IV_LENGTH + V2_TAG_LENGTH)
  const ciphertext = raw.subarray(V2_IV_LENGTH + V2_TAG_LENGTH)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  return decrypted.toString('utf8')
}

export interface SecretCodecOptions {
  /** 底层宿主 SecretStore（Electron safeStorage 或 Node 回退） */
  legacyStore: SecretStore
  /** proma-enc:v2 主密钥提供者（可选） */
  masterKeyProvider?: MasterKeyProvider
  /** 是否在加密写入时优先使用 proma-enc:v2（默认 false，可在 M6 前或迁移开关开启） */
  preferV2Write?: boolean
}

export interface SecretDecodeResult {
  readonly plain: string
  /** 若源密文是旧格式且当前配置允许自动升级，调用方可借此触发回写迁移 */
  readonly needsMigrationToV2: boolean
}

/**
 * 创建统一的双模密钥编解码器（SecretCodec）。
 *
 * 兼容规则：
 * - 写入：`preferV2Write` 为 true 且 `masterKeyProvider` 可用时，写入 `proma-enc:v2:` 信封；
 *   否则回退到 `legacyStore.encryptString(plain).toString('base64')`。
 * - 读取：识别到 `proma-enc:v2:` 前缀则使用 AES-256-GCM 解密；
 *   否则交给 `legacyStore.decryptString`。若在无头模式下遇到旧 Electron 密文，
 *   抛出明确包含迁移指引的错误。
 */
export function createSecretCodec(options: SecretCodecOptions) {
  const { legacyStore, masterKeyProvider, preferV2Write = false } = options

  function encode(plain: string): string {
    if (preferV2Write && masterKeyProvider) {
      const key = masterKeyProvider.getOrCreateKey()
      if (key) {
        return encryptPromaEncV2(plain, key)
      }
    }
    if (!legacyStore.isAvailable()) {
      throw new Error('密钥存储当前不可用，无法加密敏感数据')
    }
    return legacyStore.encryptString(plain).toString('base64')
  }

  function decodeWithMeta(encoded: string): SecretDecodeResult {
    if (isPromaEncV2(encoded)) {
      const key = masterKeyProvider?.getKey()
      if (!key) {
        throw new Error(
          '检测到 proma-enc:v2 密文，但当前宿主未配置可用的 OS Keychain 主密钥，无法解密。',
        )
      }
      return {
        plain: decryptPromaEncV2(encoded, key),
        needsMigrationToV2: false,
      }
    }

    if (!legacyStore.isAvailable()) {
      throw new Error(
        '检测到旧版 Electron safeStorage 密文，独立无头模式无法直接解密。' +
        '请启动一次桌面版 Proma 自动迁移为 proma-enc:v2 格式，或重新保存该凭据。',
      )
    }

    const plain = legacyStore.decryptString(Buffer.from(encoded, 'base64'))
    const canMigrateToV2 = Boolean(
      preferV2Write
      && masterKeyProvider
      && (masterKeyProvider.isAvailable ? masterKeyProvider.isAvailable() : true),
    )
    return {
      plain,
      needsMigrationToV2: canMigrateToV2,
    }
  }

  function decode(encoded: string): string {
    return decodeWithMeta(encoded).plain
  }

  return {
    encode,
    decode,
    decodeWithMeta,
    isV2: isPromaEncV2,
  }
}

/**
 * 基于 0600 权限本地密钥文件的 MasterKeyProvider（用于 Linux 无 secret-tool、CI/测试或作为 Keychain 兜底）。
 */
export function createFileMasterKeyProvider(keyFilePath: string): MasterKeyProvider {
  const fs = require('node:fs') as typeof import('node:fs')
  const path = require('node:path') as typeof import('node:path')

  function readExisting(): Buffer | null {
    try {
      if (!fs.existsSync(keyFilePath)) return null
      const content = fs.readFileSync(keyFilePath, 'utf8').trim()
      if (!content) return null
      const buf = Buffer.from(content, 'base64')
      return buf.length === V2_KEY_LENGTH ? buf : null
    } catch {
      return null
    }
  }

  function canWriteKeyFile(): boolean {
    if (readExisting() !== null) return true
    try {
      let current = path.dirname(keyFilePath)
      while (!fs.existsSync(current)) {
        const parent = path.dirname(current)
        if (parent === current) return false
        current = parent
      }
      fs.accessSync(current, fs.constants.W_OK)
      return true
    } catch {
      return false
    }
  }

  return {
    isAvailable(): boolean {
      return canWriteKeyFile()
    },
    getKey(): Buffer | null {
      return readExisting()
    },
    getOrCreateKey(): Buffer | null {
      const existing = readExisting()
      if (existing) return existing
      try {
        fs.mkdirSync(path.dirname(keyFilePath), { recursive: true, mode: 0o700 })
        const key = randomBytes(V2_KEY_LENGTH)
        fs.writeFileSync(keyFilePath, key.toString('base64'), { mode: 0o600, encoding: 'utf8' })
        return key
      } catch {
        return null
      }
    },
  }
}
