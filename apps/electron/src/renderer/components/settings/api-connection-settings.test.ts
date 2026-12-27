import { describe, expect, test } from 'bun:test'
import { GLOBAL_EXTERNAL_API_SESSION_ID, type SessionApiTokenSummary } from '@proma/shared'
import {
  buildApiConnectionSnippet,
  describeApiConnectionMethods,
  formatApiTokenTime,
  groupApiTokensBySession,
} from './api-connection-settings'

function token(overrides: Partial<SessionApiTokenSummary>): SessionApiTokenSummary {
  return {
    id: 't-default',
    scope: 'session',
    sessionId: 'sess-1',
    name: '外部 Agent',
    tokenPrefix: 'pm_sess_abc123...',
    permissionPolicy: 'inherit',
    concurrencyPolicy: 'queue',
    createdAt: 100,
    requestCount: 0,
    ...overrides,
  }
}

describe('远程连接 API 面板：Token 分组', () => {
  test('Given 多会话与全局 Key When 分组 Then 按会话聚合、标题取会话名且全局排最后', () => {
    const groups = groupApiTokensBySession(
      [
        token({ id: 't1', sessionId: 'sess-a', createdAt: 100 }),
        token({ id: 't2', sessionId: 'sess-b', createdAt: 200 }),
        token({ id: 't3', sessionId: 'sess-a', createdAt: 300 }),
        token({
          id: 'g1',
          scope: 'global',
          sessionId: GLOBAL_EXTERNAL_API_SESSION_ID,
          name: '全局编排 Key',
          createdAt: 400,
        }),
      ],
      [
        { id: 'sess-a', title: '会话 A' },
        { id: 'sess-b', title: '会话 B' },
      ],
    )

    expect(groups.map((group) => group.sessionId)).toEqual(['sess-a', 'sess-b', GLOBAL_EXTERNAL_API_SESSION_ID])
    expect(groups[0]?.title).toBe('会话 A')
    expect(groups[0]?.tokens.map((item) => item.id)).toEqual(['t3', 't1'])
    expect(groups[1]?.title).toBe('会话 B')
    expect(groups[2]?.scope).toBe('global')
    expect(groups[2]?.title).toBe('全局编排（跨会话）')
  })

  test('Given 会话已不在会话列表 When 分组 Then 标记 sessionMissing 并回退标题', () => {
    const groups = groupApiTokensBySession(
      [token({ id: 't1', sessionId: 'sess-gone' })],
      [],
    )

    expect(groups).toHaveLength(1)
    expect(groups[0]?.sessionMissing).toBe(true)
    expect(groups[0]?.title).toBe('未找到的会话')
  })

  test('Given 旧版 Key 没有可回显明文 When 分组 Then 保留记录但 token 为空', () => {
    const groups = groupApiTokensBySession(
      [token({ id: 'legacy', sessionId: 'sess-a' })],
      [{ id: 'sess-a', title: '会话 A' }],
    )

    expect(groups[0]?.tokens[0]?.token).toBeUndefined()
  })
})

describe('远程连接 API 面板：连接方式与调用片段', () => {
  test('Given 会话 ID When 描述连接方式 Then 覆盖 OpenAI 兼容、REST、CLI 与 MCP', () => {
    const methods = describeApiConnectionMethods('sess-a', 'http://127.0.0.1:18765')

    expect(methods.map((method) => method.id)).toEqual(['openai', 'rest', 'cli', 'mcp'])
    expect(methods[0]?.endpoint).toContain('/v1/chat/completions')
    expect(methods[0]?.endpoint).toContain('proma-session:sess-a')
    expect(methods[1]?.endpoint).toContain('/v1/sessions/sess-a/runs')
  })

  test('Given 全局编排 Key When 生成片段 Then 使用会话占位符并保留密钥', () => {
    const methods = describeApiConnectionMethods(GLOBAL_EXTERNAL_API_SESSION_ID, 'http://127.0.0.1:18765')
    expect(methods[1]?.endpoint).toContain('/v1/sessions/<SESSION_ID>/runs')

    const cli = buildApiConnectionSnippet('cli', {
      sessionId: GLOBAL_EXTERNAL_API_SESSION_ID,
      baseUrl: 'http://127.0.0.1:18765',
      token: 'pm_glob_secret',
    })
    expect(cli).toContain('PROMA_API_TOKEN="pm_glob_secret"')
    expect(cli).toContain('proma api ask <SESSION_ID>')

    const mcp = buildApiConnectionSnippet('mcp', {
      sessionId: GLOBAL_EXTERNAL_API_SESSION_ID,
      baseUrl: 'http://127.0.0.1:18765',
    })
    expect(mcp).toContain('YOUR_API_KEY')
    expect(mcp).toContain('proma-global')
  })

  test('Given 无最近调用时间 When 格式化 Then 显示尚未使用', () => {
    expect(formatApiTokenTime(undefined)).toBe('尚未使用')
  })
})
