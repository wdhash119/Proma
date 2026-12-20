/**
 * 默认 Skills 后置同步控制器测试（P0-5）
 *
 * 覆盖：
 * 1. start() 不阻塞调用方（同步返回，目录扫描推迟到 setImmediate）；
 * 2. start() / ensure() 幂等，只执行一次 seed + upgrade；
 * 3. ensure() 等待 seed 与 upgrade 两步都完成后才 resolve；
 * 4. 单步抛错被隔离，不影响另一步执行，也不让等待方收到 reject。
 */

import { describe, expect, test } from 'bun:test'
import { reclaimEnvMocks } from './test-support/env-mocks'
import type { DefaultSkillsSyncDeps } from './default-skills-startup'

reclaimEnvMocks()

const { createDefaultSkillsSyncController } = await import('./default-skills-startup')

function makeDeps(overrides: Partial<DefaultSkillsSyncDeps> = {}): {
  deps: DefaultSkillsSyncDeps
  calls: string[]
} {
  const calls: string[] = []
  return {
    calls,
    deps: {
      seedDefaultSkills: () => {
        calls.push('seed')
      },
      upgradeDefaultSkillsInWorkspaces: () => {
        calls.push('upgrade')
      },
      ...overrides,
    },
  }
}

describe('默认 Skills 后置同步（ensureDefaultSkillsReady）', () => {
  test('Given 调用 start When 未等待 Then 同步返回且目录扫描推迟到后续 tick', async () => {
    const { deps, calls } = makeDeps()
    const controller = createDefaultSkillsSyncController(deps)

    const ready = controller.start()
    // start 同步返回：不阻塞建窗链；扫描尚未开始。
    expect(calls).toEqual([])
    await ready
    expect(calls).toEqual(['seed', 'upgrade'])
  })

  test('Given 多次 start 与 ensure When 同步完成 Then 只执行一次 seed 与 upgrade', async () => {
    const { deps, calls } = makeDeps()
    const controller = createDefaultSkillsSyncController(deps)

    const first = controller.start()
    const second = controller.start()
    const ensured = controller.ensure()
    expect(second).toBe(first)
    expect(ensured).toBe(first)

    await Promise.all([first, second, ensured])
    await controller.ensure()
    expect(calls).toEqual(['seed', 'upgrade'])
  })

  test('Given 从未调用 start When 消费者 ensure Then 立即触发并等待两步都完成', async () => {
    const { deps, calls } = makeDeps()
    const controller = createDefaultSkillsSyncController(deps)

    expect(calls).toEqual([])
    await controller.ensure()
    expect(calls).toEqual(['seed', 'upgrade'])
  })

  test('Given seedDefaultSkills 抛错 When ensure Then 仍继续 upgrade 且等待方不收到 reject', async () => {
    const { deps, calls } = makeDeps({
      seedDefaultSkills: () => {
        calls.push('seed-failed')
        throw new Error('模板目录损坏')
      },
    })
    const controller = createDefaultSkillsSyncController(deps)

    await expect(controller.ensure()).resolves.toBeUndefined()
    expect(calls).toEqual(['seed-failed', 'upgrade'])
  })

  test('Given upgradeDefaultSkillsInWorkspaces 抛错 When ensure Then 等待方不收到 reject 且只执行一次', async () => {
    const { deps, calls } = makeDeps({
      upgradeDefaultSkillsInWorkspaces: () => {
        calls.push('upgrade-failed')
        throw new Error('工作区索引损坏')
      },
    })
    const controller = createDefaultSkillsSyncController(deps)

    await expect(controller.ensure()).resolves.toBeUndefined()
    await controller.ensure()
    expect(calls).toEqual(['seed', 'upgrade-failed'])
  })
})
