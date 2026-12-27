import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BUILTIN_DEFAULT_PERSONA_ID, BUILTIN_PERSONAS } from '@proma/shared'
import { electronMockState, reclaimEnvMocks, resetEnvMocks } from './test-support/env-mocks'

// 人设服务只依赖 electron dialog 与配置路径；把 HOME/USERPROFILE 指向临时目录即可让它读写的
// ~/.proma-dev 落在夹具里，不再需要 mock './config-paths'（原先的 partial mock 会把模块
// 路径钉在已删除的临时目录上，泄漏给同进程后续期望真身的文件）。
// electron / node:os 的 mock 统一由 ./test-support/env-mocks 注册，dialog 行为通过
// electronMockState.dialog 切换（见 helper 头部说明）。
reclaimEnvMocks()

// 必须在 reclaimEnvMocks() 之后动态加载：静态 import 会被提升，config-paths 会绑定旧的
// node:os（homedir 不跟随 HOME），人设路径就不会落到临时目录。
const configPaths = await import('./config-paths')

type PersonaManagerModule = typeof import('./persona-manager')
let manager: PersonaManagerModule

let root: string
let personasPath: string
let legacyPath: string

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

beforeAll(async () => {
  manager = await import('./persona-manager')
})

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'proma-persona-test-'))
  // 两件都设置：posix 看 HOME，Windows 的 homedir() 看 USERPROFILE。
  process.env.HOME = root
  process.env.USERPROFILE = root
  // 固定开发目录名，避免同进程更早文件的打包判定影响路径；复位两层缓存（目录名 + 数据根）。
  process.env.PROMA_DEV = '1'
  configPaths.resetConfigDirCacheForTests()
  // 从真实实现取路径，不硬编码 .proma-dev：路径由 home 派生是这里被验证的前提。
  personasPath = configPaths.getPersonasPath()
  legacyPath = configPaths.getSystemPromptsPath()
  electronMockState.dialog.open = { canceled: true, filePaths: [] }
  electronMockState.dialog.save = { canceled: true }
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = originalUserProfile
  if (originalPromaDev === undefined) delete process.env.PROMA_DEV
  else process.env.PROMA_DEV = originalPromaDev
  configPaths.resetConfigDirCacheForTests()
  resetEnvMocks()
})

describe('人设配置与 CRUD', () => {
  test('Given 无配置文件 When 读取 Then 内置人设齐全且默认为默认助手', () => {
    const config = manager.getPersonaConfig()
    expect(config.personas.length).toBe(BUILTIN_PERSONAS.length)
    expect(config.defaultPersonaId).toBe(BUILTIN_DEFAULT_PERSONA_ID)
    expect(config.migratedFromSystemPrompts).toBe(true)
  })

  test('Given 新建人设 When 更新与设默认 Then 字段生效且默认切换', () => {
    const created = manager.createPersona({ name: '测试', body: '正文', description: '说明' })
    expect(created.id).toBe('custom-1')

    const updated = manager.updatePersona(created.id, { body: '新正文', primerTurns: [{ role: 'user', content: '问' }] })
    expect(updated.body).toBe('新正文')
    expect(updated.primerTurns).toEqual([{ role: 'user', content: '问' }])

    manager.setDefaultPersona(created.id)
    expect(manager.getPersonaConfig().defaultPersonaId).toBe(created.id)

    manager.deletePersona(created.id)
    const config = manager.getPersonaConfig()
    expect(config.personas.some((p) => p.id === created.id)).toBe(false)
    // 删除默认人设后回退默认助手
    expect(config.defaultPersonaId).toBe(BUILTIN_DEFAULT_PERSONA_ID)
  })

  test('Given 内置人设 When 更新或删除 Then 拒绝（只读）', () => {
    expect(() => manager.updatePersona(BUILTIN_DEFAULT_PERSONA_ID, { body: 'x' })).toThrow('内置人设不可编辑')
    expect(() => manager.deletePersona('builtin-engineer')).toThrow('内置人设不可删除')
  })

  test('Given 连续新建 When 分配 ID Then 递增不冲突', () => {
    const a = manager.createPersona({ name: 'A', body: '' })
    const b = manager.createPersona({ name: 'B', body: '' })
    expect(a.id).toBe('custom-1')
    expect(b.id).toBe('custom-2')
  })
})

