/**
 * Pi 工具进度提取工具
 *
 * Pi SDK 的 tool_execution_update 事件会周期性携带 partialResult。
 * 这里把 partialResult 归一化为可经 IPC 传给渲染层的增量输出文本，
 * 让运行中的工具块也能展开看到当前输出。
 */

/**
 * 增量输出文本上限（字符数）。
 * 只保留尾部最近内容：Bash 的 partialResult 是累计快照，尾部才是用户最关心的最新输出，
 * 过长的全文会撑大 IPC 消息并让渲染层每次更新都重排整张长面板。
 */
export const PI_TOOL_PARTIAL_OUTPUT_MAX_CHARS = 20_000

/** 提取 Pi 工具 partialResult 中的增量输出文本；无法识别或不含文本时返回空串 */
export function extractPiToolPartialOutput(partialResult: unknown): string {
  let text = ''

  if (typeof partialResult === 'string') {
    text = partialResult
  } else if (partialResult && typeof partialResult === 'object') {
    const content = (partialResult as { content?: unknown }).content
    if (Array.isArray(content)) {
      text = content
        .filter((item): item is { type: string; text: string } => (
          !!item
          && typeof item === 'object'
          && (item as { type?: unknown }).type === 'text'
          && typeof (item as { text?: unknown }).text === 'string'
        ))
        .map((item) => item.text)
        .join('')
    }
  }

  if (text.length > PI_TOOL_PARTIAL_OUTPUT_MAX_CHARS) {
    return text.slice(-PI_TOOL_PARTIAL_OUTPUT_MAX_CHARS)
  }
  return text
}
