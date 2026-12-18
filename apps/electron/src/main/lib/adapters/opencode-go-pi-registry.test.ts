import { describe, expect, test } from 'bun:test'
import { buildModel, resolvePiImageInputCapability, resolvePiVisionRelayRoute } from './pi-model-registry'

function createCapturingSdk() {
  const registered: Array<{ name: string; config: Record<string, unknown> }> = []
  const models = new Map<string, Record<string, unknown>>()

  const sdk = {
    ModelRuntime: {
      create: async () => ({
        registerProvider(name: string, config: Record<string, unknown>) {
          registered.push({ name, config })
          const list = Array.isArray(config.models) ? config.models : []
          for (const model of list) {
            models.set(`${name}:${model.id}`, model)
          }
        },
        getModel(name: string, id: string) {
          return models.get(`${name}:${id}`)
        },
      }),
    },
  }

  return {
    sdk: sdk as unknown as Parameters<typeof buildModel>[0],
    registered,
  }
}

function createInput(overrides: Record<string, unknown>): Parameters<typeof buildModel>[1] {
  return {
    provider: 'opencode-go-openai',
    apiKey: 'oc_sk_test_key',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    model: 'claude-haiku-5-5',
    sessionId: 'sess-opencode-123',
    channelName: 'OpenCode Go',
    workspacePath: '/tmp',
    ...overrides,
  } as unknown as Parameters<typeof buildModel>[1]
}

describe('OpenCode Go Pi 模型注册与多协议路由', () => {
  test('为官方端点请求自动附加 User-Agent 与稳定 x-opencode-session 头，并按目录路由原生协议', async () => {
    const { sdk, registered } = createCapturingSdk()

    const builtAnthropic = await buildModel(sdk, createInput({
      model: 'claude-haiku-5-5',
      sessionId: 'sess-opencode-123',
    }))

    expect(builtAnthropic.model.api).toBe('anthropic-messages')
    expect(builtAnthropic.model.baseUrl).toBe('https://opencode.ai/inference/go/anthropic')
    const headers = registered[0]?.config.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer oc_sk_test_key')
    expect(headers['User-Agent']).toMatch(/^Proma\//)
    expect(headers['x-opencode-session']).toBe('sess-opencode-123')

    const builtResponses = await buildModel(sdk, createInput({
      model: 'gpt-6-luna',
      sessionId: 'sess-opencode-456',
    }))

    expect(builtResponses.model.api).toBe('openai-responses')
    expect(builtResponses.model.baseUrl).toBe('https://opencode.ai/inference/go/openai/v1')
    expect((registered[1]?.config.headers as Record<string, string>)['x-opencode-session']).toBe('sess-opencode-456')
  })

  test('第三方代理地址不改写为官方域名，回退到 OpenAI Chat Completions', async () => {
    const { sdk } = createCapturingSdk()

    const built = await buildModel(sdk, createInput({
      apiKey: 'oc_sk_proxy',
      baseUrl: 'https://proxy.example.com/opencode/v1',
      model: 'claude-haiku-5-5',
      sessionId: 'sess-proxy-1',
      channelName: 'OpenCode Proxy',
    }))

    expect(built.model.api).toBe('openai-completions')
    expect(built.model.baseUrl).toBe('https://proxy.example.com/opencode/v1')
  })

  test('视觉能力与 Vision Relay 正常识别 OpenCode Go 多模态模型', async () => {
    expect(await resolvePiImageInputCapability('opencode-go-openai', 'kimi-k3.1-pro')).toBe('supported')
    expect(await resolvePiImageInputCapability('opencode-go-openai', 'deepseek-v4-pro')).toBe('unsupported')
    expect(await resolvePiVisionRelayRoute('opencode-go-openai', 'kimi-k3.1-pro')).toEqual({
      adapterProvider: 'opencode-go-openai',
    })
  })

  test('Given 官方端点且模型仅在其它 provider 目录（gemini-2.5-pro）When 构建模型 Then 不借用第三方 baseUrl 防止跨域外发 Key', async () => {
    const { sdk, registered } = createCapturingSdk()
    const built = await buildModel(sdk, createInput({
      model: 'gemini-2.5-pro',
      sessionId: 'sess-foreign-catalog',
    }))

    expect(built.model.api).toBe('openai-completions')
    expect(built.model.baseUrl).toBe('https://opencode.ai/inference/go/openai/v1')
    const config = registered[0]?.config as { baseUrl?: string; headers?: Record<string, string> } | undefined
    expect(config?.baseUrl).toBe('https://opencode.ai/inference/go/openai/v1')
    expect(config?.headers?.Authorization).toBe('Bearer oc_sk_test_key')
  })
})
