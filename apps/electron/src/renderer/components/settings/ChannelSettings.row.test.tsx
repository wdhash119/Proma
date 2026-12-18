import { describe, expect, test } from 'bun:test'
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
