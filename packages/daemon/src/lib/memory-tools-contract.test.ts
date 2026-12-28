import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readAppFile } from './test-support/read-app-file'

describe('记忆工具契约', () => {
  test('Given Agent 运行时 When 检查 Then 注册了五个记忆工具', () => {
    const tools = readAppFile('src/main/lib/adapters/proma-product-tools.ts')
    const adapter = readAppFile('src/main/lib/adapters/proma-kernel-adapter.ts')

    for (const toolName of ['MemorySearch', 'MemoryInspect', 'MemoryUpdate', 'MemoryHistory', 'MemoryAudit']) {
      expect(tools).toContain(`name: '${toolName}'`)
    }
    // 记忆工具需要工作区上下文才能定位项目记忆，并透传 isDelegation 以落实 P2 单写者隔离。
    expect(adapter).toContain('buildPromaProductToolDefinitions(input.skillWorkspaceSlug, input.sessionId, {')
    expect(adapter).toContain("isDelegation: input.triggeredBy === 'delegation'")
  })

  test('Given 系统提示词 When 检查 Then 要求走 MemoryUpdate 而不是直接覆盖记忆文件', () => {
    const prompt = readAppFile('src/main/lib/agent-prompt-builder.ts')

    expect(prompt).toContain('MemoryUpdate')
    expect(prompt).toContain('不要用 Edit/Write 直接覆盖记忆文件')
  })

  test('Given MemorySearch 工具 When 检查描述 Then 与词法检索实现一致且仅声明工作区可选的本地 Embedding 语义路', () => {
    const adapter = readAppFile('src/main/lib/adapters/proma-product-tools.ts')
    const block = adapter.slice(adapter.indexOf("name: 'MemorySearch'"))

    expect(block).toContain('2-gram')
    expect(block).toContain('完整 token')
    expect(block).toContain('覆盖率')
    expect(block).toContain('默认不做同义词与语义联想')
    expect(block).toContain('本地/局域网 Embedding 语义路')
    expect(block).toContain('全部项目范围的检索仍仅走词法')
    // 旧描述把检索说成「关键词按子串匹配」，与 2-gram/子段分词不一致。
    expect(block).not.toContain('多个词用空格分隔，按子串匹配')
  })

  test('Given MemoryUpdate 工具 When 检查描述 Then 明确单条预算与重复写入契约', () => {
    const adapter = readAppFile('src/main/lib/adapters/proma-product-tools.ts')
    const start = adapter.indexOf("name: 'MemoryUpdate'")
    const block = adapter.slice(start, adapter.indexOf("name: 'MemoryHistory'", start))

    expect(block).toContain('1000 UTF-16 码元')
    expect(block).toContain('重复 add 幂等跳过')
    expect(block).toContain('完全重复条目')
    expect(block).toContain('user-profile.md 与 user_profile.md 仅供迁移读取')
    expect(block).toContain('update 省略 source/occurredAt 时保留原值')
    expect(block).toContain('正文与元数据均无变化时幂等')
    expect(block).toContain('source: Type.Optional')
    expect(block).toContain('occurredAt: Type.Optional')
    expect(block).toContain('不代表服务已验证内容')
    expect(block).toContain('记录时间由服务在实际写入时自动生成')
    expect(block).toContain('content 与 operations 只能二选一')
    expect(block).toContain('content')
  })

  test('Given MemoryAudit 工具 When 检查描述 Then 声明只读启发式候选而非语义结论', () => {
    const adapter = readAppFile('src/main/lib/adapters/proma-product-tools.ts')
    const start = adapter.indexOf("name: 'MemoryAudit'")
    expect(start).toBeGreaterThan(-1)
    const block = adapter.slice(start, adapter.indexOf("name: 'Present'", start))

    expect(block).toContain('只读')
    expect(block).toContain('启发式')
    expect(block).toContain('不是语义结论')
    expect(block).toContain('不自动合并')
    expect(block).toContain('exact-duplicate')
    expect(block).toContain('dangling-route')
    // 只读工具不应接受任何写入参数。
    expect(block).not.toContain('content')
    expect(block).not.toContain('revision')
  })

  test('Given knowledge-maintenance When 检查 Then 要求按需审计并保留人工确认', () => {
    const skill = readAppFile('default-skills/knowledge-maintenance/SKILL.md')

    expect(skill).toContain('MemoryAudit')
    expect(skill).toContain('候选不是语义结论')
    expect(skill).toContain('仍需确认')
    expect(skill).toContain('version: "1.0.8"')
  })

  test('Given 系统提示词 When 检查 Then 记忆工具说明覆盖 MemoryAudit', () => {
    const prompt = readAppFile('src/main/lib/agent-prompt-builder.ts')

    expect(prompt).toContain('MemoryAudit')
    expect(prompt).toContain('只读审计')
  })

  test('Given preload When 检查 Then 暴露读取、检索、历史、恢复与记忆管理通道', () => {
    const preload = readAppFile('src/preload/index.ts')

    for (const api of [
      'readMemoryTarget',
      'searchMemory',
      'searchAllMemory',
      'listMemoryHistory',
      'restoreMemoryRevision',
      'deleteMemoryRevision',
      'getMemoryOverview',
      'updateMemoryTarget',
      'deleteMemoryTarget',
      'exportMemory',
      'pickMemoryImport',
      'importMemory',
      'getWorkspaceMemorySettings',
      'updateWorkspaceMemorySettings',
      'getMemoryEmbeddingSettings',
      'updateMemoryEmbeddingSettings',
      'triggerMemoryDream',
      'listMemoryDreamProposals',
      'applyMemoryDreamItems',
      'dismissMemoryDreamProposal',
      'onMemoryDreamUpdated',
      'getTranscriptIndexStatus',
      'rebuildTranscriptIndex',
      'clearTranscriptIndex',
      'getMemoryGraphHealth',
      'proposeMemoryGraphLinks',
    ]) {
      expect(preload).toContain(api)
    }
    // 读取历史版本正文没有渲染层调用方，IPC 入口已退役；主进程函数保留供安全回归测试使用。
    expect(preload).not.toContain('readMemoryRevision')
    // 记忆目标清单同样没有渲染层调用方（设置页走 getMemoryOverview 的 targets），IPC 入口已退役；
    // 主进程 listMemoryTargets 服务函数仍被 Agent 记忆工具链使用。
    expect(preload).not.toContain('listMemoryTargets')
    expect(preload).toContain('MEMORY_IPC_CHANNELS')
  })

  test('Given 图谱健康与补链 IPC When 检查 Then shared 常量与 preload/ipc 两层均已接线', () => {
    const ipc = readAppFile('src/main/ipc.ts')
    const preload = readAppFile('src/preload/index.ts')
    const shared = readFileSync(join(process.cwd(), 'packages/shared/src/types/memory.ts'), 'utf-8')

    expect(shared).toContain("GRAPH_HEALTH: 'memory:graph-health'")
    expect(shared).toContain("GRAPH_PROPOSE_LINKS: 'memory:graph-propose-links'")
    expect(shared).toContain("status: 'created' | 'existing' | 'empty'")
    expect(preload).toContain('MEMORY_IPC_CHANNELS.GRAPH_HEALTH')
    expect(preload).toContain('MEMORY_IPC_CHANNELS.GRAPH_PROPOSE_LINKS')
    expect(ipc).toContain('MEMORY_IPC_CHANNELS.GRAPH_HEALTH')
    expect(ipc).toContain('MEMORY_IPC_CHANNELS.GRAPH_PROPOSE_LINKS')
    expect(ipc).toContain('isSameGraphLinkProposalItemSet')
  })

  test('Given 全局 Embedding 记忆设置 IPC When 检查 Then shared/preload/ipc 接入的是全局通道而非工作区设置', () => {
    const ipc = readAppFile('src/main/ipc.ts')
    const preload = readAppFile('src/preload/index.ts')
    const shared = readFileSync(join(process.cwd(), 'packages/shared/src/types/memory.ts'), 'utf-8')

    expect(shared).toContain("GET_EMBEDDING_SETTINGS: 'memory:get-embedding-settings'")
    expect(shared).toContain("UPDATE_EMBEDDING_SETTINGS: 'memory:update-embedding-settings'")
    // 工作区设置不再携带 embedding 字段，避免再次退回每项目各配一套
    expect(shared).not.toContain('localEmbeddingEnabled')
    expect(preload).toContain('MEMORY_IPC_CHANNELS.GET_EMBEDDING_SETTINGS')
    expect(preload).toContain('MEMORY_IPC_CHANNELS.UPDATE_EMBEDDING_SETTINGS')
    expect(ipc).toContain('MEMORY_IPC_CHANNELS.GET_EMBEDDING_SETTINGS')
    expect(ipc).toContain('MEMORY_IPC_CHANNELS.UPDATE_EMBEDDING_SETTINGS')
    expect(ipc).toContain('getMemoryEmbeddingSettings')
    expect(ipc).toContain('updateMemoryEmbeddingSettings')
  })

  test('Given 记忆管理页 When 检查 Then 设置页写入仍带 revision 并复用服务层', () => {
    const ipc = readAppFile('src/main/ipc.ts')

    // 设置页可以编辑正文、整理事实与删除目标，但必须走带 revision 校验的服务层。
    for (const channel of [
      'MEMORY_IPC_CHANNELS.UPDATE_TARGET',
      'MEMORY_IPC_CHANNELS.DELETE_TARGET',
      'MEMORY_IPC_CHANNELS.EXPORT',
      'MEMORY_IPC_CHANNELS.IMPORT_PICK',
      'MEMORY_IPC_CHANNELS.IMPORT_APPLY',
    ]) {
      expect(ipc).toContain(channel)
    }
    expect(ipc).toContain('updateMemory(update, readOptionalSlug(payload.workspaceSlug))')
    expect(ipc).toContain('deleteMemoryTarget(target, revision, readOptionalSlug(payload.workspaceSlug))')
  })

  test('Given 删除历史版本 IPC When 检查 Then 校验 ID 并委托服务层', () => {
    const ipc = readAppFile('src/main/ipc.ts')
    const service = readAppFile('src/main/lib/memory-service.ts')

    expect(ipc).toContain('MEMORY_IPC_CHANNELS.DELETE_REVISION')
    expect(ipc).toContain('deleteMemoryRevision(target, id, readOptionalSlug(payload.workspaceSlug))')
    expect(ipc).toContain('isValidMemoryRevisionId(target, id)')
    expect(service).toContain('export function deleteMemoryRevision(')
    expect(service).toContain("assertNotLegacyProfileTarget(target, '删除历史版本')")
    expect(service).toContain('unlinkSync(fullPath)')
  })
})

describe('记忆管理设置页', () => {
  test('Given 设置导航 When 检查 Then 注册了记忆管理页', () => {
    const panel = readAppFile('src/renderer/components/settings/SettingsPanel.tsx')

    expect(panel).toContain('id: "memory"')
    expect(panel).toContain('MemorySettings')
    expect(panel).not.toContain('AboutYouSettings')
  })

  test('Given 记忆管理页 When 检查 Then 提供来源、检索、编辑、删除与导入导出', () => {
    const page = [
      readAppFile('src/renderer/components/settings/MemorySettings.tsx'),
      readAppFile('src/renderer/components/settings/MemoryImportDialog.tsx'),
    ].join('\n')

    for (const api of [
      'getMemoryOverview',
      'searchAllMemory',
      'updateMemoryTarget',
      'deleteMemoryTarget',
      'exportMemory',
      'pickMemoryImport',
      'importMemory',
      'listMemoryHistory',
      'restoreMemoryRevision',
      'deleteMemoryRevision',
    ]) {
      expect(page).toContain(api)
    }
    expect(page).toContain('删除这条历史版本？')
    expect(page).toContain('pendingDeleteRevision')
  })
})
