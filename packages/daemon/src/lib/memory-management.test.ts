import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as memoryService from './memory-service'

const root = mkdtempSync(join(tmpdir(), 'proma-memory-management-'))
const globalMemoryDir = join(root, 'global')
const projectMemoryRoot = join(root, 'workspaces')

interface TestWorkspace {
  id: string
  name: string
  slug: string
  projectRootPath?: string
  updatedAt: number
}

const workspaces: TestWorkspace[] = [
  { id: 'w1', name: '部署项目', slug: 'deploy-project', projectRootPath: 'D:/workspace/deploy', updatedAt: 200 },
  { id: 'w2', name: '空项目', slug: 'empty-project', updatedAt: 100 },
]

function projectDir(slug: string): string {
  return join(projectMemoryRoot, slug, 'memory')
}

function seedProject(slug: string): void {
  const dir = projectDir(slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'MEMORY.md'), '# 项目记忆索引\n\n- [部署](deploy.md) — 发布流程\n', 'utf8')
  writeFileSync(join(dir, 'deploy.md'), '# 部署\n\n- 使用 Bun 构建\n- 发布产物在 dist\n', 'utf8')
}

function seedGlobal(): void {
  writeFileSync(join(globalMemoryDir, 'user_profile.md'), '# 全局用户画像\n\n- 用户使用 Bun\n', 'utf8')
}

beforeEach(() => {
  rmSync(globalMemoryDir, { recursive: true, force: true })
  rmSync(projectMemoryRoot, { recursive: true, force: true })
  mkdirSync(globalMemoryDir, { recursive: true })
  memoryService.setMemoryRootsForTesting({
    globalMemoryDir,
    projectMemoryDir: (slug) => projectDir(slug),
    listWorkspaces: () => workspaces.map((workspace) => ({ ...workspace })),
  })
  seedGlobal()
  seedProject('deploy-project')
})

afterAll(() => {
  memoryService.setMemoryRootsForTesting(undefined)
  rmSync(root, { recursive: true, force: true })
})

describe('记忆来源概览', () => {
  test('Given 一个项目有记忆、一个项目为空 When 列出概览 Then 来源带项目名、路径与统计，且有记忆的排前面', () => {
    const overview = memoryService.listMemoryOverview()

    expect(overview.globalProfile.target).toBe('global-profile')
    expect(overview.globalProfile.chars).toBeGreaterThan(0)
    expect(overview.globalProfilePath).toBe(join(globalMemoryDir, 'user_profile.md'))
    expect(overview.projects.map((project) => project.slug)).toEqual(['deploy-project', 'empty-project'])

    const deploy = overview.projects[0]!
    expect(deploy.name).toBe('部署项目')
    expect(deploy.projectRootPath).toBe('D:/workspace/deploy')
    expect(deploy.memoryPath).toBe(projectDir('deploy-project'))
    expect(deploy.themeCount).toBe(1)
    expect(deploy.targets.map((target) => target.target)).toEqual(['MEMORY.md', 'deploy.md'])
    expect(deploy.totalChars).toBeGreaterThan(0)

    const empty = overview.projects[1]!
    expect(empty.totalChars).toBe(0)
    expect(empty.themeCount).toBe(0)
    // 打开设置页不能给从未使用过记忆的项目创建空目录。
    expect(existsSync(projectDir('empty-project'))).toBe(false)
  })

  test('Given 跨项目命中 When 检索全部项目 Then 来源带项目名与 workspaceSlug', () => {
    const hits = memoryService.searchAllMemory('Bun 构建', 20)
    const deployHit = hits.find((hit) => hit.target === 'deploy.md')

    expect(deployHit).toBeDefined()
    expect(deployHit!.workspaceSlug).toBe('deploy-project')
    expect(deployHit!.projectName).toBe('部署项目')
    expect(deployHit!.source).toContain('部署项目/项目记忆/deploy.md')
  })
})

