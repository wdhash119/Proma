/**
 * 运行中 Agent 会话注册表。
 *
 * steward-service 等主进程服务需要知道哪些会话正在执行，但不能直接 import
 * agent-service（会与 agent-orchestrator → pi-builtin-tools → steward-service
 * 形成初始化环）。这里沿用 agent-headless-runner-registry 的注入模式：
 * agent-service 在初始化后注册只读提供者，其他模块按需查询。
 */

type ActiveSessionIdProvider = () => string[]

let provider: ActiveSessionIdProvider | null = null

export function setActiveSessionIdProvider(next: ActiveSessionIdProvider): void {
  provider = next
}

/** 返回当前仍在执行的会话 ID；提供者未注册时返回空集合。 */
export function listActiveSessionIds(): string[] {
  try {
    return provider?.() ?? []
  } catch (error) {
    console.warn('[活跃会话] 读取运行中会话失败:', error)
    return []
  }
}