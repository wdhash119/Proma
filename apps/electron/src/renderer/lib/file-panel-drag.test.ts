import { describe, expect, test } from 'bun:test'
import {
  canDropFilePanelItemsIntoDir,
  filterRedundantNestedDragItems,
  getParentDirPath,
  isDescendantPath,
  isSamePath,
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
