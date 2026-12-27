/**
 * 文本输出宿主适配接口测试（零 Electron 依赖）。
 *
 * 覆盖 text-output-host 的注册表语义：
 * 1. 未注册宿主（Headless / 纯 Bun）时安全回退：聚焦判定 false、剪贴板写入 false；
 * 2. 注册宿主后按接口委托，并透传剪贴板文本与返回值；
 * 3. setTextOutputHost(null) 清除宿主后恢复回退行为。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import {
  isTextOutputMainWindowFocused,
  setTextOutputHost,
  writeTextOutputClipboard,
} from './text-output-host'

afterEach(() => {
  setTextOutputHost(null)
})

describe('text-output-host', () => {
  test('未注册宿主时安全回退：聚焦判定 false、剪贴板写入 false', () => {
    expect(isTextOutputMainWindowFocused()).toBe(false)
    expect(writeTextOutputClipboard('未注册宿主时的文本')).toBe(false)
  })

  test('聚焦判定委托给已注册宿主', () => {
    let focused = true
    setTextOutputHost({
      isMainWindowFocused: () => focused,
      writeClipboardText: () => true,
    })

    expect(isTextOutputMainWindowFocused()).toBe(true)
    focused = false
    expect(isTextOutputMainWindowFocused()).toBe(false)
  })

  test('剪贴板写入委托给已注册宿主并透传文本', () => {
    const writes: string[] = []
    setTextOutputHost({
      isMainWindowFocused: () => false,
      writeClipboardText: (text) => {
        writes.push(text)
        return true
      },
    })

    expect(writeTextOutputClipboard('第一段')).toBe(true)
    expect(writeTextOutputClipboard('第一段\n第二段')).toBe(true)
    expect(writes).toEqual(['第一段', '第一段\n第二段'])
  })

  test('宿主报告写入失败时返回 false', () => {
    setTextOutputHost({
      isMainWindowFocused: () => false,
      writeClipboardText: () => false,
    })

    expect(writeTextOutputClipboard('写入失败')).toBe(false)
  })

  test('setTextOutputHost(null) 清除宿主后恢复回退', () => {
    setTextOutputHost({
      isMainWindowFocused: () => true,
      writeClipboardText: () => true,
    })
    expect(isTextOutputMainWindowFocused()).toBe(true)
    expect(writeTextOutputClipboard('清除前')).toBe(true)

    setTextOutputHost(null)
    expect(isTextOutputMainWindowFocused()).toBe(false)
    expect(writeTextOutputClipboard('清除后')).toBe(false)
  })
})
