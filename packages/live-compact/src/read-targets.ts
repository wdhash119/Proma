/**
 * 工具调用真实文件/归档重读识别（严格 TypeScript）。
 *
 * 精简移植自 references/pi-live-compact/src/penro-read-targets.js（Apache-2.0 衍生部分，见 NOTICE/LICENSE-PENRO）。
 * 支持 Windows 盘符/UNC 与 POSIX 路径；过滤失败调用与写/删/重命名等非读命令。
 */

import { basename, posix } from 'node:path'

const toPosix = (p: string): string => p.replaceAll('\\', '/')

function normalizePosixKeepUnc(p: string): string {
  const posixPath = toPosix(p).replace(/^@/, '')
  if (posixPath.startsWith('//') && !posixPath.startsWith('///')) {
    return `/${posix.normalize(posixPath)}`
  }
  return posix.normalize(posixPath)
}

export interface ToolResultLike {
  isError?: boolean
  toolCallId?: string
  resultFor?: string
  resultContents?: Record<string, unknown>
  resultErrors?: Record<string, unknown>
}

export function failedCalls(messages: readonly ToolResultLike[]): Set<string> {
  const failed = new Set<string>()
  for (const message of messages) {
    if (message.isError) {
      if (message.toolCallId) failed.add(message.toolCallId)
      if (message.resultFor) failed.add(message.resultFor)
      for (const id of Object.keys(message.resultContents ?? {})) failed.add(id)
    }
    for (const [id, error] of Object.entries(message.resultErrors ?? {})) {
      if (error) failed.add(id)
    }
  }
  return failed
}

const NON_READ_TOOLS = new Set([
  'write', 'write_file', 'edit', 'edit_file', 'replace_file', 'delete', 'delete_file',
  'remove', 'rm', 'mv', 'move', 'mkdir',
])

const SHELLS = new Set(['bash', 'sh', 'shell', 'zsh', 'exec', 'exec_command', 'run_command', 'powershell'])

const NON_READ_COMMANDS = new Set([
  ':', 'echo', 'printf', 'tee', 'ls', 'll', 'la', 'dir', 'rm', 'rmdir', 'mv', 'cp', 'touch', 'stat',
  'mkdir', 'chmod', 'chown', 'ln', 'test', '[', '[[', 'true', 'false', 'cd', 'pwd', 'export',
  'unset', 'basename', 'dirname', 'realpath', 'readlink', 'find', 'git',
])

const OPTION_VALUES: Record<string, readonly string[]> = {
  head: ['-n', '-c', '--lines', '--bytes'],
  tail: ['-n', '-c', '--lines', '--bytes'],
  cut: ['-d', '-f', '-b', '-c', '--delimiter', '--fields', '--bytes', '--characters'],
  grep: ['-A', '-B', '-C', '-m', '--include', '--exclude'],
  rg: ['-A', '-B', '-C', '-m', '-g', '--glob', '-t', '--type'],
  awk: ['-F', '-v'],
  jq: ['-L'],
}

const DIRECT_READS = new Set(['read', 'read_file', 'read_lines', 'view', 'view_file', 'grep', 'rg', 'search'])

export function isDirectRead(tool: string): boolean {
  return DIRECT_READS.has(tool)
}

function inputs(words: readonly string[]): string[] {
  const [command, ...args] = words
  if (!command) return []
  const tool = basename(command)
  if (NON_READ_COMMANDS.has(tool) || tool.includes('=')) return []
  const takesProgram = ['grep', 'rg', 'sed', 'awk', 'jq'].includes(tool)
  let needsProgram = takesProgram
  let options = true
  const files: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? ''
    if (options && arg === '--') {
      options = false
    } else if (options && arg.startsWith('-') && arg !== '-') {
      if (tool === 'sed' && (/^-[^-]*i/.test(arg) || arg.startsWith('--in-place'))) return []
      if (tool === 'rg' && (arg === '--files' || arg === '--type-list')) return []
      if (takesProgram && /^(-[ef]|--(regexp|expression|file)(=|$))/.test(arg)) {
        if (/^(-[ef]|--(regexp|expression|file))$/.test(arg)) i += 1
        needsProgram = false
      } else if (tool === 'jq' && ['--arg', '--argjson'].includes(arg)) {
        i += 2
      } else if (Object.hasOwn(OPTION_VALUES, tool) && OPTION_VALUES[tool]?.includes(arg)) {
        i += 1
      } else if (!takesProgram && arg.includes('=')) {
        files.push(arg.slice(arg.indexOf('=') + 1))
      }
    } else if (needsProgram) {
      needsProgram = false
    } else {
      files.push(arg)
    }
  }
  return files
}

