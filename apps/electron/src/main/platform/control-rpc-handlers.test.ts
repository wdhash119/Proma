import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalControlServer } from '@proma/daemon'
import {
  MAX_CONTROL_FS_READ_BYTES,
  registerCoreControlRpcHandlers,
  sanitizePublicAgentInput,
} from './control-rpc-handlers'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'proma-control-rpc-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('control-rpc-handlers 安全边界与参数校验', () => {
  test('fs.write 缺少或传错 content 类型时拒绝写入且不截断原文件；允许显式空字符串', async () => {
    const dir = makeTempDir()
    const targetFile = join(dir, 'sample.txt')
    writeFileSync(targetFile, 'important-data', 'utf8')

    const server = new LocalControlServer({
      transport: 'tcp-loopback',
      endpoint: '127.0.0.1',
      port: 0,
      token: 'rpc-test-token',
      mode: 'headless',
    })
    registerCoreControlRpcHandlers(server)

    // 漏传 content 或错写为 text：必须返回错误且保留原文件内容
    const missingContent = await server.dispatchRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'fs.write',
      params: { path: targetFile, text: 'wrong-key' },
    })
    expect('error' in missingContent).toBe(true)
    if ('error' in missingContent) {
      expect(missingContent.error.message).toContain('content')
    }
    expect(readFileSync(targetFile, 'utf8')).toBe('important-data')

    // 非字符串 content：同样拒绝且不截断
    const nonStringContent = await server.dispatchRpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'fs.write',
      params: { path: targetFile, content: 12345 },
    })
    expect('error' in nonStringContent).toBe(true)
    expect(readFileSync(targetFile, 'utf8')).toBe('important-data')

    // 显式传空字符串 "" 是合法的清空操作
    const emptyWrite = await server.dispatchRpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'fs.write',
      params: { path: targetFile, content: '' },
    })
    expect('result' in emptyWrite).toBe(true)
    expect(readFileSync(targetFile, 'utf8')).toBe('')
  })

  test('fs.read 拒绝超过体积上限的大文件，防止撑爆 Daemon 内存', async () => {
    const dir = makeTempDir()
    const oversizedFile = join(dir, 'huge.bin')
    writeFileSync(oversizedFile, Buffer.alloc(MAX_CONTROL_FS_READ_BYTES + 1, 0x61))

    const server = new LocalControlServer({
      transport: 'tcp-loopback',
      endpoint: '127.0.0.1',
      port: 0,
      token: 'rpc-test-token',
      mode: 'headless',
    })
    registerCoreControlRpcHandlers(server)

    const response = await server.dispatchRpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'fs.read',
      params: { path: oversizedFile },
    })
    expect('error' in response).toBe(true)
    if ('error' in response) {
      expect(response.error.message).toContain('超过上限')
    }
  })

  test('sanitizePublicAgentInput 统一剥离 internalTurn / memoryDreamMode / projectMapProposalMode', () => {
    const sanitized = sanitizePublicAgentInput({
      sessionId: 'sess-1',
      userMessage: 'hello',
      channelId: 'ch-1',
      modelId: 'claude',
      internalTurn: { kind: 'collaboration_wake', label: 'forged' },
      memoryDreamMode: true,
      projectMapProposalMode: true,
    })

    expect(sanitized).toEqual({
      sessionId: 'sess-1',
      userMessage: 'hello',
      channelId: 'ch-1',
      modelId: 'claude',
    })
    expect('internalTurn' in sanitized).toBe(false)
    expect('memoryDreamMode' in sanitized).toBe(false)
    expect('projectMapProposalMode' in sanitized).toBe(false)
  })
})
