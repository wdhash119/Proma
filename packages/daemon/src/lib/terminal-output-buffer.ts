import type { TerminalOutputEvent } from '@proma/shared'

export interface TerminalOutputBuffer {
  /** 当前仍保留在内存中的原始 PTY 输出。 */
  output: string
  /** 单终端最后接收的输出事件序号。 */
  sequence: number
  /** output 在该终端完整输出流中的起始字符偏移。 */
  startOffset: number
  /** 完整输出流截至目前的字符偏移（exclusive）。 */
  endOffset: number
}

export interface TerminalOutputReadOptions {
  /** 从完整输出流的指定字符偏移开始读取；省略时读取末尾。 */
  offset?: number
  /** 最多返回的原始 PTY 字符数。 */
  limit?: number
  /** 终端列数（用于还原 ConPTY / PSReadLine / ZLE 光标定位与软换行），默认 80。 */
  cols?: number
  /** 终端行数（用于还原视口相对光标定位），默认 24。 */
  rows?: number
}

export interface TerminalOutputReadResult {
  /** 供 Agent 阅读的、去除终端控制序列后的文本。 */
  output: string
  /** 当前内存缓冲仍可读取的完整输出流起始偏移。 */
  availableStartOffset: number
  /** 当前完整输出流的末尾偏移（exclusive）。 */
  availableEndOffset: number
  /** 本次读取的原始输出范围起点。 */
  offset: number
  /** 下一页应传入的 offset。 */
  nextOffset: number
  /** 缓冲区之前已有输出因容量限制不可用，或本次默认从末尾读取而省略了前文。 */
  truncatedBefore: boolean
  /** 当前缓冲区中还有未读取的后续输出。 */
  truncatedAfter: boolean
}

const DEFAULT_READ_CHARS = 12_000
const MAX_READ_CHARS = 48_000
const DEFAULT_TERMINAL_COLS = 80
const DEFAULT_TERMINAL_ROWS = 24

/** 保留可重放的末尾输出；序列号始终对应最后一批已接收数据。 */
export function appendTerminalOutput(
  buffer: TerminalOutputBuffer,
  event: TerminalOutputEvent,
  maxChars: number,
): TerminalOutputBuffer {
  const output = `${buffer.output}${event.data}`
  let retainedOutput = output.length > maxChars ? output.slice(output.length - maxChars) : output
  // 容量截断可能落在转义序列中间；重放时从行首开始，避免半个序列被当成普通文本叠进屏幕。
  if (output.length > maxChars) {
    const firstNewline = retainedOutput.indexOf('\n')
    if (firstNewline >= 0 && firstNewline < retainedOutput.length - 1) {
      retainedOutput = retainedOutput.slice(firstNewline + 1)
    }
  }
  const endOffset = buffer.endOffset + event.data.length
  return {
    output: retainedOutput,
    sequence: event.sequence,
    startOffset: endOffset - retainedOutput.length,
    endOffset,
  }
}

/**
 * 从有限的 PTY 回放缓冲中分页读取终端文本。
 * offset 使用原始 PTY 流的字符偏移，因而即使缓冲滚动也能明确告知调用方可用范围。
 */
export function readTerminalOutput(
  buffer: TerminalOutputBuffer,
  options: TerminalOutputReadOptions = {},
): TerminalOutputReadResult {
  const limit = normalizeLimit(options.limit)
  const requestedOffset = normalizeOffset(options.offset)
  const defaultOffset = Math.max(buffer.startOffset, buffer.endOffset - limit)
  const offset = clamp(requestedOffset ?? defaultOffset, buffer.startOffset, buffer.endOffset)
  const nextOffset = Math.min(buffer.endOffset, offset + limit)
  const rawOutput = buffer.output.slice(offset - buffer.startOffset, nextOffset - buffer.startOffset)
  const truncatedBefore = buffer.startOffset > 0 || offset > buffer.startOffset

  return {
    output: normalizeTerminalText(rawOutput, {
      cols: options.cols,
      rows: options.rows,
      startedMidStream: truncatedBefore,
    }),
    availableStartOffset: buffer.startOffset,
    availableEndOffset: buffer.endOffset,
    offset,
    nextOffset,
    truncatedBefore,
    truncatedAfter: nextOffset < buffer.endOffset,
  }
}

