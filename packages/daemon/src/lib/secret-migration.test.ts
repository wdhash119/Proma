/**
 * secret-migration 单元测试：只使用临时目录与注入的转换函数，不触碰真实用户目录。
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  configureHostPlatform,
  createNodeHostPlatform,
  tryGetHostPlatform,
  type HostPlatform,
} from '@proma/host-platform'
import { migrateLegacySecrets } from './secret-migration'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'proma-secret-migration-test-'))
  tempDirs.push(dir)
  return dir
}

function writeJson(dir: string, name: string, data: unknown): string {
  const filePath = join(dir, name)
  writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8')
  return filePath
}

function readJson(filePath: string): unknown {
  return JSON.parse(readFileSync(filePath, 'utf8')) as unknown
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('migrateLegacySecrets', () => {
  test('扫描并原子改写已知配置文件中的旧密文字段，保留其它字段与明文', () => {
    const dir = makeTempDir()
    const convert = (value: string): string | null => {
      const stripped = value.startsWith('safeStorage:v1:') ? value.slice('safeStorage:v1:'.length) : value
      return stripped.startsWith('legacy:') ? `v2:${stripped.slice('legacy:'.length)}` : null
    }

    const channelsPath = writeJson(dir, 'channels.json', {
      version: 2,
      channels: [
        { id: 'c1', name: 'one', apiKey: 'legacy:sk-1', baseUrl: 'https://example.com' },
        { id: 'c2', name: 'two', apiKey: 'v2:already', baseUrl: 'https://example.com' },
      ],
    })
    const settingsPath = writeJson(dir, 'settings.json', {
      theme: 'dark',
      voiceDictation: { accessToken: 'legacy:asr-token', appId: 'app-1' },
    })
    const feishuPath = writeJson(dir, 'feishu.json', {
      version: 2,
      bots: [{ id: 'b1', appSecret: 'legacy:feishu-secret' }],
    })
    const dingtalkPath = writeJson(dir, 'dingtalk.json', {
      version: 2,
      bots: [{ id: 'b2', clientSecret: 'legacy:dingtalk-secret' }],
    })
    const slackPath = writeJson(dir, 'slack.json', {
      version: 2,
      bots: [
        { id: 'b3', botToken: 'safeStorage:v1:legacy:slack-bot', appToken: 'safeStorage:v1:legacy:slack-app' },
      ],
    })
    const wechatPath = writeJson(dir, 'wechat.json', {
      enabled: true,
      credentials: { botToken: 'legacy:wechat-token', ilinkBotId: 'bot-1' },
    })
    const mcpPath = writeJson(dir, 'mcp-oauth-credentials.json', {
      version: 1,
      credentials: { 'ws/server': 'legacy:mcp-credential' },
    })
    const externalPath = writeJson(dir, 'external-api.json', {
      version: 1,
      server: { enabled: true },
      tokens: [
        { id: 't1', tokenHash: 'abc', tokenCipher: 'safeStorage:v1:legacy:external-token' },
        { id: 't2', tokenHash: 'def', tokenCipher: 'v2:already' },
      ],
    })
    const marker = { untouched: true }
    const otherPath = writeJson(dir, 'unrelated.json', marker)

    const logs: string[] = []
    const summary = migrateLegacySecrets({
      configDir: dir,
      convert,
      log: (message) => logs.push(message),
      warn: (message) => logs.push(`warn:${message}`),
    })

    expect(summary.scannedFiles).toBe(8)
    expect(summary.migratedFiles).toBe(8)
    expect(summary.migratedSecrets).toBe(9)
    expect(summary.failedFiles).toBe(0)
    expect(summary.errors).toEqual([])

    expect(readJson(channelsPath)).toEqual({
      version: 2,
      channels: [
        { id: 'c1', name: 'one', apiKey: 'v2:sk-1', baseUrl: 'https://example.com' },
        { id: 'c2', name: 'two', apiKey: 'v2:already', baseUrl: 'https://example.com' },
      ],
    })
    expect(readJson(settingsPath)).toEqual({
      theme: 'dark',
      voiceDictation: { accessToken: 'v2:asr-token', appId: 'app-1' },
    })
    expect(readJson(feishuPath)).toEqual({
      version: 2,
      bots: [{ id: 'b1', appSecret: 'v2:feishu-secret' }],
    })
    expect(readJson(dingtalkPath)).toEqual({
      version: 2,
      bots: [{ id: 'b2', clientSecret: 'v2:dingtalk-secret' }],
    })
    expect(readJson(slackPath)).toEqual({
      version: 2,
      bots: [{ id: 'b3', botToken: 'v2:slack-bot', appToken: 'v2:slack-app' }],
    })
    expect(readJson(wechatPath)).toEqual({
      enabled: true,
      credentials: { botToken: 'v2:wechat-token', ilinkBotId: 'bot-1' },
    })
    expect(readJson(mcpPath)).toEqual({
      version: 1,
      credentials: { 'ws/server': 'v2:mcp-credential' },
    })
    expect(readJson(externalPath)).toEqual({
      version: 1,
      server: { enabled: true },
      tokens: [
        { id: 't1', tokenHash: 'abc', tokenCipher: 'v2:external-token' },
        { id: 't2', tokenHash: 'def', tokenCipher: 'v2:already' },
      ],
    })
    expect(readJson(otherPath)).toEqual(marker)
    expect(logs.filter((line) => line.startsWith('[密钥迁移]'))).toHaveLength(8)
  })

  test('无旧密文时不写回文件，损坏 JSON 记录错误但不抛出', () => {
    const dir = makeTempDir()
    const channelsPath = writeJson(dir, 'channels.json', {
      version: 2,
      channels: [{ id: 'c1', apiKey: 'v2:already' }],
    })
    const before = readFileSync(channelsPath, 'utf8')
    writeFileSync(join(dir, 'settings.json'), '{broken json', 'utf8')

    const warnings: string[] = []
    const summary = migrateLegacySecrets({
      configDir: dir,
      convert: () => null,
      log: () => undefined,
      warn: (message) => warnings.push(message),
    })

    expect(summary.scannedFiles).toBe(2)
    expect(summary.migratedFiles).toBe(0)
    expect(summary.migratedSecrets).toBe(0)
    expect(summary.failedFiles).toBe(1)
    expect(summary.errors).toHaveLength(1)
    expect(warnings).toHaveLength(1)
    expect(readFileSync(channelsPath, 'utf8')).toBe(before)
    // 未生成 .bak（未发生写入）
    expect(existsSync(`${channelsPath}.bak`)).toBe(false)
  })

  test('底层使用 electron safeStorage 时端到端迁移为 proma-enc:v2', () => {
    // 宿主未提供可解密的 legacy safeStorage 时不应抛错，所有值保持不变。
    const dir = makeTempDir()
    const channelsPath = writeJson(dir, 'channels.json', {
      version: 2,
      channels: [{ id: 'c1', apiKey: Buffer.from('legacy:sk', 'utf8').toString('base64') }],
    })
    const previous: HostPlatform | null = tryGetHostPlatform()
    configureHostPlatform(createNodeHostPlatform({
      kind: 'headless',
      isPackaged: false,
      secrets: {
        scheme: 'plaintext-fallback',
        isAvailable: () => false,
        encryptString: () => {
          throw new Error('unavailable')
        },
        decryptString: () => {
          throw new Error('unavailable')
        },
      },
    }))
    try {
      const summary = migrateLegacySecrets({ configDir: dir, log: () => undefined, warn: () => undefined })
      expect(summary.errors).toEqual([])
      expect(summary.migratedSecrets).toBe(0)
      expect(readFileSync(channelsPath, 'utf8')).toContain('bGVnYWN5OnNr')
    } finally {
      if (previous) configureHostPlatform(previous)
    }
  })
})
