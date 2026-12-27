/**
 * 崩溃安全 JSON 读写 BDD 测试。
 *
 * 覆盖审查发现的 C2/C3：
 *   - 写入不再使用可预测的 `<target>.tmp`（可被同目录预置符号链接劫持）；
 *   - rename 遇 Windows EPERM/EBUSY 有短退避重试；
 *   - .bak 备份也走 tmp+rename，不会在备份途中被截断成半截 JSON；
 *   - 读回路径同时识别历史 `<target>.tmp` 与新格式 `.<stem>.proma-<随机>.tmp`。
 */

import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import { readJsonFileSafe, renameFileWithRetry, writeJsonFileAtomic, writeTextFileAtomic } from './safe-file'

function withTempDir<T>(run: (dir: string) => T): T {
  const dir = mkdtempSync(join(os.tmpdir(), 'proma-safe-file-'))
  try {
    return run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** 目录内该目标的临时文件（历史格式 + 当前格式）。 */
function listTempFiles(dir: string, fileName: string): string[] {
  return readdirSync(dir).filter(
    (entry) => entry === `${fileName}.tmp` || (entry.startsWith(`.${fileName}.proma-`) && entry.endsWith('.tmp')),
  )
}

describe('safe-file > 原子写入', () => {
  test('Given 新数据 When writeJsonFileAtomic Then 主文件是格式化 JSON 且不留临时文件', () => {
    withTempDir((dir) => {
      const target = join(dir, 'index.json')
      writeJsonFileAtomic(target, { a: 1 })

      expect(JSON.parse(readFileSync(target, 'utf-8'))).toEqual({ a: 1 })
      expect(readFileSync(target, 'utf-8')).toContain('\n  "a": 1')
      expect(listTempFiles(dir, 'index.json')).toEqual([])
    })
  })

  test('Given compact=true When writeJsonFileAtomic Then 写入无缩进紧凑 JSON', () => {
    withTempDir((dir) => {
      const target = join(dir, 'index.json')
      writeJsonFileAtomic(target, { a: 1, nested: { b: [1, 2] } }, false, true)

      expect(readFileSync(target, 'utf-8')).toBe('{"a":1,"nested":{"b":[1,2]}}')
    })
  })

  test('Given 已有主文件 When 再次写入 Then .bak 完整保存上一版且可解析', () => {
    withTempDir((dir) => {
      const target = join(dir, 'index.json')
      const first = { sessions: ['a', 'b', 'c'], version: 1 }
      const second = { sessions: ['a'], version: 2 }

      writeJsonFileAtomic(target, first)
      writeJsonFileAtomic(target, second)

      expect(JSON.parse(readFileSync(target, 'utf-8'))).toEqual(second)
      // 备份必须是完整 JSON 对象，而不是被截断的半截内容。
      expect(JSON.parse(readFileSync(`${target}.bak`, 'utf-8'))).toEqual(first)
      expect(listTempFiles(dir, 'index.json')).toEqual([])
    })
  })

  test('Given 数据无法序列化 When 写入失败 Then 主文件保持上一次完整内容且不留临时文件', () => {
    withTempDir((dir) => {
      const target = join(dir, 'index.json')
      writeJsonFileAtomic(target, { version: 1 })
      writeJsonFileAtomic(target, { version: 2 })
      const before = readFileSync(target, 'utf-8')

      const circular: Record<string, unknown> = {}
      circular.self = circular
      expect(() => writeJsonFileAtomic(target, circular)).toThrow()

      // 序列化在创建临时文件前失败，主文件与备份都停留在上一版完整内容。
      expect(readFileSync(target, 'utf-8')).toBe(before)
      expect(JSON.parse(readFileSync(`${target}.bak`, 'utf-8'))).toEqual({ version: 2 })
      expect(listTempFiles(dir, 'index.json')).toEqual([])
    })
  })

  test('Given writeTextFileAtomic When 写入 Then 临时文件名不可预测且写入后清理', () => {
    withTempDir((dir) => {
      const target = join(dir, 'session.jsonl')
      writeTextFileAtomic(target, '{"type":"user"}\n')

      expect(readFileSync(target, 'utf-8')).toBe('{"type":"user"}\n')
      expect(existsSync(`${target}.tmp`)).toBe(false)
      expect(listTempFiles(dir, 'session.jsonl')).toEqual([])
    })
  })
})

describe('safe-file > rename 重试', () => {
  test('Given rename 连续抛 EBUSY 两次 When 重试 Then 第三次成功且文件到位', () => {
    withTempDir((dir) => {
      const from = join(dir, 'from.tmp')
      const to = join(dir, 'to.json')
      writeFileSync(from, '{}')

      let attempts = 0
      renameFileWithRetry(from, to, (source, dest) => {
        attempts += 1
        if (attempts < 3) {
          const error = new Error('resource busy') as NodeJS.ErrnoException
          error.code = 'EBUSY'
          throw error
        }
        // 最后一次走真实 rename，验证最终结果真实落地
        renameFileWithRetry(source, dest)
      })

      expect(attempts).toBe(3)
      expect(existsSync(to)).toBe(true)
      expect(readFileSync(to, 'utf-8')).toBe('{}')
      expect(existsSync(from)).toBe(false)
    })
  })

  test('Given rename 抛非可重试错误 When 调用 Then 立即抛出且不重试', () => {
    withTempDir((dir) => {
      let attempts = 0
      const missing = join(dir, 'missing.tmp')

      expect(() => {
        renameFileWithRetry(missing, join(dir, 'to.json'), () => {
          attempts += 1
          const error = new Error('permission denied') as NodeJS.ErrnoException
          error.code = 'EACCES'
          throw error
        })
      }).toThrow()

      // 非 Windows 上 EACCES 是真实权限问题，不应重试；Windows 上按句柄占用重试。
      expect(attempts).toBe(process.platform === 'win32' ? 5 : 1)
      expect(existsSync(missing)).toBe(false)
    })
  })
})

describe('safe-file > 读回容错', () => {
  test('Given 主文件缺失且存在历史格式 <target>.tmp When 读取 Then 恢复并提升为主文件', () => {
    withTempDir((dir) => {
      const target = join(dir, 'index.json')
      const legacyTmp = `${target}.tmp`
      writeFileSync(legacyTmp, JSON.stringify({ recovered: 'legacy' }))

      expect(readJsonFileSafe<{ recovered: string }>(target)).toEqual({ recovered: 'legacy' })
      expect(JSON.parse(readFileSync(target, 'utf-8'))).toEqual({ recovered: 'legacy' })
      expect(existsSync(legacyTmp)).toBe(false)
    })
  })

  test('Given 主文件损坏且存在新格式临时文件 When 读取 Then 取最新的有效候选并清理陈旧候选', () => {
    withTempDir((dir) => {
      const target = join(dir, 'index.json')
      writeFileSync(target, '{"broken": ')

      const staleTmp = join(dir, '.index.json.proma-aaaaaaaaaaaaaaaaaaaaaaaa.tmp')
      writeFileSync(staleTmp, JSON.stringify({ value: 'stale' }))
      const old = new Date(Date.now() - 10 * 60_000)
      utimesSync(staleTmp, old, old)

      const freshTmp = join(dir, '.index.json.proma-bbbbbbbbbbbbbbbbbbbbbbbb.tmp')
      writeFileSync(freshTmp, JSON.stringify({ value: 'fresh' }))

      expect(readJsonFileSafe<{ value: string }>(target)).toEqual({ value: 'fresh' })
      expect(JSON.parse(readFileSync(target, 'utf-8'))).toEqual({ value: 'fresh' })
      expect(existsSync(freshTmp)).toBe(false)
      // 陈旧候选（超过安全年龄）在成功恢复后被清理
      expect(existsSync(staleTmp)).toBe(false)
    })
  })

  test('Given 临时文件是半截 JSON When 读取 Then 丢弃它并回退到 .bak', () => {
    withTempDir((dir) => {
      const target = join(dir, 'index.json')
      writeJsonFileAtomic(target, { version: 1 })
      writeJsonFileAtomic(target, { version: 2 })
      writeFileSync(target, '{"truncated": ')
      const brokenTmp = join(dir, '.index.json.proma-cccccccccccccccccccccccc.tmp')
      writeFileSync(brokenTmp, '{"truncated": ')

      expect(readJsonFileSafe<{ version: number }>(target)).toEqual({ version: 1 })
      expect(existsSync(brokenTmp)).toBe(false)
      expect(JSON.parse(readFileSync(target, 'utf-8'))).toEqual({ version: 1 })
    })
  })

  test('Given 全部损坏 When 读取 Then 返回 null 交给上层重建', () => {
    withTempDir((dir) => {
      const target = join(dir, 'index.json')
      writeFileSync(target, 'not json')
      writeFileSync(`${target}.bak`, 'also not json')

      expect(readJsonFileSafe(target)).toBeNull()
    })
  })
})
