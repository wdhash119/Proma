/**
 * 无界面运行回调契约 BDD 测试。
 *
 * 复现的是审查发现的问题：runAgentHeadless 的 onComplete 只回传消息，管家中继
 * 无法区分「用户停止」与「正常完成」，也拿不到本次 run 的启动时间与代号，
 * 只能拿上一次的结论补齐，产生旧答案回传。
 *
 * agent-service 会在加载时拉起 Pi 运行时与 Electron 依赖，无法在本进程内安全地
 * 真实导入（会污染同进程的其他测试文件），因此沿用 change-request-contract 的
 * 源码契约断言：转发点必须是逐字段透传，而不是重新拼装。
 */

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const appRoot = join(import.meta.dir, '../../..')

function readAppFile(relativePath: string): string {
  return readFileSync(join(appRoot, relativePath), 'utf8')
}

const agentService = readAppFile('src/main/lib/agent-service.ts')
const wechatBridge = readAppFile('src/main/lib/wechat-bridge.ts')
const dingtalkBridge = readAppFile('src/main/lib/dingtalk-bridge.ts')

describe('runAgentHeadless 完成回调', () => {
  test('Given headless 运行 When 检查回调签名 Then onComplete 接收可选的本次运行信息', () => {
    expect(agentService).toContain(
      'onComplete: (messages?: AgentMessage[], opts?: AgentHeadlessCompleteOptions) => void',
    )
    expect(agentService).toContain('export interface AgentHeadlessCompleteOptions')
    expect(agentService).toContain('stoppedByUser?: boolean')
    expect(agentService).toContain('startedAt?: number')
    expect(agentService).toContain('runGeneration?: number')
  })

  test('Given 编排器回调 When 检查转发 Then 原样透传而非重新拼装', () => {
    // 转发点：callbacks.onComplete(messages, { stoppedByUser, startedAt, runGeneration })。
    expect(agentService).toContain('callbacks.onComplete(messages, {')
    expect(agentService).toContain('opts?.stoppedByUser')
    expect(agentService).toContain('opts?.startedAt')
    expect(agentService).toContain('opts?.runGeneration')
    // 缺少字段时不能补上 undefined，调用方据此判断「这次 run 没有该信息」。
    expect(agentService).toContain('...(opts?.stoppedByUser != null ? { stoppedByUser: opts.stoppedByUser } : {})')
    expect(agentService).toContain('...(opts?.startedAt != null ? { startedAt: opts.startedAt } : {})')
    expect(agentService).toContain('...(opts?.runGeneration != null ? { runGeneration: opts.runGeneration } : {})')
  })
})

describe('会话忙碌判定注册', () => {
  test('Given agent-service 初始化 When 检查注册 Then 注入覆盖启动中/运行中/排队的忙碌判定', () => {
    expect(agentService).toContain('setBusySessionIdProvider(isAgentSessionBusy)')
    expect(agentService).toContain('startingAgentSessions.has(sessionId)')
    expect(agentService).toContain('orchestrator.isActive(sessionId)')
    expect(agentService).toContain('agentQueueCoordinator.hasPending(sessionId)')
  })
})

describe('Bridge 来源元数据', () => {
  test('Given 微信消息 When 检查来源 Then 发送者取 from_user_id 且始终按私聊处理', () => {
    expect(wechatBridge).toContain('senderId: msg.from_user_id, directMessage: true')
    expect(wechatBridge).toContain('source)')
  })

  test('Given 钉钉消息 When 检查来源 Then 只有当 conversationType 为单聊时才算私聊', () => {
    expect(dingtalkBridge).toContain("senderId: data.senderId, directMessage: data.conversationType === '1'")
  })
})
