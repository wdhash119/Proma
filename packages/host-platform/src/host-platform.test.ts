import { beforeEach, describe, expect, test, afterEach } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  PROMA_ENC_V2_PREFIX,
  configureHostPlatform,
  createFileMasterKeyProvider,
  createInMemoryEventSink,
  createNodeHostPlatform,
  createSecretCodec,
  decryptPromaEncV2,
  encryptPromaEncV2,
  getHostPlatform,
  isPromaEncV2,
  registerHostPlatformFallback,
  resetHostPlatformForTests,
  tryGetHostPlatform,
} from './index'
import type { SecretStore } from './types'

// 全量 `bun test` 时 preload（apps/electron/src/main/lib/test-support/env-mocks.ts）已通过
// configureHostPlatform 安装了进程级 HostPlatform；本文件会 reset 全局注册表，
// 必须保存并在每个用例后恢复，否则后续 Electron 测试会丢失平台 mock。
const savedHostPlatform = tryGetHostPlatform()

function restoreHostPlatformAfterTest(): void {
  resetHostPlatformForTests()
  if (savedHostPlatform) configureHostPlatform(savedHostPlatform)
}

describe('@proma/host-platform registry', () => {
  beforeEach(() => {
    resetHostPlatformForTests()
  })

  afterEach(() => {
    restoreHostPlatformAfterTest()
  })

  test('未配置时 tryGetHostPlatform 返回 null，getHostPlatform 抛出清晰错误', () => {
    expect(tryGetHostPlatform()).toBeNull()
    expect(() => getHostPlatform()).toThrow('HostPlatform 尚未初始化')
  })

  test('configureHostPlatform 后返回对应实例', () => {
    const platform = createNodeHostPlatform({ kind: 'test', appVersion: '1.2.3' })
    configureHostPlatform(platform)
    expect(getHostPlatform().runtime.kind).toBe('test')
    expect(getHostPlatform().runtime.appVersion).toBe('1.2.3')
  })

  test('registerHostPlatformFallback 仅在未显式配置时懒触发', () => {
    let called = 0
    registerHostPlatformFallback(() => {
      called += 1
      return createNodeHostPlatform({ kind: 'test' })
    })
    expect(called).toBe(0)
    expect(getHostPlatform().runtime.kind).toBe('test')
    expect(called).toBe(1)
    // 再次获取复用缓存实例
    getHostPlatform()
    expect(called).toBe(1)
  })
})

describe('@proma/host-platform event sink', () => {
  test('broadcast 推送给所有订阅者，取消订阅后不再接收，单个异常不影响其他订阅者', () => {
    const sink = createInMemoryEventSink()
    const received: Array<{ ch: string; payload: unknown }> = []

    const unsub1 = sink.subscribe((ch, payload) => {
      received.push({ ch, payload })
    })
    sink.subscribe(() => {
      throw new Error('订阅者模拟异常')
    })
    sink.subscribe((ch, payload) => {
      received.push({ ch: `${ch}:second`, payload })
    })

    sink.broadcast('test:event', { ok: true })
    expect(received).toEqual([
      { ch: 'test:event', payload: { ok: true } },
      { ch: 'test:event:second', payload: { ok: true } },
    ])

    unsub1()
    received.length = 0
    sink.broadcast('test:event', { ok: false })
    expect(received).toEqual([{ ch: 'test:event:second', payload: { ok: false } }])
  })
})

