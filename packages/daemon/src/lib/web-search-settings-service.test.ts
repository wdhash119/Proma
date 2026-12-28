import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WEB_SEARCH_PROVIDER_IDS } from '@proma/shared'
import { getWebSearchSettingsPath, resetConfigDirCacheForTests } from './config-paths'
import { resetMasterKeyProviderCacheForTests } from './host-secret-codec'
import {
  getWebSearchRuntimeConfig,
  getWebSearchSettings,
  normalizeFallbackOrder,
  secretSuffix,
  updateWebSearchSettings,
} from './web-search-settings-service'

const originalConfigDir = process.env.PROMA_CONFIG_DIR
const originalWriteFlag = process.env.PROMA_SECRET_WRITE_V2
let tempDir = ''

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'proma-web-search-settings-'))
  // 预置 master.key，避免测试触发真实系统 Keychain / DPAPI。
  mkdirSync(join(tempDir, '.secrets'), { recursive: true, mode: 0o700 })
  writeFileSync(join(tempDir, '.secrets', 'master.key'), Buffer.alloc(32, 9).toString('base64'), {
    encoding: 'utf8',
    mode: 0o600,
  })
  process.env.PROMA_CONFIG_DIR = tempDir
  process.env.PROMA_SECRET_WRITE_V2 = '1'
  resetConfigDirCacheForTests()
  resetMasterKeyProviderCacheForTests()
})

afterEach(() => {
  if (originalConfigDir === undefined) delete process.env.PROMA_CONFIG_DIR
  else process.env.PROMA_CONFIG_DIR = originalConfigDir
  if (originalWriteFlag === undefined) delete process.env.PROMA_SECRET_WRITE_V2
  else process.env.PROMA_SECRET_WRITE_V2 = originalWriteFlag
  resetConfigDirCacheForTests()
  resetMasterKeyProviderCacheForTests()
  rmSync(tempDir, { recursive: true, force: true })
})

describe('联网搜索设置默认值', () => {
  test('Given 配置文件不存在 When 读取视图 Then 主引擎 auto、降级顺序包含全部 8 个引擎且无密钥', () => {
    const view = getWebSearchSettings()

    expect(view.primaryProvider).toBe('auto')
    expect(view.fallbackOrder).toEqual([...WEB_SEARCH_PROVIDER_IDS])
    for (const id of WEB_SEARCH_PROVIDER_IDS) {
      expect(view.providers[id].hasApiKey).toBe(false)
      expect(view.providers[id].proxyMode).toBe('inherit')
      expect(view.providers[id].enabled).toBe(true)
    }
  })

  test('Given 脏的降级顺序 When 归一化 Then 过滤未知值、去重并补全缺失引擎', () => {
    expect(normalizeFallbackOrder(['brave', 'unknown', 'brave', 42])).toEqual([
      'brave',
      ...WEB_SEARCH_PROVIDER_IDS.filter((id) => id !== 'brave'),
    ])
  })
})

