import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ToolRunningInvocationPanel } from './running-invocation'

function renderPanel(
  toolName: string,
  input: Record<string, unknown>,
  partialOutput?: string,
): string {
  return renderToStaticMarkup(
    <ToolRunningInvocationPanel
      toolName={toolName}
      input={input}
      partialOutput={partialOutput}
    />,
  )
}

describe('工具运行中展开面板', () => {
  test('Given Bash 正在执行 When 渲染 Then 回显命令并展示实时输出', () => {
    const html = renderPanel(
      'Bash',
      { command: 'bun run build' },
      '正在编译...\n第 1 个文件完成',
    )
    expect(html).toContain('$')
    expect(html).toContain('bun run build')
    expect(html).toContain('正在编译...')
    expect(html).toContain('第 1 个文件完成')
  })

  test('Given Bash 实时输出增长 When 传入新的 partialOutput Then 渲染对应当前快照', () => {
    const first = renderPanel('Bash', { command: 'bun test' }, 'step 1')
    expect(first).toContain('step 1')
    expect(first).not.toContain('step 1\nstep 2')

    const second = renderPanel('Bash', { command: 'bun test' }, 'step 1\nstep 2')
    expect(second).toContain('step 2')
  })

  test('Given Write 正在写入 When 渲染 Then 挂载 diff 容器而非「已写入」兜底', () => {
    const html = renderPanel('Write', {
      file_path: '/tmp/demo.ts',
      content: 'export const demoValue = 42',
    })
    // @pierre/diffs 的内容由浏览器端 custom element 渲染，SSR 只产出容器；这里断言走了
    // WriteResultRenderer 的 diff 分支（bg-content-area），而不是无内容时的「已写入」兜底。
    expect(html).toContain('diffs-container')
    expect(html).toContain('bg-content-area')
    expect(html).not.toContain('已写入')
  })

  test('Given Edit 正在编辑 When 渲染 Then 挂载 diff 容器而非「编辑成功」兜底', () => {
    const html = renderPanel('Edit', {
      file_path: '/tmp/demo.ts',
      old_string: 'const oldValue = 1',
      new_string: 'const newValue = 2',
    })
    // 同上：pierre diff 内容在浏览器端渲染；断言进入 FileDiff 分支而非编辑成功兜底。
    expect(html).toContain('diffs-container')
    expect(html).toContain('bg-content-area')
    expect(html).not.toContain('编辑成功')
  })

  test('Given Read 等其他工具 When 渲染 Then 展示参数字段名与值', () => {
    const html = renderPanel('Read', {
      file_path: '/tmp/demo.ts',
      offset: 10,
      limit: 20,
      optional: undefined,
    })
    expect(html).toContain('file_path')
    expect(html).toContain('/tmp/demo.ts')
    expect(html).toContain('offset')
    expect(html).toContain('10')
    expect(html).toContain('limit')
    expect(html).not.toContain('optional')
  })

  test('Given input 为空 When 渲染 Then 不抛错且输出为空片段', () => {
    expect(() => renderPanel('Read', {})).not.toThrow()
    expect(renderPanel('Read', {})).toBe('')
    expect(renderPanel('Bash', {}, 'ignored')).toBe('')
  })
})

describe('ContentBlock 运行中展开分支', () => {
  const source = readFileSync(join(import.meta.dir, '..', 'ContentBlock.tsx'), 'utf8')

  test('Given ToolUseBlock When 检查源码 Then 订阅按 tool_use_id 独立的实时输出 atom', () => {
    expect(source).toContain('agentToolLiveOutputAtomFamily')
    expect(source).toContain('useAtomValue(agentToolLiveOutputAtomFamily(block.id))')
  })

  test('Given ToolUseBlock When 检查源码 Then 展开面板在无结果时回退到运行中面板', () => {
    expect(source).toContain('ToolRunningInvocationPanel')
    expect(source).toContain('shouldShowResult && resultText ?')
    expect(source).toContain('{expanded && (')
    // 不再只由 shouldShowResult && resultText 控制展开区渲染
    expect(source).not.toContain('{shouldShowResult && resultText && expanded && (')
  })
})
