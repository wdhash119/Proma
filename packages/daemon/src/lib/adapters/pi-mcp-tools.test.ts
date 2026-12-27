import { expect, test } from 'bun:test'
import { toPiToolAnnotations } from './pi-mcp-tools'

test('Given github 风格只读工具注解 When 转换 Then 透传 readOnlyHint 与 openWorldHint', () => {
  expect(toPiToolAnnotations({ readOnlyHint: true, openWorldHint: true })).toEqual({
    readOnlyHint: true,
    openWorldHint: true,
  })
})

test('Given 写工具注解 When 转换 Then 透传 readOnlyHint=false 与 destructiveHint', () => {
  expect(toPiToolAnnotations({ readOnlyHint: false, destructiveHint: true })).toEqual({
    readOnlyHint: false,
    destructiveHint: true,
  })
})

test('Given 无注解工具 When 转换 Then 返回 undefined 以保持旧行为', () => {
  expect(toPiToolAnnotations(undefined)).toBeUndefined()
  expect(toPiToolAnnotations({})).toBeUndefined()
})

test('Given 注解字段不是布尔值 When 转换 Then 丢弃该字段而不做类型转换', () => {
  const annotations = {
    readOnlyHint: true,
    destructiveHint: 'yes',
  } as unknown as Parameters<typeof toPiToolAnnotations>[0]

  expect(toPiToolAnnotations(annotations)).toEqual({ readOnlyHint: true })
})

test('Given 两个提示组合（readOnlyHint 与 destructiveHint 同为 true）When 转换 Then 原样保留两个字段由展示层取舍', () => {
  expect(toPiToolAnnotations({ readOnlyHint: true, destructiveHint: true })).toEqual({
    readOnlyHint: true,
    destructiveHint: true,
  })
})

test('Given idempotentHint 与 openWorldHint 组合 When 转换 Then 两个字段都透传', () => {
  expect(toPiToolAnnotations({ idempotentHint: true, openWorldHint: false })).toEqual({
    idempotentHint: true,
    openWorldHint: false,
  })
})