describe('设置页删除记忆目标', () => {
  test('Given 项目主题 When 删除 Then 归档正文并从索引移除入口', () => {
    const doc = memoryService.readMemoryDocument('deploy.md', 'deploy-project')

    const result = memoryService.deleteMemoryTarget('deploy.md', doc.revision, 'deploy-project')

    expect(result.kind).toBe('project-theme')
    expect(result.archivedTo).toBeDefined()
    expect(existsSync(join(projectDir('deploy-project'), 'deploy.md'))).toBe(false)
    expect(existsSync(result.archivedTo!)).toBe(true)
    const index = readFileSync(join(projectDir('deploy-project'), 'MEMORY.md'), 'utf8')
    expect(index).not.toContain('deploy.md')
    expect(index).toContain('项目记忆索引')
  })

  test('Given 索引没有该主题路由 When 删除 Then 直接归档文件而不改写索引', () => {
    const dir = projectDir('empty-project')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'orphan.md'), ['# 孤立主题', '', '- 只在文件里的事实', ''].join('\n'), 'utf8')
    const doc = memoryService.readMemoryDocument('orphan.md', 'empty-project')

    const result = memoryService.deleteMemoryTarget('orphan.md', doc.revision, 'empty-project')

    expect(result.archivedTo).toBeDefined()
    expect(existsSync(join(dir, 'orphan.md'))).toBe(false)
    expect(existsSync(result.archivedTo!)).toBe(true)
  })

  test('Given 全局画像 When 删除 Then 清空正文并留下可恢复快照', () => {
    const doc = memoryService.readMemoryDocument('global-profile')

    const result = memoryService.deleteMemoryTarget('global-profile', doc.revision)

    expect(result.kind).toBe('global-profile')
    expect(result.chars).toBe(0)
    expect(result.snapshotId).toBeDefined()
    expect(memoryService.readMemoryDocument('global-profile').content).toBe('')
    const history = memoryService.listMemoryHistory('global-profile')
    expect(history.length).toBeGreaterThan(0)
  })
})

describe('记忆备份导出', () => {
  test('Given 导出全部 When 构建备份 Then 含全局画像与有记忆的项目', () => {
    const bundle = memoryService.buildMemoryExportBundle({ kind: 'all' })

    expect(bundle.format).toBe('proma-memory')
    expect(bundle.version).toBe(1)
    expect(bundle.globalProfile?.content).toContain('用户使用 Bun')
    expect(bundle.projects.map((project) => project.slug)).toEqual(['deploy-project'])
    expect(bundle.projects[0]!.files.map((file) => file.target)).toEqual(['MEMORY.md', 'deploy.md'])
  })

  test('Given 导出单个项目 When 构建备份 Then 只含该项目且不含全局画像', () => {
    const bundle = memoryService.buildMemoryExportBundle({ kind: 'workspace', workspaceSlug: 'deploy-project' })

    expect(bundle.globalProfile).toBeUndefined()
    expect(bundle.projects).toHaveLength(1)
    expect(bundle.projects[0]!.name).toBe('部署项目')
  })

  test('Given 项目不存在 When 导出 Then 拒绝', () => {
    expect(() => memoryService.buildMemoryExportBundle({ kind: 'workspace', workspaceSlug: 'missing' }))
      .toThrow('项目不存在')
  })
})

