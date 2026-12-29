import { describe, expect, test } from 'bun:test'
import {
  appendSectionEntry,
  countMemoryListEntries,
  deleteSectionEntry,
  moveSectionEntry,
  parseMemoryDocument,
  serializeMemoryDocument,
  updateSectionEntry,
} from './memory-document-entries'

const SAMPLE_PROFILE = `# 全局用户画像

此文件记录跨项目稳定偏好。

## 事实

- 操作系统为 Windows 11，默认终端为 PowerShell 5.1。
- 偏好简洁、低干扰的界面布局。
  - 避免冗长说明文字。

## 约束

- 提交前需要通过 typecheck 与单元测试。
`

describe('memory-document-entries 按条目解析与序列化', () => {
  test('Given 标准记忆 Markdown When 解析 Then 保留前言、分组标题与含续行的列表条目', () => {
    const sections = parseMemoryDocument(SAMPLE_PROFILE)
    expect(sections).toHaveLength(3)
    expect(sections[0]?.headingLine).toBe('')
    expect(sections[0]?.entries).toHaveLength(2)
    expect(sections[1]?.headingLine).toBe('## 事实')
    expect(sections[1]?.title).toBe('事实')
    expect(sections[1]?.entries).toHaveLength(2)
    expect(sections[1]?.entries[1]?.text).toContain('避免冗长说明文字。')
    expect(sections[2]?.headingLine).toBe('## 约束')
    expect(countMemoryListEntries(sections)).toBe(3)
  })

  test('Given 解析结果 When 编辑单条并序列化 Then 仅变更目标条目且不破坏其它分组', () => {
    const sections = parseMemoryDocument(SAMPLE_PROFILE)
    const facts = sections[1]!
    const updated = updateSectionEntry(sections, facts.id, facts.entries[0]!.id, '操作系统为 Windows 11。')
    const output = serializeMemoryDocument(updated)
    expect(output).toContain('# 全局用户画像')
    expect(output).toContain('- 操作系统为 Windows 11。')
    expect(output).toContain('  - 避免冗长说明文字。')
    expect(output).toContain('## 约束\n\n- 提交前需要通过 typecheck 与单元测试。')
  })

  test('Given 脚手架空占位段落 When 新增第一条记忆 Then 自动替换占位句', () => {
    const scaffold = `# 项目记忆索引\n\n## 主题\n\n暂无已确认的项目记忆。\n`
    const sections = parseMemoryDocument(scaffold)
    const added = appendSectionEntry(sections, sections[1]!.id, '[[architecture]] — 系统分层约定')
    const output = serializeMemoryDocument(added)
    expect(output).not.toContain('暂无已确认的项目记忆。')
    expect(output).toContain('## 主题\n\n- [[architecture]] — 系统分层约定')
  })

  test('Given 分组内多条记忆 When 上移、下移与删除 Then 顺序与内容准确更新', () => {
    const sections = parseMemoryDocument(`## 事实\n\n- 第一条\n- 第二条\n- 第三条\n`)
    const sec = sections[0]!
    const moved = moveSectionEntry(sections, sec.id, sec.entries[1]!.id, 'up')
    expect(moved[0]!.entries.map((e) => e.text)).toEqual(['第二条', '第一条', '第三条'])
    const deleted = deleteSectionEntry(moved, sec.id, moved[0]!.entries[2]!.id)
    expect(serializeMemoryDocument(deleted)).toBe('## 事实\n\n- 第二条\n- 第一条\n')
  })

  test('Given 包含围栏代码块的内容 When 解析并序列化 Then 不误拆分代码块内的井号与列表符号', () => {
    const md = `## 备注\n\n\`\`\`bash\n# 注释不是标题\n- 不是列表项\n\`\`\`\n\n- 真实条目\n`
    const sections = parseMemoryDocument(md)
    expect(sections).toHaveLength(1)
    expect(sections[0]!.entries).toHaveLength(2)
    expect(sections[0]!.entries[0]!.isListItem).toBe(false)
    expect(sections[0]!.entries[1]!.isListItem).toBe(true)
    expect(serializeMemoryDocument(sections)).toContain('# 注释不是标题\n- 不是列表项')
  })
})
