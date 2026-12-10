/**
 * Pi SDK（`@earendil-works/pi-coding-agent`）会话树假实现单点注册。
 *
 * ## 为什么需要这个模块
 *
 * `agent-session-manager` 在 fork / rewind 时才 `await import('@earendil-works/pi-coding-agent')`，
 * 真正跑起来需要一份合法的 Pi 会话 JSONL 与 entry 树。`agent-session-manager.test.ts`
 * 用一份只含 `SessionManager` 的假实现隔离这些语义，但它此前是文件内
 * `mock.module('@earendil-works/pi-coding-agent', ...)`：Bun 的注册表是进程级的
 * （语义见 `env-mocks.ts` 头部），于是同一进程里任何后续加载 `@earendil-works/pi-coding-agent`
 * 的模块都会拿到这份假实现。仓内已有多个文件为此专门绕开裸 specifier
 * （`adapters/pi-live-compact-output-recovery-probe.test.ts` 按绝对路径加载 `dist/`、
 * `adapters/pi-tool-search-probe.test.ts` 同理、`adapters/pi-model-capability-overrides.test.ts`
 * 现造 fake），这就是 `scripts/mock-module-conflicts-baseline.json` 里的
 * `@earendil-works/pi-coding-agent` 类冲突。
 *
 * 收口后注册点只剩这里一处，且形状与行为都有句柄可查，绕开裸 specifier 的文件继续
 * 绕开（它们验证的是真实宿主契约，换成 fake 等于自证）。
 *
 * ## 形状
 *
 * 取仓内全部消费者的运行期并集：只有 `agent-session-manager` 的 fork / rewind 会真正
 * `sdk.SessionManager.open(...)` / `sdk.SessionManager.forkFrom(...)`，其余模块对
 * `pi-coding-agent` 的引用全是 `import type`（编译期擦除）。因此 mock 只暴露
 * `SessionManager`，与迁移前文件内的形状一致，不额外编造导出。
 *
 * ## 行为（与迁移前逐字对齐）
 *
 * - `SessionManager.open(sessionFile)` 返回的 manager：`createBranchedSession(entryId)` 在
 *   `piCodingAgentMockState.artifactDir` 下写一个空文件 `.pi-branch-<entryId>.jsonl` 并返回路径，
 *   `getSessionFile()` 回 `sessionFile`，`getSessionId()` 回 `'pi-test-session'`；
 * - `SessionManager.forkFrom(branchFile)` 写空文件 `.pi-fork.jsonl`，`getSessionFile()` 回该路径，
 *   `getSessionId()` 回 `'pi-fork-session'`；
 * - 两边的 `getEntry(entryId)` 只认 `piCodingAgentMockState.knownEntryIds` 里的 id
 *   （默认 `['entry-keep']`，与迁移前「只有 entry-keep 存在」的语义相同）。
 *
 * ## 调用方式
 *
 * ```ts
 * import { piCodingAgentMockState, reclaimPiCodingAgentMock } from './test-support/pi-coding-agent-mock'
 *
 * reclaimPiCodingAgentMock()                              // 抢注册槽
 * piCodingAgentMockState.artifactDir = tempHome           // 分叉产物落到夹具目录
 * const manager = await import('./agent-session-manager') // 业务模块一律动态加载
 * ```
 */

import { mock } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export interface PiCodingAgentMockState {
  /** 分叉 / 回退产物写入目录；null 表示 `os.tmpdir()`。 */
  artifactDir: string | null
  /** 假 entry 树里「存在」的 entry id；`getEntry()` 只对这些返回对象。 */
  knownEntryIds: string[]
}

function createDefaultState(): PiCodingAgentMockState {
  return { artifactDir: null, knownEntryIds: ['entry-keep'] }
}

/** mock 的当前行为；`resetPiCodingAgentMock()` 会整体复位。 */
export const piCodingAgentMockState: PiCodingAgentMockState = createDefaultState()

function artifactDir(): string {
  return piCodingAgentMockState.artifactDir ?? tmpdir()
}

function knownEntry(entryId: string): { id: string } | undefined {
  return piCodingAgentMockState.knownEntryIds.includes(entryId) ? { id: entryId } : undefined
}

/** 写一个空产物文件并返回路径：真实 `createBranchedSession` 也要先落地文件再被 existsSync 校验。 */
function writeEmptyArtifact(fileName: string): string {
  const file = join(artifactDir(), fileName)
  writeFileSync(file, '', 'utf-8')
  return file
}

function buildPiCodingAgentModuleMock(): Record<string, unknown> {
  return {
    SessionManager: {
      open: (sessionFile: string) => ({
        createBranchedSession: (entryId: string) => writeEmptyArtifact(`.pi-branch-${entryId}.jsonl`),
        getSessionFile: () => sessionFile,
        getSessionId: () => 'pi-test-session',
        getEntry: (entryId: string) => knownEntry(entryId),
      }),
      forkFrom: (_branchFile: string) => {
        const forkFile = writeEmptyArtifact('.pi-fork.jsonl')
        return {
          getSessionFile: () => forkFile,
          getSessionId: () => 'pi-fork-session',
          getEntry: (entryId: string) => knownEntry(entryId),
        }
      },
    },
  }
}

const piCodingAgentModuleMock = buildPiCodingAgentModuleMock()

let installed = false

function register(): void {
  mock.module('@earendil-works/pi-coding-agent', () => piCodingAgentModuleMock)
}

/** 幂等注册：模块首次 import 时调用一次即可。 */
export function installPiCodingAgentMock(): void {
  if (installed) return
  installed = true
  register()
}

/**
 * 无条件重新注册，抢回注册槽。
 *
 * 用途：更早的测试文件（外部贡献或回滚进来的旧风格文件）注册过自己的
 * `@earendil-works/pi-coding-agent` mock 时，已迁移文件在动态加载业务模块前调用本函数换回统一假实现。
 */
export function reclaimPiCodingAgentMock(): void {
  installed = true
  register()
}

/** 复位行为句柄并重新注册（防止同进程更早的 `mock.restore()` 留下空槽）。 */
export function resetPiCodingAgentMock(): void {
  Object.assign(piCodingAgentMockState, createDefaultState())
  reclaimPiCodingAgentMock()
}

/**
 * 已知边界：
 *
 * 1. 只提供 `SessionManager`。新增对 `pi-coding-agent` 的**运行期值导入**（不是 `import type`）时，
 *    比本文件更晚加载的模块会拿到不完整形状并抛 `ExportNotFound`，需要同步扩展本 mock。
 * 2. 分叉产物是空文件，不含 entry 树内容；只用于 `existsSync` 与 metadata 断言，
 *    不验证 Pi 会话内容本身（那属于 `pi-live-compact-output-recovery-probe.test.ts`
 *    这类按 dist 绝对路径加载真实实现的文件）。
 * 3. `artifactDir` / `knownEntryIds` 是共享可变字段，必须每例（或每个文件）显式设置并在
 *    收尾复位；否则夹具可能写进 `os.tmpdir()` 或沿用上一个文件的 entry 名单。
 */

installPiCodingAgentMock()
