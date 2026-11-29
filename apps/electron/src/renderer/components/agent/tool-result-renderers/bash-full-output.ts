/**
 * Bash 全量输出落盘失败原因的取值与去重规则。
 *
 * pi 的 bash 工具在输出被截断、且完整输出无法写入临时文件时，会在工具结果
 * details 里带 `fullOutputError: string`；Proma 通过
 * `SDKUserMessage.tool_use_result` 原样透传该 details。
 *
 * 这里只关心「落盘失败」这一种情况：
 * - 正常的 `fullOutputPath`（完整输出已保存到临时文件）不是错误，不提示；
 * - details 缺失、非对象、字段非字符串或空串，都不提示；
 * - 工具结果正文里已经包含同一原因时（pi 会在输出末尾写
 *   `Could not save the full output: <原因>`），不再重复展示。
 */

import { getCollapsiblePreviewContent } from './collapsible-result'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 折叠空白，便于跨换行/缩进比较同一段原因文本。 */
function normalizeForMatch(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * 从 `tool_use_result` 读取 bash 落盘失败原因。
 *
 * 只接受非空字符串；其余形状（含正常落盘的 `fullOutputPath`）一律忽略。
 */
export function readBashFullOutputError(toolUseResult: unknown): string | undefined {
  if (!isRecord(toolUseResult)) return undefined
  const raw = toolUseResult.fullOutputError
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * 是否需要在工具结果里额外展示落盘失败原因。
 *
 * 结果正文（模型可见输出）通常已带同样的原因；仅当正文丢失该原因时补充提示，
 * 例如会话存储把超大 tool_result 截断成前 2000 字符，尾部 footer 因此消失。
 */
export function shouldShowBashFullOutputError(
  result: string | undefined,
  fullOutputError: string | undefined,
): boolean {
  if (!fullOutputError) return false
  if (!result || result.trim().length === 0) return true
  // 原因若只存在于默认 15 行预览之外，用户仍看不到，必须额外提示。
  return !normalizeForMatch(getCollapsiblePreviewContent(result)).includes(normalizeForMatch(fullOutputError))
}

/** 工具行外层默认收起时直接提示；展开后按实际可见内容去重。 */
export function shouldShowShellFullOutputError(
  result: string | undefined,
  fullOutputError: string | undefined,
  resultExpanded: boolean,
  contentExpanded = false,
): boolean {
  if (!fullOutputError) return false
  if (contentExpanded) {
    if (!result || result.trim().length === 0) return true
    return !normalizeForMatch(result).includes(normalizeForMatch(fullOutputError))
  }
  return !resultExpanded || shouldShowBashFullOutputError(result, fullOutputError)
}