describe('旧系统提示词一次性迁移', () => {
  test('Given 旧配置含自定义提示词 When 首次读取 Then 迁移为人设且映射默认', () => {
    writeFileSync(legacyPath, JSON.stringify({
      prompts: [
        { id: 'builtin-default', name: '内置', content: '旧内置', isBuiltin: true, createdAt: 0, updatedAt: 0 },
        { id: 'p1', name: '我的提示词', content: '自定义正文', isBuiltin: false, createdAt: 1, updatedAt: 2 },
      ],
      defaultPromptId: 'p1',
      appendDateTimeAndUserName: true,
    }), 'utf-8')

    const config = manager.getPersonaConfig()
    const migrated = config.personas.find((p) => p.id === 'migrated-p1')
    expect(migrated?.name).toBe('我的提示词')
    expect(migrated?.body).toBe('自定义正文')
    expect(config.defaultPersonaId).toBe('migrated-p1')
    // 旧内置不重复迁移，内置种子来自源码
    expect(config.personas.filter((p) => p.id === BUILTIN_DEFAULT_PERSONA_ID).length).toBe(1)
  })

  test('Given 迁移已写入但人设缺可选字段（存量文件） When 读取 Then 正常读取且不重跑迁移', () => {
    // 模拟升级前已迁移的配置文件：有 migrated- 人设但没有后续新增的可选字段
    writeFileSync(personasPath, JSON.stringify({
      personas: [{
        id: 'migrated-old',
        name: '旧迁移',
        description: '从旧版系统提示词迁移',
        body: '旧正文',
        createdAt: 1,
        updatedAt: 2,
      }],
      defaultPersonaId: 'migrated-old',
      migratedFromSystemPrompts: true,
    }), 'utf-8')
    // 旧文件即使还在也不应被再次导入
    writeFileSync(legacyPath, JSON.stringify({
      prompts: [{ id: 'p2', name: '另一条', content: '另一段', isBuiltin: false, createdAt: 3, updatedAt: 4 }],
      defaultPromptId: 'p2',
    }), 'utf-8')

    const config = manager.getPersonaConfig()
    const backfilled = config.personas.find((p) => p.id === 'migrated-old')
    expect(backfilled?.body).toBe('旧正文')
    expect(config.personas.some((p) => p.id === 'migrated-p2')).toBe(false)
    expect(config.defaultPersonaId).toBe('migrated-old')
  })

  test('Given 迁移后删除人设 When 再次读取 Then 不重复导入（迁移标记生效）', () => {
    writeFileSync(legacyPath, JSON.stringify({
      prompts: [{ id: 'p1', name: '提示词', content: '正文', isBuiltin: false, createdAt: 1, updatedAt: 2 }],
      defaultPromptId: 'p1',
    }), 'utf-8')

    manager.getPersonaConfig()
    manager.deletePersona('migrated-p1')
    const config = manager.getPersonaConfig()
    expect(config.personas.some((p) => p.id === 'migrated-p1')).toBe(false)
  })
})

describe('Markdown 导入导出', () => {
  test('Given 合法 Markdown When 导入 Then 新建人设；同 id 再导入则更新', () => {
    const mdPath = join(root, 'persona.md')
    writeFileSync(mdPath, '---\nid: imported\nname: 导入人设\n---\n\n正文内容\n', 'utf-8')
    electronMockState.dialog.open = { canceled: false, filePaths: [mdPath] }

    const first = manager.importPersonaMarkdown()
    return first.then((result) => {
      expect(result.success).toBe(true)
      expect(result.persona?.id).toBe('imported')
      expect(result.persona?.body).toBe('正文内容')

      writeFileSync(mdPath, '---\nid: imported\nname: 导入人设 v2\n---\n\n更新正文\n', 'utf-8')
      return manager.importPersonaMarkdown()
    }).then((second) => {
      expect(second.success).toBe(true)
      expect(second.persona?.name).toBe('导入人设 v2')
      expect(manager.getPersonaConfig().personas.filter((p) => p.id === 'imported').length).toBe(1)
    })
  })

  test('Given 内置 id 的 Markdown When 导入 Then 拒绝覆盖', async () => {
    const mdPath = join(root, 'builtin.md')
    writeFileSync(mdPath, `---\nid: ${BUILTIN_DEFAULT_PERSONA_ID}\nname: 覆盖\n---\n\n正文\n`, 'utf-8')
    electronMockState.dialog.open = { canceled: false, filePaths: [mdPath] }

    const result = await manager.importPersonaMarkdown()
    expect(result.success).toBe(false)
    expect(result.message).toContain('内置人设')
  })

  test('Given 取消选择 When 导入 Then 返回取消且不写入', async () => {
    const result = await manager.importPersonaMarkdown()
    expect(result.success).toBe(false)
    expect(result.message).toBe('已取消导入')
  })

  test('Given 人设 When 导出 Then 写出可往返解析的 Markdown', async () => {
    const outPath = join(root, 'out.md')
    electronMockState.dialog.save = { canceled: false, filePath: outPath }

    const result = await manager.exportPersonaMarkdown('builtin-engineer')
    expect(result.success).toBe(true)
    expect(existsSync(outPath)).toBe(true)
    const text = readFileSync(outPath, 'utf-8')
    expect(text).toContain('id: builtin-engineer')
    expect(text).toContain('严谨的工程协作者')
  })
})