import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Channel } from '@proma/shared'
import { ChannelRow } from './ChannelSettings'

const channel: Channel = {
  id: 'c1',
  name: '测试渠道',
  provider: 'openai',
  baseUrl: '',
  apiKey: '',
  models: [{ id: 'gpt-5', name: 'GPT-5', enabled: true }],
  enabled: true,
  createdAt: 1,
  updatedAt: 1,
}

describe('ChannelRow 可访问性语义', () => {
  test('Given 渠道行 When 渲染 Then 不使用包裹按钮与 Switch 的 role=button', () => {
    const html = renderToStaticMarkup(
      <ChannelRow channel={channel} onEdit={() => {}} onDelete={() => {}} onToggle={() => {}} />,
    )

    // 主编辑操作使用原生 button；右侧操作组为独立 role=group，二者不嵌套。
    expect(html).not.toContain('role="button"')
    expect(html).toContain('aria-label="编辑渠道 测试渠道"')
    expect(html).toContain('role="group"')
    expect(html).toContain('aria-label="测试渠道 操作"')
    expect(html).toContain('aria-label="删除渠道 测试渠道"')
    expect(html).toContain('aria-label="启用渠道 测试渠道"')

    const editStart = html.indexOf('aria-label="编辑渠道 测试渠道"')
    const editClose = html.indexOf('</button>', editStart)
    const groupIdx = html.indexOf('role="group"')
    expect(editStart).toBeGreaterThan(-1)
    expect(editClose).toBeGreaterThan(editStart)
    expect(groupIdx).toBeGreaterThan(editClose)
    // 主编辑按钮内部不含任何 interactive 元素（button / role=switch）。
    const editButtonHtml = html.slice(html.lastIndexOf('<button', editStart), editClose)
    expect(editButtonHtml.match(/<button/g)?.length ?? 0).toBe(1)
    expect(editButtonHtml).not.toContain('role="switch"')
  })
})

describe('模型配置页面清理项', () => {
  test('Given 渠道配置列表 When 检查 Then 不再渲染下载商业版推广横幅', () => {
    const source = readFileSync(join(import.meta.dir, 'ChannelSettings.tsx'), 'utf-8')
    expect(source).not.toContain('下载商业版')
    expect(source).not.toContain('PromaProviderCard')
    expect(source).not.toContain('Proma 商业版')
  })

  test('Given 渠道表单 When 手动修改 Base URL Then 不再弹出第三方中转站风险确认弹窗或阻断保存', () => {
    const source = readFileSync(join(import.meta.dir, 'ChannelForm.tsx'), 'utf-8')
    expect(source).not.toContain('确认使用第三方中转站')
    expect(source).not.toContain('requiresBaseUrlRiskAcknowledgement')
    expect(source).not.toContain('showBaseUrlRiskDialog')
    expect(source).not.toContain('requestBaseUrlRiskAcknowledgement')
    expect(source).not.toContain('isThirdPartyBaseUrl')
  })

  test('Given API Key 弹窗 When 创建全局或自动放行 Key Then 存在二次确认提示', () => {
    const source = readFileSync(join(import.meta.dir, '../agent/SessionApiDialog.tsx'), 'utf-8')
    expect(source).toContain('创建全局编排 API Key？')
    expect(source).toContain('授予自动放行工具权限？')
    expect(source).toContain('handleConfirmCreateToken')
  })

  test('Given API Key 弹窗 When 查看已签发 Key Then 不再限制只显示一次并支持再次显示与复制', () => {
    const source = readFileSync(join(import.meta.dir, '../agent/SessionApiDialog.tsx'), 'utf-8')
    expect(source).not.toContain('明文仅展示一次')
    expect(source).toContain('revealedKeyIds')
    expect(source).toContain('旧版 Key 不可回显')
  })

  test('Given 远程连接设置 When 查看平台列表 Then 包含 API 面板入口', () => {
    const hubSource = readFileSync(join(import.meta.dir, 'BotHubSettings.tsx'), 'utf-8')
    expect(hubSource).toContain("id: 'api'")
    expect(hubSource).toContain('ApiConnectionSettings')

    const panelSource = readFileSync(join(import.meta.dir, 'ApiConnectionSettings.tsx'), 'utf-8')
    expect(panelSource).toContain('listAllSessionApiTokens')
    expect(panelSource).toContain('describeApiConnectionMethods')
  })
})
