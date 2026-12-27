import {
  CONTROL_RPC_ERROR_CODES,
  type ControlRpcErrorResponse,
  type ControlRpcId,
  type ControlRpcRequest,
  type ControlRpcSuccess,
} from './types'

export * from './types'
export * from './event-mapping'

export function isControlRpcRequest(value: unknown): value is ControlRpcRequest {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<ControlRpcRequest>
  const validId =
    candidate.id === null
    || typeof candidate.id === 'string'
    || typeof candidate.id === 'number'
  return (
    candidate.jsonrpc === '2.0'
    && validId
    && typeof candidate.method === 'string'
    && candidate.method.length > 0
  )
}

export function createRpcSuccess<R>(id: ControlRpcId, result: R): ControlRpcSuccess<R> {
  return { jsonrpc: '2.0', id, result }
}

export function createRpcError(
  id: ControlRpcId,
  code: number,
  message: string,
  data?: unknown,
): ControlRpcErrorResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  }
}

export function createMethodNotFoundError(id: ControlRpcId, method: string): ControlRpcErrorResponse {
  return createRpcError(
    id,
    CONTROL_RPC_ERROR_CODES.METHOD_NOT_FOUND,
    `控制面方法未注册：${method}`,
  )
}

/**
 * 处理器主动抛出的「协议方法已注册但尚未实现」错误。
 *
 * LocalControlServer.dispatchRpc 会把它映射为 JSON-RPC `NOT_IMPLEMENTED (-32004)`，
 * 而不是通用的 `INTERNAL_ERROR (-32603)`，便于客户端区分「方法不存在」「方法未实现」与「执行失败」。
 */
export class ControlRpcNotImplementedError extends Error {
  readonly rpcCode: number = CONTROL_RPC_ERROR_CODES.NOT_IMPLEMENTED

  constructor(message: string) {
    super(message)
    this.name = 'ControlRpcNotImplementedError'
  }
}

/**
 * 判定异常是否为未实现错误：同时兼容跨包副本导致的 `instanceof` 失效（按 name 回退识别）。
 */
export function isControlRpcNotImplementedError(error: unknown): error is ControlRpcNotImplementedError {
  if (error instanceof ControlRpcNotImplementedError) return true
  return error instanceof Error && error.name === 'ControlRpcNotImplementedError'
}
