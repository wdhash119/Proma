/**
 * Electron 启动时的旧版密钥自动迁移。
 *
 * 扫描已知配置文件中的密文字段，将旧版 safeStorage 密文（裸 base64 或
 * `safeStorage:v1:` 等 tag 前缀）改写为 `proma-enc:v2:` 信封并原子写回，
 * 使独立 Headless Daemon 也能解密同一份配置。
 *
 * 约定：
 * - 只处理明确列出的顶层配置文件与字段，不做目录递归扫描；
 * - 仅当当前宿主（Electron safeStorage）实际解密成功时才改写；
 * - 单文件解析/写入失败只记录日志，不阻断启动；
 * - 可注入密文转换函数，便于单元测试不依赖真实系统钥匙串。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { migrateLegacySecretString } from './host-secret-codec'
import { writeJsonFileAtomic } from './safe-file'

type LegacySecretConverter = (value: string) => string | null
type ConfigTransform = (data: unknown, convert: LegacySecretConverter) => number

export interface SecretMigrationOptions {
  /** Proma 配置根目录（扫描其中的已知顶层配置文件） */
  configDir: string
  /** 转换单个密文字段；返回 v2 信封字符串表示需要改写，返回 null 保持原样 */
  convert?: LegacySecretConverter
  /** 迁移日志（默认 console.log） */
  log?: (message: string) => void
  /** 失败告警（默认 console.warn） */
  warn?: (message: string) => void
}

export interface SecretMigrationSummary {
  /** 实际读取到的配置文件数 */
  scannedFiles: number
  /** 发生改写并成功写回的文件数 */
  migratedFiles: number
  /** 改写成功的密文字段总数 */
  migratedSecrets: number
  /** 解析/写回失败的文件数 */
  failedFiles: number
  /** 失败描述（供日志/测试断言） */
  errors: string[]
}

function defaultConvert(value: string): string | null {
  try {
    const result = migrateLegacySecretString(value)
    return result.migrated ? result.value : null
  } catch {
    return null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function migrateStringField(
  container: Record<string, unknown>,
  key: string,
  convert: LegacySecretConverter,
): boolean {
  const current = container[key]
  if (typeof current !== 'string' || !current) return false
  const next = convert(current)
  if (next === null || next === current) return false
  container[key] = next
  return true
}

function migrateRecordCollection(
  parent: Record<string, unknown>,
  collectionKey: string,
  fieldKeys: readonly string[],
  convert: LegacySecretConverter,
): number {
  const collection = parent[collectionKey]
  if (!Array.isArray(collection)) return 0
  let count = 0
  for (const item of collection) {
    if (!isRecord(item)) continue
    for (const key of fieldKeys) {
      if (migrateStringField(item, key, convert)) count += 1
    }
  }
  return count
}

function makeBotConfigTransform(fieldKeys: readonly string[]): ConfigTransform {
  return (data, convert) => {
    if (!isRecord(data)) return 0
    let count = 0
    // 旧单 Bot 格式（顶层字段）与多 Bot 格式（bots[]）都扫描，避免迁移顺序差异漏项
    for (const key of fieldKeys) {
      if (migrateStringField(data, key, convert)) count += 1
    }
    count += migrateRecordCollection(data, 'bots', fieldKeys, convert)
    return count
  }
}

const transformChannels: ConfigTransform = (data, convert) => {
  if (!isRecord(data)) return 0
  return migrateRecordCollection(data, 'channels', ['apiKey'], convert)
}

const transformSettings: ConfigTransform = (data, convert) => {
  if (!isRecord(data) || !isRecord(data.voiceDictation)) return 0
  let count = 0
  for (const key of ['accessToken', 'accessKey'] as const) {
    if (migrateStringField(data.voiceDictation, key, convert)) count += 1
  }
  return count
}

const transformWeChat: ConfigTransform = (data, convert) => {
  if (!isRecord(data) || !isRecord(data.credentials)) return 0
  return migrateStringField(data.credentials, 'botToken', convert) ? 1 : 0
}

const transformMcpOAuth: ConfigTransform = (data, convert) => {
  if (!isRecord(data) || !isRecord(data.credentials)) return 0
  let count = 0
  for (const key of Object.keys(data.credentials)) {
    if (migrateStringField(data.credentials, key, convert)) count += 1
  }
  return count
}

const transformExternalApi: ConfigTransform = (data, convert) => {
  if (!isRecord(data)) return 0
  return migrateRecordCollection(data, 'tokens', ['tokenCipher'], convert)
}

interface SecretFileSpec {
  readonly fileName: string
  readonly transform: ConfigTransform
}

const SECRET_FILE_SPECS: readonly SecretFileSpec[] = [
  { fileName: 'channels.json', transform: transformChannels },
  { fileName: 'settings.json', transform: transformSettings },
  { fileName: 'feishu.json', transform: makeBotConfigTransform(['appSecret']) },
  { fileName: 'dingtalk.json', transform: makeBotConfigTransform(['clientSecret']) },
  { fileName: 'slack.json', transform: makeBotConfigTransform(['botToken', 'appToken']) },
  { fileName: 'wechat.json', transform: transformWeChat },
  { fileName: 'mcp-oauth-credentials.json', transform: transformMcpOAuth },
  { fileName: 'external-api.json', transform: transformExternalApi },
]

/**
 * 扫描并迁移配置目录内的旧版密文。永不抛出异常：单文件失败写入 summary.errors。
 */
export function migrateLegacySecrets(options: SecretMigrationOptions): SecretMigrationSummary {
  const convert = options.convert ?? defaultConvert
  const log = options.log ?? ((message: string) => console.log(message))
  const warn = options.warn ?? ((message: string) => console.warn(message))

  const summary: SecretMigrationSummary = {
    scannedFiles: 0,
    migratedFiles: 0,
    migratedSecrets: 0,
    failedFiles: 0,
    errors: [],
  }

  for (const spec of SECRET_FILE_SPECS) {
    const filePath = join(options.configDir, spec.fileName)
    if (!existsSync(filePath)) continue
    summary.scannedFiles += 1

    let data: unknown
    try {
      data = JSON.parse(readFileSync(filePath, 'utf8'))
    } catch (error) {
      summary.failedFiles += 1
      const message = `[密钥迁移] 解析 ${spec.fileName} 失败，已跳过: ${error instanceof Error ? error.message : String(error)}`
      summary.errors.push(message)
      warn(message)
      continue
    }

    let migratedCount = 0
    try {
      migratedCount = spec.transform(data, convert)
    } catch (error) {
      summary.failedFiles += 1
      const message = `[密钥迁移] 处理 ${spec.fileName} 失败，已跳过: ${error instanceof Error ? error.message : String(error)}`
      summary.errors.push(message)
      warn(message)
      continue
    }

    if (migratedCount === 0) continue

    try {
      writeJsonFileAtomic(filePath, data as object)
    } catch (error) {
      summary.failedFiles += 1
      const message = `[密钥迁移] 写回 ${spec.fileName} 失败: ${error instanceof Error ? error.message : String(error)}`
      summary.errors.push(message)
      warn(message)
      continue
    }

    summary.migratedFiles += 1
    summary.migratedSecrets += migratedCount
    log(`[密钥迁移] ${spec.fileName} 已迁移 ${migratedCount} 项旧版密文到 proma-enc:v2`)
  }

  return summary
}
