/**
 * 项目规则（AGENTS.md 迁移）相关测试共用的上下文夹具（T-2 第3批从 5 个测试文件抽取）。
 *
 * 5 个测试文件原本各自定义逐字相同的 `makeCtx`，差异只在闭包捕获的 `projectRoot` /
 * `workspaceRoot`（它们是 beforeEach 里重新赋值的 `let`）。因此这里用 getter 工厂：
 * 每次调用 `makeCtx()` 时再读取根目录，保持“跟随当前用例临时目录”的语义。
 */
import type { ProjectInstructionContext } from '../project-instruction-state'

export type MakeProjectInstructionCtx = (overrides?: Partial<ProjectInstructionContext>) => ProjectInstructionContext

/** 构造绑定到当前临时根目录的 `makeCtx` 工厂。 */
export function createMakeCtx(
  getRoots: () => { projectRoot: string; workspaceRoot: string },
): MakeProjectInstructionCtx {
  return (overrides = {}) => {
    const { projectRoot, workspaceRoot } = getRoots()
    return {
      projectRoot,
      canonicalProjectRoot: projectRoot,
      workspaceSlug: 'default',
      workspaceRoot,
      ...overrides,
    }
  }
}
