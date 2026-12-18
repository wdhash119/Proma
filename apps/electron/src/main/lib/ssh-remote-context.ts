/**
 * SSH 远端项目上下文探测器（AGENTS.md / CLAUDE.md + 远端环境快照）
 *
 * 在 SSH 工作区会话启动前，通过 SshSessionManager（优先复用 FSH2 常驻通道）
 * 轻量探测远端项目根的规则文件与基础工具链环境，带短 TTL 缓存与超时保护，
 * 绝不因远端网络波动阻塞正常对话。
 */

import type { SshProjectTarget } from '@proma/shared'
import { quoteRemotePathForShell } from './ssh-config-parser'
import { buildSshSessionKey, sshSessionManager, type SshSessionManager } from './ssh-session-manager'

const CACHE_TTL_MS = 2 * 60 * 1000
const MAX_INSTRUCTION_BYTES = 24 * 1024
const PROBE_TIMEOUT_MS = 4_000

export interface SshRemoteContextSnapshot {
  hostLabel: string
  remotePath: string
  osInfo?: string
  user?: string
  gitBranch?: string
  tools: string[]
  instructionFile?: {
    path: string
    content: string
    truncated: boolean
  }
  probedAt: number
}

interface CacheEntry {
  snapshot: SshRemoteContextSnapshot
  expiresAt: number
}

const contextCache = new Map<string, CacheEntry>()
const inflightProbes = new Map<string, Promise<SshRemoteContextSnapshot>>()

function buildCacheKey(target: SshProjectTarget): string {
  return `${buildSshSessionKey(target)}::${target.remotePath}`
}

export function invalidateSshRemoteContextCache(target?: SshProjectTarget): void {
  if (!target) {
    contextCache.clear()
    return
  }
  contextCache.delete(buildCacheKey(target))
}

async function readRemoteInstructionFile(
  target: SshProjectTarget,
  manager: SshSessionManager,
): Promise<SshRemoteContextSnapshot['instructionFile']> {
  const root = target.remotePath.replace(/\/+$/, '') || '~'
  const candidates = [`${root}/AGENTS.md`, `${root}/CLAUDE.md`]
  for (const candidate of candidates) {
    try {
      const st = await manager.stat(target, candidate)
      if (!st.exists || !st.is_file) continue
      const raw = await manager.readFileText(target, candidate, MAX_INSTRUCTION_BYTES + 1024)
      const trimmed = raw.trim()
      if (!trimmed) continue
      const trimmedBytes = Buffer.from(trimmed, 'utf-8')
      const truncated = trimmedBytes.length > MAX_INSTRUCTION_BYTES
      const content = truncated
        ? trimmedBytes.subarray(0, MAX_INSTRUCTION_BYTES).toString('utf-8').replace(/\uFFFD$/, '') + '\n\n...(truncated)'
        : trimmed
      return { path: candidate, content, truncated }
    } catch {
      // 文件不存在或不可读，尝试下一个候选
    }
  }
  return undefined
}

async function probeRemoteEnv(
  target: SshProjectTarget,
  manager: SshSessionManager,
): Promise<{ osInfo?: string; user?: string; gitBranch?: string; tools: string[] }> {
  const rootArg = quoteRemotePathForShell(target.remotePath)
  const cmd = [
    'printf "OS=%s\\n" "$(uname -srm 2>/dev/null || echo unknown)"',
    'printf "USER=%s\\n" "$(whoami 2>/dev/null || echo unknown)"',
    `printf "BRANCH=%s\\n" "$(git -C ${rootArg} rev-parse --abbrev-ref HEAD 2>/dev/null || true)"`,
    'TOOLS=""',
    'for t in git python3 node bun cargo rustc go gcc cmake docker nvidia-smi npu-smi; do command -v "$t" >/dev/null 2>&1 && TOOLS="$TOOLS $t"; done',
    'printf "TOOLS=%s\\n" "$TOOLS"',
  ].join('\n')

  try {
    const res = await manager.exec(target, cmd, { timeoutMs: PROBE_TIMEOUT_MS })
    if (res.exitCode !== 0 && !res.stdout.trim()) {
      return { tools: [] }
    }
    let osInfo: string | undefined
    let user: string | undefined
    let gitBranch: string | undefined
    let tools: string[] = []
    for (const line of res.stdout.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.startsWith('OS=')) osInfo = trimmed.slice(3).trim() || undefined
      else if (trimmed.startsWith('USER=')) user = trimmed.slice(5).trim() || undefined
      else if (trimmed.startsWith('BRANCH=')) gitBranch = trimmed.slice(7).trim() || undefined
      else if (trimmed.startsWith('TOOLS=')) {
        tools = trimmed.slice(6).trim().split(/\s+/).filter(Boolean)
      }
    }
    return { osInfo, user, gitBranch, tools }
  } catch {
    return { tools: [] }
  }
}

