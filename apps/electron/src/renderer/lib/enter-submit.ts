/**
 * Enter 提交判定：中文输入法组合期间的 Enter 不应触发提交。
 *
 * 与仓内既有写法对齐（AskUserBanner、rich-text-input、CollapsedWorkspacePopover
 * 均使用 `!e.nativeEvent.isComposing`），抽成纯函数以便单测。
 *
 * keyCode 229 兜底参照 VaultNoteTitle：部分 Chromium 输入法先派发 compositionend
 * 再派发 keydown，此时 `isComposing` 已经是 false，只有 keyCode 仍是 229。
 * 把这条兜底收进判定函数，避免各调用点各自漏写。
 */
export interface EnterKeyLike {
  key: string
  /** React 合成事件的 nativeEvent 与原生 KeyboardEvent 结构一致，两处都能直接传入。 */
  nativeEvent: {
    /** 输入法组合是否进行中。 */
    isComposing: boolean
    /** Chromium 输入法确认键的 keyCode（229）。 */
    keyCode: number
  }
}

/** 仅当按键为 Enter、不处于输入法组合态、且不是 229 确认键时才视为有效提交。 */
export function shouldSubmitOnEnter(event: EnterKeyLike): boolean {
  if (event.nativeEvent.isComposing) return false
  if (event.nativeEvent.keyCode === 229) return false
  return event.key === 'Enter'
}
