/**
 * Pi 上下文溢出的组合判定。
 *
 * 判定分两层，先跑 Proma 既有窄判定，未命中再交给上游：
 * 1. 可识别的 prompt-too-long 错误文案（`isPromptTooLongError`）；
 * 2. `length` + 零输出 + 输入已占满窗口 99% 的截断信号（MiMo 风格）；
 * 3. `@earendil-works/pi-ai` 的 `isContextOverflow`：覆盖更多供应商文案，并识别
 *    z.ai 这类「成功返回但输入已超窗口」的静默溢出。
 *
 * 与迁移前 `pi-agent-adapter.ts` 的私有实现相比，`isPiContextOverflow` 的判定内容
 * 只多出上游这一层。`stop` 静默溢出由 Pi 原生「只压缩、不重试」路径处理，
 * 不能进入 Proma 的错误终态 gate。
 */

import type { AssistantMessage } from '@earendil-works/pi-ai/compat'
import { isPromptTooLongError } from '../agent-error-utils'

/**
 * 上游 `@earendil-works/pi-ai` 的 `isContextOverflow` 匹配器。
 *
 * 为什么用注入而不是静态 import：主进程 bundle 是 CJS 且把 pi 包设为 external，
 * 而这些包的 exports 只暴露 `import` 条件；静态值导入会被 esbuild 转成 require，
 * 运行时抛 ERR_PACKAGE_PATH_NOT_EXPORTED。adapter 经动态 `await import()` 取得
 * 该函数后注入，与 SDK 的加载方式一致。
 */
export type PiContextOverflowMatcher = (
  message: AssistantMessage,
  contextWindow: number | undefined,
) => boolean

/** 输入占满窗口的判定比例，与迁移前窄判定和上游 MiMo 分支保持一致。 */
const FILLED_CONTEXT_RATIO = 0.99

function countInputTokens(message: AssistantMessage): number {
  const usage = message.usage
  if (!usage) return 0
  return (usage.input ?? 0) + (usage.cacheRead ?? 0)
}

/**
 * MiMo 风格截断：服务端把超长输入裁到刚好填满窗口，没有生成空间，于是以 `length`
 * 收尾且输出为 0。这类结果必须补一次压缩，否则下一回合依旧没有输出空间。
 */
function isFilledContextLengthStop(message: AssistantMessage, contextWindow: number): boolean {
  if (message.stopReason !== 'length' || message.usage.output !== 0) return false
  return countInputTokens(message) >= contextWindow * FILLED_CONTEXT_RATIO
}

/**
 * 单条 assistant 消息是否表示上下文溢出。
 *
 * 用量字段按类型是必填的；真实消息总会带上，这里仍防御缺字段的历史消息，
 * 让它们只走文案判定，避免把 `undefined` 传进上游 usage 计算。
 */
export function isPiContextOverflow(
  message: AssistantMessage,
  contextWindow: number | undefined,
  matchUpstream: PiContextOverflowMatcher,
): boolean {
  if (message.stopReason === 'error' && isPromptTooLongError(message.errorMessage)) return true
  if (!message.usage) {
    // 上游 error 文案分支不读 usage；仅 error 可以安全继续，stop/length 分支必须先排除。
    return message.stopReason === 'error' && matchUpstream(message, undefined)
  }
  if (contextWindow && isFilledContextLengthStop(message, contextWindow)) return true
  return matchUpstream(message, contextWindow)
}

/**
 * 回合级判定：本回合的最终结果是否应按上下文溢出处理。
 *
 * 调用方据此延后错误终态、等 Pi 自己完成溢出压缩。正常 stop 不进入错误 gate：
 * Pi 对 stop 溢出只压缩且不续跑，适配器现有的 pendingTerminalResult 已等待
 * session.prompt() 收尾；若把正常回答扣进 gate，用户中断时反而可能丢失它。
 */
export function shouldTreatCurrentTurnResultAsOverflow(
  message: AssistantMessage,
  contextWindow: number | undefined,
  matchUpstream: PiContextOverflowMatcher,
): boolean {
  return message.stopReason !== 'stop' && isPiContextOverflow(message, contextWindow, matchUpstream)
}