/**
 * 探测远端 SSH 项目环境与规则文件（带 2 分钟 TTL 缓存与 4 秒超时上限）。
 */
export async function probeSshRemoteContext(
  target: SshProjectTarget,
  manager: SshSessionManager = sshSessionManager,
  options?: { forceRefresh?: boolean; timeoutMs?: number },
): Promise<SshRemoteContextSnapshot> {
  const cacheKey = buildCacheKey(target)
  const now = Date.now()
  if (!options?.forceRefresh) {
    const cached = contextCache.get(cacheKey)
    if (cached && cached.expiresAt > now) {
      return cached.snapshot
    }
  }

  const existingInflight = inflightProbes.get(cacheKey)
  if (existingInflight && !options?.forceRefresh) {
    return existingInflight
  }

  const hostLabel = target.hostAlias?.trim() || (target.username ? `${target.username}@${target.host}` : target.host)
  const fallback: SshRemoteContextSnapshot = {
    hostLabel,
    remotePath: target.remotePath,
    tools: [],
    probedAt: now,
  }

  const probePromise = (async (): Promise<SshRemoteContextSnapshot> => {
    try {
      const [env, instructionFile] = await Promise.all([
        probeRemoteEnv(target, manager),
        readRemoteInstructionFile(target, manager),
      ])
      const snapshot: SshRemoteContextSnapshot = {
        hostLabel,
        remotePath: target.remotePath,
        ...env,
        ...(instructionFile ? { instructionFile } : {}),
        probedAt: Date.now(),
      }
      contextCache.set(cacheKey, {
        snapshot,
        expiresAt: Date.now() + CACHE_TTL_MS,
      })
      return snapshot
    } catch {
      return fallback
    }
  })().finally(() => {
    inflightProbes.delete(cacheKey)
  })

  inflightProbes.set(cacheKey, probePromise)

  const capMs = options?.timeoutMs ?? PROBE_TIMEOUT_MS
  return Promise.race([
    probePromise,
    new Promise<SshRemoteContextSnapshot>((resolve) => setTimeout(() => resolve(fallback), capMs)),
  ])
}

/** 将远端探测结果格式化为可追加到系统提示词的紧凑区块。 */
export function formatSshRemoteContextBlock(snapshot: SshRemoteContextSnapshot): string {
  const sections: string[] = []
  const envLines: string[] = [
    `- 主机: \`${snapshot.hostLabel}\``,
    `- 项目根目录: \`${snapshot.remotePath}\``,
  ]
  if (snapshot.osInfo) envLines.push(`- 系统内核: \`${snapshot.osInfo}\``)
  if (snapshot.user) envLines.push(`- 远端用户: \`${snapshot.user}\``)
  if (snapshot.gitBranch) envLines.push(`- Git 分支: \`${snapshot.gitBranch}\``)
  if (snapshot.tools.length > 0) {
    envLines.push(`- 已检测到工具链: ${snapshot.tools.map((t) => `\`${t}\``).join(', ')}`)
  }
  sections.push(`<ssh_remote_environment>\n${envLines.join('\n')}\n</ssh_remote_environment>`)

  if (snapshot.instructionFile) {
    sections.push(
      `<ssh_remote_project_instructions source="${snapshot.instructionFile.path}">\n${snapshot.instructionFile.content}\n</ssh_remote_project_instructions>`,
    )
  }

  return `\n\n${sections.join('\n\n')}`
}
