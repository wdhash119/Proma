import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  createPiModelConfigWarningReporter,
  extractModelConfigWarning,
  type PiModelConfigDiagnosticsSource,
} from './pi-model-config-diagnostics'

interface RealModelRuntimeModule {
  ModelRuntime: {
    create: (options: { modelsPath: string; allowModelNetwork: false }) => Promise<PiModelConfigDiagnosticsSource>
  }
}

/** 绕开 Bun 对 pi-coding-agent 顶层桶文件的跨文件 mock，但执行真实实现。 */
async function createRealModelRuntime(modelsPath: string): Promise<PiModelConfigDiagnosticsSource> {
  const require = createRequire(import.meta.url)
  const packageJsonPath = require.resolve('@earendil-works/pi-coding-agent/package.json')
  const moduleUrl = pathToFileURL(join(dirname(packageJsonPath), 'dist', 'core', 'model-runtime.js')).href
  const { ModelRuntime } = await import(moduleUrl) as RealModelRuntimeModule
  return ModelRuntime.create({ modelsPath, allowModelNetwork: false })
}

const temporaryRoots: string[] = []

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('Pi 模型配置诊断', () => {
  test('Given 正常 runtime When 没有配置错误 Then 不报告', () => {
    const warnings: string[] = []
    const report = createPiModelConfigWarningReporter((message) => warnings.push(message))
    report({ getError: () => undefined })
    expect(warnings).toEqual([])
  })

  test('Given 同一非法配置 When 跨 query 重复读取 Then 只报告一次', () => {
    const warnings: string[] = []
    const report = createPiModelConfigWarningReporter((message) => warnings.push(message))
    const source = {
      getError: () => 'Failed to parse models.json: bad json\n\nFile: C:\\tmp\\models.json',
    }
    report(source)
    report(source)
    expect(warnings).toEqual(['Failed to parse models.json: bad json\n\nFile: C:\\tmp\\models.json'])
  })

  test('Given 配置、组合与可用性错误混合 When 提取 Then 保留配置/组合错误并排除可用性错误', () => {
    const error = [
      'Availability refresh: provider offline',
      'Provider "custom": invalid models.json override',
      'Invalid models.json schema:\n  - providers: must be object\n\nFile: C:\\tmp\\models.json',
    ].join('\n\n')
    expect(extractModelConfigWarning(error)).toBe(
      'Provider "custom": invalid models.json override\n\nInvalid models.json schema:\n  - providers: must be object\n\nFile: C:\\tmp\\models.json',
    )
  })

  test('Given Proma 会话级 provider id When 同一组合错误跨会话出现 Then 去重键忽略 sessionId', () => {
    const warnings: string[] = []
    const report = createPiModelConfigWarningReporter((message) => warnings.push(message))
    report({ getError: () => 'Provider "proma-deepseek-session-a": invalid override' })
    report({ getError: () => 'Provider "proma-deepseek-session-b": invalid override' })
    expect(warnings).toEqual(['Provider "proma-deepseek-session-a": invalid override'])
  })

  test('Given 临时非法 models.json When 真实 ModelRuntime 读取 Then 得到可见 warning', async () => {
    const root = mkdtempSync(join(tmpdir(), 'proma-model-diagnostics-'))
    temporaryRoots.push(root)
    const modelsPath = join(root, 'models.json')
    writeFileSync(modelsPath, '{ "providers": { ', 'utf8')

    const runtime = await createRealModelRuntime(modelsPath)
    const warning = extractModelConfigWarning(runtime.getError())
    expect(warning).toContain('Failed to parse models.json')
    expect(warning).toContain(modelsPath)
  })

  test('Given 诊断读取自身失败 When 报告 Then 不影响会话', () => {
    const warnings: string[] = []
    const report = createPiModelConfigWarningReporter((message) => warnings.push(message))
    expect(() => report({
      getError: () => { throw new Error('runtime unavailable') },
    })).not.toThrow()
    expect(warnings).toEqual([])
  })
})
