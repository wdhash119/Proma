import { describe, expect, test } from 'bun:test'
import {
  canDropFilePanelItemsIntoDir,
  clearFilePanelDragData,
  filterRedundantNestedDragItems,
  getFilePanelDragData,
  getParentDirPath,
  hasFilePanelDragData,
  isDescendantPath,
  isSamePath,
  setFilePanelDragData,
  type FilePanelDragItem,
} from './file-panel-drag'

describe('file-panel-drag 路径与投放校验', () => {
  test('isSamePath 正确处理斜杠方向、尾部斜杠与 Windows 大小写', () => {
    expect(isSamePath('D:\\workspace\\proj\\a.txt', 'd:/workspace/proj/a.txt')).toBe(true)
    expect(isSamePath('/tmp/project/sub/', '/tmp/project/sub')).toBe(true)
    expect(isSamePath('/tmp/project/a', '/tmp/project/b')).toBe(false)
  })

  test('isDescendantPath 区分真正子路径与前缀碰撞', () => {
    expect(isDescendantPath('D:\\proj\\src', 'D:\\proj\\src\\sub\\a.ts')).toBe(true)
    expect(isDescendantPath('D:\\proj\\src', 'D:\\proj\\src')).toBe(false)
    expect(isDescendantPath('D:\\proj\\src', 'D:\\proj\\src-backup\\a.ts')).toBe(false)
  })

  test('getParentDirPath 支持 Windows 与 POSIX 路径', () => {
    expect(getParentDirPath('D:\\workspace\\session\\report.md')).toBe('D:\\workspace\\session')
    expect(getParentDirPath('C:\\foo')).toBe('C:\\')
    expect(getParentDirPath('/home/user/project/file.txt')).toBe('/home/user/project')
  })

  test('filterRedundantNestedDragItems 移除已被父目录覆盖的子项', () => {
    const items: FilePanelDragItem[] = [
      { path: 'D:\\sess\\docs', name: 'docs', isDirectory: true, scope: 'session' },
      { path: 'D:\\sess\\docs\\a.md', name: 'a.md', isDirectory: false, scope: 'session' },
      { path: 'D:\\sess\\docs\\nested', name: 'nested', isDirectory: true, scope: 'session' },
      { path: 'D:\\sess\\notes.txt', name: 'notes.txt', isDirectory: false, scope: 'session' },
    ]
    const filtered = filterRedundantNestedDragItems(items)
    expect(filtered.map((item) => item.name)).toEqual(['docs', 'notes.txt'])
  })

  test('canDropFilePanelItemsIntoDir 允许跨会话/项目移动及不同目录移动', () => {
    const sessionFile: FilePanelDragItem = {
      path: 'D:\\proma\\sessions\\s1\\draft.md',
      name: 'draft.md',
      isDirectory: false,
      scope: 'session',
    }
    expect(canDropFilePanelItemsIntoDir([sessionFile], 'D:\\proma\\project')).toBe(true)
    expect(canDropFilePanelItemsIntoDir([sessionFile], 'D:\\proma\\sessions\\s1\\archive')).toBe(true)
  })

  test('canDropFilePanelItemsIntoDir 拒绝拖入原地父目录', () => {
    const file: FilePanelDragItem = {
      path: 'D:\\proma\\project\\a.txt',
      name: 'a.txt',
      isDirectory: false,
      scope: 'project',
    }
    expect(canDropFilePanelItemsIntoDir([file], 'D:\\proma\\project')).toBe(false)
  })

  test('canDropFilePanelItemsIntoDir 拒绝将文件夹拖入自身或其子目录', () => {
    const folder: FilePanelDragItem = {
      path: 'D:\\proma\\project\\src',
      name: 'src',
      isDirectory: true,
      scope: 'project',
    }
    expect(canDropFilePanelItemsIntoDir([folder], 'D:\\proma\\project\\src')).toBe(false)
    expect(canDropFilePanelItemsIntoDir([folder], 'D:\\proma\\project\\src\\components')).toBe(false)
    expect(canDropFilePanelItemsIntoDir([folder], 'D:\\proma\\project\\other')).toBe(true)
  })
})

function createFakeDataTransfer(initial: Record<string, string> = {}, forcedTypes?: string[]) {
  const data = new Map(Object.entries(initial))
  return {
    get types(): string[] {
      return forcedTypes ?? [...data.keys()]
    },
    effectAllowed: 'uninitialized',
    setData(type: string, value: string): void {
      data.set(type, value)
    },
    getData(type: string): string {
      return data.get(type) ?? ''
    },
  }
}

const PANEL_MIME = 'application/x-proma-file-panel'

describe('拖拽快照与外部文件拖放隔离', () => {
  test('Given 面板拖拽快照残留 When 系统文件拖入 Then 不误判为面板拖拽', () => {
    clearFilePanelDragData()
    const panelTransfer = createFakeDataTransfer()
    setFilePanelDragData(panelTransfer as unknown as DataTransfer, [
      { path: 'D:\\proj\\a.txt', name: 'a.txt', isDirectory: false, scope: 'project' },
    ])
    // 模拟源行卸载未触发 dragend，快照仍残留在模块级变量中。
    const osTransfer = createFakeDataTransfer({ Files: '' }, ['Files'])
    expect(hasFilePanelDragData(osTransfer as unknown as DataTransfer)).toBe(false)
    expect(getFilePanelDragData(osTransfer as unknown as DataTransfer)).toBeNull()
    // 真实面板投放仍可从 MIME 载荷读取。
    expect(getFilePanelDragData(panelTransfer as unknown as DataTransfer)?.[0]?.path).toBe('D:\\proj\\a.txt')
    clearFilePanelDragData()
  })

  test('Given 宿主隐藏 getData 但声明面板 MIME When 读取 Then 允许回退快照', () => {
    clearFilePanelDragData()
    setFilePanelDragData(createFakeDataTransfer() as unknown as DataTransfer, [
      { path: 'D:\\proj\\b.txt', name: 'b.txt', isDirectory: false, scope: 'project' },
    ])
    const hidden = createFakeDataTransfer({}, [PANEL_MIME])
    expect(hasFilePanelDragData(hidden as unknown as DataTransfer)).toBe(true)
    expect(getFilePanelDragData(hidden as unknown as DataTransfer)?.[0]?.path).toBe('D:\\proj\\b.txt')
    clearFilePanelDragData()
  })
})
