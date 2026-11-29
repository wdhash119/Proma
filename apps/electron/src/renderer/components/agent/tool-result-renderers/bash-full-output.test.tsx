import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { SDKContentBlock, SDKMessage } from '@proma/shared'
import { ContentBlock } from '../ContentBlock'
import { getCollapsiblePreviewContent } from './collapsible-result'
import {
  readBashFullOutputError,
  shouldShowBashFullOutputError,
  shouldShowShellFullOutputError,
} from './bash-full-output'

const FULL_OUTPUT_REASON = 'EACCES: permission denied, open \'C:\\Temp\\pi-bash-output.log\''
const FULL_OUTPUT_FOOTER = `[Showing lines 1-2000 of 5000 (50KB limit). Could not save the full output: ${FULL_OUTPUT_REASON}]`
const TRUNCATED_RESULT_WITH_FOOTER = `line 1\nline 2\nline 3\n${FULL_OUTPUT_FOOTER}`
const LONG_RESULT_WITH_FOOTER = `${Array.from({ length: 20 }, (_, index) => `line ${index + 1}: ${'x'.repeat(240)}`).join('\n')}\n${FULL_OUTPUT_FOOTER}`
const WARNING = '输出已被截断，完整输出未能保存'

function renderShellTool(
  toolName = 'Bash',
  result = LONG_RESULT_WITH_FOOTER,
  toolUseResult: unknown = { fullOutputError: FULL_OUTPUT_REASON },
): string {
  const block: SDKContentBlock = {
    type: 'tool_use',
    id: 'call-1',
    name: toolName,
    input: { command: 'bun run large-output' },
  }
  const resultMessage: SDKMessage = {
    type: 'user',
    parent_tool_use_id: null,
    message: {
      content: [{ type: 'tool_result', tool_use_id: 'call-1', content: result, is_error: false }],
    },
    tool_use_result: toolUseResult,
  }
  return renderToStaticMarkup(<ContentBlock block={block} allMessages={[resultMessage]} />)
}

describe('readBashFullOutputError', () => {
  test('given 截断且落盘失败 when 读取 details then 返回去除首尾空白的真实原因', () => {
    expect(readBashFullOutputError({ fullOutputError: `  ${FULL_OUTPUT_REASON}\n` })).toBe(FULL_OUTPUT_REASON)
  })

  test('given 截断但落盘成功 when 读取 details then 正常 fullOutputPath 不被当成错误', () => {
    expect(readBashFullOutputError({ fullOutputPath: 'C:\\Temp\\pi-bash-output.log' })).toBeUndefined()
  })

  test.each([undefined, null, 'plain string'])(
    'given details 形状为 %j when 读取 then 不产生警示原因',
    (details) => {
      expect(readBashFullOutputError(details)).toBeUndefined()
    },
  )

  test('given details 为数组 when 读取 then 不产生警示原因', () => {
    expect(readBashFullOutputError([{ fullOutputError: FULL_OUTPUT_REASON }])).toBeUndefined()
  })

  test.each([42, { message: FULL_OUTPUT_REASON }, true])(
    'given fullOutputError 为非字符串 %j when 读取 then 忽略',
    (fullOutputError) => {
      expect(readBashFullOutputError({ fullOutputError })).toBeUndefined()
    },
  )

  test('given fullOutputError 为空或纯空白 when 读取 then 忽略', () => {
    expect(readBashFullOutputError({ fullOutputError: '' })).toBeUndefined()
    expect(readBashFullOutputError({ fullOutputError: ' \n\t ' })).toBeUndefined()
  })
})

