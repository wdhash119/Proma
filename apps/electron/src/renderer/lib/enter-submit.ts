/**
 * Enter 提交判定：中文输入法组合期间的 Enter 不应触发提交。
 *
 * 与仓内既有写法对齐（AskUserBanner、rich-text-input、CollapsedWorkspacePopover
 * 均使用 `!e.nativeEvent.isComposing`），抽成纯函数以便单测。
 */
export interface EnterKeyEvent {
  key: string
  isComposing: boolean
}

/** 仅当按键为 Enter 且不在输入法组合状态时才视为有效提交。 */
export function shouldSubmitOnEnter(event: EnterKeyEvent): boolean {
  return event.key === 'Enter' && !event.isComposing
}
