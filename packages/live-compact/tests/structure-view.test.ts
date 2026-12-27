import { describe, expect, test } from 'bun:test'
import {
  isCompactJsonText,
  prettyJsonLayout,
  readableView,
  recoverView,
  shouldUseStructureView,
} from '../src/structure-view.ts'

describe('structure-view', () => {
  test('Given 紧凑 JSON 对象 When 渲染为 readableView Then 带 @@json-layout 且可无损还原', () => {
    const raw = JSON.stringify({
      id: 'evt_1',
      nested: { items: [1, 2, 3], flag: true, label: '中文测试' },
      trailing: 'ok',
    })
    const view = readableView(raw)
    expect(view.startsWith('@@json-layout ')).toBe(true)
    expect(view.split('\n').length).toBeGreaterThan(3)
    expect(recoverView(view)).toBe(raw)
  })

  test('Given 带特殊空白的 JSON When prettyJsonLayout 后还原 Then 逐字符一致', () => {
    const raw = '  { "a":1,\t"b": [2,3] }  '
    const formatted = prettyJsonLayout(raw)
    expect(formatted.startsWith('@@json-layout ')).toBe(true)
    expect(recoverView(formatted)).toBe(raw)
  })

  test('Given 超长单行文本 When readableView Then 输出 @@continued 且可无损还原', () => {
    const raw = 'prefix-' + 'a1b2c3d4e5'.repeat(450)
    const view = readableView(raw)
    expect(view.startsWith('@@continued ')).toBe(true)
    expect(view.split('\n').every((line) => Buffer.byteLength(line, 'utf8') < 3000)).toBe(true)
    expect(recoverView(view)).toBe(raw)
  })

  test('Given 含 CJK 超长单行 When readableView Then 同样拆分且无损还原', () => {
    const raw = '日志输出：' + '中文数据项测试'.repeat(600)
    const view = readableView(raw)
    expect(view.startsWith('@@continued ')).toBe(true)
    expect(recoverView(view)).toBe(raw)
  })

  test('Given 字面量包含 @@continued 标记 When readableView Then 转义封装且可无损还原', () => {
    const raw = '@@continued 2\nplain line'
    const view = readableView(raw)
    expect(view.startsWith('@@continued 1\n')).toBe(true)
    expect(recoverView(view)).toBe(raw)
  })

  test('Given 普通短文本与紧凑长 JSON When 检测 shouldUseStructureView Then 区分准确', () => {
    expect(isCompactJsonText('hello world')).toBe(false)
    expect(shouldUseStructureView('short\nplain\ntext')).toBe(false)
    const compact = JSON.stringify({ data: 'x'.repeat(300) })
    expect(isCompactJsonText(compact)).toBe(true)
    expect(shouldUseStructureView(compact)).toBe(true)
    expect(shouldUseStructureView('z'.repeat(3200))).toBe(true)
  })
})
