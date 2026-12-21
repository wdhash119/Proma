import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Provider } from 'jotai'
import { TooltipProvider } from '@/components/ui/tooltip'
import { readAppFile } from '../../../test-support/read-app-file'
import { normalizeSettingsTab } from '../../atoms/settings-tab'
import { LiveCompactSettings } from './LiveCompactSettings'
import { SettingsSegmentedControl } from './primitives/SettingsSegmentedControl'

const SETTINGS_PAGE = readAppFile('src/renderer/components/settings/LiveCompactSettings.tsx')

/** 按起止标记切出源码片段，避免整页断言互相串味。 */
function readBetween(startMarker: string, endMarker: string): string {
  const start = SETTINGS_PAGE.indexOf(startMarker)
  const end = SETTINGS_PAGE.indexOf(endMarker, start + startMarker.length)
  expect(start).toBeGreaterThan(-1)
  expect(end).toBeGreaterThan(start)
  return SETTINGS_PAGE.slice(start, end)
}

/** SSR 不跑 effect：页面按组件初始状态渲染，即主闸缺省关闭。 */
function renderPage(): string {
  return renderToStaticMarkup(
    React.createElement(
      Provider,
      null,
      React.createElement(TooltipProvider, null, React.createElement(LiveCompactSettings)),
    ),
  )
}

describe('Live Compact 设置页注册与默认呈现', () => {
  test('Given 设置页清单 When 归一化 Then 含 live-compact 且 SettingsPanel 有独立 Tab 分支', () => {
    const atoms = readAppFile('src/renderer/atoms/settings-tab.ts')
    const panel = readAppFile('src/renderer/components/settings/SettingsPanel.tsx')

    expect(atoms).toContain("'live-compact'")
    // 运行时校验不得把它当作未知值回退到默认标签页。
    expect(normalizeSettingsTab('live-compact')).toBe('live-compact')
    expect(panel).toContain('id: "live-compact"')
    expect(panel).toContain('case "live-compact":')
    expect(panel).toContain('<LiveCompactSettings />')
  })

  test('Given 主闸缺省关闭 When 渲染设置页 Then 只呈现标题、总开关与只读算法来源', () => {
    const html = renderPage()

    expect(html).toContain('Live Compact')
    expect(html).toContain('总开关')
    expect(html).toContain('算法来源')
    expect(html).toContain('在 GitHub 查看')
    // 主闸关闭：保护格、显示压缩事件格、阈值设置与压缩模式整节都不渲染。
    for (const hidden of ['结束轮保护', '显示压缩事件', '阈值设置', '压缩模式']) {
      expect(html).not.toContain(hidden)
    }
    // 唯一渲染的开关是未勾选的主闸。
    expect(html.match(/role="switch"/g)).toHaveLength(1)
    expect(html).not.toContain('aria-checked="true"')
  })
})

describe('Live Compact 开关与主闸语义', () => {
  test('Given 主闸 When 检查 Then 经 settings 通道落盘且问号声明硬停所有会话', () => {
    expect(SETTINGS_PAGE).toContain('const DEFAULT_SETTINGS: LiveCompactSettingsValue = { enabled: false }')
    expect(SETTINGS_PAGE).toContain('window.electronAPI.updateSettings({ liveCompact: { enabled } })')
    // 关闭即停所有会话（含曾单独开启的）、开启后可在会话工具栏单独关、缺省关闭。
    for (const phrase of ['关闭会立即停止所有会话的上下文改写', '可在会话工具栏单独关闭', '缺省关闭']) {
      expect(SETTINGS_PAGE).toContain(phrase)
    }
  })

  test('Given 保护/显示压缩事件/轮中小切 When 检查 Then 缺省开仅显式 false 才关且各只发单字段补丁', () => {
    for (const field of ['protectCurrentTurn', 'showEvents', 'midTurn']) {
      expect(SETTINGS_PAGE).toContain(`const ${field} = settings.${field} !== false`)
      expect(SETTINGS_PAGE).toContain(`liveCompact: { ${field} },`)
      // 以主进程归一化后的返回值为准。
      expect(SETTINGS_PAGE).toMatch(new RegExp(`result\\.liveCompact\\?\\.${field} \\?\\?`))
    }
    // 显示压缩事件落盘后同步渲染 atom，会话流立即按新开关显示/隐藏。
    expect(SETTINGS_PAGE).toContain('setShowEventsAtom(saved !== false)')
    expect(SETTINGS_PAGE).toContain('setShowEventsAtom(next.showEvents !== false)')
  })

  test('Given 各开关问号 When 检查 Then 说明保护范围、显示范围与轮中小切环境变量硬关闭', () => {
    // 结束轮保护：刚结束的一轮与投影尾部不被切；关闭回到上游行为（曾静默截断）。
    for (const phrase of ['刚结束的这一轮（末条消息与工具结果）与投影尾部永不被切', '静默截断']) {
      expect(SETTINGS_PAGE).toContain(phrase)
    }
    // 显示压缩事件：同时管切割通知与原文召回（含历史），只影响显示不影响压缩本身。
    for (const phrase of ['原文召回', '含历史记录', '不影响压缩行为本身']) {
      expect(SETTINGS_PAGE).toContain(phrase)
    }
    expect(SETTINGS_PAGE).toContain('SPINE_MID_TURN=0')
  })
})

