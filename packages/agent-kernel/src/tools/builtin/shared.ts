/** 内置工具共享的小工具函数（不依赖本地 path 模块，兼容远端后端路径）。 */

/** 取父目录路径（同时兼容 / 与 \ 分隔符）。 */
export function parentPath(filePath: string): string {
  const slash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  if (slash < 0) {
    return '.'
  }
  if (slash === 0) {
    return filePath.slice(0, 1)
  }
  const candidate = filePath.slice(0, slash)
  if (/^[A-Za-z]:$/.test(candidate)) {
    return candidate + filePath[slash]
  }
  return candidate
}

/** 头部安全截断（按 UTF-8 字节，避免产生孤立替换字符）。 */
export function truncateHeadText(text: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return ''
  }
  const buffer = Buffer.from(text, 'utf-8')
  if (buffer.length <= maxBytes) {
    return text
  }
  let end = maxBytes
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) {
    end -= 1
  }
  return buffer.subarray(0, end).toString('utf-8')
}

/** 规范化换行为 LF。 */
export function normalizeToLf(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}
