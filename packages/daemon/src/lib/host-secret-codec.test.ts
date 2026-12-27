/**
 * host-secret-codec 写入格式默认策略测试。
 *
 * 约定（WP-D）：
 * - 真实 Electron（`runtime.kind === 'electron'`）默认以 `proma-enc:v2:` 写入；
 * - `test` / 未初始化时默认关闭，避免测试进程写入真实密钥文件；
 * - `PROMA_SECRET_WRITE_V2=1/0` 始终可显式覆盖。
 *
 * 所有用例把 homedir 指向临时目录并复位 config-paths 缓存，不触碰真实 `~/.proma`。
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import {
  configureHostPlatform,
  createNodeHostPlatform,
  resetHostPlatformForTests,
  tryGetHostPlatform,
  type HostKind,
  type SecretStore,
} from '@proma/host-platform'
import { getConfigDir, resetConfigDirCacheForTests } from './config-paths'
import {
  decodeSecretString,
  encodeSecretString,
  encodeSecretStringV2,
  isPromaEncV2,
  isSecretEncryptionAvailable,
  migrateLegacySecretString,
  resetMasterKeyProviderCacheForTests,
} from './host-secret-codec'

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalWriteFlag = process.env.PROMA_SECRET_WRITE_V2
const initialPlatform = tryGetHostPlatform()
const tempHome = mkdtempSync(join(os.tmpdir(), 'proma-secret-codec-test-'))

// 预置临时 master.key，避免主密钥 provider 触发真实系统命令（Keychain / DPAPI）
const tempSecretsDir = join(tempHome, '.proma-dev', '.secrets')
mkdirSync(tempSecretsDir, { recursive: true, mode: 0o700 })
writeFileSync(join(tempSecretsDir, 'master.key'), Buffer.alloc(32, 7).toString('base64'), {
  encoding: 'utf8',
  mode: 0o600,
})

function createLegacyStore(): SecretStore {
  return {
    scheme: 'electron-safe-storage',
    isAvailable: () => true,
    encryptString: (plain: string): Buffer => Buffer.from(`legacy:${plain}`, 'utf8'),
    decryptString: (cipher: Buffer): string => {
      const text = cipher.toString('utf8')
      if (!text.startsWith('legacy:')) {
        throw new Error('legacy 解密失败：密文缺少前缀')
      }
      return text.slice('legacy:'.length)
    },
  }
}

function useHost(kind: HostKind): void {
  configureHostPlatform(
    createNodeHostPlatform({
      kind,
      isPackaged: false,
      userDataDir: join(tempHome, '.proma-dev'),
      secrets: createLegacyStore(),
    }),
  )
}

beforeEach(() => {
  process.env.HOME = tempHome
  process.env.USERPROFILE = tempHome
  delete process.env.PROMA_SECRET_WRITE_V2
  resetConfigDirCacheForTests()
  resetMasterKeyProviderCacheForTests()
})

afterEach(() => {
  process.env.HOME = originalHome
  process.env.USERPROFILE = originalUserProfile
  if (originalWriteFlag === undefined) {
    delete process.env.PROMA_SECRET_WRITE_V2
  } else {
    process.env.PROMA_SECRET_WRITE_V2 = originalWriteFlag
  }
  resetConfigDirCacheForTests()
  if (initialPlatform) {
    configureHostPlatform(initialPlatform)
  } else {
    resetHostPlatformForTests()
  }
})

afterAll(() => {
  rmSync(tempHome, { recursive: true, force: true })
})

describe('host-secret-codec preferV2Write 默认策略', () => {
  test('test 宿主默认关闭 v2 写入（走 legacy safeStorage 形状）', () => {
    useHost('test')
    const encoded = encodeSecretString('plain-value')
    expect(isPromaEncV2(encoded)).toBe(false)
    expect(Buffer.from(encoded, 'base64').toString('utf8')).toBe('legacy:plain-value')
    expect(decodeSecretString(encoded)).toBe('plain-value')
    expect(isSecretEncryptionAvailable()).toBe(true)
  })

  test('electron 宿主默认以 proma-enc:v2 写入并可往返解密', () => {
    useHost('electron')
    // 确保主密钥只会落到临时目录，不触碰真实 ~/.proma
    expect(getConfigDir().startsWith(tempHome)).toBe(true)

    const encoded = encodeSecretString('electron-secret')
    expect(isPromaEncV2(encoded)).toBe(true)
    expect(decodeSecretString(encoded)).toBe('electron-secret')
    expect(isSecretEncryptionAvailable()).toBe(true)
  })

  test('PROMA_SECRET_WRITE_V2=0 显式关闭 electron 默认的 v2 写入', () => {
    useHost('electron')
    process.env.PROMA_SECRET_WRITE_V2 = '0'
    const encoded = encodeSecretString('legacy-value')
    expect(isPromaEncV2(encoded)).toBe(false)
    expect(Buffer.from(encoded, 'base64').toString('utf8')).toBe('legacy:legacy-value')
  })

  test('PROMA_SECRET_WRITE_V2=1 在 test 宿主下显式开启 v2 写入', () => {
    useHost('test')
    process.env.PROMA_SECRET_WRITE_V2 = '1'
    const encoded = encodeSecretString('forced-v2')
    expect(isPromaEncV2(encoded)).toBe(true)
    expect(decodeSecretString(encoded)).toBe('forced-v2')
  })

  test('HostPlatform 未初始化时默认关闭 v2 且报告不可用', () => {
    resetHostPlatformForTests()
    expect(isSecretEncryptionAvailable()).toBe(false)
    expect(() => encodeSecretString('no-platform')).toThrow('密钥存储当前不可用')
  })

  test('encodeSecretStringV2 不受默认策略影响，强制写入 proma-enc:v2', () => {
    useHost('test')
    const encoded = encodeSecretStringV2('forced-v2-secret')
    expect(isPromaEncV2(encoded)).toBe(true)
    expect(decodeSecretString(encoded)).toBe('forced-v2-secret')
  })

  test('migrateLegacySecretString 识别裸 base64 与 safeStorage:v1: tag 并转换为 v2；非密文不转换', () => {
    useHost('electron')
    const bareLegacy = Buffer.from('legacy:bare-value', 'utf8').toString('base64')
    const bareResult = migrateLegacySecretString(bareLegacy)
    expect(bareResult.migrated).toBe(true)
    expect(isPromaEncV2(bareResult.value)).toBe(true)
    expect(decodeSecretString(bareResult.value)).toBe('bare-value')

    const taggedLegacy = `safeStorage:v1:${Buffer.from('legacy:tagged-value', 'utf8').toString('base64')}`
    const taggedResult = migrateLegacySecretString(taggedLegacy)
    expect(taggedResult.migrated).toBe(true)
    expect(decodeSecretString(taggedResult.value)).toBe('tagged-value')

    // 已是 v2 / 非 base64 / 解密失败的字符串保持原样
    const v2 = encodeSecretStringV2('already-v2')
    expect(migrateLegacySecretString(v2)).toEqual({ migrated: false, value: v2 })
    expect(migrateLegacySecretString('plain-api-key-not-base64')).toEqual({
      migrated: false,
      value: 'plain-api-key-not-base64',
    })
    const badCipher = Buffer.from('not-a-legacy-cipher', 'utf8').toString('base64')
    expect(migrateLegacySecretString(badCipher)).toEqual({ migrated: false, value: badCipher })
  })

  test('migrateLegacySecretString 在非 Electron safeStorage 宿主下不转换', () => {
    useHost('test')
    const legacyOnlyHost: SecretStore = {
      scheme: 'proma-v2-keychain',
      isAvailable: () => true,
      encryptString: (plain) => Buffer.from(plain, 'utf8'),
      decryptString: (buf) => buf.toString('utf8'),
    }
    configureHostPlatform(createNodeHostPlatform({ kind: 'headless', isPackaged: false, secrets: legacyOnlyHost }))
    const legacy = Buffer.from('legacy:value', 'utf8').toString('base64')
    expect(migrateLegacySecretString(legacy)).toEqual({ migrated: false, value: legacy })
  })
})
