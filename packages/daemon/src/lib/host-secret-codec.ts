/**
 * 统一的后端密钥编解码入口（零 Electron 依赖）。
 *
 * 将散落在 bot-config-store / channel-manager / mcp-oauth-service /
 * slack-config / voice-dictation-settings-service / wechat-config 的
 * safeStorage 调用逐步收口于此。
 *
 * 兼容策略（M3）：
 * - 新写入默认策略由宿主运行时决定：真实 Electron（`runtime.kind === 'electron'`）默认写
 *   `proma-enc:v2:` 信封（AES-256-GCM），使独立 Headless Daemon 也能解密桌面端写入的密文；
 *   `headless`、`test` 或 HostPlatform 尚未初始化时默认关闭，避免测试进程写入真实密钥文件；
 * - 环境变量 `PROMA_SECRET_WRITE_V2=1` / `=0` 始终显式覆盖上述默认值；
 * - 主密钥由 `createPlatformMasterKeyProvider` 解析：既有 `<configDir>/.secrets/master.key`
 *   （0600 文件）优先，其次 macOS Keychain / Linux secret-tool / Windows DPAPI，失败回退 0600 文件；
 * - 读取时自动识别 `proma-enc:v2:` 前缀与旧版 Electron safeStorage 密文，
 *   并在 Electron 下支持读旧写新自动迁移；无头模式下遇到未迁移 v1 密文给出可读迁移指引。
 */

import {
  createPlatformMasterKeyProvider,
  createSecretCodec,
  createUnavailableSecretStore,
  encryptPromaEncV2,
  isPromaEncV2,
  tryGetHostPlatform,
  type HostPlatform,
  type MasterKeyProvider,
  type SecretDecodeResult,
} from '@proma/host-platform'
import { getConfigDir } from './config-paths'

let cachedMasterKeyProvider: MasterKeyProvider | null = null

function getDefaultMasterKeyProvider(): MasterKeyProvider {
  if (!cachedMasterKeyProvider) {
    cachedMasterKeyProvider = createPlatformMasterKeyProvider({ configDir: getConfigDir() })
  }
  return cachedMasterKeyProvider
}

/** 仅供测试：重置进程级缓存的主密钥提供者（例如切换临时配置目录后重新解析）。 */
export function resetMasterKeyProviderCacheForTests(): void {
  cachedMasterKeyProvider = null
}

/**
 * 解析是否以 `proma-enc:v2:` 作为写入格式。
 *
 * 优先级：`PROMA_SECRET_WRITE_V2`（仅 `1` / `0` 视为显式设定）> 宿主运行时默认值。
 * 仅真实 Electron 默认开启；`test` / 未初始化 / `headless` 均由各自启动入口自行决定
 * （Headless Daemon 在 daemon-bootstrap 中固定 preferV2Write=true）。
 */
function resolvePreferV2Write(platform: HostPlatform | null): boolean {
  const envValue = process.env.PROMA_SECRET_WRITE_V2
  if (envValue === '1') return true
  if (envValue === '0') return false
  return platform?.runtime.kind === 'electron'
}

function getActiveCodec() {
  const platform = tryGetHostPlatform()
  return createSecretCodec({
    legacyStore: platform?.secrets ?? createUnavailableSecretStore(),
    masterKeyProvider: getDefaultMasterKeyProvider(),
    preferV2Write: resolvePreferV2Write(platform),
  })
}

export function isSecretEncryptionAvailable(): boolean {
  const platform = tryGetHostPlatform()
  if (platform?.secrets.isAvailable()) return true
  if (resolvePreferV2Write(platform)) {
    const provider = getDefaultMasterKeyProvider()
    return provider.isAvailable ? provider.isAvailable() : provider.getKey() !== null
  }
  return false
}

export function encodeSecretString(plain: string): string {
  return getActiveCodec().encode(plain)
}

export function decodeSecretString(encoded: string): string {
  return getActiveCodec().decode(encoded)
}

export function decodeSecretStringWithMeta(encoded: string): SecretDecodeResult {
  return getActiveCodec().decodeWithMeta(encoded)
}

/**
 * 强制以 `proma-enc:v2:` 信封加密写入（不受 PROMA_SECRET_WRITE_V2 影响）。
 * 主密钥不可用时抛出清晰错误，避免静默降级写入旧格式。
 */
export function encodeSecretStringV2(plain: string): string {
  const key = getDefaultMasterKeyProvider().getOrCreateKey()
  if (!key) {
    throw new Error('proma-enc:v2 主密钥不可用，无法加密敏感数据')
  }
  return encryptPromaEncV2(plain, key)
}

/** 旧版 Electron safeStorage 密文前缀（Slack / 外部 API Token 等历史格式）。 */
const LEGACY_TAG_PATTERN = /^safeStorage:v\d+:/u
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u

export interface LegacySecretMigrationResult {
  /** 是否已从旧密文改写为 proma-enc:v2 */
  readonly migrated: boolean
  /** 迁移后的值；未迁移时原样返回 */
  readonly value: string
}

function isLikelyBase64Cipher(value: string): boolean {
  if (value.length < 8 || value.length % 4 !== 0) return false
  return BASE64_PATTERN.test(value)
}

/**
 * 尝试把旧版 Electron safeStorage 密文（裸 base64 或 `safeStorage:v1:` 等 tag 前缀）
 * 转换为 `proma-enc:v2:` 信封。
 *
 * 仅在当前宿主提供 Electron safeStorage（scheme 为 `electron-safe-storage`）、可用且
 * 实际解密成功时才转换；无头模式、非密文或解密失败一律原样返回，不抛错。
 */
export function migrateLegacySecretString(value: string): LegacySecretMigrationResult {
  const unchanged: LegacySecretMigrationResult = { migrated: false, value }
  if (!value || isPromaEncV2(value)) return unchanged

  const platform = tryGetHostPlatform()
  const legacyStore = platform?.secrets
  if (!legacyStore || legacyStore.scheme !== 'electron-safe-storage') return unchanged
  if (!legacyStore.isAvailable()) return unchanged

  const tagMatch = LEGACY_TAG_PATTERN.exec(value)
  const payload = tagMatch ? value.slice(tagMatch[0].length) : value
  if (!isLikelyBase64Cipher(payload)) return unchanged

  let plain: string
  try {
    plain = legacyStore.decryptString(Buffer.from(payload, 'base64'))
  } catch {
    return unchanged
  }
  if (!plain) return unchanged

  const key = getDefaultMasterKeyProvider().getOrCreateKey()
  if (!key) return unchanged
  return { migrated: true, value: encryptPromaEncV2(plain, key) }
}

export { isPromaEncV2 }
