import { describe, expect, test } from 'bun:test'
import { createFallbackTitle, resolveGeneratedTitle, sanitizeGeneratedTitle } from './title-generation'

describe('会话标题生成', () => {
  test('Given 模型返回带引号的标题 When 清理 Then 去掉首尾引号', () => {
    expect(sanitizeGeneratedTitle('“修复登录跳转”')).toBe('修复登录跳转')
    expect(sanitizeGeneratedTitle('「标题生成」')).toBe('标题生成')
  })

  test('Given 模型返回内容块数组 When 清理 Then 拼接文本块', () => {
    expect(sanitizeGeneratedTitle([
      { type: 'text', text: '排查' },
      { type: 'text', text: '标题逻辑' },
    ])).toBe('排查标题逻辑')
  })

  test('Given 首行带 Markdown 前缀和多余空白 When 兜底 Then 清理并压缩空白', () => {
    expect(createFallbackTitle('##   修复   标题\n后续说明')).toBe('修复 标题')
    expect(createFallbackTitle('- 第一条消息')).toBe('第一条消息')
  })

  test('Given 首行超过 20 个字符 When 兜底 Then 截断到 20 个字符', () => {
    expect(createFallbackTitle('这是一个明显超过二十个字符长度的用户首条消息内容'))
      .toBe('这是一个明显超过二十个字符长度的用户首条')
  })

  test('Given 模型返回空内容 When 生成标题 Then 回退到用户首行', () => {
    expect(resolveGeneratedTitle(null, '帮我排查会话标题')).toBe('帮我排查会话标题')
    expect(resolveGeneratedTitle('', '帮我排查会话标题')).toBe('帮我排查会话标题')
    expect(resolveGeneratedTitle([], '帮我排查会话标题')).toBe('帮我排查会话标题')
  })

  test('Given 模型返回有效标题 When 生成标题 Then 优先使用模型标题', () => {
    expect(resolveGeneratedTitle('“会话标题排查”', '帮我看看为什么标题都不更新'))
      .toBe('会话标题排查')
  })

  test('Given 用户消息为空 When 生成标题 Then 返回 null 保持默认标题', () => {
    expect(resolveGeneratedTitle(null, '   ')).toBeNull()
    expect(createFallbackTitle('')).toBeNull()
  })
})