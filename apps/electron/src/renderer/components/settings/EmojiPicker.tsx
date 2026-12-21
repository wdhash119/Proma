/**
 * EmojiPicker — 头像表情选择器
 *
 * 仅本文件静态依赖 @emoji-mart/react 与 @emoji-mart/data（约 480 kB）。
 * GeneralSettings 通过 React.lazy 在用户点击头像时才加载它，避免重库进入首屏。
 */

import * as React from 'react'
import Picker from '@emoji-mart/react'
import data from '@emoji-mart/data'

/** emoji-mart 选择回调的 emoji 对象类型 */
export interface EmojiMartEmoji {
  id: string
  name: string
  native: string
  unified: string
  keywords: string[]
  shortcodes: string
}

interface EmojiPickerProps {
  onEmojiSelect: (native: string) => void
}

export function EmojiPicker({ onEmojiSelect }: EmojiPickerProps): React.ReactElement {
  return (
    <Picker
      data={data}
      onEmojiSelect={(emoji: EmojiMartEmoji) => onEmojiSelect(emoji.native)}
      locale="zh"
      theme="auto"
      previewPosition="none"
      skinTonePosition="search"
      perLine={8}
    />
  )
}