describe('@proma/host-platform proma-enc:v2 SecretCodec', () => {
  test('AES-256-GCM 往返加解密正确且带 proma-enc:v2: 前缀', () => {
    const key = randomBytes(32)
    const plain = 'sk-proma-test-密钥-123456'
    const cipher = encryptPromaEncV2(plain, key)
    expect(isPromaEncV2(cipher)).toBe(true)
    expect(cipher.startsWith(PROMA_ENC_V2_PREFIX)).toBe(true)
    expect(decryptPromaEncV2(cipher, key)).toBe(plain)
  })

  test('篡改密文或 AuthTag 时解密必须失败', () => {
    const key = randomBytes(32)
    const cipher = encryptPromaEncV2('sensitive-value', key)
    const raw = Buffer.from(cipher.slice(PROMA_ENC_V2_PREFIX.length), 'base64')
    raw[raw.length - 1] = (raw[raw.length - 1] ?? 0) ^ 0xff
    const tampered = `${PROMA_ENC_V2_PREFIX}${raw.toString('base64')}`
    expect(() => decryptPromaEncV2(tampered, key)).toThrow()
  })

  test('createFileMasterKeyProvider 生成并持久化 32B 密钥', () => {
    const dir = mkdtempSync(join(tmpdir(), 'proma-key-test-'))
    try {
      const keyFile = join(dir, 'master.key')
      const provider = createFileMasterKeyProvider(keyFile)
      expect(provider.getKey()).toBeNull()
      const created = provider.getOrCreateKey()
      expect(created).not.toBeNull()
      expect(created!.length).toBe(32)
      const reread = provider.getKey()
      expect(reread?.equals(created!)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('双模 SecretCodec 支持读旧写新自动迁移标记，并在无头模式给出清晰错误指引', () => {
    const key = randomBytes(32)
    const keyProvider = {
      getKey: () => key,
      getOrCreateKey: () => key,
    }
    const legacyStore: SecretStore = {
      scheme: 'electron-safe-storage',
      isAvailable: () => true,
      encryptString: (plain) => Buffer.from(`legacy:${plain}`, 'utf8'),
      decryptString: (buf) => buf.toString('utf8').replace(/^legacy:/, ''),
    }

    // 1. 启用 preferV2Write 后，新写入走 proma-enc:v2:
    const v2Codec = createSecretCodec({
      legacyStore,
      masterKeyProvider: keyProvider,
      preferV2Write: true,
    })
    const v2Cipher = v2Codec.encode('new-api-key')
    expect(v2Codec.isV2(v2Cipher)).toBe(true)
    expect(v2Codec.decodeWithMeta(v2Cipher)).toEqual({
      plain: 'new-api-key',
      needsMigrationToV2: false,
    })

    // 2. 读取旧 safeStorage 格式时透明解密，并标记 needsMigrationToV2: true
    const legacyCipher = Buffer.from('legacy:old-api-key', 'utf8').toString('base64')
    expect(v2Codec.decodeWithMeta(legacyCipher)).toEqual({
      plain: 'old-api-key',
      needsMigrationToV2: true,
    })

    // 3. 无头模式下遇到旧 safeStorage 密文抛出迁移指引
    const headlessStore: SecretStore = {
      scheme: 'plaintext-fallback',
      isAvailable: () => false,
      encryptString: () => {
        throw new Error('unavailable')
      },
      decryptString: () => {
        throw new Error('unavailable')
      },
    }
    const headlessCodec = createSecretCodec({
      legacyStore: headlessStore,
      masterKeyProvider: keyProvider,
      preferV2Write: true,
    })
    expect(headlessCodec.decode(v2Cipher)).toBe('new-api-key')
    expect(() => headlessCodec.decode(legacyCipher)).toThrow('请启动一次桌面版 Proma 自动迁移')
  })

  test('主密钥尚未生成时 decodeWithMeta 仍应报告 needsMigrationToV2: true，允许惰性创建迁移', () => {
    let generatedKey: Buffer | null = null
    const lazyProvider = {
      isAvailable: () => true,
      getKey: () => generatedKey,
      getOrCreateKey: () => {
        if (!generatedKey) generatedKey = randomBytes(32)
        return generatedKey
      },
    }
    const legacyStore: SecretStore = {
      scheme: 'electron-safe-storage',
      isAvailable: () => true,
      encryptString: (plain) => Buffer.from(`legacy:${plain}`, 'utf8'),
      decryptString: (buf) => buf.toString('utf8').replace(/^legacy:/, ''),
    }
    const codec = createSecretCodec({
      legacyStore,
      masterKeyProvider: lazyProvider,
      preferV2Write: true,
    })

    // 主密钥尚未落盘（getKey() === null），解码旧密文必须标记需要迁移，且不能提前创建主密钥
    const legacyCipher = Buffer.from('legacy:first-upgrade-secret', 'utf8').toString('base64')
    expect(lazyProvider.getKey()).toBeNull()
    expect(codec.decodeWithMeta(legacyCipher)).toEqual({
      plain: 'first-upgrade-secret',
      needsMigrationToV2: true,
    })
    expect(lazyProvider.getKey()).toBeNull()

    // 随后回写 encode() 触发惰性生成主密钥并升级为 proma-enc:v2
    const migrated = codec.encode('first-upgrade-secret')
    expect(codec.isV2(migrated)).toBe(true)
    expect(lazyProvider.getKey()).not.toBeNull()
    expect(codec.decodeWithMeta(migrated)).toEqual({
      plain: 'first-upgrade-secret',
      needsMigrationToV2: false,
    })
  })
})
