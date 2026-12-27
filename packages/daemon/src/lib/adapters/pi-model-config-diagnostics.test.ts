import { describe, expect, test } from 'bun:test'
import {
  createPiModelConfigWarningReporter,
  extractModelConfigWarning,
} from './pi-model-config-diagnostics'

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

  test('Given models.json 解析失败 When 提取诊断 Then 保留失败原因与文件路径', () => {
    const error = 'Failed to parse models.json: Unexpected end of JSON input\n\nFile: C:\\tmp\\models.json'
    const warning = extractModelConfigWarning(error)
    expect(warning).toContain('Failed to parse models.json')
    expect(warning).toContain('models.json')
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
