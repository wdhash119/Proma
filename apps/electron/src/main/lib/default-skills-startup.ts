/**
 * 默认 Skills 启动同步（后置到建窗之后执行）
 *
 * seedDefaultSkills 与 upgradeDefaultSkillsInWorkspaces 需要扫描
 * ~/.proma/default-skills 以及每个工作区的 active/inactive 目录（启动时约 570+ 次
 * existsSync/readFileSync），原先在 createWindow 之前同步执行，直接推迟首窗。
 * 现在由 index.ts 在主窗口 ready-to-show 之后调用 startDefaultSkillsSync() 触发；
 * 首次发消息、读取 Skill 列表或创建项目前通过 ensureDefaultSkillsReady() 等待完成，
 * 保证默认 Skill 的版本递增升级契约与既有可见结果不变。
 */

import { seedDefaultSkills } from './config-paths'
import { upgradeDefaultSkillsInWorkspaces } from './agent-workspace-manager'

/** 默认 Skills 同步依赖（测试可注入 fake） */
export interface DefaultSkillsSyncDeps {
  seedDefaultSkills: () => void
  upgradeDefaultSkillsInWorkspaces: () => void
}

/** 默认 Skills 同步控制器 */
export interface DefaultSkillsSyncController {
  /** 触发后台同步（幂等，返回的 Promise 在两步都结束后 resolve，不会 reject） */
  start: () => Promise<void>
  /** 等待同步完成；尚未触发时立即触发 */
  ensure: () => Promise<void>
}

/**
 * 创建默认 Skills 同步控制器。
 * 每个步骤独立 try/catch 隔离（与原先 index.ts 的 safeRun 语义一致）：单步失败不阻断另一步，
 * 也不让等待方收到 reject。
 */
export function createDefaultSkillsSyncController(
  deps: DefaultSkillsSyncDeps,
): DefaultSkillsSyncController {
  let readyPromise: Promise<void> | null = null

  const start = (): Promise<void> => {
    if (readyPromise) return readyPromise
    readyPromise = new Promise<void>((resolve) => {
      // 让出当前 tick：窗口首帧与 IPC 转发先完成，再执行目录扫描（同步 I/O 不阻塞建窗同步链）。
      setImmediate(() => {
        try {
          deps.seedDefaultSkills()
        } catch (error) {
          console.error('[启动] seedDefaultSkills 失败（已隔离）:', error)
        }
        try {
          deps.upgradeDefaultSkillsInWorkspaces()
        } catch (error) {
          console.error('[启动] upgradeDefaultSkillsInWorkspaces 失败（已隔离）:', error)
        }
        resolve()
      })
    })
    return readyPromise
  }

  const ensure = (): Promise<void> => {
    return readyPromise ?? start()
  }

  return { start, ensure }
}

/** 生产依赖 */
const defaultDefaultSkillsSyncDeps: DefaultSkillsSyncDeps = {
  seedDefaultSkills,
  upgradeDefaultSkillsInWorkspaces,
}

/** 模块级单例（index.ts 触发，消费方等待） */
const defaultSkillsSyncController = createDefaultSkillsSyncController(defaultDefaultSkillsSyncDeps)

/** 后台触发默认 Skills 同步（幂等） */
export function startDefaultSkillsSync(): Promise<void> {
  return defaultSkillsSyncController.start()
}

/** 等待默认 Skills 同步完成（尚未触发时立即触发） */
export function ensureDefaultSkillsReady(): Promise<void> {
  return defaultSkillsSyncController.ensure()
}
