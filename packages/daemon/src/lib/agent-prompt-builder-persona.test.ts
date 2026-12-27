import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BUILTIN_PERSONAS, type Persona } from '@proma/shared'
import { electronMockState, reclaimEnvMocks, resetEnvMocks } from './test-support/env-mocks'

/**
 * 提示词构建器会读取 Electron 主进程配置。
 *
 * electron / node:os 的 mock 统一由 ./test-support/env-mocks 注册（见该文件头部说明），
 * 本文件不再自己 mock.module，只声明自己需要的行为。
 * 文件起始处抢回注册槽：更早的文件可能注册过自己的 electron mock，
 * 下面的动态 import 才会拿到统一形状（静态 import 会被提升，业务模块一律动态加载）。
 */
reclaimEnvMocks()

type PromptBuilderModule = typeof import('./agent-prompt-builder')
type MemoryServiceModule = typeof import('./memory-service')

let buildSystemPrompt: PromptBuilderModule['buildSystemPrompt']
let setMemoryRootsForTesting: MemoryServiceModule['setMemoryRootsForTesting']
let memoryRoot: string

beforeAll(async () => {
  buildSystemPrompt = (await import('./agent-prompt-builder')).buildSystemPrompt
  setMemoryRootsForTesting = (await import('./memory-service')).setMemoryRootsForTesting
})

beforeEach(() => {
  // 显式固定 app 数据目录：不依赖 helper 注册时的默认值，避免落到真实用户目录。
  electronMockState.app.appDataDir = join(tmpdir(), 'proma-persona-prompt-electron')
  memoryRoot = mkdtempSync(join(tmpdir(), 'proma-persona-prompt-memory-'))
  setMemoryRootsForTesting({
    globalMemoryDir: join(memoryRoot, 'global'),
    projectMemoryDir: () => join(memoryRoot, 'project'),
  })
})

afterEach(() => {
  setMemoryRootsForTesting(undefined)
  rmSync(memoryRoot, { recursive: true, force: true })
  resetEnvMocks()
})

const baseContext = {
  sessionId: 'persona-test-session',
  permissionMode: 'plan' as const,
  productivityTools: { todosEnabled: false, calendarEnabled: false, obsidianEnabled: false },
}

const customPersona: Persona = {
  id: 'custom-1',
  name: '工程核',
  description: '',
  body: '证据优先，最小改动。',
  createdAt: 1,
  updatedAt: 1,
}

describe('系统提示词的人设段', () => {
  test('Given 未提供人设 When 构建提示词 Then 不含人设段', () => {
    const prompt = buildSystemPrompt(baseContext)
    expect(prompt).not.toContain('## 人设')
  })

  test('Given 默认助手人设 When 构建提示词 Then 不注入（产品提示词已覆盖）', () => {
    const prompt = buildSystemPrompt({ ...baseContext, persona: BUILTIN_PERSONAS[0] })
    expect(prompt).not.toContain('## 人设')
  })

  test('Given 自定义人设 When 构建提示词 Then 人设段紧跟身份开场段且保留产品契约', () => {
    const prompt = buildSystemPrompt({ ...baseContext, persona: customPersona })
    const personaIndex = prompt.indexOf('## 人设：工程核')
    const runtimeIndex = prompt.indexOf('## Pi 运行时')
    expect(personaIndex).toBeGreaterThan(-1)
    expect(runtimeIndex).toBeGreaterThan(personaIndex)
    expect(prompt).toContain('证据优先，最小改动。')
    expect(prompt).toContain('安全契约冲突时，以后者为准')
    // 产品契约段不受影响
    expect(prompt).toContain('## 回复')
    expect(prompt).toContain('## 知识维护与访问边界')
  })

  test('Given 空正文人设 When 构建提示词 Then 不注入', () => {
    const prompt = buildSystemPrompt({ ...baseContext, persona: { ...customPersona, body: '   ' } })
    expect(prompt).not.toContain('## 人设')
  })
})