describe('记忆备份导入', () => {
  function makeBundle(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      format: 'proma-memory',
      version: 1,
      exportedAt: 1,
      globalProfile: { content: '# 画像\n\n- 导入后的事实\n' },
      projects: [
        {
          name: '备份项目',
          slug: 'backup-project',
          files: [
            { target: 'MEMORY.md', content: '# 项目记忆索引\n\n- [主题](topic.md)\n' },
            { target: 'topic.md', content: '# 主题\n\n- 导入主题事实\n' },
          ],
        },
      ],
      ...overrides,
    }
  }

  test('Given 合法备份 When 导入项目 Then 先写主题再写索引并可覆盖同名文件', () => {
    const input = memoryService.normalizeMemoryImportBundle(makeBundle())

    const result = memoryService.applyMemoryImportBundle({
      bundle: input,
      destination: { kind: 'workspace', workspaceSlug: 'empty-project' },
    })

    expect(result.success).toBe(true)
    expect(result.imported.sort()).toEqual(['MEMORY.md', 'topic.md'])
    expect(readFileSync(join(projectDir('empty-project'), 'topic.md'), 'utf8')).toContain('导入主题事实')
    expect(readFileSync(join(projectDir('empty-project'), 'MEMORY.md'), 'utf8')).toContain('topic.md')
  })

  test('Given 目标已有相同正文 When 再次导入 Then 计为未变化而不是重复写快照', () => {
    const bundle = memoryService.normalizeMemoryImportBundle(makeBundle())
    memoryService.applyMemoryImportBundle({
      bundle,
      destination: { kind: 'workspace', workspaceSlug: 'empty-project' },
    })

    const second = memoryService.applyMemoryImportBundle({
      bundle,
      destination: { kind: 'workspace', workspaceSlug: 'empty-project' },
    })

    expect(second.imported).toEqual([])
    expect(second.unchanged.sort()).toEqual(['MEMORY.md', 'topic.md'])
  })

  test('Given 合法备份 When 导入全局画像 Then 更新全局文件', () => {
    const bundle = memoryService.normalizeMemoryImportBundle(makeBundle())

    const result = memoryService.applyMemoryImportBundle({
      bundle,
      destination: { kind: 'global' },
    })

    expect(result.success).toBe(true)
    expect(result.imported).toEqual(['global-profile'])
    expect(memoryService.readMemoryDocument('global-profile').content).toContain('导入后的事实')
  })

  test('Given 路径穿越或旧画像文件名 When 校验 Then 整体拒绝', () => {
    expect(() => memoryService.normalizeMemoryImportBundle(makeBundle({
      projects: [{
        name: '坏项目',
        slug: 'bad',
        files: [{ target: '../escape.md', content: 'x' }],
      }],
    }))).toThrow('不是合法的记忆文件名')

    expect(() => memoryService.normalizeMemoryImportBundle(makeBundle({
      projects: [{
        name: '坏项目',
        slug: 'bad',
        files: [{ target: 'user_profile.md', content: 'x' }],
      }],
    }))).toThrow('旧画像文件')
  })

  test('Given 目的地项目不存在 When 导入 Then 拒绝且不写任何文件', () => {
    const bundle = memoryService.normalizeMemoryImportBundle(makeBundle())

    expect(() => memoryService.applyMemoryImportBundle({
      bundle,
      destination: { kind: 'workspace', workspaceSlug: 'missing-project' },
    })).toThrow('导入目标项目不存在')
  })

  test('Given 备份不含全局画像 When 导入到全局 Then 拒绝', () => {
    const bundle = memoryService.normalizeMemoryImportBundle(makeBundle({
      globalProfile: undefined,
      projects: [],
    }))

    expect(() => memoryService.applyMemoryImportBundle({
      bundle,
      destination: { kind: 'global' },
    })).toThrow('不包含全局画像')
  })

  test('Given 某个主题超出体积上限 When 导入 Then 不写索引，原索引逐字保持并给出错误', () => {
    const dir = projectDir('empty-project')
    mkdirSync(dir, { recursive: true })
    const originalIndex = '# 项目记忆索引\n\n- [原有](origin.md)\n'
    writeFileSync(join(dir, 'MEMORY.md'), originalIndex, 'utf8')

    const bundle = memoryService.normalizeMemoryImportBundle(makeBundle({
      projects: [{
        name: '备份项目',
        slug: 'backup-project',
        files: [
          { target: 'MEMORY.md', content: '# 项目记忆索引\n\n- [主题](topic.md)\n' },
          // 字符数未超过备份上限，但 UTF-8 字节数超过 512 KiB：只有写入阶段才会失败。
          { target: 'topic.md', content: '中'.repeat(512 * 1024) },
        ],
      }],
    }))

    const result = memoryService.applyMemoryImportBundle({
      bundle,
      destination: { kind: 'workspace', workspaceSlug: 'empty-project' },
    })

    expect(result.success).toBe(false)
    expect(result.imported).toEqual([])
    expect(result.errors.map((error) => error.target)).toContain('topic.md')
    expect(result.errors.some((error) => error.message.includes('MEMORY.md 未写入'))).toBe(true)
    // 索引必须逐字节保持原样：不能引用一个没写成功的主题。
    expect(readFileSync(join(dir, 'MEMORY.md'), 'utf8')).toBe(originalIndex)
    expect(existsSync(join(dir, 'topic.md'))).toBe(false)
  })

  test('Given Windows 大小写别名 When 导入 Memory.md Then 折叠成项目索引而不是另建主题', () => {
    const bundle = memoryService.normalizeMemoryImportBundle(makeBundle({
      projects: [{
        name: '备份项目',
        slug: 'backup-project',
        files: [
          { target: 'Memory.md', content: '# 项目记忆索引\n\n- [主题](topic.md)\n' },
          { target: 'topic.md', content: '# 主题\n\n- 导入主题事实\n' },
        ],
      }],
    }))

    expect(bundle.projects[0]!.files.map((file) => file.target)).toEqual(['MEMORY.md', 'topic.md'])

    const result = memoryService.applyMemoryImportBundle({
      bundle,
      destination: { kind: 'workspace', workspaceSlug: 'empty-project' },
    })

    expect(result.success).toBe(true)
    expect([...result.imported].sort()).toEqual(['MEMORY.md', 'topic.md'])
    const index = readFileSync(join(projectDir('empty-project'), 'MEMORY.md'), 'utf8')
    expect(index).toContain('topic.md')
    // 主题列表里不会多出一个与索引同名、只差大小写的条目。
    expect(memoryService.listMemoryTargets('empty-project').map((target) => target.target))
      .toEqual(['global-profile', 'MEMORY.md', 'topic.md'])
  })

  test('Given 旧画像大小写变体 When 导入 Then 同样按旧画像拒绝', () => {
    expect(() => memoryService.normalizeMemoryImportBundle(makeBundle({
      projects: [{
        name: '坏项目',
        slug: 'bad',
        files: [{ target: 'User_Profile.md', content: 'x' }],
      }],
    }))).toThrow('旧画像文件')
  })

  test('Given 同一项目内 foo.md 与 FOO.md When 校验 Then 按规范化文件名判重拒绝', () => {
    expect(() => memoryService.normalizeMemoryImportBundle(makeBundle({
      projects: [{
        name: '重名项目',
        slug: 'dup-project',
        files: [
          { target: 'foo.md', content: 'a' },
          { target: 'FOO.md', content: 'b' },
        ],
      }],
    }))).toThrow('重复的记忆目标')
  })
})

