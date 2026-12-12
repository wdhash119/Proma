import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const agentDirectory = import.meta.dir
const markdownDirectory = join(agentDirectory, '..', 'markdown')

function readFile(path: string): string {
  return readFileSync(path, 'utf8')
}

describe('思考块排版单轨', () => {
  test('Given ThinkingBlock When 检查源码 Then 容器不再自带 prose 字号与行高', () => {
    const source = readFile(join(agentDirectory, 'ContentBlock.tsx'))
    // 外层 prose prose-sm / text-[14px] / leading-relaxed 与内层 MessageResponse 的
    // prose + 15px + 1.68 曾构成双轨，是思考块行高混用的根因。
    expect(source).not.toContain('prose prose-sm dark:prose-invert max-w-none prose-p:my-1')
    expect(source).not.toContain('max-h-[5.6em]')
    // 字号改为局部 CSS 变量下压到 14px，排版配置只留在 MessageResponse 一处。
    expect(source).toContain('[--md-preview-font-size:14px]')
  })

  test('Given ThinkingBlock When 检查源码 Then 折叠按真实行高测量并跟随尺寸变化', () => {
    const source = readFile(join(agentDirectory, 'ContentBlock.tsx'))
    expect(source).toContain('measureThinkingLineHeight')
    expect(source).toContain('new ResizeObserver(measure)')
    expect(source).toContain('THINKING_COLLAPSE_VISIBLE_LINES')
  })

  test('Given ThinkingBlock When 检查源码 Then 弱化颜色挂在 MessageResponse 根上', () => {
    // .prose 根自带 --tw-prose-body 颜色；只有 utilities 层的 text-* 才能盖过它，
    // 因此 dimmed 颜色必须作为 MessageResponse 的 className 传入而非容器继承。
    const source = readFile(join(agentDirectory, 'ContentBlock.tsx'))
    const dimmedIndex = source.indexOf("dimmed ? 'text-muted-foreground'")
    expect(dimmedIndex).toBeGreaterThan(-1)
    // dimmed 颜色必须位于 MessageResponse 的 className 里（utilities 层盖过 .prose 根色）。
    const responseIndex = source.lastIndexOf('<MessageResponse', dimmedIndex)
    expect(responseIndex).toBeGreaterThan(-1)
    expect(source.slice(responseIndex, dimmedIndex)).toContain('className={cn(')
  })
})

describe('降级尾块的预览几何', () => {
  test('Given MessageMarkdown When 检查源码 Then 纯文本尾块按几何族挂预览类名', () => {
    const source = readFile(join(markdownDirectory, 'MessageMarkdown.tsx'))
    expect(source).toContain('demotedPreviewClassName(block.previewType)')
    expect(source).toContain('whitespace-pre-wrap break-words')
  })
})