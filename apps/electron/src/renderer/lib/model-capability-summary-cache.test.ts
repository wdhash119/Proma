import { beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CHANNEL_IPC_CHANNELS } from '@proma/shared'
import type { ModelCapabilitySummary, ProviderType } from '@proma/shared'
import {
  clearModelCapabilitySummaryCache,
  getCachedModelCapabilitySummary,
  loadModelCapabilitySummaries,
} from './model-capability-summary-cache'

function makeSummary(): ModelCapabilitySummary {
  return {
    category: 'chat',
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    imageInput: false,
    reasoning: false,
    detected: true,
    detectionSource: 'catalog',
  }
}

function makeSummaries(ids: string[]): Record<string, ModelCapabilitySummary> {
  const summaries: Record<string, ModelCapabilitySummary> = {}
  for (const id of ids) summaries[id] = makeSummary()
  return summaries
}

describe('模型能力摘要共享缓存与批量加载', () => {
  beforeEach(() => {
    clearModelCapabilitySummaryCache()
  })

  test('Given 含重复与空白的模型列表 When 加载 Then 去重后只发一次批量请求并填充缓存', async () => {
    const calls: Array<{ provider: ProviderType; ids: string[] }> = []
    const fetcher = async (provider: ProviderType, ids: string[]) => {
      calls.push({ provider, ids })
      return makeSummaries(ids)
    }

    const result = await loadModelCapabilitySummaries('openai', ['gpt-5', ' GPT-5 ', 'gpt-4o', 'gpt-4o', ''], fetcher)
    expect(calls).toEqual([{ provider: 'openai', ids: ['gpt-5', 'gpt-4o'] }])
    expect(Object.keys(result).sort()).toEqual(['gpt-4o', 'gpt-5'])
    expect(getCachedModelCapabilitySummary('openai', 'gpt-5')).toEqual(makeSummary())

    // 第二次加载全部命中缓存，不再触发 fetcher。
    const cached = await loadModelCapabilitySummaries('openai', ['gpt-5', 'gpt-4o'], async () => {
      throw new Error('不应再次请求')
    })
    expect(Object.keys(cached).sort()).toEqual(['gpt-4o', 'gpt-5'])
  })

  test('Given 并发加载相同模型 When 前一批未完成 Then 共享同一批请求', async () => {
    let fetchCount = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const fetcher = async (_provider: ProviderType, ids: string[]) => {
      fetchCount += 1
      await gate
      return makeSummaries(ids)
    }

    const first = loadModelCapabilitySummaries('anthropic', ['claude-x'], fetcher)
    const second = loadModelCapabilitySummaries('anthropic', ['claude-x'], fetcher)
    release()
    const [a, b] = await Promise.all([first, second])
    expect(fetchCount).toBe(1)
    expect(a['claude-x']).toEqual(makeSummary())
    expect(b['claude-x']).toEqual(makeSummary())
  })

  test('Given 批量请求失败 When 后续重试 Then 失败结果不缓存且可重新获取', async () => {
    const failed = await loadModelCapabilitySummaries('openai', ['gpt-5'], async () => {
      throw new Error('IPC 断开')
    })
    expect(failed).toEqual({})
    expect(getCachedModelCapabilitySummary('openai', 'gpt-5')).toBeUndefined()

    const retried = await loadModelCapabilitySummaries('openai', ['gpt-5'], async (_provider, ids) => makeSummaries(ids))
    expect(retried['gpt-5']).toEqual(makeSummary())
  })

  test('Given 部分模型解析失败 When 加载 Then 仅缺失败项，下次只补拉失败项', async () => {
    const calls: string[][] = []
    const first = await loadModelCapabilitySummaries('openai', ['ok-model', 'bad-model'], async (_provider, ids) => {
      calls.push([...ids])
      return { 'ok-model': makeSummary() }
    })
    expect(Object.keys(first)).toEqual(['ok-model'])
    expect(getCachedModelCapabilitySummary('openai', 'bad-model')).toBeUndefined()

    const second = await loadModelCapabilitySummaries('openai', ['ok-model', 'bad-model'], async (_provider, ids) => {
      calls.push([...ids])
      return { 'bad-model': makeSummary() }
    })
    expect(calls).toEqual([['ok-model', 'bad-model'], ['bad-model']])
    expect(Object.keys(second).sort()).toEqual(['bad-model', 'ok-model'])
  })
})

describe('模型能力批量接口四层接线契约', () => {
  const appRoot = join(import.meta.dir, '../../..')
  const read = (relativePath: string): string => readFileSync(join(appRoot, relativePath), 'utf8')

  test('Given shared 通道常量 When 检查 Then 声明 channel:resolve-model-capabilities-batch', () => {
    expect(CHANNEL_IPC_CHANNELS.RESOLVE_MODEL_CAPABILITIES_BATCH)
      .toBe('channel:resolve-model-capabilities-batch')
  })

  test('Given 主进程 IPC When 检查 Then 注册批量 handler 并复用批量解析函数', () => {
    const source = read('src/main/ipc.ts')
    expect(source).toContain('CHANNEL_IPC_CHANNELS.RESOLVE_MODEL_CAPABILITIES_BATCH')
    expect(source).toContain('resolveModelCapabilitySummariesBatch')
  })

  test('Given preload 桥接 When 检查 Then 暴露 resolveModelCapabilitiesBatch 并调用批量通道', () => {
    const source = read('src/preload/index.ts')
    expect(source).toContain('resolveModelCapabilitiesBatch:')
    expect(source).toContain('ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.RESOLVE_MODEL_CAPABILITIES_BATCH')
  })

  test('Given 设置界面 When 检查 Then 走共享缓存/批量加载而非逐模型直接 IPC', () => {
    const form = read('src/renderer/components/settings/ChannelForm.tsx')
    const dialog = read('src/renderer/components/settings/ModelCapabilitiesDialog.tsx')
    expect(form).toContain('useModelCapabilitySummaries')
    expect(form).not.toContain('window.electronAPI.resolveModelCapabilities(')
    expect(dialog).toContain('loadModelCapabilitySummaries')
    expect(dialog).not.toContain('window.electronAPI.resolveModelCapabilities(')
  })
})
