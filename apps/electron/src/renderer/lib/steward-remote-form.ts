/**
 * 管家「远程指挥」表单的纯函数层。
 *
 * 渲染层只负责收集输入：白名单以「一行一个发送者 ID」的 textarea 呈现，
 * 保存前必须归一化成主进程可直接落盘的字符串数组。
 *
 * 归一化规则与主进程放行判定保持一致（`bridge-command-handler.ts`
 * 的 `isStewardRemoteAllowed` 使用 trim 后的精确比较）：
 * - 逐行解析，去掉首尾空白；
 * - 丢弃空行；
 * - 同一 ID 只保留第一次出现的顺序，避免重复项让白名单长度失真；
 * - 保留原始大小写与内部字符，不做模糊匹配。
 */

import type { StewardRemoteConfig } from '@proma/shared'

/** 弹窗内的可编辑草稿；白名单保持 textarea 的原始文本，保存时才解析。 */
export interface StewardRemoteDraft {
  directMessageOnly: boolean
  allowedSenderIdsText: string
}

/** 把 textarea 文本解析为白名单数组：trim、去空行、按出现顺序去重。 */
export function parseAllowedSenderIds(text: string): string[] {
  const seen = new Set<string>()
  const ids: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const id = line.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}

/** 把已保存的白名单回填为 textarea 文本：一行一个。 */
export function formatAllowedSenderIds(ids: readonly string[]): string {
  return ids.join('\n')
}

/** 由已保存的配置生成草稿；缺省字段与主进程归一化同向（仅私聊默认开）。 */
export function createStewardRemoteDraft(remote: StewardRemoteConfig): StewardRemoteDraft {
  return {
    directMessageOnly: remote.directMessageOnly !== false,
    allowedSenderIdsText: formatAllowedSenderIds(remote.allowedSenderIds),
  }
}

/** 保存时提交给 updateStewardConfig 的 remote 补丁。 */
export function toStewardRemotePatch(draft: StewardRemoteDraft): StewardRemoteConfig {
  return {
    directMessageOnly: draft.directMessageOnly,
    allowedSenderIds: parseAllowedSenderIds(draft.allowedSenderIdsText),
  }
}