describe('密钥加密存储与 IPC 视图', () => {
  test('Given 保存 Tavily API Key When 落盘 Then 文件为 proma-enc:v2 密文且视图只暴露后缀', () => {
    const secret = 'tvly-very-secret-key-9876'

    const view = updateWebSearchSettings({ providers: { tavily: { apiKey: secret } } })
    const rawText = readFileSync(getWebSearchSettingsPath(), 'utf8')

    expect(rawText).toContain('proma-enc:v2:')
    expect(rawText).not.toContain(secret)

    expect(view.providers.tavily.hasApiKey).toBe(true)
    expect(view.providers.tavily.apiKeySuffix).toBe('9876')
    // 返回给渲染进程的视图（IPC 载荷）里绝不能出现明文密钥。
    expect(JSON.stringify(view)).not.toContain(secret)

    // daemon 运行时配置能解密出真实密钥供请求使用。
    expect(getWebSearchRuntimeConfig().providers.tavily.credentials.apiKey).toBe(secret)
  })

  test('Given 已保存密钥 When 只更新代理模式 Then 密钥保持不变', () => {
    const secret = 'tvly-keep-my-key-abcd'
    updateWebSearchSettings({ providers: { tavily: { apiKey: secret } } })

    const view = updateWebSearchSettings({ providers: { tavily: { proxyMode: 'direct' } } })

    expect(view.providers.tavily.hasApiKey).toBe(true)
    expect(view.providers.tavily.apiKeySuffix).toBe('abcd')
    expect(view.providers.tavily.proxyMode).toBe('direct')
    expect(getWebSearchRuntimeConfig().providers.tavily.credentials.apiKey).toBe(secret)
  })

  test('Given 传入空字符串 When 更新密钥 Then 清除已保存的密钥', () => {
    updateWebSearchSettings({ providers: { bocha: { apiKey: 'bocha-secret-1234' } } })
    const view = updateWebSearchSettings({ providers: { bocha: { apiKey: '' } } })

    expect(view.providers.bocha.hasApiKey).toBe(false)
    expect(view.providers.bocha.apiKeySuffix).toBeUndefined()
    expect(getWebSearchRuntimeConfig().providers.bocha.credentials.apiKey).toBeUndefined()
  })

  test('Given 保存 SearXNG 配置 When 落盘 Then header 值加密且视图仅暴露脱敏状态', () => {
    const headerValue = 'Bearer searx-secret-token-5566'
    const view = updateWebSearchSettings({
      providers: {
        searxng: {
          baseUrl: 'http://127.0.0.1:8080',
          headerName: 'Authorization',
          headerValue,
          proxyMode: 'direct',
        },
      },
    })

    const rawText = readFileSync(getWebSearchSettingsPath(), 'utf8')
    expect(rawText).not.toContain(headerValue)
    expect(rawText).toContain('proma-enc:v2:')

    expect(view.providers.searxng.baseUrl).toBe('http://127.0.0.1:8080')
    expect(view.providers.searxng.headerName).toBe('Authorization')
    expect(view.providers.searxng.hasHeaderValue).toBe(true)
    expect(view.providers.searxng.headerValueSuffix).toBe('5566')
    expect(JSON.stringify(view)).not.toContain(headerValue)

    const credentials = getWebSearchRuntimeConfig().providers.searxng.credentials
    expect(credentials).toMatchObject({
      baseUrl: 'http://127.0.0.1:8080',
      headerName: 'Authorization',
      headerValue,
    })
  })

  test('Given 过短的密钥 When 计算后缀 Then 不暴露任何字符', () => {
    expect(secretSuffix('abc')).toBeUndefined()
    expect(secretSuffix(undefined)).toBeUndefined()
    expect(secretSuffix('abcdef')).toBe('cdef')
  })
})

describe('主引擎与降级顺序', () => {
  test('Given 设置主引擎与降级顺序 When 更新 Then 视图与运行时配置一致', () => {
    const view = updateWebSearchSettings({
      primaryProvider: 'brave',
      fallbackOrder: ['brave', 'tavily'],
    })

    expect(view.primaryProvider).toBe('brave')
    expect(view.fallbackOrder.slice(0, 2)).toEqual(['brave', 'tavily'])
    expect(view.fallbackOrder).toHaveLength(WEB_SEARCH_PROVIDER_IDS.length)

    const runtime = getWebSearchRuntimeConfig()
    expect(runtime.primaryProvider).toBe('brave')
    expect(runtime.fallbackOrder.slice(0, 2)).toEqual(['brave', 'tavily'])
  })

  test('Given 写入未知引擎 When 更新主引擎 Then 回落 auto', () => {
    const view = updateWebSearchSettings({
      primaryProvider: 'not-a-provider' as unknown as 'auto',
    })
    expect(view.primaryProvider).toBe('auto')
  })
})
