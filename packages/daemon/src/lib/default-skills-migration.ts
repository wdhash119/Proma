/**
 * 内置 Skills 一次性迁移（后置到主窗口之后执行）
 *
 * 新模型直接读取应用 bundle 内置的 default-skills 共享只读根，不再向每个工作区
 * 复制默认 Skills，也不再维护 ~/.proma/default-skills 缓存。首次从旧版本升级时，
 * 需清理旧工作区副本、保留用户修改过的覆盖副本，并把停用状态迁入工作区配置。
 *
 * 迁移有版本标记且幂等，正常启动只读一次标记文件；首次升级在发消息、读取
 * Skill 列表/能力摘要或创建项目前通过 ensureDefaultSkillsReady() 等待完成。
 */

import { migrateLegacyDefaultSkills } from './agent-workspace-manager'

/** 内置 Skills 迁移依赖（测试可注入 fake） */
export interface DefaultSkillsMigrationDeps {
  migrateLegacyDefaultSkills: () => void
}

/** 内置 Skills 迁移控制器 */
export interface DefaultSkillsMigrationController {
  /** 触发后台迁移（幂等，返回的 Promise 在迁移结束后 resolve，不会 reject） */
  start: () => Promise<void>
  /** 等待迁移完成；尚未触发时立即触发 */
  ensure: () => Promise<void>
}

/**
 * 创建内置 Skills 迁移控制器。
 * 迁移抛错被隔离并记录日志，不让等待方收到 reject；下次启动会按标记缺失重试。
 */
export function createDefaultSkillsMigrationController(
  deps: DefaultSkillsMigrationDeps,
): DefaultSkillsMigrationController {
  let readyPromise: Promise<void> | null = null

  const start = (): Promise<void> => {
    if (readyPromise) return readyPromise
    readyPromise = new Promise<void>((resolve) => {
      // 让出当前 tick：窗口首帧与 IPC 转发先完成，再执行目录扫描（同步 I/O 不阻塞建窗同步链）。
      setImmediate(() => {
        try {
          deps.migrateLegacyDefaultSkills()
        } catch (error) {
          console.error('[启动] 内置 Skills 迁移失败（已隔离）:', error)
        }
        resolve()
      })
    })
    return readyPromise
  }

  const ensure = (): Promise<void> => readyPromise ?? start()
  return { start, ensure }
}

const defaultMigrationDeps: DefaultSkillsMigrationDeps = {
  migrateLegacyDefaultSkills,
}

/** 模块级单例（index.ts 触发，消费方等待） */
const defaultSkillsMigrationController = createDefaultSkillsMigrationController(defaultMigrationDeps)

/** 后台触发内置 Skills 迁移（幂等） */
export function startDefaultSkillsMigration(): Promise<void> {
  return defaultSkillsMigrationController.start()
}

/** 等待内置 Skills 迁移完成（尚未触发时立即触发） */
export function ensureDefaultSkillsReady(): Promise<void> {
  return defaultSkillsMigrationController.ensure()
}
