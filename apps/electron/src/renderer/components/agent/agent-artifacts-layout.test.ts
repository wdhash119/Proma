import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { COLLAPSED_ARTIFACT_LIMIT, selectVisibleArtifacts } from './AgentArtifactsBar'

describe('交付物浮窗布局契约', () => {
  test('Given AgentMessages When 检查 Then 浮窗在 Conversation 滚动容器之外', () => {
    const source = readFileSync(join(import.meta.dir, 'AgentMessages.tsx'), 'utf8')
    const barIndex = source.indexOf('<AgentArtifactsBar')
    const conversationIndex = source.indexOf('<Conversation')
    expect(barIndex).toBeGreaterThan(-1)
    expect(conversationIndex).toBeGreaterThan(-1)
    // 浮窗必须先于 Conversation 出现（flex 兄弟），不得嵌入 StickToBottom 根容器内部
    expect(barIndex).toBeLessThan(conversationIndex)
  })

  test('Given ConversationContent When 检查 Then 滚动视口保持 height:100%（由父 flex 收缩决定可用高度）', () => {
    const source = readFileSync(join(import.meta.dir, '../ai-elements/conversation.tsx'), 'utf8')
    expect(source).toContain('min-h-0 flex-1 overflow-y-hidden')
  })
})

describe('交付物浮窗默认折叠与滚动', () => {
  test('Given AgentArtifactsBar When 检查实现 Then 默认折叠且折叠上限为最新 2 项', () => {
    const source = readFileSync(join(import.meta.dir, 'AgentArtifactsBar.tsx'), 'utf8')
    expect(source).toContain('useState(false)')
    expect(source).toContain('COLLAPSED_ARTIFACT_LIMIT = 2')
    expect(COLLAPSED_ARTIFACT_LIMIT).toBe(2)
  })

  test('Given 3 个及以上交付物 When 折叠 Then 仅返回最新 2 项且保持最新在前', () => {
    const artifacts = [
      { path: '/out/c.pdf', presentedAt: 300 },
      { path: '/out/b.txt', presentedAt: 200 },
      { path: '/out/a.png', presentedAt: 100 },
    ] as unknown as Parameters<typeof selectVisibleArtifacts>[0]
    const visible = selectVisibleArtifacts(artifacts, false)
    expect(visible.map((item) => item.path)).toEqual(['/out/c.pdf', '/out/b.txt'])
  })

  test('Given 3 个及以上交付物 When 展开 Then 按原顺序返回全部', () => {
    const artifacts = [
      { path: '/out/c.pdf', presentedAt: 300 },
      { path: '/out/b.txt', presentedAt: 200 },
      { path: '/out/a.png', presentedAt: 100 },
    ] as unknown as Parameters<typeof selectVisibleArtifacts>[0]
    expect(selectVisibleArtifacts(artifacts, true).map((item) => item.path)).toEqual(['/out/c.pdf', '/out/b.txt', '/out/a.png'])
  })

  test('Given 只有 1 项或 0 项交付物 When 折叠 Then 返回原列表且不报错', () => {
    const one = [{ path: '/out/only.txt', presentedAt: 100 }] as unknown as Parameters<typeof selectVisibleArtifacts>[0]
    expect(selectVisibleArtifacts(one, false).map((item) => item.path)).toEqual(['/out/only.txt'])
    expect(selectVisibleArtifacts([], false)).toEqual([])
  })

  test('Given 交付物列表容器 When 检查类名 Then 具备高度上限、纵向滚动与纤细滚动条且折叠态仍渲染列表', () => {
    const source = readFileSync(join(import.meta.dir, 'AgentArtifactsBar.tsx'), 'utf8')
    expect(source).toContain('max-h-[240px]')
    expect(source).toContain('overflow-y-auto')
    expect(source).toContain('scrollbar-thin')
    // 列表不再被 expanded 条件卸载，折叠时也渲染最新 2 项
    expect(source).not.toContain('{expanded &&')
    expect(source).toContain('visibleArtifacts.map')
  })
})