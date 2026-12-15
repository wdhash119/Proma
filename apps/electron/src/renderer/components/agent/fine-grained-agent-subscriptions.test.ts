import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const appRoot = join(import.meta.dir, '../../../..')

function readRendererFile(relativePath: string): string {
  return readFileSync(join(appRoot, 'src/renderer', relativePath), 'utf8')
}

describe('渲染进程细粒度订阅契约', () => {
  test('Given AgentView When 读取会话元数据/刷新版本/实时消息 Then 不订阅整表与整 Map', () => {
    const source = readRendererFile('components/agent/AgentView.tsx')

    expect(source).toContain('useAtomValue(agentSessionMetaAtomFamily(sessionId))')
    expect(source).toContain('useAtomValue(agentMessageRefreshVersionAtomFamily(sessionId))')
    expect(source).toContain('store.set(agentLiveMessagesAtomFamily(sessionId)')
    expect(source).not.toContain('useAtomValue(agentSessionsAtom)')
    expect(source).not.toContain('useAtomValue(agentMessageRefreshAtom)')
    expect(source).not.toContain('useSetAtom(liveMessagesMapAtom)')
  })

  test('Given embedded AgentView When 挂载 Then 通过引用计数登记嵌入可见性且非嵌入不登记', () => {
    const source = readRendererFile('components/agent/AgentView.tsx')

    expect(source).toContain('if (!embedded) return undefined')
    expect(source).toContain('return registerEmbeddedAgentStreamVisibility(sessionId)')
  })

  test('Given AgentHeader/SidePanel/SDKMessageRenderer When 渲染 Then 不订阅 agentSessionsAtom 整表', () => {
    const header = readRendererFile('components/agent/AgentHeader.tsx')
    const sidePanel = readRendererFile('components/agent/SidePanel.tsx')
    const renderer = readRendererFile('components/agent/SDKMessageRenderer.tsx')

    for (const source of [header, sidePanel, renderer]) {
      expect(source).not.toContain('useAtomValue(agentSessionsAtom)')
      expect(source).not.toContain('useAtom(agentSessionsAtom)')
    }
    expect(header).toContain('useAtomValue(agentSessionMetaAtomFamily(sessionId))')
    expect(header).toContain('useAtomValue(agentExplorationBranchesAtomFamily(sessionId))')
    expect(sidePanel).toContain('useAtomValue(agentSessionMetaAtomFamily(sessionId))')
    expect(sidePanel).toContain('useAtomValue(agentValidSideSelectionSessionAtomFamily(sessionId))')
    expect(sidePanel).toContain('useAtomValue(agentSelectedDelegationSessionAtomFamily(sessionId))')
    expect(renderer).toContain('useAtomValue(agentSessionMetaAtomFamily(activeSessionId ?? \'\'))')
  })

  test('Given 全局监听器 When 处理高频 live 更新/刷新版本 Then 只写目标会话 family', () => {
    const source = readRendererFile('hooks/useGlobalAgentListeners.ts')

    expect(source).not.toContain('store.set(liveMessagesMapAtom')
    expect(source).not.toContain('store.set(agentMessageRefreshAtom')
    expect(source).toContain('store.set(agentLiveMessagesAtomFamily(sessionId)')
    expect(source).toContain('store.set(agentMessageRefreshVersionAtomFamily(data.sessionId)')
    expect(source).toContain('store.get(agentSessionIdsAtom).has(sessionId)')
  })
})
