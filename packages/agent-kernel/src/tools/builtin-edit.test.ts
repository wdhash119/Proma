import { describe, expect, test } from 'bun:test'
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { createEditTool } from './builtin/edit.ts'
import { applyEditsToContent } from './builtin/edit-engine.ts'
import { LocalWorkspaceBackend } from './local-backend.ts'
import { createTempWorkspace } from './test-helpers.ts'

const context = { toolCallId: 'edit-call' }

describe('edit 引擎与工具', () => {
  test('Given 单块精确替换 When 通过工具执行 Then 写回文件并返回统一 diff details', async () => {
    const workspace = await createTempWorkspace()
    try {
      const backend = new LocalWorkspaceBackend({ cwd: workspace.dir })
      await backend.writeFile('file.ts', 'const a = 1\nconst b = 2\n')
      const edit = createEditTool(backend)
      const result = await edit.execute({
        path: 'file.ts',
        edits: [{ oldText: 'const a = 1', newText: 'const a = 10' }],
      }, context)
      const content = await fs.readFile(path.join(workspace.dir, 'file.ts'), 'utf-8')
      expect(content).toBe('const a = 10\nconst b = 2\n')
      const first = result.content[0]
      expect(first?.type === 'text' ? first.text : '').toContain('成功替换 1 个文本块')
      const details = result.details as { diff?: string; firstChangedLine?: number; path?: string } | undefined
      expect(details?.diff).toContain('--- a/')
      expect(details?.diff).toContain('+++ b/')
      expect(details?.diff).toContain('@@')
      expect(details?.diff).toContain('-const a = 1')
      expect(details?.diff).toContain('+const a = 10')
      expect(details?.firstChangedLine).toBe(1)
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given 多块不相交编辑 When 执行 Then 所有 edits 都针对原始内容生效', async () => {
    const workspace = await createTempWorkspace()
    try {
      const backend = new LocalWorkspaceBackend({ cwd: workspace.dir })
      await backend.writeFile('multi.txt', 'alpha\nbeta\ngamma\ndelta\n')
      const edit = createEditTool(backend)
      const result = await edit.execute({
        path: 'multi.txt',
        edits: [
          { oldText: 'alpha', newText: 'ALPHA' },
          { oldText: 'gamma', newText: 'GAMMA' },
        ],
      }, context)
      expect(await fs.readFile(path.join(workspace.dir, 'multi.txt'), 'utf-8'))
        .toBe('ALPHA\nbeta\nGAMMA\ndelta\n')
      const details = result.details as { diff?: string } | undefined
      expect(details?.diff).toContain('-alpha')
      expect(details?.diff).toContain('+ALPHA')
      expect(details?.diff).toContain('-gamma')
      expect(details?.diff).toContain('+GAMMA')
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given CRLF 文件 When 编辑 Then 保持 CRLF 行尾不被破坏', async () => {
    const workspace = await createTempWorkspace()
    try {
      const backend = new LocalWorkspaceBackend({ cwd: workspace.dir })
      await backend.writeFile('crlf.txt', Buffer.from('one\r\ntwo\r\nthree\r\n', 'utf-8'))
      const edit = createEditTool(backend)
      await edit.execute({
        path: 'crlf.txt',
        edits: [{ oldText: 'two', newText: 'TWO' }],
      }, context)
      const raw = await fs.readFile(path.join(workspace.dir, 'crlf.txt'), 'utf-8')
      expect(raw).toBe('one\r\nTWO\r\nthree\r\n')
      expect(raw.replace(/\r\n/g, '')).not.toContain('\n')
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given 带 BOM 文件 When 编辑 Then 保留 BOM 前缀', async () => {
    const workspace = await createTempWorkspace()
    try {
      const backend = new LocalWorkspaceBackend({ cwd: workspace.dir })
      await backend.writeFile('bom.txt', Buffer.from('\uFEFFhello world\n', 'utf-8'))
      const edit = createEditTool(backend)
      await edit.execute({
        path: 'bom.txt',
        edits: [{ oldText: 'world', newText: 'proma' }],
      }, context)
      const raw = await fs.readFile(path.join(workspace.dir, 'bom.txt'), 'utf-8')
      expect(raw.startsWith('\uFEFF')).toBe(true)
      expect(raw).toBe('\uFEFFhello proma\n')
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given 智能引号/行尾空白差异 When 模糊匹配编辑 Then 成功匹配并替换', () => {
    const file = 'const msg = \u201Chello\u201D  \nconst other = 1\n'
    const outcome = applyEditsToContent(file, [
      { oldText: 'const msg = "hello"', newText: 'const msg = "world"' },
    ], 'fuzzy.ts')
    expect(outcome.content).toBe('const msg = "world"\nconst other = 1\n')
    expect(outcome.diff).toContain('+const msg = "world"')
  })

  test('Given oldText 缩进与文件不同 When 编辑 Then 缩进容错并按原行缩进重排 newText', () => {
    const file = [
      'function f() {',
      '    if (ok) {',
      '        run()',
      '    }',
      '}',
      '',
    ].join('\n')
    const outcome = applyEditsToContent(file, [
      {
        oldText: '  if (ok) {\n      run()\n  }',
        newText: '  if (ok) {\n      stop()\n  }',
      },
    ], 'indent.ts')
    expect(outcome.content).toBe([
      'function f() {',
      '    if (ok) {',
      '        stop()',
      '    }',
      '}',
      '',
    ].join('\n'))
  })

  test('Given 重复命中/重叠/未找到/空 oldText/无变化 When 编辑 Then 抛出明确错误', () => {
    expect(() => applyEditsToContent('same\nsame\n', [
      { oldText: 'same', newText: 'x' },
    ], 'dup.txt')).toThrow('2 处匹配')

    expect(() => applyEditsToContent('abcdefgh', [
      { oldText: 'abc', newText: 'X' },
      { oldText: 'cde', newText: 'Y' },
    ], 'overlap.txt')).toThrow('重叠')

    expect(() => applyEditsToContent('hello world', [
      { oldText: 'not-exist', newText: 'x' },
    ], 'missing.txt')).toThrow('找不到')

    expect(() => applyEditsToContent('hello', [
      { oldText: '', newText: 'x' },
    ], 'empty.txt')).toThrow('不能为空')

    expect(() => applyEditsToContent('same text', [
      { oldText: 'same text', newText: 'same text' },
    ], 'nochange.txt')).toThrow('未产生任何变化')
  })

  test('Given 多块编辑中第二块缺失 When 编辑 Then 报错且不产生文件变更', () => {
    const file = 'alpha\nbeta\n'
    expect(() => applyEditsToContent(file, [
      { oldText: 'alpha', newText: 'A' },
      { oldText: 'missing', newText: 'M' },
    ], 'partial.txt')).toThrow('edits[1]')
  })
})
