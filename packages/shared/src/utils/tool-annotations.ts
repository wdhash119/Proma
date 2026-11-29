/**
 * 工具注解的展示层推导
 *
 * 只把工具作者声明的 MCP / Pi 注解翻译成人类可读文案，供权限提示展示。
 * 这里没有任何审批语义：不返回 allow / deny，也不按工具名推断行为。
 */

import type { ToolAccessKind, ToolAnnotationHints } from '../types/agent'

/** 每种访问类别对应的展示文案 */
export const TOOL_ACCESS_SUMMARIES: Readonly<Record<ToolAccessKind, string>> = {
  'read-only': '工具声明为只读操作（不应修改环境）',
  destructive: '工具声明可能删除或覆盖数据',
  modifying: '工具声明可能修改环境数据',
}

/**
 * 由注解推导访问类别。
 *
 * - `readOnlyHint` 与 `destructiveHint` 同时为 true 属于自相矛盾的声明，
 *   展示上取更保守的 `destructive`，避免把有破坏性的工具标成只读。
 * - 只有 `openWorldHint` 时不推导类别：外部访问与是否修改环境无关。
 */
export function resolveToolAccessKind(
  annotations?: ToolAnnotationHints,
): ToolAccessKind | undefined {
  if (!annotations) return undefined
  if (annotations.destructiveHint === true) return 'destructive'
  if (annotations.readOnlyHint === true) return 'read-only'
  if (
    annotations.readOnlyHint === false
    || annotations.destructiveHint !== undefined
  ) {
    return 'modifying'
  }
  return undefined
}

/** 由注解推导展示文案；无注解或无法判断时为 undefined。 */
export function describeToolAccess(annotations?: ToolAnnotationHints): string | undefined {
  const kind = resolveToolAccessKind(annotations)
  return kind === undefined ? undefined : TOOL_ACCESS_SUMMARIES[kind]
}
