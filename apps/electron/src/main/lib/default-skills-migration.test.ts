/**
 * 内置 Skills 一次性迁移控制器测试
 *
 * 覆盖：
 * 1. start() 不阻塞调用方（目录扫描推迟到 setImmediate）；
 * 2. start() / ensure() 单例幂等，只执行一次迁移；
 * 3. 首次消费方 ensure() 会按需触发；
 * 4. 迁移抛错被隔离，等待方不收到 reject。
 */

import { describe, expect, test } from 'bun:test'
import { reclaimEnvMocks } from './test-support/env-mocks'
import type { DefaultSkillsMigrationDeps } from './default-skills-migration'

reclaimEnvMocks()

const { createDefaultSkillsMigrationController } = await import('./default-skills-migration')

function makeDeps(overrides: Partial<DefaultSkillsMigrationDeps> = {}): {
  deps: DefaultSkillsMigrationDeps
  calls: string[]
} {
  const calls: string[] = []
  return {
    calls,
    deps: {
      migrateLegacyDefaultSkills: () => {
        calls.push('migrate')
      },
      ...overrides,
    },
  }
}

describe('内置 Skills 一次性迁移（default-skills-migration）', () => {
  test('Given 调用 start When 未等待 Then 同步返回且迁移推迟到后续 tick', async () => {
    const { deps, calls } = makeDeps()
    const controller = createDefaultSkillsMigrationController(deps)

    const ready = controller.start()
    expect(calls).toEqual([])
    await ready
    expect(calls).toEqual(['migrate'])
  })

  test('Given 多次 start 与 ensure When 完成 Then 只执行一次迁移', async () => {
    const { deps, calls } = makeDeps()
    const controller = createDefaultSkillsMigrationController(deps)

    const first = controller.start()
    const second = controller.start()
    const ensured = controller.ensure()
    expect(second).toBe(first)
    expect(ensured).toBe(first)

    await Promise.all([first, second, ensured])
    await controller.ensure()
    expect(calls).toEqual(['migrate'])
  })

  test('Given 从未调用 start When 消费者 ensure Then 立即触发并等待完成', async () => {
    const { deps, calls } = makeDeps()
    const controller = createDefaultSkillsMigrationController(deps)

    expect(calls).toEqual([])
    await controller.ensure()
    expect(calls).toEqual(['migrate'])
  })

  test('Given 迁移抛错 When ensure Then 等待方不收到 reject 且只执行一次', async () => {
    const { deps, calls } = makeDeps({
      migrateLegacyDefaultSkills: () => {
        calls.push('migrate-failed')
        throw new Error('工作区目录损坏')
      },
    })
    const controller = createDefaultSkillsMigrationController(deps)

    await expect(controller.ensure()).resolves.toBeUndefined()
    await controller.ensure()
    expect(calls).toEqual(['migrate-failed'])
  })
})
