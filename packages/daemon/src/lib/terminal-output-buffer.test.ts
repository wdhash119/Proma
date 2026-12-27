import { describe, expect, test } from 'bun:test'
import {
  appendTerminalOutput,
  normalizeTerminalText,
  readTerminalOutput,
  type TerminalOutputBuffer,
} from './terminal-output-buffer'
import type { TerminalOutputEvent } from '@proma/shared'

function emptyBuffer(): TerminalOutputBuffer {
  return { output: '', sequence: 0, startOffset: 0, endOffset: 0 }
}

function event(data: string, sequence: number): TerminalOutputEvent {
  return { terminalId: 't1', data, sequence }
}

describe('终端回放缓冲', () => {
  test('Given 空缓冲 When 追加输出 Then 保留原文并推进序号与偏移', () => {
    const next = appendTerminalOutput(emptyBuffer(), event('hello\r\n', 1), 1_000)
    expect(next.output).toBe('hello\r\n')
    expect(next.sequence).toBe(1)
    expect(next.startOffset).toBe(0)
    expect(next.endOffset).toBe(7)
  })

  test('Given 容量充足 When 追加多批 Then 全量拼接', () => {
    let buffer = appendTerminalOutput(emptyBuffer(), event('aa\r\n', 1), 1_000)
    buffer = appendTerminalOutput(buffer, event('bb\r\n', 2), 1_000)
    expect(buffer.output).toBe('aa\r\nbb\r\n')
    expect(buffer.endOffset).toBe(8)
  })

  test('Given 超出容量 When 截断 Then 从行首开始重放，避免半个转义序列', () => {
    // 第一批含完整行与一个被截断的转义序列尾部
    let buffer = appendTerminalOutput(emptyBuffer(), event('line-one\r\n\x1b[3', 1), 1_000)
    // 第二批把总长推过容量上限，截断点落在 'line-one' 中间
    buffer = appendTerminalOutput(buffer, event('2mcolor\r\nline-two\r\n', 2), 20)
    expect(buffer.output.startsWith('line-one')).toBe(false)
    expect(buffer.output.startsWith('2mcolor')).toBe(false)
    // 保留内容从某个行首开始（首个 \n 之后）
    expect(buffer.output).toBe('line-two\r\n')
    expect(buffer.startOffset).toBe(buffer.endOffset - buffer.output.length)
  })

  test('Given 截断后无换行 When 追加 Then 不丢尾批数据', () => {
    let buffer = appendTerminalOutput(emptyBuffer(), event('aaaa\r\n', 1), 1_000)
    buffer = appendTerminalOutput(buffer, event('bbbb', 2), 6)
    // 截断后 retained='aa\r\nbbbb' 含换行 → 从行首保留 'bbbb'
    expect(buffer.output).toBe('bbbb')
    expect(buffer.sequence).toBe(2)
  })
})