function normalizeLimit(value: number | undefined): number {
  if (value === undefined) return DEFAULT_READ_CHARS
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_READ_CHARS) {
    throw new Error(`终端输出读取长度必须是 1 到 ${MAX_READ_CHARS} 之间的整数`)
  }
  return value
}

function normalizeOffset(value: number | undefined): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('终端输出偏移必须是非负整数')
  return value
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

interface NormalizeTerminalTextOptions {
  cols?: number
  rows?: number
  /** 为 true 时表示切片从输出流中间开始，CUP 越界行号应收敛到当前底行而非插入大片空行。 */
  startedMidStream?: boolean
}

/**
 * 轻量级 VT100/ConPTY 屏幕缓冲还原器：
 * PTY 输出含颜色、窗口标题、退格覆写（\b）、回车覆写（\r）、光标定位（CSI H/f/A/B/C/D/G）
 * 和行/屏擦除（CSI K/J/X/P/@）等控制序列。尤其是 Windows PowerShell 的 PSReadLine 会在语法高亮时
 * 先输出首字符/首词再用 \b 或 CSI r;cH 退回重写整行；若仅用正则剥离控制序列，会把重绘内容拼成
 * `sssh` / `sshssh` 之类的重复字符，并丢失 CSI nC 产生的空格。
 * 本函数在虚拟屏幕网格上忠实执行光标移动与覆写，并将软换行重新拼接回完整逻辑行。
 */
