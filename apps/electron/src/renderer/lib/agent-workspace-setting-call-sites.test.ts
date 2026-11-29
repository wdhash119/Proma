import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const appRoot = join(import.meta.dir, '../../..')

function readAppFile(relativePath: string): string {
  return readFileSync(join(appRoot, relativePath), 'utf8')
}

describe('通用会话 / Tab 路径不把管家写进 settings.agentWorkspaceId', () => {
  const genericPaths = [
    'src/renderer/hooks/useOpenSession.ts',
    'src/renderer/hooks/useSyncActiveTabSideEffects.ts',
    'src/renderer/hooks/useFocusAgentSessionInput.ts',
    'src/renderer/components/tabs/TabBar.tsx',
    'src/renderer/components/tabs/TabSwitcher.tsx',
    'src/renderer/components/shortcuts/GlobalShortcuts.tsx',
  ]

  for (const path of genericPaths) {
    test(`Given ${path} When 同步会话工作区 Then 走统一守卫且不再直接写设置`, () => {
      const source = readAppFile(path)

      expect(source).toContain('persistAgentWorkspaceSetting(')
      expect(source).not.toContain('agentWorkspaceId: session.workspaceId')
      expect(source).not.toContain('agentWorkspaceId: candidate.workspaceId')
    })
  }

  test('Given 标签切换副作用 When 检查 Then 订阅 workspaces atom 做集中判断', () => {
    const hook = readAppFile('src/renderer/hooks/useSyncActiveTabSideEffects.ts')

    expect(hook).toContain('agentWorkspacesAtom')
    expect(hook).toContain('agentWorkspaces')
  })

  test('Given 会话 Tab 切换 When 检查 Then 仍会切换 currentAgentWorkspaceId（界面上下文不受守卫影响）', () => {
    const hook = readAppFile('src/renderer/hooks/useSyncActiveTabSideEffects.ts')

    expect(hook).toContain('setCurrentAgentWorkspaceId(session.workspaceId)')
  })
})
