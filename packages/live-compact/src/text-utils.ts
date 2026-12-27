/**
 * Live Compact 共享纯文本工具函数（严格 TypeScript）。
 *
 * 保留并收口原 plan.ts / recall.ts 所需的无状态工具函数：
 * 代理对安全截断、Latin-1 快路 + CJK 校准估算、工具失败/退出码识别、参数提取与 Recall 基础类型。
 */

const CJK_CHARACTER = /[\p{Script=Han}\p{Script=Hangul}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}]/gu
const HAS_NON_LATIN1 = /[^\u0000-\u00ff]/

export const RECALL_INLINE_LIMIT = 24_000

export interface RecallItem {
  id: string
  label: string
  text: string
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/** 按 UTF-16 码元从开头安全截断，避免劈开代理对产生孤立高代理项。 */
export function safeSliceStart(text: string, maxChars: number): string {
  const value = String(text ?? '')
  if (value.length <= maxChars) return value
  if (maxChars <= 0) return ''
  const end = isHighSurrogate(value.charCodeAt(maxChars - 1)) && isLowSurrogate(value.charCodeAt(maxChars))
    ? maxChars - 1
    : maxChars
  return value.slice(0, end)
}

/** 按 UTF-16 码元从末尾安全截断，避免劈开代理对产生孤立低代理项。 */
export function safeSliceEnd(text: string, maxChars: number): string {
  const value = String(text ?? '')
  if (value.length <= maxChars) return value
  if (maxChars <= 0) return ''
  let start = value.length - maxChars
  if (start > 0 && isLowSurrogate(value.charCodeAt(start)) && isHighSurrogate(value.charCodeAt(start - 1))) {
    start += 1
  }
  return value.slice(start)
}

/**
 * 估算文本 token 数：
 * - Latin-1 O(1) 快路：直接 `ceil(length / 4)`，避免热路径分配；
 * - 含非 Latin-1 字符时按 CJK 字符类（汉字/谚文/平假名/片假名）密排速率 2/3 token/字计。
 */
export function estimateTokens(text: string): number {
  if (!text) return 0
  const value = String(text)
  if (!HAS_NON_LATIN1.test(value)) return Math.ceil(value.length / 4)
  const cjk = (value.match(CJK_CHARACTER) || []).length
  return Math.ceil(cjk / 1.5 + (value.length - cjk) / 4)
}

/** 从工具输出文本尾部或 JSON 对象提取退出码；未知时返回 null。 */
export function exitCodeOf(text: string): number | null {
  const raw = String(text || '').trim()
  const bracket = /\[exit code:\s*(-?\d+)\s*\]\s*$/i.exec(raw)
  if (bracket) return Number(bracket[1])
  const finished = /\[Command finished with exit code\s+(-?\d+)\]\s*$/i.exec(raw)
  if (finished) return Number(finished[1])
  const plain = /^exit_code=\s*(-?\d+)\s*$/i.exec(raw)
  if (plain) return Number(plain[1])
  if (raw.startsWith('{') && raw.endsWith('}')) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const code = (parsed as Record<string, unknown>).exitCode
        if (typeof code === 'number' && Number.isFinite(code)) return code
      }
    } catch {
      // 普通输出可能包含花括号
    }
  }
  return null
}

/** 判断工具结果是否失败（宿主 isError、stderr 前缀、非零退出码）。 */
export function isToolFailure(text: string, isError = false): boolean {
  if (isError) return true
  const raw = String(text || '').trim()
  if (raw.startsWith('[stderr]')) return true
  const code = exitCodeOf(raw)
  return code !== null && code !== 0
}

/** 安全解析工具参数为普通对象。 */
export function parseToolArguments(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return Object.fromEntries(Object.entries(raw))
  }
  if (typeof raw !== 'string' || raw.length === 0) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? Object.fromEntries(Object.entries(parsed))
      : {}
  } catch {
    return {}
  }
}

/** 提取工具调用的短命令/路径标签（最多 80 字符）。 */
export function callCommand(name: string, raw: unknown): string {
  const args = parseToolArguments(raw)
  const command = args.command || args.cmd || ''
  if (command) return safeSliceStart(String(command).split('\n')[0]?.trim() ?? '', 80)
  const path = String(args.file_path || args.path || args.filePath || '')
  if (path) return safeSliceStart(path, 80)
  return safeSliceStart(String(name || ''), 80)
}

/** 提取工具调用的文件路径参数。 */
export function callFilePath(raw: unknown): string {
  const args = parseToolArguments(raw)
  return String(args.file_path || args.path || args.filePath || '')
}
