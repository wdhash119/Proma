import { cpSync, existsSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

function isSameOrSubpath(parentPath: string, candidatePath: string): boolean {
  const norm = (p: string): string => {
    const trimmed = p.replace(/[/\\]+$/, '')
    return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
  }
  const parent = norm(parentPath)
  const candidate = norm(candidatePath)
  return candidate === parent || candidate.startsWith(parent + sep)
}

/**
 * Move a path into an existing directory without replacing an existing entry.
 * Falls back to copy-and-delete when the source and destination are on different volumes.
 */
export function movePathSafely(sourcePath: string, targetDir: string): string {
  const source = resolve(sourcePath)
  const target = resolve(targetDir)
  const destination = join(target, basename(source))

  if (!statSync(target).isDirectory()) {
    throw new Error('目标路径不是文件夹')
  }
  const sourceStats = statSync(source)
  // 用 realpath 解析符号链接后再判断自包含，防止目标经 symlink 指向源目录内部绕过检查，
  // 在 EXDEV 回退路径下先 cp 再 rm 造成源目录数据丢失。
  let realSource = source
  let realTarget = target
  try { realSource = realpathSync(source) } catch { /* 保留 resolve 结果 */ }
  try { realTarget = realpathSync(target) } catch { /* 保留 resolve 结果 */ }
  if (sourceStats.isDirectory() && isSameOrSubpath(realSource, realTarget)) {
    throw new Error('不能将文件夹移动到自身或其子目录中')
  }
  const samePath = process.platform === 'win32'
    ? source.toLowerCase() === destination.toLowerCase()
    : source === destination
  if (samePath) return destination
  if (existsSync(destination)) {
    throw new Error(`目标文件已存在: ${basename(source)}`)
  }

  try {
    renameSync(source, destination)
    return destination
  } catch (error) {
    if (errorCode(error) !== 'EXDEV') throw error
  }

  cpSync(source, destination, {
    recursive: sourceStats.isDirectory(),
    errorOnExist: true,
    force: false,
    preserveTimestamps: true,
  })

  try {
    rmSync(source, { recursive: sourceStats.isDirectory(), force: false })
  } catch (error) {
    throw new Error(`已复制到目标，但未能删除源文件: ${error instanceof Error ? error.message : String(error)}`)
  }

  return destination
}
