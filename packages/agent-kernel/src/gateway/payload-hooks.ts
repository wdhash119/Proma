import type { KernelPayloadHook } from '../types/gateway.ts'

/**
 * 把多个 payload 改写钩子组合成单个链式钩子。
 *
 * 语义：
 * - 按传入顺序依次执行，后一个钩子接收前一个钩子的返回值；
 * - 钩子返回 undefined 表示保持当前 payload 不变；
 * - 钩子抛错直接向上传播（由 pi-ai 请求路径转为流错误，不静默吞掉）。
 */
export function composePayloadHooks(
  hooks: readonly KernelPayloadHook[],
): KernelPayloadHook | undefined {
  if (hooks.length === 0) {
    return undefined
  }
  const [single] = hooks
  if (hooks.length === 1 && single) {
    return single
  }
  return async (payload, model) => {
    let current = payload
    for (const hook of hooks) {
      const next = await hook(current, model)
      if (next !== undefined) {
        current = next
      }
    }
    return current
  }
}
