import assert from 'node:assert/strict'
import test from 'node:test'
import { failedCalls, isDirectRead, readTargets } from '../src/read-targets.ts'

test('isDirectRead and failedCalls identify read tools and failed calls', () => {
  assert.equal(isDirectRead('read'), true)
  assert.equal(isDirectRead('read_file'), true)
  assert.equal(isDirectRead('write'), false)
  assert.equal(isDirectRead('bash'), false)

  const failed = failedCalls([
    { toolCallId: 'c1', isError: true },
    { toolCallId: 'c2', isError: false },
    { resultErrors: { c3: 'ENOENT' } },
  ])
  assert.equal(failed.has('c1'), true)
  assert.equal(failed.has('c2'), false)
  assert.equal(failed.has('c3'), true)
})

test('readTargets extracts POSIX, Windows drive and UNC paths while ignoring writes and non-read commands', () => {
  const files = new Set<string>()
  readTargets('read', JSON.stringify({ file_path: 'D:\\workspace\\src\\app.ts' }), undefined, files)
  assert.ok(files.has('D:/workspace/src/app.ts'))

  const uncFiles = new Set<string>()
  readTargets('bash', JSON.stringify({ command: 'cat \\\\server\\share\\notes.txt' }), undefined, uncFiles)
  assert.ok(uncFiles.has('//server/share/notes.txt'))

  const ignored = new Set<string>()
  readTargets('write', JSON.stringify({ file_path: '/src/secret.ts' }), undefined, ignored)
  readTargets('bash', JSON.stringify({ command: 'rm -rf /tmp/foo && echo /tmp/bar' }), undefined, ignored)
  readTargets('bash', JSON.stringify({ command: 'sed -i s/a/b/ /src/file.ts' }), undefined, ignored)
  readTargets('bash', JSON.stringify({ command: 'git status' }), undefined, ignored)
  assert.equal(ignored.size, 0)
})

test('readTargets detects archive reads and skips Live Compact self-recall tools', () => {
  const targets = readTargets(
    'bash',
    JSON.stringify({ command: 'cat /tmp/session/.penro/history.txt /tmp/session/.penro/tool-out/abc.txt' }),
    '/tmp/session/.penro',
  )
  assert.deepEqual(targets, ['history.txt', 'tool-out/abc.txt'])

  const spineTargets = readTargets(
    'bash',
    JSON.stringify({ command: 'cat /tmp/s/session.jsonl.spine.jsonl' }),
  )
  assert.deepEqual(spineTargets, ['session.jsonl.spine.jsonl'])

  assert.deepEqual(readTargets('spine_recall', JSON.stringify({ ref: 'ingress:c1' })), [])
  assert.deepEqual(readTargets('live_compact_context', JSON.stringify({ action: 'read' })), [])
})
