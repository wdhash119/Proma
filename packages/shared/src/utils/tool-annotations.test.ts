import { expect, test } from 'bun:test'
import { TOOL_ACCESS_SUMMARIES, describeToolAccess, resolveToolAccessKind } from './tool-annotations'
import type { ToolAnnotationHints } from '../types/agent'

test('Given github 风格只读工具（readOnlyHint 为 true）When 推导访问类别 Then 标记为 read-only', () => {
  const annotations: ToolAnnotationHints = { readOnlyHint: true, openWorldHint: true }

  expect(resolveToolAccessKind(annotations)).toBe('read-only')
  expect(describeToolAccess(annotations)).toBe(TOOL_ACCESS_SUMMARIES['read-only'])
})

test('Given 写工具（readOnlyHint 为 false）When 推导访问类别 Then 标记为 modifying', () => {
  const annotations: ToolAnnotationHints = { readOnlyHint: false, destructiveHint: false }

  expect(resolveToolAccessKind(annotations)).toBe('modifying')
  expect(describeToolAccess(annotations)).toBe(TOOL_ACCESS_SUMMARIES.modifying)
})

test('Given 无注解 When 推导访问类别 Then 返回 undefined 且不产生文案', () => {
  expect(resolveToolAccessKind(undefined)).toBeUndefined()
  expect(resolveToolAccessKind({})).toBeUndefined()
  expect(describeToolAccess(undefined)).toBeUndefined()
  expect(describeToolAccess({})).toBeUndefined()
})

test('Given destructiveHint 与 readOnlyHint 同时为 true When 推导访问类别 Then 取更保守的 destructive', () => {
  const annotations: ToolAnnotationHints = { readOnlyHint: true, destructiveHint: true }

  expect(resolveToolAccessKind(annotations)).toBe('destructive')
  expect(describeToolAccess(annotations)).toBe(TOOL_ACCESS_SUMMARIES.destructive)
})

test('Given 只有 openWorldHint When 推导访问类别 Then 不推断访问类别', () => {
  const annotations: ToolAnnotationHints = { openWorldHint: true }

  expect(resolveToolAccessKind(annotations)).toBeUndefined()
  expect(describeToolAccess(annotations)).toBeUndefined()
})

test('Given 只有 idempotentHint When 推导访问类别 Then 不推断是否修改环境', () => {
  expect(resolveToolAccessKind({ idempotentHint: true })).toBeUndefined()
  expect(resolveToolAccessKind({ idempotentHint: false })).toBeUndefined()
})

test('Given destructiveHint 为 true 且 readOnlyHint 为 false When 推导访问类别 Then 标记为 destructive', () => {
  expect(resolveToolAccessKind({ readOnlyHint: false, destructiveHint: true })).toBe('destructive')
})