describe('索引与旧画像别名保护', () => {
  test('Given 项目已有索引 When 以 Memory.md 作为目标写入 Then 拒绝且索引正文不变', () => {
    const index = memoryService.readMemoryDocument(memoryService.PROJECT_INDEX_TARGET, 'deploy-project')

    expect(() => memoryService.updateMemory({
      target: 'Memory.md',
      revision: index.revision,
      summary: '试图用别名覆盖索引',
      content: '# 被覆盖\n',
    }, 'deploy-project')).toThrow('项目索引')

    expect(memoryService.readMemoryDocument(memoryService.PROJECT_INDEX_TARGET, 'deploy-project').content)
      .toBe(index.content)
  })

  test('Given 旧画像文件 When 以 User_Profile.md 删除 Then 拒绝，迁移来源仍在', () => {
    const legacyPath = join(projectDir('deploy-project'), 'user-profile.md')
    writeFileSync(legacyPath, '# 旧画像\n\n- 待迁移事实\n', 'utf8')

    expect(() => memoryService.deleteMemoryTarget('User_Profile.md', 'a'.repeat(64), 'deploy-project'))
      .toThrow('旧画像文件')
    expect(readFileSync(legacyPath, 'utf8')).toContain('待迁移事实')
  })
})

describe('主题路由精确匹配', () => {
  const routeIndex = [
    '# 项目记忆索引',
    '',
    '- [部署](foo.md) — 主主题',
    '- [同类](myfoo.md) — 名字相近的主题',
    '- [说明](bar.md) — 归档 foo.md 之前先看这份说明',
    '- [尖括号](<foo.md>) — 同一主题的另一种写法',
    '',
  ].join('\n')

  test('Given 索引同时有 foo.md、myfoo.md 与正文提及 When 剥离 foo.md Then 只删真正的链接行', () => {
    const next = memoryService.stripThemeRouteFromIndex(routeIndex, 'foo.md')

    expect(next).not.toContain('[部署](foo.md)')
    expect(next).not.toContain('<foo.md>')
    expect(next).toContain('[同类](myfoo.md)')
    // 正文提到 foo.md 但链接指向 bar.md 的行不是路由，必须保留。
    expect(next).toContain('[说明](bar.md)')
  })

  test('Given 索引只有 myfoo.md 的链接 When 判断 foo.md 是否存在路由 Then 判定为没有', () => {
    const index = '# 项目记忆索引\n\n- [同类](myfoo.md)\n- 归档说明：正文提到 foo.md 但没有链接\n'

    expect(memoryService.hasThemeRouteInIndex(index, 'foo.md')).toBe(false)
    expect(memoryService.hasThemeRouteInIndex(index, 'myfoo.md')).toBe(true)
    expect(memoryService.stripThemeRouteFromIndex(index, 'foo.md')).toBe(index)
  })

  test('Given 链接大小写与目标不同 When 剥离 Then 视为同一主题', () => {
    const next = memoryService.stripThemeRouteFromIndex('# 索引\n\n- [部署](<Foo.MD>)\n', 'foo.md')

    expect(next).not.toContain('Foo.MD')
  })

  test('Given 索引只保留 myfoo.md 入口 When 归档 foo.md Then 允许归档且不动其他入口', () => {
    const dir = projectDir('deploy-project')
    writeFileSync(join(dir, 'foo.md'), '# foo\n\n- foo 事实\n', 'utf8')
    writeFileSync(join(dir, 'myfoo.md'), '# myfoo\n\n- myfoo 事实\n', 'utf8')
    const nextIndex = '# 项目记忆索引\n\n- [同类](myfoo.md) — 名字相近的主题\n'
    writeFileSync(join(dir, 'MEMORY.md'), nextIndex, 'utf8')
    const theme = memoryService.readMemoryDocument('foo.md', 'deploy-project')
    const index = memoryService.readMemoryDocument(memoryService.PROJECT_INDEX_TARGET, 'deploy-project')

    const result = memoryService.archiveMemoryTheme(
      'deploy-project',
      'foo.md',
      theme.revision,
      index.revision,
      nextIndex,
    )

    expect(existsSync(join(dir, 'foo.md'))).toBe(false)
    expect(existsSync(result.archivedTo)).toBe(true)
    expect(readFileSync(join(dir, 'MEMORY.md'), 'utf8')).toBe(nextIndex)
    expect(existsSync(join(dir, 'myfoo.md'))).toBe(true)
  })

  test('Given 新索引仍链到 foo.md When 归档 Then 拒绝且文件留在原位', () => {
    const dir = projectDir('deploy-project')
    writeFileSync(join(dir, 'foo.md'), '# foo\n\n- foo 事实\n', 'utf8')
    const theme = memoryService.readMemoryDocument('foo.md', 'deploy-project')
    const index = memoryService.readMemoryDocument(memoryService.PROJECT_INDEX_TARGET, 'deploy-project')

    expect(() => memoryService.archiveMemoryTheme(
      'deploy-project',
      'foo.md',
      theme.revision,
      index.revision,
      '# 项目记忆索引\n\n- [部署](foo.md) — 主主题\n',
    )).toThrow('仍保留')
    expect(existsSync(join(dir, 'foo.md'))).toBe(true)
  })

  test('Given 索引同时有 foo.md 与 myfoo.md When 从设置页删除 foo.md Then 只移除 foo 入口', () => {
    const dir = projectDir('deploy-project')
    writeFileSync(join(dir, 'foo.md'), '# foo\n\n- foo 事实\n', 'utf8')
    writeFileSync(join(dir, 'myfoo.md'), '# myfoo\n\n- myfoo 事实\n', 'utf8')
    writeFileSync(join(dir, 'MEMORY.md'), [
      '# 项目记忆索引',
      '',
      '- [部署](foo.md) — 主主题',
      '- [同类](myfoo.md) — 名字相近的主题',
      '',
    ].join('\n'), 'utf8')
    const theme = memoryService.readMemoryDocument('foo.md', 'deploy-project')

    const result = memoryService.deleteMemoryTarget('foo.md', theme.revision, 'deploy-project')

    const index = readFileSync(join(dir, 'MEMORY.md'), 'utf8')
    expect(index).not.toContain('[部署](foo.md)')
    expect(index).toContain('[同类](myfoo.md)')
    expect(existsSync(join(dir, 'myfoo.md'))).toBe(true)
    expect(existsSync(result.archivedTo!)).toBe(true)
  })

  test('Given 索引提到 foo.md 但链接到 bar.md When 删除 foo.md Then 视为无路由，只归档文件不改索引', () => {
    const dir = projectDir('deploy-project')
    writeFileSync(join(dir, 'foo.md'), '# foo\n\n- foo 事实\n', 'utf8')
    const originalIndex = '# 项目记忆索引\n\n- [说明](bar.md) — 归档 foo.md 之前先看这份说明\n'
    writeFileSync(join(dir, 'MEMORY.md'), originalIndex, 'utf8')
    const theme = memoryService.readMemoryDocument('foo.md', 'deploy-project')

    const result = memoryService.deleteMemoryTarget('foo.md', theme.revision, 'deploy-project')

    expect(readFileSync(join(dir, 'MEMORY.md'), 'utf8')).toBe(originalIndex)
    expect(existsSync(join(dir, 'foo.md'))).toBe(false)
    expect(existsSync(result.archivedTo!)).toBe(true)
  })
})

describe('当前项目检索字段', () => {
  test('Given 当前项目检索 When 同时命中项目与全局 Then 项目命中带 slug 与项目名，全局命中不带', () => {
    const hits = memoryService.searchMemory('Bun', 'deploy-project', 20)
    const projectHit = hits.find((hit) => hit.target === 'deploy.md')
    const globalHit = hits.find((hit) => hit.target === 'global-profile')

    expect(projectHit).toBeDefined()
    expect(projectHit!.workspaceSlug).toBe('deploy-project')
    expect(projectHit!.projectName).toBe('部署项目')

    expect(globalHit).toBeDefined()
    // 全局命中保持无归属，界面才能用「有 slug 即项目命中」区分两层。
    expect(globalHit!.workspaceSlug).toBeUndefined()
    expect(globalHit!.projectName).toBeUndefined()
  })
})
