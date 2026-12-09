import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const rendererRoot = join(import.meta.dir, '..')
const appShellDirectory = join(rendererRoot, 'components/app-shell')

describe('侧栏「新建任务」防压缩布局', () => {
  test('Given 侧栏最窄档 When 检查 Then 拖拽下限与展开态 minWidth 都是 260', () => {
    const shell = readFileSync(join(appShellDirectory, 'AppShell.tsx'), 'utf8')
    const sidebar = readFileSync(join(appShellDirectory, 'LeftSidebar.tsx'), 'utf8')

    expect(shell).toContain('const MIN_LEFT_SIDEBAR_WIDTH = 260')
    expect(sidebar).toContain('minWidth: 260')
  })

  test('Given 新建任务按钮 When 检查 Then 文字不折行且内联键帽按宽度条件渲染', () => {
    const sidebar = readFileSync(join(appShellDirectory, 'LeftSidebar.tsx'), 'utf8')

    expect(sidebar).toContain('<span className="whitespace-nowrap">新建任务</span>')
    expect(sidebar).toContain('panelWidth >= 280 &&')
  })

  test('Given 非 macOS 侧栏 When 检查 Then 顶部不预留拖拽空白，操作行顶着标题栏', () => {
    const sidebar = readFileSync(join(appShellDirectory, 'LeftSidebar.tsx'), 'utf8')

    // 旧的平台三元留白已移除，拖拽条与红绿灯避让仅 macOS 渲染
    expect(sidebar).not.toContain("isMac ? 'h-[30px]' : 'h-1'")
    expect(sidebar).not.toContain('isMac ? "h-[50px]" : "h-2"')
    expect(sidebar).toContain('SIDEBAR_DRAG_STRIP_HEIGHT.expandedMac')
    expect(sidebar).toContain("isMac && 'pt-3'")
  })
})

describe('左侧固定图标列与项目面板', () => {
  test('Given 图标列 When 检查 Then MCP 与 Skills 是独立入口', () => {
    const sidebar = readFileSync(join(appShellDirectory, 'LeftSidebar.tsx'), 'utf8')

    expect(sidebar).toContain('label="MCP"')
    expect(sidebar).toContain('label="Skills"')
    expect(sidebar).not.toContain('label="MCP / Skills"')
  })

  test('Given 图标列 When 检查 Then 折叠、工具、管理与设置入口都固定在列内', () => {
    const sidebar = readFileSync(join(appShellDirectory, 'LeftSidebar.tsx'), 'utf8')

    for (const label of ['Todo', '日程', 'Obsidian', '项目记忆', '定时任务', '设置']) {
      expect(sidebar).toContain(`label="${label}"`)
    }
    expect(sidebar).toContain('aria-label="收起项目列表"')
    expect(sidebar).toContain('aria-label="展开项目列表"')
  })

  test('Given 项目与会话面板 When 检查 Then 它位于图标列右侧并可独立收放', () => {
    const sidebar = readFileSync(join(appShellDirectory, 'LeftSidebar.tsx'), 'utf8')

    expect(sidebar).toContain('width: SIDEBAR_RAIL_WIDTH')
    expect(sidebar).toContain('width: panelWidth')
  })
})

describe('侧栏顶端固定区（智能会话与「项目」标题行）', () => {
  const sidebar = readFileSync(join(appShellDirectory, 'LeftSidebar.tsx'), 'utf8')

  test('Given 活跃视图 When 组织列表行 Then 顶端区与滚动区按分界线切成三段', () => {
    expect(sidebar).toContain('const pinnedZoneRowCount = rows.length')
    expect(sidebar).toContain('const fixedZoneRowCount = rows.length')
    expect(sidebar).toContain('pinnedRows: rows.slice(0, pinnedZoneRowCount)')
    expect(sidebar).toContain('projectHeadingRows: rows.slice(pinnedZoneRowCount, fixedZoneRowCount)')
    expect(sidebar).toContain('projectRows: rows.slice(fixedZoneRowCount)')
  })

  test('Given 活跃视图 When 渲染 Then 原生滚动容器只装普通项目行', () => {
    const scrollBlock = sidebar.match(
      /<SidebarScrollBoundary key="agent-active-boundary">[\s\S]*?<\/SidebarScrollBoundary>/,
    )?.[0] ?? ''

    expect(scrollBlock).toContain('agentActiveRowSections.projectRows.map')
    expect(scrollBlock).not.toContain('pinnedRows')
    expect(scrollBlock).not.toContain('projectHeadingRows')
  })

  test('Given 顶端固定区 When 检查 Then 它渲染在滚动容器之前且不会被顶掉', () => {
    const pinnedIndex = sidebar.indexOf('agentActiveRowSections.pinnedRows.map')
    const headingIndex = sidebar.indexOf('agentActiveRowSections.projectHeadingRows.map')
    const boundaryIndex = sidebar.indexOf('<SidebarScrollBoundary key="agent-active-boundary">')

    expect(pinnedIndex).toBeGreaterThan(-1)
    expect(headingIndex).toBeGreaterThan(pinnedIndex)
    expect(headingIndex).toBeLessThan(boundaryIndex)
    // 「项目」标题行不收缩；智能会话/置顶区过高时退化为自身内部滚动
    expect(sidebar).toMatch(/<SidebarPinnedZone[\s\S]{0,200}className="shrink-0 titlebar-no-drag px-2"/)
    expect(sidebar).toMatch(/<SidebarPinnedZone[\s\S]{0,240}className="max-h-\[55%\] min-h-0 shrink overflow-y-auto scrollbar-thin titlebar-no-drag px-2"/)
  })

  test('Given 顶端固定区不溢出 When 在它上面滚滚轮 Then 增量转交给项目列表', () => {
    // 自身已溢出时不转交，避免两段同时动
    expect(sidebar).toContain('if (!zone || zone.scrollHeight - zone.clientHeight > 1) return')
    expect(sidebar).toContain('projectList.scrollTop += delta')
    expect(sidebar).toContain('ref={agentActiveProjectListRef}')
    // 两段固定区都必须走转交容器，不能回到普通 div
    expect(sidebar.match(/<SidebarPinnedZone/g)?.length).toBe(2)
  })
})
