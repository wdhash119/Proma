import { beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  AGENT_RUNTIME_METHODS,
  PROMA_DEFAULT_PERMISSION_MODE,
  type ProjectInstructionSessionState,
} from '@proma/shared'
import {
  agentRuntimeClientMockState,
  reclaimAgentRuntimeClientMock,
  resetAgentRuntimeClientMock,
} from '../test-support/agent-runtime-client-mock'
import type { PromaKernelQueryOptions } from './proma-kernel-adapter'

const PROJECT_INSTRUCTION_STATE: ProjectInstructionSessionState = {
  deliveredKeys: ['D:\\project\\AGENTS.md\u0000hash-1'],
  pendingSources: [],
  consumedLegacyMigrations: [],
  pendingLegacyReminders: [],
}

// 主进程 ↔ utility 运行时客户端走 ../test-support/agent-runtime-client-mock 的单点假实现。
// 本文件验证的是「utility 侧把项目指令状态经 callback 回传主进程」这条活链，所以剧本是
// QUERY_START 之后先推 project_instruction_state callback，再推 query.end 收尾。
reclaimAgentRuntimeClientMock()

beforeEach(() => {
  resetAgentRuntimeClientMock()
  agentRuntimeClientMockState.onQueryStart = ({ emit }) => {
    queueMicrotask(() => {
      emit(AGENT_RUNTIME_METHODS.EVENT_QUERY_CALLBACK, {
        callback: 'project_instruction_state',
        payload: { state: PROJECT_INSTRUCTION_STATE },
      })
      emit(AGENT_RUNTIME_METHODS.EVENT_QUERY_END, {})
    })
  }
})

const { PiUtilityAdapter } = await import('./pi-utility-adapter')

function createQueryInput(
  onProjectInstructionState: (state: ProjectInstructionSessionState) => void,
): PromaKernelQueryOptions {
  return {
    sessionId: 'session-1',
    prompt: '你好',
    model: 'test-model',
    cwd: 'D:\\project',
    apiKey: 'test-key',
    baseUrl: 'https://api.example.com/v1',
    provider: 'custom',
    permissionMode: PROMA_DEFAULT_PERMISSION_MODE,
    systemPrompt: '',
    piAgentDir: 'D:\\proma-test\\agent',
    piSessionDir: 'D:\\proma-test\\sessions',
    onProjectInstructionState,
  }
}

describe('Pi utility 项目指令状态回调', () => {
  test('Given 查询携带状态回调 When 跨越 MessagePort Then 输入可克隆且状态回到主进程回调', async () => {
    const receivedStates: ProjectInstructionSessionState[] = []
    const adapter = new PiUtilityAdapter()

    for await (const message of adapter.query(createQueryInput((state) => receivedStates.push(state)))) {
      void message
    }

    const queryInput = agentRuntimeClientMockState.queryInput as Record<string, unknown> | undefined
    expect(queryInput).toBeDefined()
    expect(queryInput?.onProjectInstructionState).toBeUndefined()
    expect(() => structuredClone(queryInput)).not.toThrow()
    expect(receivedStates).toEqual([PROJECT_INSTRUCTION_STATE])
  })

  test('Given utility 重建查询输入 When 适配器保存状态 Then 通过 query callback 事件回传', () => {
    const runtimeSource = readFileSync(join(import.meta.dir, '../../../../../apps/electron/src/utility/agent-runtime.ts'), 'utf8')

    expect(runtimeSource).toContain('onProjectInstructionState:')
    expect(runtimeSource).toContain("sendCallback(active, 'project_instruction_state', { state })")
  })
})