describe('shouldShowBashFullOutputError', () => {
  test('given 短文正文已带同一落盘原因 when 判断 then 不重复提示', () => {
    expect(shouldShowBashFullOutputError(TRUNCATED_RESULT_WITH_FOOTER, FULL_OUTPUT_REASON)).toBe(false)
  })

  test('given 原因只在默认 15 行预览之外 when 判断 then 仍显示警示', () => {
    expect(getCollapsiblePreviewContent(LONG_RESULT_WITH_FOOTER)).not.toContain(FULL_OUTPUT_REASON)
    expect(LONG_RESULT_WITH_FOOTER).toContain(FULL_OUTPUT_REASON)
    expect(shouldShowBashFullOutputError(LONG_RESULT_WITH_FOOTER, FULL_OUTPUT_REASON)).toBe(true)
  })

  test('given 正文因存储截断丢失尾部 footer when 判断 then 额外提示原因', () => {
    const persistedPreview = TRUNCATED_RESULT_WITH_FOOTER.replace(FULL_OUTPUT_FOOTER, '[tool_result 内容过长已截断]')
    expect(shouldShowBashFullOutputError(persistedPreview, FULL_OUTPUT_REASON)).toBe(true)
  })

  test('given 正文与原因的换行缩进不同 when 判断 then 仍视为已包含而不重复', () => {
    expect(shouldShowBashFullOutputError(
      `output\n${FULL_OUTPUT_REASON.replace('permission denied, open', 'permission denied,\n open')}`,
      FULL_OUTPUT_REASON,
    )).toBe(false)
  })

  test.each([undefined, '', '  \n  '])('given 有原因但正文为 %j when 判断 then 仍然提示', (result) => {
    expect(shouldShowBashFullOutputError(result, FULL_OUTPUT_REASON)).toBe(true)
  })

  test('given 外层工具结果收起或展开 When 判断是否显示外层警示 then 收起必显示、展开按预览去重', () => {
    expect(shouldShowShellFullOutputError(TRUNCATED_RESULT_WITH_FOOTER, FULL_OUTPUT_REASON, false)).toBe(true)
    expect(shouldShowShellFullOutputError(TRUNCATED_RESULT_WITH_FOOTER, FULL_OUTPUT_REASON, true)).toBe(false)
    expect(shouldShowShellFullOutputError(LONG_RESULT_WITH_FOOTER, FULL_OUTPUT_REASON, true)).toBe(true)
    expect(shouldShowShellFullOutputError('', FULL_OUTPUT_REASON, false)).toBe(true)
    expect(shouldShowShellFullOutputError('', undefined, false)).toBe(false)
  })

  test('given 内层全文展开 when 正文包含原因 then 隐藏外层警示；正文缺原因则保留', () => {
    expect(shouldShowShellFullOutputError(LONG_RESULT_WITH_FOOTER, FULL_OUTPUT_REASON, true, true)).toBe(false)
    const persistedWithoutReason = LONG_RESULT_WITH_FOOTER.replace(FULL_OUTPUT_FOOTER, '[tool_result 内容过长已截断]')
    expect(shouldShowShellFullOutputError(persistedWithoutReason, FULL_OUTPUT_REASON, true, true)).toBe(true)
  })

  test('given 没有落盘失败原因 when 判断 then 从不提示', () => {
    expect(shouldShowBashFullOutputError(undefined, undefined)).toBe(false)
    expect(shouldShowBashFullOutputError(LONG_RESULT_WITH_FOOTER, undefined)).toBe(false)
  })
})

describe('Shell 工具行的落盘失败警示', () => {
  test('given 长输出且原因在折叠预览外 when 默认折叠渲染 then 外层警示仍立即可见', () => {
    const html = renderShellTool()
    expect(html).toContain(WARNING)
    expect(html).toContain('EACCES: permission denied')
    expect(html.match(new RegExp(WARNING, 'g'))).toHaveLength(1)
  })

  test('given PowerShell 同源错误 when 渲染 then 使用相同警示', () => {
    expect(renderShellTool('PowerShell')).toContain(WARNING)
  })

  test('given 空工具结果 when 渲染 then 警示不被结果区空值门控隐藏', () => {
    const html = renderShellTool('Bash', '')
    expect(html).toContain(WARNING)
    expect(html).toContain('EACCES: permission denied')
  })

  test('given 短正文已含原因且外层默认收起 when 渲染 then 仍显示外层警示', () => {
    expect(renderShellTool('Bash', TRUNCATED_RESULT_WITH_FOOTER)).toContain(WARNING)
  })

  test('given 正常落盘 when 渲染 then 不出现额外警示', () => {
    expect(renderShellTool('Bash', 'normal output', { fullOutputPath: 'C:\\Temp\\all.log' })).not.toContain(WARNING)
  })

  test('given 非 Shell 工具携带同名字段 when 渲染 then 不显示 Shell 警示', () => {
    expect(renderShellTool('Read')).not.toContain(WARNING)
  })

  test('given 一条旧消息包含多个 tool_result when 归属不明 then 不猜测展示', () => {
    const block: SDKContentBlock = { type: 'tool_use', id: 'call-1', name: 'Bash', input: {} }
    const resultMessage: SDKMessage = {
      type: 'user',
      parent_tool_use_id: null,
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'call-1', content: LONG_RESULT_WITH_FOOTER },
          { type: 'tool_result', tool_use_id: 'call-2', content: 'other' },
        ],
      },
      tool_use_result: { fullOutputError: FULL_OUTPUT_REASON },
    }
    const html = renderToStaticMarkup(<ContentBlock block={block} allMessages={[resultMessage]} />)
    expect(html).not.toContain(WARNING)
  })
})