export function normalizeTerminalText(
  output: string,
  options: NormalizeTerminalTextOptions = {},
): string {
  if (!output) return ''

  const cols = normalizeScreenDimension(options.cols, DEFAULT_TERMINAL_COLS)
  const rows = normalizeScreenDimension(options.rows, DEFAULT_TERMINAL_ROWS)
  const startedMidStream = options.startedMidStream === true

  let lines: string[][] = [[]]
  let wrapped: boolean[] = [false]
  let viewportTop = 0
  let row = 0
  let col = 0
  let pendingWrap = false
  let savedRowOffset = 0
  let savedCol = 0

  const ensureRow = (targetRow: number): void => {
    while (lines.length <= targetRow) {
      lines.push([])
      wrapped.push(false)
    }
    if (targetRow >= viewportTop + rows) {
      viewportTop = targetRow - rows + 1
    }
  }

  const clearWideOverlap = (line: string[], index: number): void => {
    if (index < 0 || index >= line.length) return
    if (line[index] === '' && index > 0) {
      line[index - 1] = ' '
      line[index] = ' '
    } else if (index + 1 < line.length && line[index + 1] === '') {
      line[index] = ' '
      line[index + 1] = ' '
    }
  }

  const writeChar = (ch: string, width: number): void => {
    if (width === 0) return

    if (pendingWrap) {
      row += 1
      col = 0
      pendingWrap = false
      ensureRow(row)
      wrapped[row] = true
    }

    if (width === 2 && col >= cols - 1) {
      row += 1
      col = 0
      ensureRow(row)
      wrapped[row] = true
    }

    ensureRow(row)
    const line = lines[row]!
    while (line.length < col) line.push(' ')

    clearWideOverlap(line, col)
    if (width === 2) clearWideOverlap(line, col + 1)

    line[col] = ch
    if (width === 2) {
      line[col + 1] = ''
    }

    const nextCol = col + width
    if (nextCol >= cols) {
      col = cols - 1
      pendingWrap = true
    } else {
      col = nextCol
    }
  }

  const hasVisibleContent = (): boolean => lines.some((line) => line.some((cell) => cell !== '' && cell !== ' '))

  const len = output.length
  let i = 0
  while (i < len) {
    const code = output.charCodeAt(i)

    // ESC 序列
    if (code === 0x1b) {
      if (i + 1 >= len) break
      const next = output.charCodeAt(i + 1)

      // CSI: ESC [
      if (next === 0x5b) {
        let j = i + 2
        let privatePrefix = ''
        if (j < len) {
          const prefixCode = output.charCodeAt(j)
          if (prefixCode >= 0x3c && prefixCode <= 0x3f) {
            privatePrefix = output[j]!
            j += 1
          }
        }
        const paramStart = j
        while (j < len) {
          const c = output.charCodeAt(j)
          if (c >= 0x30 && c <= 0x3f) j += 1
          else break
        }
        const paramStr = output.slice(paramStart, j)
        while (j < len) {
          const c = output.charCodeAt(j)
          if (c >= 0x20 && c <= 0x2f) j += 1
          else break
        }
        if (j >= len) break
        const finalChar = output[j]!
        i = j + 1

        if (privatePrefix) continue
        const params = parseCsiParams(paramStr)
        const p0 = params[0]
        const p1 = params[1]

        switch (finalChar) {
          case 'A': // CUU 光标上移
            row = Math.max(viewportTop, row - (p0 || 1))
            pendingWrap = false
            break
          case 'B': // CUD 光标下移
            row = Math.min(viewportTop + rows - 1, row + (p0 || 1))
            ensureRow(row)
            pendingWrap = false
            break
          case 'C': // CUF 光标右移
            col = Math.min(cols - 1, col + (p0 || 1))
            pendingWrap = false
            break
          case 'D': // CUB 光标左移
            col = Math.max(0, col - (p0 || 1))
            pendingWrap = false
            break
          case 'E': // CNL 光标下移并回行首
            row = Math.min(viewportTop + rows - 1, row + (p0 || 1))
            col = 0
            ensureRow(row)
            pendingWrap = false
            break
          case 'F': // CPL 光标上移并回行首
            row = Math.max(viewportTop, row - (p0 || 1))
            col = 0
            pendingWrap = false
            break
          case 'G': // CHA 光标绝对列（1-based）
          case '`':
            col = clamp((p0 || 1) - 1, 0, cols - 1)
            pendingWrap = false
            break
          case 'd': { // VPA 光标绝对行（1-based）
            const targetOffset = clamp((p0 || 1) - 1, 0, rows - 1)
            const candidate = viewportTop + targetOffset
            row = startedMidStream && viewportTop === 0 && candidate >= lines.length
              ? lines.length - 1
              : candidate
            ensureRow(row)
            pendingWrap = false
            break
          }
          case 'H': // CUP / HVP 光标定位（1-based row;col）
          case 'f': {
            const targetOffset = clamp((p0 || 1) - 1, 0, rows - 1)
            const candidate = viewportTop + targetOffset
            row = startedMidStream && viewportTop === 0 && candidate >= lines.length
              ? lines.length - 1
              : candidate
            col = clamp((p1 || 1) - 1, 0, cols - 1)
            ensureRow(row)
            pendingWrap = false
            break
          }
          case 'K': { // EL 行内擦除
            ensureRow(row)
            const line = lines[row]!
            const mode = p0 ?? 0
            if (mode === 0) {
              if (col < line.length) {
                clearWideOverlap(line, col)
                line.length = col
              }
            } else if (mode === 1) {
              const end = Math.min(col + 1, line.length)
              clearWideOverlap(line, end - 1)
              for (let k = 0; k < end; k++) line[k] = ' '
            } else if (mode === 2) {
              line.length = 0
            }
            pendingWrap = false
            break
          }
          case 'J': { // ED 屏内擦除
            const mode = p0 ?? 0
            if (mode === 0) {
              ensureRow(row)
              const line = lines[row]!
              if (col < line.length) {
                clearWideOverlap(line, col)
                line.length = col
              }
              for (let r = row + 1; r < lines.length; r++) {
                lines[r] = []
                wrapped[r] = false
              }
            } else if (mode === 1) {
              for (let r = viewportTop; r < row; r++) {
                lines[r] = []
                wrapped[r] = false
              }
              ensureRow(row)
              const line = lines[row]!
              const end = Math.min(col + 1, line.length)
              for (let k = 0; k < end; k++) line[k] = ' '
            } else if (mode === 2 || mode === 3) {
              if (!hasVisibleContent()) {
                lines = [[]]
                wrapped = [false]
                viewportTop = 0
                row = 0
                col = 0
              } else {
                // 保留清屏前的历史输出供 Agent 查阅，在下方开启干净视口。
                viewportTop = lines.length
                lines.push([])
                wrapped.push(false)
                row = viewportTop
                col = 0
              }
            }
            pendingWrap = false
            break
          }
          case 'X': { // ECH 擦除字符
            ensureRow(row)
            const line = lines[row]!
            const count = p0 || 1
            for (let k = 0; k < count && col + k < cols; k++) {
              clearWideOverlap(line, col + k)
              if (col + k < line.length) line[col + k] = ' '
            }
            pendingWrap = false
            break
          }
          case 'P': { // DCH 删除字符
            ensureRow(row)
            const line = lines[row]!
            const count = p0 || 1
            if (col < line.length) {
              clearWideOverlap(line, col)
              line.splice(col, count)
            }
            pendingWrap = false
            break
          }
          case '@': { // ICH 插入空白字符
            ensureRow(row)
            const line = lines[row]!
            // 参数量可来自任意 PTY 输出，必须先钳制到当前行剩余列宽，避免无界分配或 RangeError。
            const count = Math.min(p0 || 1, Math.max(0, cols - col))
            while (line.length < col) line.push(' ')
            if (count > 0) {
              clearWideOverlap(line, col)
              const blanks: string[] = []
              for (let k = 0; k < count; k++) blanks.push(' ')
              line.splice(col, 0, ...blanks)
            }
            if (line.length > cols) line.length = cols
            pendingWrap = false
            break
          }
          case 's':
            savedRowOffset = row - viewportTop
            savedCol = col
            break
          case 'u':
            row = viewportTop + clamp(savedRowOffset, 0, rows - 1)
            col = clamp(savedCol, 0, cols - 1)
            ensureRow(row)
            pendingWrap = false
            break
          default:
            break
        }
        continue
      }

      // OSC: ESC ] ... (BEL | ESC \)
      if (next === 0x5d) {
        i = skipStringTerminatedSequence(output, i + 2, true)
        continue
      }

      // DCS / SOS / PM / APC: ESC P|X|^|_ ... ESC \
      if (next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
        i = skipStringTerminatedSequence(output, i + 2, false)
        continue
      }

      // 字符集切换: ESC ( ) * + <designator>
      if (next === 0x28 || next === 0x29 || next === 0x2a || next === 0x2b) {
        i = Math.min(len, i + 3)
        continue
      }

      // DECSC / DECRC
      if (next === 0x37) {
        savedRowOffset = row - viewportTop
        savedCol = col
        i += 2
        continue
      }
      if (next === 0x38) {
        row = viewportTop + clamp(savedRowOffset, 0, rows - 1)
        col = clamp(savedCol, 0, cols - 1)
        ensureRow(row)
        pendingWrap = false
        i += 2
        continue
      }

      // 其它 ESC 中间字节 + 单终结字节
      if (next >= 0x20 && next <= 0x2f) {
        i = Math.min(len, i + 3)
        continue
      }
      i += 2
      continue
    }

    // C0 控制字符
    if (code === 0x0d) { // \r
      col = 0
      pendingWrap = false
      i += 1
      continue
    }
    if (code === 0x0a || code === 0x0b || code === 0x0c) { // \n \v \f
      row += 1
      col = 0
      pendingWrap = false
      ensureRow(row)
      wrapped[row] = false
      i += 1
      continue
    }
    if (code === 0x08) { // \b
      if (pendingWrap) {
        pendingWrap = false
      } else if (col > 0) {
        col -= 1
      }
      i += 1
      continue
    }
    if (code === 0x09) { // \t
      pendingWrap = false
      col = Math.min(cols - 1, ((col >> 3) + 1) << 3)
      i += 1
      continue
    }
    if (code < 0x20 || code === 0x7f) {
      i += 1
      continue
    }

    // 普通可打印字符（支持代理对 / Unicode 码点）
    const cp = output.codePointAt(i)!
    const step = cp > 0xffff ? 2 : 1
    const ch = output.slice(i, i + step)
    writeChar(ch, getCodePointDisplayWidth(cp))
    i += step
  }

  // 将软换行续行拼回原逻辑行，并裁剪非续行末尾的填充空格。
  const logicalLines: string[] = []
  for (let r = 0; r < lines.length; r++) {
    const rawLine = lines[r]!.join('')
    if (wrapped[r] && logicalLines.length > 0) {
      logicalLines[logicalLines.length - 1] += rawLine
    } else {
      if (logicalLines.length > 0) {
        logicalLines[logicalLines.length - 1] = logicalLines[logicalLines.length - 1]!.trimEnd()
      }
      logicalLines.push(rawLine)
    }
  }
  if (logicalLines.length > 0) {
    logicalLines[logicalLines.length - 1] = logicalLines[logicalLines.length - 1]!.trimEnd()
  }

  return logicalLines.join('\n')
}

