/**
 * 运行中 Agent 会话注册表。
 *
 * steward-service 等主进程服务需要知道哪些会话正在执行，但不能直接 import
 * agent-service（会与 agent-orchestrator → pi-builtin-tools → steward-service
 * 形成初始化环）。这里沿用 agent-headless-runner-registry 的注入模式：
 * agent-service 在初始化后注册只读提供者，其他模块按需查询。
 */

type ActiveSessionIdProvider = () => string[]

/**
 * 单会话忙碌判定：覆盖「启动中 / 运行中 / 排队中」，与发送入口的拒绝口径一致。
 *
 * 允许返回布尔值，也允许返回忙碌会话 ID 列表：agent-service 注入的是逐会话
 * 谓词，其他服务也可能直接提供快照列表，两种写法都不应该被误判成空闲。
 */
type BusySessionIdProvider = (sessionId: string) => boolean | readonly string[] | undefined

let provider: ActiveSessionIdProvider | null = null
let busyProvider: BusySessionIdProvider | null = null

export function setActiveSessionIdProvider(next: ActiveSessionIdProvider): void {
  provider = next
}

/** 注册单会话忙碌判定；由 agent-service 注入 isAgentSessionBusy。 */
export function setBusySessionIdProvider(next: BusySessionIdProvider): void {
  busyProvider = next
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

/**
 * 会话是否不允许接收新消息（启动中、运行中或排队中）。
 *
 * 提供者未注册说明 agent-service 尚未加载，此时没有任何运行中会话；读取异常
 * 也不能当作「空闲」，否则会把并发写入放进同一个会话，因此按忙碌处理。
 */
export function isAgentSessionBusy(sessionId: string): boolean {
  if (!sessionId) return false
  if (!busyProvider) return false
  try {
    const result = busyProvider(sessionId)
    if (Array.isArray(result)) return result.includes(sessionId)
    return result === true
  } catch (error) {
    console.warn('[活跃会话] 判定会话忙碌失败:', error)
    return true
  }
}