describe('Live Compact 设置页分节与条件渲染', () => {
  test('Given 设置页 When 检查分节 Then 总开关 → 阈值设置 → 压缩模式 → 算法来源', () => {
    const markers = ['label="总开关"', 'title="阈值设置"', 'title="压缩模式"', 'title="算法来源"']
    const indexes = markers.map((marker) => SETTINGS_PAGE.indexOf(marker))

    expect(indexes.every((index) => index > -1)).toBe(true)
    expect(indexes).toEqual([...indexes].sort((a, b) => a - b))
  })

  test('Given 主闸 When 检查 Then 两格开关与阈值/压缩模式整节随主闸条件渲染，主闸自身始终可见', () => {
    for (const guard of [
      /\{settings\.enabled && \(\s*<ToggleInline\s+label="结束轮保护"/,
      /\{settings\.enabled && \(\s*<ToggleInline\s+label="显示压缩事件"/,
      /\{settings\.enabled && \(\s*<SettingsSection title="阈值设置">/,
      /\{settings\.enabled && \(\s*<SettingsSection title="压缩模式">/,
    ]) {
      expect(SETTINGS_PAGE).toMatch(guard)
    }
    expect(SETTINGS_PAGE.indexOf('label="总开关"')).toBeLessThan(SETTINGS_PAGE.indexOf('{settings.enabled && ('))
  })

  test('Given 已取消在线更新 When 检查算法来源 Then 只保留只读仓库入口', () => {
    expect(SETTINGS_PAGE).toContain('https://github.com/MerkyorLynn/pi-live-compact')
    expect(SETTINGS_PAGE).toContain('openExternal(LIVE_COMPACT_SOURCE_URL)')
    for (const removed of [
      '检查上游',
      '同步上游',
      '回退内置版本',
      '刷新状态',
      'getLiveCompactState',
      'checkLiveCompactUpstream',
      'syncLiveCompactUpstream',
      'resetLiveCompactToBundled',
    ]) {
      expect(SETTINGS_PAGE).not.toContain(removed)
    }
  })
})

describe('Live Compact 阈值设置', () => {
  test('Given 阈值设置 When 检查 Then 比例/绝对值分段仅自定义渲染，切来源只发 lineMode 且非生效侧只读', () => {
    expect(SETTINGS_PAGE).toMatch(/\{isCustom && \(\s*<SettingsSegmentedControl\s+value=\{customMode\}/)
    expect(SETTINGS_PAGE).toContain('window.electronAPI.updateSettings({ liveCompact: { lineMode: nextMode } })')
    expect(SETTINGS_PAGE).toContain("next === 'origin' ? 'origin' : customMode")
    for (const attr of [
      'readOnly={!ratioActive}',
      'readOnly={ratioActive}',
      'disabled={loading || !ratioActive}',
      'disabled={loading || ratioActive}',
    ]) {
      expect(SETTINGS_PAGE).toContain(attr)
    }
    // 非生效列显示按「参考上下文长度」实时换算的预览。
    expect(SETTINGS_PAGE).toContain('calculateConversionPreview')
    expect(SETTINGS_PAGE).toContain('parsePreviewWindow(previewWindowDraft)')
    expect(SETTINGS_PAGE).toContain('不是保存值')
  })

  test('Given 原算法生效 When 检查主体 Then 单列只读，不渲染输入框与保存行', () => {
    const originBody = readBetween('/* 主体（原算法）', '</SettingsCard>')

    expect(originBody).toContain('describeOriginRow(line.origin)')
    expect(originBody).toContain('formatTokenCount(line.origin.value)')
    expect(originBody).not.toContain('<Input')
    expect(originBody).not.toContain('onChange')
    expect(originBody).not.toContain('保存后下一条消息生效')
  })

  test('Given 四条线草稿 When 保存/恢复默认 Then 非法禁用、Enter 等效、补丁不含 enabled', () => {
    expect(SETTINGS_PAGE).toContain('disabled={loading || lineSaving || !validation.ok}')
    expect(SETTINGS_PAGE).toContain("event.key === 'Enter'")
    expect(SETTINGS_PAGE).toContain('void saveLines()')
    expect(SETTINGS_PAGE).toContain('ratiosToDraft(RENDERER_DEFAULT_LINE_RATIOS)')
    expect(SETTINGS_PAGE).toContain('absoluteToDraft(RENDERER_DEFAULT_LINE_ABSOLUTE)')
    expect(SETTINGS_PAGE).toContain("lineMode: 'ratio' as const, ratios: validation.ratios")
    expect(SETTINGS_PAGE).toContain("lineMode: 'absolute' as const, absolute: validation.absolute")
    expect(SETTINGS_PAGE).toContain('liveCompact: payload,')
    expect(SETTINGS_PAGE).not.toContain('liveCompact: { enabled: settings.enabled, ...payload }')
    // 单字段/四条线补丁体都不带主闸，避免用页面旧值覆盖另一窗口刚改的开关。
    for (const [start, end] of [
      ['const updateMidTurn', 'const updateProtectCurrentTurn'],
      ['const updateProtectCurrentTurn', 'const updateShowEvents'],
      ['const updateShowEvents', 'const updateLineSource'],
      ['const saveLines', '/** 恢复默认值'],
    ] as const) {
      expect(readBetween(start, end)).not.toContain('settings.enabled')
    }
  })

  test('Given 四条线补丁 When 主进程合并 Then 省略字段保留磁盘现值且补丁类型允许部分字段', () => {
    const service = readAppFile('src/main/lib/settings-service.ts')
    const types = readAppFile('src/types/settings.ts')

    expect(service).toContain('normalizeLiveCompactSettings({ ...current, ...patch })')
    expect(service).toContain('liveCompact: mergeLiveCompactSettings(current.liveCompact, updates.liveCompact)')
    expect(types).toContain('export type LiveCompactSettingsPatch = Partial<LiveCompactSettings>')
  })

  test('Given 四条线说明 When 检查 Then 生效时机是保存后下一条消息，80% 官方线由停手线接管', () => {
    expect(SETTINGS_PAGE).toContain('保存后下一条消息生效')
    expect(SETTINGS_PAGE).not.toContain('需要新建会话')
    expect(SETTINGS_PAGE).toContain('关闭 Live Compact 时官方压缩在 80% 窗口')
    expect(SETTINGS_PAGE).toContain('开启后改为按停手线接手')
    expect(SETTINGS_PAGE).not.toContain('高于紧急线与官方 80% 线')
  })
})

describe('Live Compact 压缩模式与轮中小切', () => {
  test('Given 压缩模式分节 When 检查 Then 两档策略经单字段 strategy 补丁落盘', () => {
    const section = readBetween('title="压缩模式"', 'title="算法来源"')

    expect(section).toContain('大结果瘦身（推荐）')
    expect(section).toContain('Spine 段落卡片')
    expect(SETTINGS_PAGE).toContain('liveCompact: { strategy },')
  })

  test('Given 轮中小切 When 检查 Then 位于压缩模式分节内且是带 aria-label 的开关', () => {
    const section = readBetween('title="压缩模式"', 'title="算法来源"')

    expect(section).toContain('label="轮中小切"')
    expect(section).toContain('aria-label="轮中小切"')
  })
})

describe('设置页原语', () => {
  test('Given SettingsHelpTip When 检查 Then 基于既有 tooltip 且问号是带 aria-label 的 button', () => {
    const tip = readAppFile('src/renderer/components/settings/primitives/SettingsHelpTip.tsx')
    const primitives = readAppFile('src/renderer/components/settings/primitives/index.ts')

    expect(tip).toContain("from '@/components/ui/tooltip'")
    expect(tip).toContain('aria-label={label}')
    expect(primitives).toContain("export * from './SettingsHelpTip'")
  })

  test('Given 分段控件 When 省略或传入 label Then 只在有 label 时渲染标签行', () => {
    const options = [
      { value: 'ratio', label: '比例' },
      { value: 'absolute', label: '绝对值' },
    ]
    const renderSegmented = (label?: string): string => renderToStaticMarkup(
      React.createElement(SettingsSegmentedControl, {
        label,
        value: 'ratio',
        onValueChange: () => {},
        options,
      }),
    )

    const withoutLabel = renderSegmented()
    const withLabel = renderSegmented('取值方式')

    expect(withoutLabel).toContain('比例')
    expect(withoutLabel).not.toContain('取值方式')
    expect(withLabel).toContain('取值方式')
  })
})