function commandArgs(words: readonly string[]): string[] {
  const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/
  let start = 0
  while (start < words.length) {
    while (start < words.length && assignment.test(words[start] ?? '')) start += 1
    const name = words[start] ? basename(words[start]!) : ''
    if (name === 'env') {
      start += 1
      while (start < words.length && (words[start] ?? '').startsWith('-')) start += 1
      continue
    }
    if (name === 'command') {
      start += 1
      while (start < words.length && (words[start] ?? '').startsWith('-')) {
        if (words[start] === '--') {
          start += 1
          break
        }
        start += 1
      }
      continue
    }
    break
  }
  return words.slice(start)
}

function heredoc(command: string, start: number, delimiter: string, stripTabs: boolean): { body: string; end: number } {
  let line = start
  while (line < command.length) {
    const newline = command.indexOf('\n', line)
    const end = newline < 0 ? command.length : newline
    const text = command.slice(line, end)
    if ((stripTabs ? text.replace(/^\t+/, '') : text) === delimiter) {
      return { body: command.slice(start, line), end }
    }
    line = end + 1
  }
  return { body: command.slice(start), end: command.length }
}

function shellInputs(command: string): string[] {
  const files: string[] = []
  let args: string[] = []
  let redirected: string | undefined
  let heredocEnd = -1
  let word: string | undefined
  let quotedWord = false
  let quote = ''
  let redirect = ''
  let i = 0

  const finishWord = (): void => {
    if (word !== undefined && (redirect === '<<' || redirect === '<<-')) {
      const start = (heredocEnd >= 0 ? heredocEnd : command.indexOf('\n', i)) + 1
      if (start > 0) {
        const doc = heredoc(command, start, word, redirect === '<<-')
        redirected = doc.body
        heredocEnd = doc.end
      }
    }
    if (word !== undefined && !redirect) args.push(word)
    if (word !== undefined && redirect === '<') redirected = word
    if (word !== undefined) redirect = ''
    word = undefined
    quotedWord = false
  }

  let skip = false
  let success: boolean | undefined
  const finishCommand = (operator: string): void => {
    finishWord()
    if (operator === '\n' && heredocEnd >= 0) {
      i = heredocEnd
      heredocEnd = -1
    }
    if (redirected) args.push('--', redirected)
    if (!skip) {
      const resolved = commandArgs(args)
      files.push(...inputs(resolved))
      success = resolved[0] === 'false' ? false : ['true', ':', 'echo'].includes(resolved[0] ?? '') ? true : undefined
    }
    skip = (operator === '&&' && success === false) || (operator === '||' && success === true)
    args = []
    redirected = undefined
    redirect = ''
  }

  for (; i <= command.length; i += 1) {
    const c = command[i] ?? '\n'
    if (c === '\\' && quote !== "'") {
      const next = command[i + 1]
      const isUncLead = !word && next === '\\' && /[\p{L}\p{N}_.-]/u.test(command[i + 2] ?? '')
      const isPathChar = Boolean(next && /[\p{L}\p{N}_.-]/u.test(next))
      const separator = quote === '"'
        ? Boolean(next && !'"\\$`\n'.includes(next))
        : Boolean(
            isUncLead
            || (isPathChar && (word ? true : /^\\[^\s"';&|<>]*\\/.test(command.slice(i)))),
          )
      if (separator) {
        word = (word ?? '') + c
        continue
      }
      i += 1
      if (i >= command.length) return files
      if (command[i] !== '\n') {
        quotedWord = true
        word = (word ?? '') + (command[i] ?? '')
      }
    } else if (quote) {
      if (c === quote) quote = ''
      else word = (word ?? '') + c
    } else if (c === '"' || c === "'") {
      quote = c
      quotedWord = true
      word ??= ''
    } else if (c === '#' && word === undefined) {
      while (i < command.length && command[i] !== '\n') i += 1
      finishCommand('\n')
    } else if (c === '&' && command[i + 1] === '>') {
      finishWord()
      redirect = '>'
      i += command[i + 2] === '>' ? 2 : 1
    } else if (c === '>' || c === '<') {
      if (!quotedWord && word && /^\d+$/.test(word)) word = undefined
      finishWord()
      if (c === '<' && command[i + 1] === '<') {
        redirect = command[i + 2] === '<' ? '<<<' : command[i + 2] === '-' ? '<<-' : '<<'
        i += redirect.length - 1
      } else if (command[i + 1] === '&') {
        redirect = c + '&'
        i += 1
      } else {
        redirect = c
      }
    } else if (';&|\n'.includes(c)) {
      const double = (c === '&' || c === '|') && command[i + 1] === c
      finishCommand(double ? c + c : c)
      if (double) i += 1
    } else if (/\s/.test(c)) {
      finishWord()
    } else {
      word = (word ?? '') + c
    }
  }
  return files
}

/**
 * 从单条工具调用识别其读取的文件路径（写入 `files` 集合）与归档引用（返回值）。
 * Live Compact 自身的回读工具（`spine_recall` / `live_compact_recall` / `live_compact_context`）
 * 由调用侧直接汇报验证过的回读事件，此处返回空数组避免重复计数。
 */
export function readTargets(
  tool: string,
  raw: string,
  root?: string,
  files?: Set<string>,
): string[] {
  let args: unknown
  try {
    args = JSON.parse(raw)
  } catch {
    return []
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return []
  const record = args as Record<string, unknown>
  if (tool === 'penro_context') return record.action === 'read' ? ['history.txt'] : []
  if (NON_READ_TOOLS.has(tool) || (tool === 'str_replace_editor' && record.command !== 'view')) return []
  if (tool === 'spine_recall' || tool === 'live_compact_context' || tool === 'live_compact_recall') return []

  const queue: unknown[] = []
  if (SHELLS.has(tool)) {
    const command = record.command ?? record.cmd
    if (typeof command !== 'string') return []
    queue.push(...shellInputs(command))
  } else {
    for (const [key, value] of Object.entries(record)) {
      if (['search', 'grep', 'rg'].includes(tool) && ['query', 'pattern', 'regexp'].includes(key)) continue
      if (!files || !isDirectRead(tool) || ['path', 'file', 'file_path', 'paths', 'files', 'filename'].includes(key)) {
        queue.push(value)
      }
    }
  }

  const normRoot = root ? posix.normalize(toPosix(root)).replace(/\/$/, '') : undefined
  const ownSession = normRoot ? posix.basename(normRoot) : undefined
  const targets: string[] = []

  for (let i = 0; i < queue.length; i += 1) {
    const item = queue[i]
    if (item && typeof item === 'object') {
      for (const value of Object.values(item as Record<string, unknown>)) queue.push(value)
      continue
    }
    if (typeof item !== 'string' || !item) continue
    const normalized = normalizePosixKeepUnc(item)
    if (normRoot && normalized.startsWith(`${normRoot}/`)) {
      const name = normalized.slice(normRoot.length + 1)
      if (/^[a-f0-9]{32}\.txt$/.test(name)) {
        targets.push(name)
        continue
      }
    }
    if (
      files
      && !/(?:^|\/)(?:\.penro|tool-out)\//.test(normalized)
      && !normalized.endsWith('.spine.jsonl')
      && (isDirectRead(tool) || SHELLS.has(tool) || /[\\/]|\.\w+$/.test(item))
    ) {
      files.add(normalized)
    }

    for (const rawToken of item.split(/[\s"'\x60()[\]{},;=<>|&]+/)) {
      const token = toPosix(rawToken)
      const mentionsArchive = token.includes('.penro/')
        || token.includes('tool-out/')
        || token.includes('.spine.jsonl')
        || Boolean(normRoot && token.includes(normRoot))
      if (!mentionsArchive) continue
      let full = posix.normalize(token.replace(/^@/, ''))
      if (normRoot && full.startsWith(`${normRoot}/`)) full = `.penro/${full.slice(normRoot.length + 1)}`
      let offload: RegExpMatchArray | null = null
      if (normRoot) {
        offload = full.match(/^(?:\.penro\/)?(tool-out\/[^/]+)$/)
        if (!offload && ownSession) {
          const prefix = `.penro/${ownSession}/`
          if (full.startsWith(prefix)) offload = full.slice(prefix.length).match(/^(tool-out\/[^/]+)$/)
        }
      } else {
        offload = full.match(/(?:^|\/)(tool-out\/[^/]+)$/)
      }
      const archive = full.match(/(?:^|\/)\.penro\/(?:[^/]+\/)?(history\.txt|catalog(?:\/.*)?)$/)
      const spine = full.match(/([^/]+\.spine\.jsonl)$/)
      if (offload?.[1]) targets.push(offload[1])
      else if (archive?.[1]) targets.push(archive[1])
      else if (spine?.[1]) targets.push(spine[1])
    }
  }
  return targets
}
