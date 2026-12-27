/**
 * Live Compact 原文存档适配器（PORTING #48）的行为测试。
 *
 * 覆盖 v1 兼容、v2 校验、重启重载、Unicode hash/bytes、撕裂尾行、冲突、容量、
 * 原子提交失败、path traversal 与只读降级。所有用例都用临时目录，不碰真实会话文件。
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  DEFAULT_RECALL_MAX_ITEM_BYTES,
  DEFAULT_RECALL_MAX_SIDECAR_BYTES,
  DEFAULT_RECALL_PAGE_MAX_TOKENS,
  formatRecallPage,
  LiveCompactRecallStore,
  recallFailureEventReason,
  recallStoreResult,
} from './live-compact-recall-store'
import { estimateLiveCompactTokens } from './live-compact-token-estimator'

const temporaryRoots: string[] = []

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

function createSessionFile(): { root: string; sessionFile: string; sidecar: string } {
  const root = mkdtempSync(join(tmpdir(), 'proma-recall-store-'))
  temporaryRoots.push(root)
  const sessionFile = join(root, 'session.jsonl')
  return { root, sessionFile, sidecar: `${sessionFile}.spine.jsonl` }
}

function item(id: string, text: string, label = `read "${id}.txt"`) {
  return { id, label, text }
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function readLines(sidecar: string): string[] {
  return readFileSync(sidecar, 'utf8').split('\n').filter((line) => line.trim().length > 0)
}

describe('原文存档适配器：v2 记录与完整性', () => {
  test('Given 新存档 When 写入 sidecar Then 记录带 version/bytes/sha256 且与原文一致', () => {
    const { sessionFile, sidecar } = createSessionFile()
    const store = new LiveCompactRecallStore()
    store.bind(sessionFile)
    const text = 'alpha widget build output'
    expect(store.putMany([item('t1', text)])).toEqual({ ok: true, stored: 1 })

    const lines = readLines(sidecar)
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0] ?? '{}')).toEqual({
      version: 2,
      id: 't1',
      label: 'read "t1.txt"',
      text,
      bytes: Buffer.byteLength(text, 'utf8'),
      sha256: sha256(text),
    })
    // 原子写只留最终文件，不留可预测的临时文件。
    expect(readdirSync(dirname(sidecar)).some((name) => name.endsWith('.tmp'))).toBe(false)
  })

  test('Given 旧 v1 记录 When 重新绑定 Then 可读且标为 legacy', () => {
    const { sessionFile, sidecar } = createSessionFile()
    writeFileSync(sidecar, `${JSON.stringify({ id: 'l1', label: 'bash "ls"', text: 'old body' })}\n`)
    const store = new LiveCompactRecallStore()
    store.bind(sessionFile)

    expect(store.get('l1')?.text).toBe('old body')
    expect(store.integrityOf('l1')).toBe('legacy')
    const result = recallStoreResult(store, 'l1')
    expect(result.found).toBe(true)
    expect(result.text).toContain('old body')
    expect(result.text).toContain('legacy')

    // 写入新条目后，legacy 条目仍按 v1 形状保存：不补算 hash，不冒充完整性证明。
    store.putMany([item('t2', 'new body')])
    const records = readLines(sidecar).map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(records.find((record) => record.id === 'l1')?.version).toBeUndefined()
    expect(records.find((record) => record.id === 't2')?.version).toBe(2)
  })

  test('Given v1 与 v2 记录同 id 同内容 When 载入 Then 幂等去重并升级为 verified', () => {
    const { sessionFile, sidecar } = createSessionFile()
    const text = 'same body'
    writeFileSync(sidecar, [
      JSON.stringify({ id: 'dup', label: 'read', text }),
      JSON.stringify({ version: 2, id: 'dup', label: 'read', text, bytes: Buffer.byteLength(text, 'utf8'), sha256: sha256(text) }),
      '',
    ].join('\n'))
    const store = new LiveCompactRecallStore()
    store.bind(sessionFile)

    expect(store.size).toBe(1)
    expect(store.get('dup')?.text).toBe(text)
    expect(store.integrityOf('dup')).toBe('verified')
  })

  test('Given 撕裂尾行 When 重新绑定 Then 前面记录照常可取', () => {
    const { sessionFile, sidecar } = createSessionFile()
    const store = new LiveCompactRecallStore()
    store.bind(sessionFile)
    store.putMany([item('keep', 'good line')])
    appendFileSync(sidecar, '{"version":2,"id":"torn"')

    const reloaded = new LiveCompactRecallStore()
    reloaded.bind(sessionFile)
    expect(reloaded.get('keep')?.text).toBe('good line')
    expect(reloaded.get('torn')).toBeUndefined()
    expect(recallStoreResult(reloaded, 'keep').found).toBe(true)
  })

  test('Given 记录里的 sha256 与原文不符 When 取回 Then 报 corrupt 且不返回内容', () => {
    const { sessionFile, sidecar } = createSessionFile()
    const tampered = 'tampered body'
    writeFileSync(sidecar, `${JSON.stringify({
      version: 2,
      id: 'x1',
      label: 'read',
      text: tampered,
      bytes: Buffer.byteLength(tampered, 'utf8'),
      sha256: sha256('original body'),
    })}\n`)

    const store = new LiveCompactRecallStore()
    store.bind(sessionFile)
    expect(store.get('x1')).toBeUndefined()
    expect(store.lookup('x1').reason).toBe('corrupt')
    const result = recallStoreResult(store, 'x1')
    expect(result.found).toBe(false)
    expect(result.reason).toBe('corrupt')
    expect(result.text).not.toContain(tampered)
  })

  test('Given 记录里的 bytes 与原文不符 When 取回 Then 同样按 corrupt 拒绝', () => {
    const { sessionFile, sidecar } = createSessionFile()
    const text = 'byte count mismatch'
    writeFileSync(sidecar, `${JSON.stringify({
      version: 2,
      id: 'x2',
      label: 'read',
      text,
      bytes: Buffer.byteLength(text, 'utf8') + 1,
      sha256: sha256(text),
    })}\n`)

    const store = new LiveCompactRecallStore()
    store.bind(sessionFile)
    expect(recallStoreResult(store, 'x2').reason).toBe('corrupt')
  })

  test('Given 已载入 legacy 记录 When 同文再次提交 Then 升级为 verified 并重写 sidecar', () => {
    const { sessionFile, sidecar } = createSessionFile()
    const text = 'legacy body that gets verified later'
    writeFileSync(sidecar, `${JSON.stringify({ id: 'lg1', label: 'read', text })}\n`)
    const store = new LiveCompactRecallStore()
    store.bind(sessionFile)
    expect(store.integrityOf('lg1')).toBe('legacy')

    expect(store.putMany([item('lg1', text)])).toEqual({ ok: true, stored: 0 })
    const record = JSON.parse(readLines(sidecar)[0] ?? '{}') as Record<string, unknown>
    expect(record.version).toBe(2)
    expect(record.bytes).toBe(Buffer.byteLength(text, 'utf8'))
    expect(record.sha256).toBe(sha256(text))
    expect(store.integrityOf('lg1')).toBe('verified')
  })

  test('Given Unicode 原文 When 存档并重启 Then bytes/sha256 按 UTF-8 且仍 verified', () => {
    const { sessionFile, sidecar } = createSessionFile()
    const text = '中文输出🙂한국어かなカナ\n第二行'
    const store = new LiveCompactRecallStore()
    store.bind(sessionFile)
    expect(store.putMany([item('u1', text)]).ok).toBe(true)

    const record = JSON.parse(readLines(sidecar)[0] ?? '{}') as Record<string, unknown>
    expect(record.bytes).toBe(Buffer.byteLength(text, 'utf8'))
    expect(record.sha256).toBe(sha256(text))

    const reloaded = new LiveCompactRecallStore()
    reloaded.bind(sessionFile)
    expect(reloaded.get('u1')?.text).toBe(text)
    expect(reloaded.integrityOf('u1')).toBe('verified')
  })
})

describe('原文存档适配器：冲突与不重绑定', () => {
  test('Given sidecar 里同 id 两份不同内容 When 载入 Then 冲突态且两份都保留', () => {
    const { sessionFile, sidecar } = createSessionFile()
    writeFileSync(sidecar, [
      JSON.stringify({ id: 'c1', label: 'read', text: 'first body' }),
      JSON.stringify({ id: 'c1', label: 'read', text: 'second body' }),
      '',
    ].join('\n'))

    const store = new LiveCompactRecallStore()
    store.bind(sessionFile)
    expect(store.get('c1')).toBeUndefined()
    expect(store.lookup('c1').reason).toBe('conflict')
    expect(recallStoreResult(store, 'c1').reason).toBe('conflict')
    expect(store.list()).toHaveLength(0)

    // 冲突不是一次性的：写入别的条目后，两份原始行仍在盘上。
    store.putMany([item('other', 'body')])
    const content = readFileSync(sidecar, 'utf8')
    expect(content).toContain('first body')
    expect(content).toContain('second body')
    const reloaded = new LiveCompactRecallStore()
    reloaded.bind(sessionFile)
    expect(reloaded.lookup('c1').reason).toBe('conflict')
  })

  test('Given 已存档 ref 收到不同内容 When putMany Then 拒绝且失败批次不改内存', () => {
    const { sessionFile, sidecar } = createSessionFile()
    const store = new LiveCompactRecallStore()
    store.bind(sessionFile)
    store.putMany([item('c2', 'original body')])
    const before = readFileSync(sidecar, 'utf8')

    expect(store.putMany([item('c2', 'rebound body')])).toEqual({ ok: false, reason: 'conflict' })
    expect(readFileSync(sidecar, 'utf8')).toBe(before)
    // 失败的批次零内存副作用：原记录仍然可取，也没有被标成冲突。
    expect(store.lookup('c2').item?.text).toBe('original body')
    expect(store.integrityOf('c2')).toBe('verified')
    expect(store.list().map((entry) => entry.id)).toEqual(['c2'])
    // 同内容再次提交仍是幂等成功（不计入新增）。
    expect(store.putMany([item('c2', 'original body')])).toEqual({ ok: true, stored: 0 })
    expect(readFileSync(sidecar, 'utf8')).toBe(before)
  })

  test('Given 坏行里留着原文 hash When 同文自证记录提交 Then 覆盖坏行并恢复', () => {
    const { sessionFile, sidecar } = createSessionFile()
    const text = 'the real original body'
    // text 被截断、hash/bytes 仍是完整原文的：典型的坏行（证据还在）。
    writeFileSync(sidecar, `${JSON.stringify({
      version: 2,
      id: 'r1',
      label: 'read',
      text: 'the real',
      bytes: Buffer.byteLength(text, 'utf8'),
      sha256: sha256(text),
    })}\n`)
    const store = new LiveCompactRecallStore()
    store.bind(sessionFile)
    expect(store.lookup('r1').reason).toBe('corrupt')

    expect(store.putMany([item('r1', text)])).toEqual({ ok: true, stored: 1 })
    const records = readLines(sidecar).map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(records).toHaveLength(1)
    expect(records[0]?.text).toBe(text)
    expect(store.lookup('r1').item?.text).toBe(text)
    expect(store.integrityOf('r1')).toBe('verified')
  })

  test('Given 坏行后面跟着同文自证记录 When 载入 Then 坏行被摘掉且条目可取', () => {
    const { sessionFile, sidecar } = createSessionFile()
    const text = 'the repaired original'
    writeFileSync(sidecar, [
      JSON.stringify({
        version: 2,
        id: 'h1',
        label: 'read',
        text: 'trunc',
        bytes: Buffer.byteLength(text, 'utf8'),
        sha256: sha256(text),
      }),
      JSON.stringify({
        version: 2,
        id: 'h1',
        label: 'read',
        text,
        bytes: Buffer.byteLength(text, 'utf8'),
        sha256: sha256(text),
      }),
      '',
    ].join('\n'))
    const store = new LiveCompactRecallStore()
    store.bind(sessionFile)
    expect(store.get('h1')?.text).toBe(text)
    expect(store.integrityOf('h1')).toBe('verified')

    // 下一次重写只剩一份干净记录：坏行不再占容量。
    store.putMany([item('h2', 'another body')])
    const records = readLines(sidecar).map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(records.map((record) => record.id).sort()).toEqual(['h1', 'h2'])
  })

  test('Given 坏行里留着别的原文 hash When 不同内容提交 Then 按 corrupt 拒绝且不改内存', () => {
    const { sessionFile, sidecar } = createSessionFile()
    const original = 'the archived original'
    writeFileSync(sidecar, `${JSON.stringify({
      version: 2,
      id: 'r2',
      label: 'read',
      text: 'mangled',
      bytes: Buffer.byteLength(original, 'utf8'),
      sha256: sha256(original),
    })}\n`)
    const before = readFileSync(sidecar, 'utf8')
    const store = new LiveCompactRecallStore()
    store.bind(sessionFile)

    expect(store.putMany([item('r2', 'a different original')])).toEqual({ ok: false, reason: 'corrupt' })
    expect(readFileSync(sidecar, 'utf8')).toBe(before)
    expect(store.lookup('r2').reason).toBe('corrupt')
    expect(store.get('r2')).toBeUndefined()
  })

  test('Given 同一批里出现同 id 不同内容 When putMany Then 拒绝整批', () => {
    const { sessionFile, sidecar } = createSessionFile()
    const store = new LiveCompactRecallStore()
    store.bind(sessionFile)
    expect(store.putMany([item('b1', 'one'), item('b1', 'two')])).toEqual({ ok: false, reason: 'conflict' })
    expect(existsSync(sidecar)).toBe(false)
  })
})

describe('原文存档适配器：原子提交、容量与降级', () => {
  test('Given 两刀连续存档 When 第二次写入 Then sidecar 全量重写且一次写入包含全部记录', () => {
    const { sessionFile, sidecar } = createSessionFile()
    const writes: string[] = []
    const store = new LiveCompactRecallStore({
      writeText: (path, content) => {
        writes.push(content)
        writeFileSync(path, content)
      },
    })
    store.bind(sessionFile)
    store.putMany([item('w1', 'one')])
    store.putMany([item('w2', 'two')])

    expect(writes).toHaveLength(2)
    const last = writes[1] ?? ''
    expect(last.split('\n').filter((line) => line.length > 0)).toHaveLength(2)
    expect(last).toContain('"id":"w1"')
    expect(last).toContain('"id":"w2"')
    expect(readLines(sidecar)).toHaveLength(2)
  })

  test('Given 原子写失败 When putMany Then 返回 write_failed 且内存与磁盘都不变', () => {
    const { sessionFile, sidecar } = createSessionFile()
    const store = new LiveCompactRecallStore({
      writeText: () => {
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
      },
    })
    store.bind(sessionFile)
    expect(store.putMany([item('f1', 'body')])).toEqual({ ok: false, reason: 'write_failed', detail: 'ENOSPC' })
    expect(store.get('f1')).toBeUndefined()
    expect(existsSync(sidecar)).toBe(false)
  })

  test('Given 已有一条存档 When 第二条写失败 Then 第一条仍可取且文件保持旧内容', () => {
    const { sessionFile, sidecar } = createSessionFile()
    let fail = false
    const store = new LiveCompactRecallStore({
      writeText: (path, content) => {
        if (fail) throw new Error('EIO')
        writeFileSync(path, content)
      },
    })
    store.bind(sessionFile)
    store.putMany([item('k1', 'first')])
    const before = readFileSync(sidecar, 'utf8')
    fail = true

    expect(store.putMany([item('k2', 'second')]).ok).toBe(false)
    expect(store.get('k1')?.text).toBe('first')
    expect(store.get('k2')).toBeUndefined()
    expect(readFileSync(sidecar, 'utf8')).toBe(before)
  })

  test('Given 载入后外部追写 When putMany Then 先重载再写，不覆盖对方记录', () => {
    const { sessionFile, sidecar } = createSessionFile()
    const store = new LiveCompactRecallStore()
    store.bind(sessionFile)
    store.putMany([item('w1', 'mine')])
    // 另一进程（或旧请求的实例）在我们载入之后追加了一条。
    appendFileSync(sidecar, `${JSON.stringify({ id: 'w9', label: 'bash', text: 'theirs' })}\n`)

    expect(store.putMany([item('w2', 'mine too')])).toEqual({ ok: true, stored: 1 })
    const ids = readLines(sidecar).map((line) => (JSON.parse(line) as Record<string, unknown>).id)
    expect(ids).toEqual(['w1', 'w9', 'w2'])
    expect(store.get('w9')?.text).toBe('theirs')
  })

  test('Given 我们的写之后又被追写 When putMany Then 按磁盘重载，不丢对方记录', () => {
    const { sessionFile, sidecar } = createSessionFile()
    let injected = false
    const store = new LiveCompactRecallStore({
      writeText: (path, content) => {
        writeFileSync(path, content)
        if (!injected) {
          // 模拟「我们刚写完，另一实例又追了一条」的并发窗口。
          injected = true
          appendFileSync(path, `${JSON.stringify({ id: 'late', label: 'bash', text: 'theirs' })}` + String.fromCharCode(10))
        }
      },
    })
    store.bind(sessionFile)
    expect(store.putMany([item('w1', 'mine')])).toEqual({ ok: true, stored: 1 })
    expect(store.get('late')?.text).toBe('theirs')

    expect(store.putMany([item('w2', 'mine too')])).toEqual({ ok: true, stored: 1 })
    const ids = readLines(sidecar).map((line) => (JSON.parse(line) as Record<string, unknown>).id)
    expect(ids).toEqual(['w1', 'late', 'w2'])
  })

  test('Given sidecar 超过总容量 When 新增存档 Then 报 capacity、不驱逐旧存档', () => {
    const { sessionFile, sidecar } = createSessionFile()
    const store = new LiveCompactRecallStore()
    store.bind(sessionFile)
    const first = 'x'.repeat(400)
    store.putMany([item('cap1', first)])
    const before = readFileSync(sidecar, 'utf8')

    const limited = new LiveCompactRecallStore({ maxSidecarBytes: Buffer.byteLength(before) + 32 })
    limited.bind(sessionFile)
    expect(limited.get('cap1')?.text).toBe(first)
    expect(limited.putMany([item('cap2', 'y'.repeat(400))])).toEqual({ ok: false, reason: 'capacity' })
    expect(limited.get('cap1')?.text).toBe(first)
    expect(limited.get('cap2')).toBeUndefined()
    expect(readFileSync(sidecar, 'utf8')).toBe(before)
    expect(recallStoreResult(limited, 'cap1').found).toBe(true)
  })

  test('Given 单条超过单条上限 When putMany Then 报 capacity 且不写盘', () => {
    const { sessionFile, sidecar } = createSessionFile()
    const store = new LiveCompactRecallStore({ maxItemBytes: 8 })
    store.bind(sessionFile)
    expect(store.putMany([item('big', 'x'.repeat(64))])).toEqual({
      ok: false,
      reason: 'capacity',
      detail: 'item_too_large',
    })
    expect(existsSync(sidecar)).toBe(false)
  })

  test('Given 容量已满 When 提交空批次 Then 视为成功且不写盘', () => {
    const { sessionFile } = createSessionFile()
    const writes: string[] = []
    const store = new LiveCompactRecallStore({
      maxSidecarBytes: 16,
      writeText: (path, content) => {
        writes.push(path)
        writeFileSync(path, content)
      },
    })
    store.bind(sessionFile)
    expect(store.putMany([])).toEqual({ ok: true, stored: 0 })
    expect(writes).toHaveLength(0)
  })

  test('Given 冲突保留行占住预算 When 新增存档 Then 保留行也计入总量并报 capacity', () => {
    const { sessionFile, sidecar } = createSessionFile()
    const big = 'z'.repeat(400)
    writeFileSync(sidecar, [
      JSON.stringify({ id: 'p1', label: 'read', text: `${big}-first` }),
      JSON.stringify({ id: 'p1', label: 'read', text: `${big}-second` }),
      '',
    ].join('\n'))
    const before = readFileSync(sidecar, 'utf8')
    // 上限只够装下「新条目」本身：保留行（约 900 字节）被计入总量后必然超限。
    const store = new LiveCompactRecallStore({ maxSidecarBytes: 400 })
    store.bind(sessionFile)

    expect(store.putMany([item('p2', 'small new body')])).toEqual({ ok: false, reason: 'capacity' })
    expect(readFileSync(sidecar, 'utf8')).toBe(before)
    expect(store.get('p2')).toBeUndefined()
  })

  test('Given 容量已满 When 同一份原文再次提交 Then 幂等成功且不写盘', () => {
    // 重复切割同一段（上一刀草案被丢弃后下一轮重新选到它）不应因容量而失败：
    // 不新增字节，就不碰容量。
    const { sessionFile, sidecar } = createSessionFile()
    const store = new LiveCompactRecallStore()
    store.bind(sessionFile)
    store.putMany([item('again', 'already archived body')])
    const before = readFileSync(sidecar, 'utf8')

    const writes: string[] = []
    const limited = new LiveCompactRecallStore({
      maxSidecarBytes: Buffer.byteLength(before),
      writeText: (path, content) => {
        writes.push(content)
        writeFileSync(path, content)
      },
    })
    limited.bind(sessionFile)
    expect(limited.putMany([item('again', 'already archived body')])).toEqual({ ok: true, stored: 0 })
    expect(writes).toHaveLength(0)
    expect(readFileSync(sidecar, 'utf8')).toBe(before)
  })

  test('Given sidecar 读不出来 When bind Then 只读降级、取回报 unreadable、不写盘', () => {
    const { sessionFile, sidecar } = createSessionFile()
    const store = new LiveCompactRecallStore({
      readText: () => {
        throw new Error('EACCES')
      },
    })
    expect(() => store.bind(sessionFile)).not.toThrow()
    expect(store.readOnly).toBe(true)
    expect(store.degradedReason).toBe('unreadable')
    expect(store.lookup('any').reason).toBe('unreadable')
    expect(recallStoreResult(store, 'any').reason).toBe('unreadable')
    expect(store.putMany([item('r1', 'body')])).toEqual({ ok: false, reason: 'read_only', detail: 'unreadable' })
    expect(existsSync(sidecar)).toBe(false)
  })

  test('Given 只读降级 When 绑定另一个会话文件 Then 复位且恢复可写', () => {
    const root = mkdtempSync(join(tmpdir(), 'proma-recall-store-'))
    temporaryRoots.push(root)
    const broken = join(root, 'broken.jsonl')
    const healthy = join(root, 'healthy.jsonl')
    const store = new LiveCompactRecallStore({
      readText: (path) => {
        if (path.startsWith(broken)) throw Object.assign(new Error('locked'), { code: 'EACCES' })
        return undefined
      },
    })
    store.bind(broken)
    expect(store.readOnly).toBe(true)

    store.bind(healthy)
    expect(store.readOnly).toBe(false)
    expect(store.degradedReason).toBeNull()
    expect(store.putMany([item('n1', 'body')])).toEqual({ ok: true, stored: 1 })
    expect(existsSync(`${healthy}.spine.jsonl`)).toBe(true)
  })

  test('Given 没有会话文件 When putMany Then 纯内存态可用且不写盘', () => {
    const store = new LiveCompactRecallStore()
    store.bind(undefined)
    expect(store.sidecarPath).toBeNull()
    expect(store.putMany([item('m1', 'body')])).toEqual({ ok: true, stored: 1 })
    expect(store.get('m1')?.text).toBe('body')
  })
})

describe('原文存档适配器：导出文件与路径消毒', () => {
  test('Given 手改过的 ref When toFile Then 文件名只用 sha256、不越出会话目录', () => {
    const { root, sessionFile } = createSessionFile()
    const store = new LiveCompactRecallStore()
    store.bind(sessionFile)
    const text = 'body of the cut tool output'
    store.putMany([item('../../evil', text)])

    const result = recallStoreResult(store, '../../evil', true)
    expect(result.found).toBe(true)
    const match = result.text.match(/已写入 (\S+)，/)
    expect(match).not.toBeNull()
    const path = match?.[1] ?? ''
    expect(dirname(path)).toBe(root)
    expect(basename(path)).toBe(`spine-recall-${sha256(text)}.txt`)
    expect(path).not.toContain('..')
    expect(readFileSync(path, 'utf8')).toBe(text)
  })

  test('Given 已导出的文件 When 再次取回或新增存档 Then 不自动删除', () => {
    const { sessionFile } = createSessionFile()
    const store = new LiveCompactRecallStore()
    store.bind(sessionFile)
    store.putMany([item('d1', 'x'.repeat(16))])
    const first = recallStoreResult(store, 'd1', true)
    const path = first.text.match(/已写入 (\S+)，/)?.[1] ?? ''
    expect(existsSync(path)).toBe(true)

    store.putMany([item('d2', 'y')])
    recallStoreResult(store, 'd1', true)
    expect(existsSync(path)).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe('x'.repeat(16))
  })

  test('Given 导出写入失败 When toFile Then 不抛错、found 保留并给 write_failed', () => {
    const { sessionFile } = createSessionFile()
    const store = new LiveCompactRecallStore()
    store.bind(sessionFile)
    const text = 'z'.repeat(30000)
    store.putMany([item('d2', text)])
    // 只让 dump 的写入失败：先换成会抛错的写入器再取回。
    const failing = new LiveCompactRecallStore({
      readText: (path) => readFileSync(path, 'utf8'),
      writeText: () => {
        throw new Error('EBUSY')
      },
    })
    failing.bind(sessionFile)
    const result = recallStoreResult(failing, 'd2', true)
    expect(result.found).toBe(true)
    expect(result.reason).toBe('write_failed')
    expect(result.text).toContain('写入文件失败')
  })

  test('Given 缺省容量 When 未注入额度 Then 上限为 64 MiB / 8 MiB', () => {
    expect(DEFAULT_RECALL_MAX_SIDECAR_BYTES).toBe(64 * 1024 * 1024)
    expect(DEFAULT_RECALL_MAX_ITEM_BYTES).toBe(8 * 1024 * 1024)
  })

  test('Given 存档失败原因 When 映射决策事件 Then 得到短 reason', () => {
    expect(recallFailureEventReason('conflict')).toBe('recall_conflict')
    expect(recallFailureEventReason('corrupt')).toBe('recall_corrupt')
    expect(recallFailureEventReason('capacity')).toBe('recall_capacity')
    expect(recallFailureEventReason('write_failed')).toBe('recall_write_failed')
    expect(recallFailureEventReason('read_only')).toBe('recall_write_failed')
  })
})

describe('原文存档适配器：重启重载', () => {
  test('Given 一刀存档写盘 When 新实例绑定同一会话 Then 按 ref 取回原文', () => {
    const { sessionFile } = createSessionFile()
    const first = new LiveCompactRecallStore()
    first.bind(sessionFile)
    first.putMany([item('t1', 'cut body A'), item('t2', 'cut body B')])

    const second = new LiveCompactRecallStore()
    second.bind(sessionFile)
    expect(second.get('t1')?.text).toBe('cut body A')
    expect(second.get('t2')?.text).toBe('cut body B')
    expect(second.integrityOf('t2')).toBe('verified')
    // 重绑同一文件是空操作，不会丢掉内存里的冲突态。
    second.bind(sessionFile)
    expect(second.get('t1')?.text).toBe('cut body A')
  })
})

describe('原文存档适配器：追加写与延迟校验（P2-B）', () => {
  test('Given 默认或显式 appendText When 连续 putMany Then 第二次走增量追加而非全量重写', () => {
    const { sessionFile, sidecar } = createSessionFile()
    const fullWrites: string[] = []
    const appends: string[] = []
    const store = new LiveCompactRecallStore({
      writeText: (path, content) => {
        fullWrites.push(content)
        writeFileSync(path, content)
      },
      appendText: (path, content) => {
        appends.push(content)
        writeFileSync(path, content, { flag: 'a' })
      },
    })
    store.bind(sessionFile)
    expect(store.putMany([item('a1', 'alpha')]).ok).toBe(true)
    expect(fullWrites).toHaveLength(1)
    expect(appends).toHaveLength(0)

    expect(store.putMany([item('a2', 'beta')]).ok).toBe(true)
    expect(fullWrites).toHaveLength(1)
    expect(appends).toHaveLength(1)
    expect(appends[0]).toContain('"id":"a2"')
    expect(readLines(sidecar)).toHaveLength(2)

    const reloaded = new LiveCompactRecallStore()
    reloaded.bind(sessionFile)
    expect(reloaded.get('a1')?.text).toBe('alpha')
    expect(reloaded.get('a2')?.text).toBe('beta')
  })

  test('Given 延迟 sha256 校验与同长度篡改记录 When bind 后 lookup/putMany Then 仍准确判 corrupt 且同文可救回', () => {
    const { sessionFile, sidecar } = createSessionFile()
    const original = 'original-secret'
    const tampered = 'tampered-secret' // same UTF-8 length, wrong sha256
    expect(Buffer.byteLength(original, 'utf8')).toBe(Buffer.byteLength(tampered, 'utf8'))
    writeFileSync(sidecar, `${JSON.stringify({
      version: 2,
      id: 't1',
      label: 'bash "echo"',
      text: tampered,
      bytes: Buffer.byteLength(original, 'utf8'),
      sha256: sha256(original),
    })}\n`)

    const store = new LiveCompactRecallStore()
    store.bind(sessionFile)
    expect(store.lookup('t1')).toEqual({ reason: 'corrupt' })
    expect(store.integrityOf('t1')).toBeUndefined()
    // 异文提交被拒绝
    expect(store.putMany([item('t1', 'another body')])).toEqual({ ok: false, reason: 'corrupt' })
    // 同文自证记录覆盖坏行并恢复
    expect(store.putMany([item('t1', original)])).toEqual({ ok: true, stored: 1 })
    expect(store.get('t1')?.text).toBe(original)
  })

  test('Given 追加写接近 sidecar 容量上限 When 新增记录超限 Then 报 capacity 且不追写', () => {
    const { sessionFile, sidecar } = createSessionFile()
    const appends: string[] = []
    const store = new LiveCompactRecallStore({
      maxSidecarBytes: 320,
      writeText: (path, content) => writeFileSync(path, content),
      appendText: (path, content) => {
        appends.push(content)
        writeFileSync(path, content, { flag: 'a' })
      },
    })
    store.bind(sessionFile)
    expect(store.putMany([item('c1', 'first-short-entry')]).ok).toBe(true)
    const sizeAfterFirst = Buffer.byteLength(readFileSync(sidecar, 'utf8'), 'utf8')
    const overflowResult = store.putMany([item('c2', 'x'.repeat(250))])
    expect(overflowResult).toEqual({ ok: false, reason: 'capacity' })
    expect(appends).toHaveLength(0)
    expect(Buffer.byteLength(readFileSync(sidecar, 'utf8'), 'utf8')).toBe(sizeAfterFirst)
  })
})

describe('原文存档适配器：分页/过滤与 ingress 回退', () => {
  test('Given 多行存档 When 带 offset/limit 读取 Then 返回指定页并附续读提示', () => {
    const { sessionFile } = createSessionFile()
    const store = new LiveCompactRecallStore()
    store.bind(sessionFile)
    const lines = Array.from({ length: 10 }, (_, idx) => `line-${idx + 1}`)
    expect(store.putMany([item('p1', lines.join('\n'))]).ok).toBe(true)

    const page1 = recallStoreResult(store, 'p1', { offset: 2, limit: 3 })
    expect(page1.found).toBe(true)
    expect(page1.text).toContain('L2–L4')
    expect(page1.text).toContain('line-2\nline-3\nline-4')
    expect(page1.text).not.toContain('line-5')
    expect(page1.text).toContain('offset=5')
  })

  test('Given 多行存档 When 带 query 过滤 Then 返回命中行与前后 1 行上下文', () => {
    const { sessionFile } = createSessionFile()
    const store = new LiveCompactRecallStore()
    store.bind(sessionFile)
    const body = ['a', 'b', 'ERROR boom', 'c', 'd', 'e', 'error second', 'f'].join('\n')
    expect(store.putMany([item('q1', body)]).ok).toBe(true)

    const res = recallStoreResult(store, 'q1', { query: 'error' })
    expect(res.found).toBe(true)
    expect(res.text).toContain('命中 2 行')
    expect(res.text).toContain('2: b')
    expect(res.text).toContain('3: ERROR boom')
    expect(res.text).toContain('4: c')
    expect(res.text).toContain('...')
    expect(res.text).toContain('7: error second')

    const miss = recallStoreResult(store, 'q1', { query: 'not-present' })
    expect(miss.found).toBe(true)
    expect(miss.text).toContain('未找到包含 "not-present" 的行')
  })

  test('Given 超长单行 When 分页读取 Then 触发软预算截断并返回 nextColumn', () => {
    const huge = 'x'.repeat(DEFAULT_RECALL_PAGE_MAX_TOKENS * 4 + 500)
    const page = formatRecallPage(huge, { offset: 1, limit: 10 })
    expect(page.truncated).toBe(true)
    expect(page.nextColumn).toBeGreaterThan(1)
    expect(page.body.length).toBeLessThan(huge.length)
  })

  test('Given ingress:<toolCallId> 存档 When 传裸 toolCallId 查询 Then 自动回退命中并返回 resolvedRef', () => {
    const { sessionFile } = createSessionFile()
    const store = new LiveCompactRecallStore()
    store.bind(sessionFile)
    expect(store.putMany([item('ingress:call_123', 'archived ingress body', 'bash "cat big.log"')]).ok).toBe(true)

    const res = recallStoreResult(store, 'call_123')
    expect(res.found).toBe(true)
    expect(res.resolvedRef).toBe('ingress:call_123')
    expect(res.text).toContain('archived ingress body')
  })
})

describe('原文存档适配器：超长行续读闭环与 CJK 预算（P1-5 修复）', () => {
  test('Given 超预算单行 When 按 nextOffset+nextColumn 逐页续读 Then 能拼回完整原文不循环', () => {
    const huge = 'abcdefghij'.repeat(4000)
    let offset = 1
    let column = 1
    let assembled = ''
    let pages = 0
    for (let i = 0; i < 20; i += 1) {
      const page = formatRecallPage(huge, { offset, limit: 1, column })
      pages += 1
      assembled += page.body
      if (!page.truncated) break
      offset = page.nextOffset ?? offset
      column = page.nextColumn ?? 1
    }
    expect(pages).toBeGreaterThan(1)
    expect(assembled).toBe(huge)
  })

  test('Given query 命中超预算单行 When 续读 Then 停留在同一过滤位置并按列读完剩余', () => {
    const huge = `ERROR ${'x'.repeat(40000)}`
    let offset = 1
    let column = 1
    let assembled = ''
    for (let i = 0; i < 20; i += 1) {
      const page = formatRecallPage(huge, { query: 'ERROR', offset, column })
      assembled += page.body.replace(/^\d+: /, '')
      if (!page.truncated || page.nextColumn === undefined) break
      offset = page.nextOffset ?? offset
      column = page.nextColumn
    }
    expect(assembled).toBe(huge)
  })

  test('Given 纯中文长文本 When 分页 Then 单页估算 token 不超软预算（CJK 感知口径）', () => {
    const singleLine = '中文日志内容测试'.repeat(2000)
    const page = formatRecallPage(singleLine, { offset: 1, limit: 1000 })
    expect(page.truncated).toBe(true)
    expect(estimateLiveCompactTokens(page.body)).toBeLessThanOrEqual(DEFAULT_RECALL_PAGE_MAX_TOKENS)

    const lines = Array.from({ length: 400 }, (_, i) => `第${i}行：中文日志内容测试重复段落`.repeat(3))
    const multi = formatRecallPage(lines.join('\n'), { offset: 1, limit: 160 })
    expect(estimateLiveCompactTokens(multi.body)).toBeLessThanOrEqual(DEFAULT_RECALL_PAGE_MAX_TOKENS)
    expect(multi.truncated).toBe(true)
  })

  test('Given column 超过首行长度 When 分页 Then 顺移到下一行而不是返回空页', () => {
    const page = formatRecallPage('short\nsecond line content', { offset: 1, column: 8 })
    expect(page.body).toBe('line content')
    expect(page.startLine).toBe(2)
  })

  test('Given offset 超出总行数 When 分页 Then 给出明确的超出末尾文案', () => {
    const page = formatRecallPage('a\nb\nc', { offset: 99 })
    expect(page.body).toContain('超出末尾')
    expect(page.truncated).toBe(false)
  })

  test('Given 超长行存档 When recallStoreResult 续读提示 Then 提示含 column 参数且第二次调用能拿到后续内容', () => {
    const { sessionFile } = createSessionFile()
    const store = new LiveCompactRecallStore()
    store.bind(sessionFile)
    const huge = '0123456789'.repeat(4000)
    expect(store.putMany([item('long1', huge)]).ok).toBe(true)

    const first = recallStoreResult(store, 'long1', { offset: 1, limit: 1 })
    expect(first.found).toBe(true)
    const hint = first.text.match(/offset=(\d+), limit=1, column=(\d+)/)
    expect(hint).not.toBeNull()
    const second = recallStoreResult(store, 'long1', {
      offset: Number(hint![1]),
      limit: 1,
      column: Number(hint![2]),
    })
    expect(second.found).toBe(true)
    const firstBody = first.text.slice(first.text.indexOf('：\n') + 2).split('\n[续读提示')[0] ?? ''
    const secondBody = second.text.slice(second.text.indexOf('：\n') + 2).split('\n[续读提示')[0] ?? ''
    expect(huge.startsWith(firstBody)).toBe(true)
    expect(huge.slice(firstBody.length).startsWith(secondBody)).toBe(true)
    expect(secondBody.length).toBeGreaterThan(0)
  })

  test('Given 紧凑长 JSON When 分页读取 Then 默认启用 structure-view 输出 @@json-layout 且可还原', () => {
    const compact = JSON.stringify({
      table: Array.from({ length: 12 }, (_, idx) => ({ key: `k${idx}`, value: idx * 10, label: `项-${idx}` })),
    })
    const page = formatRecallPage(compact, { offset: 1, limit: 20 })
    expect(page.body.startsWith('@@json-layout ')).toBe(true)
    expect(page.totalLines).toBeGreaterThan(10)
  })
})