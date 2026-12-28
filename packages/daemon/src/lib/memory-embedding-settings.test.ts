import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getMemoryEmbeddingSettings,
  getSettings,
  normalizeMemoryEmbeddingSettings,
  updateMemoryEmbeddingSettings,
} from './settings-service'

describe('全局 Embedding 设置（所有项目共用 + 旧工作区配置迁移）', () => {
  const originalConfigDir = process.env.PROMA_CONFIG_DIR
  let tempRoot = ''

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'proma-embedding-settings-'))
    process.env.PROMA_CONFIG_DIR = tempRoot
  })

  afterEach(() => {
    if (originalConfigDir === undefined) delete process.env.PROMA_CONFIG_DIR
    else process.env.PROMA_CONFIG_DIR = originalConfigDir
    rmSync(tempRoot, { recursive: true, force: true })
  })

  test('旧版工作区 memoryLocalEmbedding 首次读取时自动迁移到全局 settings.json', () => {
    const legacyDir = join(tempRoot, 'agent-workspaces', 'src')
    mkdirSync(legacyDir, { recursive: true })
    writeFileSync(
      join(legacyDir, 'config.json'),
      JSON.stringify({
        transcriptSearchEnabled: true,
        memoryLocalEmbedding: {
          enabled: true,
          baseUrl: 'http://192.168.70.10:8123/v1/',
          model: 'Qwen3-Embedding-8B',
        },
      }),
      'utf-8',
    )

    const settings = getSettings()
    expect(settings.memoryEmbedding).toEqual({
      enabled: true,
      ollamaFallbackEnabled: false,
      baseUrl: 'http://192.168.70.10:8123/v1',
      model: 'Qwen3-Embedding-8B',
    })
    expect(getMemoryEmbeddingSettings()).toEqual({
      enabled: true,
      ollamaFallbackEnabled: false,
      baseUrl: 'http://192.168.70.10:8123/v1',
      model: 'Qwen3-Embedding-8B',
    })

    const settingsPath = join(tempRoot, 'settings.json')
    expect(existsSync(settingsPath)).toBe(true)
    const persisted = JSON.parse(readFileSync(settingsPath, 'utf-8')) as { memoryEmbedding?: unknown }
    expect(persisted.memoryEmbedding).toEqual(getMemoryEmbeddingSettings())
  })

  test('归一化拒绝公网地址并丢弃脏值，仅显式 true 开启', () => {
    expect(normalizeMemoryEmbeddingSettings(undefined)).toEqual({ enabled: false, ollamaFallbackEnabled: false })
    expect(normalizeMemoryEmbeddingSettings({
      enabled: 'true',
      ollamaFallbackEnabled: 'true',
      baseUrl: 'https://api.openai.com/v1',
      model: '  ',
    })).toEqual({ enabled: false, ollamaFallbackEnabled: false })
    expect(normalizeMemoryEmbeddingSettings({
      enabled: true,
      ollamaFallbackEnabled: true,
      baseUrl: 'http://127.0.0.1:8000/v1/',
      model: ' bge-m3 ',
    })).toEqual({ enabled: true, ollamaFallbackEnabled: true, baseUrl: 'http://127.0.0.1:8000/v1', model: 'bge-m3' })
  })

  test('全局更新支持部分更新与清空，非法公网地址直接报错', () => {
    const enabled = updateMemoryEmbeddingSettings({
      enabled: true,
      baseUrl: 'http://192.168.1.50:8000/v1',
      model: 'Qwen3-Embedding-8B',
    })
    expect(enabled).toEqual({
      enabled: true,
      ollamaFallbackEnabled: false,
      baseUrl: 'http://192.168.1.50:8000/v1',
      model: 'Qwen3-Embedding-8B',
    })

    // 只改模型时保留 enabled 与 baseUrl
    const modelOnly = updateMemoryEmbeddingSettings({ model: 'Qwen3-Embedding-0.6B' })
    expect(modelOnly).toEqual({
      enabled: true,
      ollamaFallbackEnabled: false,
      baseUrl: 'http://192.168.1.50:8000/v1',
      model: 'Qwen3-Embedding-0.6B',
    })

    // 显式开启 Ollama 回退，同样保留其他字段
    const fallbackOn = updateMemoryEmbeddingSettings({ ollamaFallbackEnabled: true })
    expect(fallbackOn.ollamaFallbackEnabled).toBe(true)
    expect(fallbackOn.model).toBe('Qwen3-Embedding-0.6B')

    // 空字符串清空地址与模型，回落到默认值
    const cleared = updateMemoryEmbeddingSettings({ baseUrl: '', model: '', ollamaFallbackEnabled: false })
    expect(cleared).toEqual({ enabled: true, ollamaFallbackEnabled: false })

    // 公网地址必须报错而不是静默写入
    expect(() => updateMemoryEmbeddingSettings({ baseUrl: 'https://api.openai.com/v1' })).toThrow('本机回环或同局域网私有地址')
    expect(getMemoryEmbeddingSettings()).toEqual({ enabled: true, ollamaFallbackEnabled: false })
  })
})
