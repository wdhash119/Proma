/**
 * `tool_search` 激活胶层（阶段三 #9 Layer 1）。
 *
 * Pi 把 `tool_search` 注册为 **inactive**：`createToolSearchExtension()` 只负责注册工具，
 * 真正让它出现在模型声明列表里要靠 `setActiveTools()`（SDK 文档：`--tools`、`defaultTools`
 * 或 `setActiveTools()`）。Proma 的 adapter 用自己的 extensionFactories 组合扩展，没有 CLI
 * 参数也没有 `defaultTools` 配置，所以需要这一层把激活动作做掉。
 *
 * 分工：
 * - 本工厂**只激活**，不注册 `tool_search`；注册由 `sdk.createToolSearchExtension()` 负责，
 *   两者由 adapter 一起放进 `extensionFactories`。这样激活逻辑在“没有 tool_search 注册”时
 *   天然是空操作，不会凭空造出工具。
 * - `session_start`：SDK 语义上覆盖 startup / new / resume / fork / reload 的 loadout 重铺。
 *   注意 Proma 从不调用 `session.bindExtensions`，该事件在 Proma 里不会触发；
 *   实际激活以 `before_agent_start` 为准，这里保留订阅只为 SDK 语义完整性。
 * - `before_agent_start`：Pi 在每轮 run 之前才最终确定本轮 loadout（`_prepareRun` 里
 *   `before_agent_start` 之后紧接 `_preparePromptAndToolLoadout`），所以这里再确认一次，
 *   能吸收 adapter 侧其它扩展/恢复逻辑后写的 `setActiveTools()`。
 *
 * 幂等性：已激活时直接返回，不调用 `setActiveTools()`。`setActiveTools()` 会重建 system prompt
 * 并记录工具变更；每轮无条件调用会让提示词缓存失效，也会在 transcript 里刷出无意义的工具变更。
 *
 * 红线：不替换 `createMcpExtension`（Proma 未使用），不动凭据层，本文件零 `any`。
 */

import type { ExtensionAPI, ExtensionFactory } from '@earendil-works/pi-coding-agent'

/** `tool_search` 的工具名。SDK 只在 `extensions/tool-search/tool.js` 内部导出该常量，未从包根导出。 */
export const PI_TOOL_SEARCH_TOOL_NAME = 'tool_search'

/**
 * 创建“把 `tool_search` 加进 active 集合”的 Pi inline extension。
 *
 * 必须在 `sdk.createToolSearchExtension()` 之后加入 `extensionFactories`：扩展按数组顺序加载，
 * 先注册再激活才不会在首次 `session_start` 时因“工具未注册”被 `setActiveTools()` 忽略。
 * （即使顺序反了也不会抛错，只是首次运行要多等一次 `before_agent_start`。）
 */
export function createPiToolSearchActivationExtension(): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    const activate = (): void => {
      const activeTools = pi.getActiveTools()
      if (activeTools.includes(PI_TOOL_SEARCH_TOOL_NAME)) return
      pi.setActiveTools([...activeTools, PI_TOOL_SEARCH_TOOL_NAME])
    }

    pi.on('session_start', () => {
      activate()
    })
    pi.on('before_agent_start', () => {
      activate()
    })
  }
}
