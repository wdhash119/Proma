/**
 * External API — Proma 外部控制 / 会话级 API 共享类型与 IPC 通道定义
 */

/** 外部 API Token 作用域：单会话绑定 或 全局跨会话编排 */
export type ExternalApiTokenScope = 'session' | 'global'

/** 全局编排 Token 使用的保留 sessionId 占位符 */
export const GLOBAL_EXTERNAL_API_SESSION_ID = '*'

/** 外部 API 调用时的工具权限策略 */
export type ExternalApiPermissionPolicy = 'bypassPermissions' | 'plan' | 'inherit'

/** 外部 API 调用遇到会话忙碌时的并发策略 */
export type ExternalApiConcurrencyPolicy = 'reject' | 'queue'

/** 外部 API 服务持久化配置 */
export interface ExternalApiServerConfig {
  /** 是否启用本地外部 API 服务 */
  enabled: boolean
  /** 监听主机（默认 127.0.0.1） */
  host: string
  /** 首选监听端口（默认 18765，冲突时自动顺延） */
  port: number
}

/** 外部 API 服务运行态快照 */
export interface ExternalApiServerStatus {
  enabled: boolean
  running: boolean
  host: string
  port: number
  /** 实际监听地址，如 http://127.0.0.1:18765；未运行时为 null */
  baseUrl: string | null
  error?: string
}

/** 持久化在本地的 API Token 记录 */
export interface SessionApiTokenRecord {
  id: string
  /** Token 作用域（默认 session；global 允许跨会话列表/创建/删除/编排） */
  scope: ExternalApiTokenScope
  /** 绑定的会话 ID；global Token 固定为 '*' */
  sessionId: string
  name: string
  /** SHA-256 十六进制哈希（鉴权用） */
  tokenHash: string
  /** 明文前缀预览，如 pm_sess_abc123... 或 pm_glob_abc123... */
  tokenPrefix: string
  /** 完整 Token 的本地加密存储（safeStorage），用于再次显示与复制；旧记录可能缺失 */
  tokenCipher?: string
  permissionPolicy: ExternalApiPermissionPolicy
  concurrencyPolicy: ExternalApiConcurrencyPolicy
  createdAt: number
  lastUsedAt?: number
  requestCount: number
}

/** 暴露给渲染进程的 Token 摘要；token 为可按需显示/复制的完整 Token */
export type SessionApiTokenSummary = Omit<SessionApiTokenRecord, 'tokenHash' | 'tokenCipher'> & {
  /** 完整 Token；旧版本创建的记录或本地解密失败时缺失 */
  token?: string
}

/** 创建 API Token 的输入 */
export interface CreateSessionApiTokenInput {
  /** 绑定的会话 ID；当 scope 为 'global' 时可省略或传 '*' */
  sessionId?: string
  scope?: ExternalApiTokenScope
  name?: string
  permissionPolicy?: ExternalApiPermissionPolicy
  concurrencyPolicy?: ExternalApiConcurrencyPolicy
}

/** 创建会话级 API Token 的结果 */
export interface CreateSessionApiTokenResult {
  token: string
  record: SessionApiTokenSummary
  serverStatus: ExternalApiServerStatus
}

/** 更新外部 API 服务配置的输入 */
export interface UpdateExternalApiConfigInput {
  enabled?: boolean
  host?: string
  port?: number
}

/** 外部 API IPC 通道 */
export const EXTERNAL_API_IPC_CHANNELS = {
  GET_STATUS: 'external-api:get-status',
  UPDATE_CONFIG: 'external-api:update-config',
  LIST_SESSION_TOKENS: 'external-api:list-session-tokens',
  LIST_ALL_SESSION_TOKENS: 'external-api:list-all-session-tokens',
  CREATE_SESSION_TOKEN: 'external-api:create-session-token',
  REVOKE_SESSION_TOKEN: 'external-api:revoke-session-token',
} as const
