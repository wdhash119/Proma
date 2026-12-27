import assert from 'node:assert/strict'
import test from 'node:test'
import {
  callCommand,
  callFilePath,
  estimateTokens,
  exitCodeOf,
  isToolFailure,
  safeSliceEnd,
  safeSliceStart,
} from '../src/text-utils.ts'

test('safeSliceStart and safeSliceEnd never split UTF-16 surrogate pairs', () => {
  const emoji = '😀'
  assert.equal(safeSliceStart(`ab${emoji}cd`, 3), 'ab')
  assert.equal(safeSliceStart(`ab${emoji}cd`, 4), `ab${emoji}`)
  assert.equal(safeSliceEnd(`ab${emoji}cd`, 3), 'cd')
  assert.equal(safeSliceEnd(`ab${emoji}cd`, 4), `${emoji}cd`)
  assert.equal(safeSliceStart('hello', 0), '')
  assert.equal(safeSliceEnd('hello', 0), '')
  assert.equal(safeSliceStart('hello', 100), 'hello')
})

test('estimateTokens uses Latin-1 fast path and counts CJK densely', () => {
  assert.equal(estimateTokens(''), 0)
  assert.equal(estimateTokens('abcd'), 1)
  assert.equal(estimateTokens('hello world'), 3)
  assert.equal(estimateTokens('你好世界'), Math.ceil(4 / 1.5))
  assert.ok(estimateTokens('こんにちは') > estimateTokens('hello'))
})

test('exitCodeOf and isToolFailure detect errors across formats', () => {
  assert.equal(exitCodeOf('ok\n[exit code: 0]'), 0)
  assert.equal(exitCodeOf('boom\n[exit code: 2]'), 2)
  assert.equal(exitCodeOf('done\n[Command finished with exit code 137]'), 137)
  assert.equal(exitCodeOf('exit_code=1'), 1)
  assert.equal(exitCodeOf('{"exitCode": 3}'), 3)
  assert.equal(exitCodeOf('plain text'), null)

  assert.equal(isToolFailure('ok', true), true)
  assert.equal(isToolFailure('[stderr]\nboom', false), true)
  assert.equal(isToolFailure('fail\n[exit code: 1]', false), true)
  assert.equal(isToolFailure('ok\n[exit code: 0]', false), false)
})

test('callCommand and callFilePath parse object and JSON string args', () => {
  assert.equal(callCommand('bash', { command: 'bun test\nsecond line' }), 'bun test')
  assert.equal(callCommand('read', '{"file_path":"/src/a.ts"}'), '/src/a.ts')
  assert.equal(callCommand('custom', 'not-json'), 'custom')
  assert.equal(callFilePath({ path: 'D:\\repo\\a.ts' }), 'D:\\repo\\a.ts')
  assert.equal(callFilePath('{"filePath":"src/b.ts"}'), 'src/b.ts')
  assert.equal(callFilePath({ other: 1 }), '')
})