describe('终端文本还原（ConPTY / PSReadLine / ANSI 光标覆写）', () => {
  test('Given PSReadLine 首字符后退格重绘 When 还原 Then 不产生 sssh/eecho 重复字符', () => {
    const raw =
      '\u001b[?9001h\u001b[?1004h\u001b[?25l\u001b[2J\u001b[m\u001b[H'
      + '(base)\u001b[1C\u001b]0;powershell.exe\u0007'
      + '\u001b[?25hPS D:\\workspace\\src\\Proma> '
      + '\u001b[?25l\u001b[93ms\u001b[?25h\u001b[m\u001b[?25l\u001b[93m\bssh \u001b[90m-o \u001b[37mBatchMode=yes\u001b[m\r\n'
    const normalized = normalizeTerminalText(raw, { cols: 80, rows: 24 })
    expect(normalized).toBe('(base) PS D:\\workspace\\src\\Proma> ssh -o BatchMode=yes\n')
  })

  test('Given ConPTY 使用 CSI r;cH 回到命令起点重写 When 还原 Then 正确覆写且不重复', () => {
    const raw =
      '\u001b[2J\u001b[H(base)\u001b[1CPS D:\\workspace\\src\\Proma> '
      + '\u001b[93mssh\u001b[m\u001b[93m\u001b[1;35Hssh \u001b[90m--help\r\n'
      + '\u001b[munknown option -- -\r\n'
    const normalized = normalizeTerminalText(raw, { cols: 80, rows: 24 })
    expect(normalized).toBe('(base) PS D:\\workspace\\src\\Proma> ssh --help\nunknown option -- -\n')
  })

  test('Given 超过一屏滚屏后的底行 CSI 24;35H 重绘 When 还原 Then 精准覆写底行命令', () => {
    const lines = Array.from({ length: 30 }, (_, idx) => `${idx + 1}\r\n`).join('')
    const raw =
      lines
      + '(base) PS D:\\workspace\\src\\Proma> '
      + '\u001b[93mssh \u001b[90m-o \u001b[37mBatchMode=yes foo ba'
      + '\u001b[m\u001b[93m\u001b[24;35Hssh \u001b[90m-o \u001b[37mBatchMode=yes foo bar\r\n'
    const normalized = normalizeTerminalText(raw, { cols: 80, rows: 24 })
    const outputLines = normalized.trimEnd().split('\n')
    expect(outputLines.at(-1)).toBe('(base) PS D:\\workspace\\src\\Proma> ssh -o BatchMode=yes foo bar')
  })

  test('Given 超过 80 列的长命令发生软换行 When 还原 Then 拼接为完整单行不插入假换行', () => {
    const longArg = 'a'.repeat(100)
    const raw = `PS C:\\> echo ${longArg}\r\n${longArg}\r\n`
    const normalized = normalizeTerminalText(raw, { cols: 80, rows: 24 })
    expect(normalized).toBe(`PS C:\\> echo ${longArg}\n${longArg}\n`)
  })

  test('Given 回车进度条覆写与行尾擦除 CSI K When 还原 Then 保留最终内容', () => {
    const raw = 'Downloading 10% [###     ]\rDownloading 100% [########]\u001b[K\r\nDone\r\n'
    const normalized = normalizeTerminalText(raw, { cols: 80, rows: 24 })
    expect(normalized).toBe('Downloading 100% [########]\nDone\n')
  })

  test('Given readTerminalOutput 分页切片末尾遇越界 CSI 行号 When 读取 Then 收敛到当前底行且不插入空行', () => {
    const prefix = 'x'.repeat(200) + '\r\n'
    const tail =
      '(base) PS D:\\workspace\\src\\Proma> '
      + '\u001b[93mssh \u001b[90m-o \u001b[37mfoo'
      + '\u001b[24;35Hssh -o foo bar\r\n'
    const buffer = appendTerminalOutput(emptyBuffer(), event(prefix + tail, 1), 10_000)
    const result = readTerminalOutput(buffer, { offset: prefix.length, limit: 1_000, cols: 80, rows: 24 })
    expect(result.output).toBe('(base) PS D:\\workspace\\src\\Proma> ssh -o foo bar\n')
  })

  test('Given CSI @ 携带超大插入列数 When 还原 Then 钳制到列宽且不抛出异常', () => {
    // 远端任意输出都可能带巨大参数：不得触发无界数组分配或 RangeError。
    const hugeCount = normalizeTerminalText('abc\u001b[4294967296@', { cols: 10, rows: 4 })
    expect(hugeCount).toBe('abc')
    const clamped = normalizeTerminalText('abcd\u001b[4D\u001b[999999999@', { cols: 5, rows: 4 })
    expect(clamped).toBe('')
  })

  test('Given CSI @ 插入空白 When 还原 Then 后续字符右移', () => {
    const normalized = normalizeTerminalText('abcd\u001b[2D\u001b[1@', { cols: 10, rows: 4 })
    expect(normalized).toBe('ab cd')
  })
})