/**
 * 视觉中继（`../vision-relay-service`）的单点 mock。
 *
 * ## 为什么需要这个模块
 *
 * `pi-agent-adapter` / `pi-builtin-tools` 在模块顶层静态 import `vision-relay-service`，
 * 而后者会拉起 `sharp`、`channel-manager`、`settings-service` 等一长串主进程依赖。
 * 两个适配器测试（`adapters/flash-sh-bash-operations.test.ts`、
 * `adapters/pi-live-compact-load-state.test.ts`）都不测视觉路径，只需要「这条静态边不爆」，
 * 于是各自 `mock.module('../vision-relay-service', ...)` 注册了完全相同的两个函数的假实现。
 * 这正是 `scripts/mock-module-conflicts-baseline.json` 里的 `vision-relay-service` 类冲突。
 *
 * ## 形状与行为
 *
 * 形状取仓内全部 importer 的并集（`inspectImageWithVisionRelay`、`getVisionRelayRouteLabel`）：
 * 只有这两个具名导出被真实代码消费，多给反而会让「谁在用」变模糊。行为放进
 * `visionRelayMockState`，默认值与迁移前两个文件的假实现逐字一致，不下调覆盖：
 *
 * - `inspectImageWithVisionRelay` 恒返回 `{ ok: false, error: 'vision relay disabled in test' }`
 *   （迁移前就是这种**不符合 `VisionRelayResult` 判别联合**的旧字面量，这里保持原样，
 *   避免顺手改形状把视觉失败分支的断言一起改掉）；
 * - `getVisionRelayRouteLabel` 恒返回 `'test'`。
 *
 * 需要断言「视觉可用」分支的测试，自己在本文件的 `beforeEach` 里改写状态，不要另起
 * `mock.module`。
 *
 * ## 调用方式
 *
 * ```ts
 * reclaimVisionRelayMock()          // 抢注册槽，必须写在动态加载业务模块之前
 * const adapter = await import('./pi-agent-adapter')
 * afterEach(() => resetVisionRelayMock())
 * ```
 */

import { mock } from 'bun:test'

export interface VisionRelayMockState {
  /** `getVisionRelayRouteLabel()` 的返回值。 */
  routeLabel: string | undefined
  /** `inspectImageWithVisionRelay()` 恒返回的失败结果（保持迁移前的旧字面量）。 */
  failure: { ok: false; error: string }
}

function createDefaultState(): VisionRelayMockState {
  return {
    routeLabel: 'test',
    failure: { ok: false, error: 'vision relay disabled in test' },
  }
}

/** mock 的当前行为；`resetVisionRelayMock()` 会整体复位。 */
export const visionRelayMockState: VisionRelayMockState = createDefaultState()

function buildVisionRelayModuleMock(): Record<string, unknown> {
  return {
    inspectImageWithVisionRelay: async () => ({ ...visionRelayMockState.failure }),
    getVisionRelayRouteLabel: () => visionRelayMockState.routeLabel,
  }
}

const visionRelayModuleMock = buildVisionRelayModuleMock()

let installed = false

function register(): void {
  mock.module('../vision-relay-service', () => visionRelayModuleMock)
}

/** 幂等注册：模块首次 import 时调用一次即可。 */
export function installVisionRelayMock(): void {
  if (installed) return
  installed = true
  register()
}

/**
 * 无条件重新注册，抢回注册槽。
 *
 * 用途：更早的测试文件注册过自己的 `../vision-relay-service` mock 时，已迁移文件在
 * 动态加载适配器模块前调用本函数换回统一假实现。
 */
export function reclaimVisionRelayMock(): void {
  installed = true
  register()
}

/** 复位行为句柄并重新注册（防止同进程更早的 `mock.restore()` 留下空槽）。 */
export function resetVisionRelayMock(): void {
  Object.assign(visionRelayMockState, createDefaultState())
  reclaimVisionRelayMock()
}

/**
 * 已知边界：
 *
 * 1. 只提供两个具名导出。新增对 `vision-relay-service` 其它导出的运行时依赖时，
 *    后续加载的文件会拿到不完整形状，需要同步扩展本 mock。
 * 2. 假实现的失败字面量不是合法的 `VisionRelayResult`（缺 `code` / `message`）。
 *    这是迁移前后的既有形态；要用视觉失败分支的测试请显式提供完整结果，而不是依赖默认值。
 */

installVisionRelayMock()
