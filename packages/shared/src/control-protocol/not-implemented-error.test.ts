import { describe, expect, test } from 'bun:test'
import {
  CONTROL_RPC_ERROR_CODES,
  ControlRpcNotImplementedError,
  isControlRpcNotImplementedError,
} from './index'

describe('@proma/shared control-protocol 未实现错误类型', () => {
  test('ControlRpcNotImplementedError 携带 -32004 与原始说明文本', () => {
    const error = new ControlRpcNotImplementedError('session.compact 未实现')
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('ControlRpcNotImplementedError')
    expect(error.message).toBe('session.compact 未实现')
    expect(error.rpcCode).toBe(CONTROL_RPC_ERROR_CODES.NOT_IMPLEMENTED)
    expect(error.rpcCode).toBe(-32004)
  })

  test('isControlRpcNotImplementedError 识别该类型并对其他异常返回 false', () => {
    expect(isControlRpcNotImplementedError(new ControlRpcNotImplementedError('x'))).toBe(true)
    expect(isControlRpcNotImplementedError(new Error('普通错误'))).toBe(false)
    expect(isControlRpcNotImplementedError('字符串异常')).toBe(false)
    expect(isControlRpcNotImplementedError(null)).toBe(false)

    // 跨包副本场景：同名 Error 仍被识别
    const foreign = new Error('跨包副本')
    foreign.name = 'ControlRpcNotImplementedError'
    expect(isControlRpcNotImplementedError(foreign)).toBe(true)
  })
})
