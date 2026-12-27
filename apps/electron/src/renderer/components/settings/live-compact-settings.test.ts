import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Provider } from 'jotai'
import { TooltipProvider } from '@/components/ui/tooltip'
import { readAppFile } from '../../../test-support/read-app-file'
import { normalizeSettingsTab } from '../../atoms/settings-tab'
import { LiveCompactSettings } from './LiveCompactSettings'

const SETTINGS_PAGE = readAppFile('src/renderer/components/settings/LiveCompactSettings.tsx')

function renderPage(): string {
  return renderToStaticMarkup(
    React.createElement(
      Provider,
      null,
      React.createElement(TooltipProvider, null, React.createElement(LiveCompactSettings)),
    ),
  )
}

describe('Live Compact 设置页（v0.23.0 精简四卡布局）', () => {
  test('Given 设置页清单 When 归一化 Then 含 live-compact 且 SettingsPanel 有独立 Tab 分支', () => {
    const atoms = readAppFile('src/renderer/atoms/settings-tab.ts')
    const panel = readAppFile('src/renderer/components/settings/SettingsPanel.tsx')

    expect(atoms).toContain("'live-compact'")
    expect(normalizeSettingsTab('live-compact')).toBe('live-compact')
    expect(panel).toContain('id: "live-compact"')
    expect(panel).toContain('case "live-compact":')
    expect(panel).toContain('<LiveCompactSettings />')
  })

  test('Given 主闸缺省关闭 When 渲染设置页 Then 仅呈现总开关卡片与架构来源说明卡片', () => {
    const html = renderPage()
    expect(html).toContain('Live Compact')
    expect(html).toContain('总开关')
    expect(html).toContain('显示压缩事件与召回工具行')
    expect(html).toContain('架构来源说明')
    expect(html).toContain('在 GitHub 查看')
    expect(html).not.toContain('压缩模式')
    expect(html).not.toContain('策略与安全护栏')
    expect(html).not.toContain('参考上下文长度')
    expect(html).not.toContain('阈值设置')
  })

  test('Given 设置页源码 When 检查 Then 已彻底移除四条线与 origin 表格并涵盖三模式与安全护栏', () => {
    expect(SETTINGS_PAGE).toContain('三层融合')
    expect(SETTINGS_PAGE).toContain('原生 Penro Loop')
    expect(SETTINGS_PAGE).toContain('仅本地裁剪')
    expect(SETTINGS_PAGE).toContain('Penro 预设')
    expect(SETTINGS_PAGE).toContain('追加式推理前缀保护')
    expect(SETTINGS_PAGE).toContain('折叠保守度')
    expect(SETTINGS_PAGE).toContain('活跃工作迟滞倍率')
    expect(SETTINGS_PAGE).not.toContain('live-compact-line-model')
    expect(SETTINGS_PAGE).not.toContain('SAVE_LINE')
    expect(SETTINGS_PAGE).not.toContain('lineMode')
    expect(SETTINGS_PAGE).not.toContain('THRESHOLD_LINES')
  })
})