function normalizeScreenDimension(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return fallback
  return Math.min(500, Math.floor(value))
}

function parseCsiParams(paramStr: string): number[] {
  if (!paramStr) return []
  return paramStr.split(';').map((part) => {
    if (!part) return 0
    const parsed = Number.parseInt(part, 10)
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
  })
}

function skipStringTerminatedSequence(output: string, start: number, allowBel: boolean): number {
  const len = output.length
  let i = start
  while (i < len) {
    const c = output.charCodeAt(i)
    if (allowBel && c === 0x07) return i + 1
    if (c === 0x1b && i + 1 < len && output.charCodeAt(i + 1) === 0x5c) return i + 2
    i += 1
  }
  return len
}

/** 估算 Unicode 码点在等宽终端中的显示列宽（0 / 1 / 2），用于对齐中文路径等宽字符列号。 */
function getCodePointDisplayWidth(cp: number): number {
  if (
    (cp >= 0x0300 && cp <= 0x036f)
    || (cp >= 0x1ab0 && cp <= 0x1aff)
    || (cp >= 0x1dc0 && cp <= 0x1dff)
    || (cp >= 0x20d0 && cp <= 0x20ff)
    || (cp >= 0xfe20 && cp <= 0xfe2f)
    || (cp >= 0xfe00 && cp <= 0xfe0f)
    || cp === 0x200d
  ) {
    return 0
  }
  if (
    cp >= 0x1100 && (
      cp <= 0x115f
      || cp === 0x2329
      || cp === 0x232a
      || (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f)
      || (cp >= 0xac00 && cp <= 0xd7a3)
      || (cp >= 0xf900 && cp <= 0xfaff)
      || (cp >= 0xfe10 && cp <= 0xfe19)
      || (cp >= 0xfe30 && cp <= 0xfe6f)
      || (cp >= 0xff00 && cp <= 0xff60)
      || (cp >= 0xffe0 && cp <= 0xffe6)
      || (cp >= 0x1f300 && cp <= 0x1f9ff)
      || (cp >= 0x20000 && cp <= 0x3fffd)
    )
  ) {
    return 2
  }
  return 1
}
