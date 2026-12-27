/**
 * OpenCode Go 渠道模型路由（迁移自旧 Pi ModelRuntime 注册测试）。
 *
 * 新内核统一经 kernel-model-registry.buildKernelModel + PiAiGateway.registerApiKeyProvider，
 * 这里用捕获型 fake gateway 验证协议路由、官方端点校验与请求头注入。
 */
import { describe, expect, test } from 'bun:test'
import type { PiAiGateway } from '@proma/agent-kernel'
import { buildKernelModel, type KernelModel, type KernelModelBuildInput } from './kernel-model-registry'

interface RegisteredProvider {
  id: string
  api: string
  baseUrl: string
  headers?: Record<string, string>
}

function catalogModel(id: string, api: string, baseUrl: string): Record<string, unknown> {
  return {
    id,
    name: id,
    api,
    baseUrl,
    provider: 'opencode-go',
    reasoning: true,
    input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 64_000,
    headers: {},
  }
}

function createCapturingGateway(): { gateway: PiAiGateway; registered: RegisteredProvider[] } {
  const registered: RegisteredProvider[] = []
  const builtinModels: Record<string, KernelModel[]> = {
    'opencode-go': [
      catalogModel('claude-haiku-5-5', 'anthropic-messages', 'https://opencode.ai/inference/go/anthropic'),
      catalogModel('gpt-6-luna', 'openai-responses', 'https://opencode.ai/inference/go/openai/v1'),
    ] as unknown as KernelModel[],
  }
  const gateway = {
    async getBuiltinProviders() {
      return ['opencode-go', 'opencode', 'google']
    },
    async getBuiltinModels(name: string) {
      return builtinModels[name] ?? []
    },
    async registerApiKeyProvider(config: RegisteredProvider & { models: Array<Record<string, unknown>> }) {
      registered.push({
        id: config.id,
        api: config.api,
        baseUrl: config.baseUrl,
        ...(config.headers ? { headers: config.headers } : {}),
      })
      const models = config.models.map((model) => ({
        ...model,
        api: model.api ?? config.api,
        baseUrl: config.baseUrl,
        provider: config.id,
        headers: config.headers ?? {},
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }))
      return { getModels: () => models }
    },
  } as unknown as PiAiGateway
  return { gateway, registered }
}

function createInput(overrides: Partial<KernelModelBuildInput> = {}): KernelModelBuildInput {
  return {
    provider: 'opencode-go-openai',
    apiKey: 'oc_sk_test_key',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    model: 'claude-haiku-5-5',
    sessionId: 'sess-opencode-123',
    channelName: 'OpenCode Go',
    ...overrides,
  }
}

describe('OpenCode Go 内核模型注册与多协议路由', () => {
  test('为官方端点请求自动附加 User-Agent 与稳定 x-opencode-session 头，并按目录路由原生协议', async () => {
    const { gateway, registered } = createCapturingGateway()

    const builtAnthropic = await buildKernelModel(gateway, createInput({
      model: 'claude-haiku-5-5',
      sessionId: 'sess-opencode-123',
    }))

    expect(builtAnthropic.api).toBe('anthropic-messages')
    expect(builtAnthropic.baseUrl).toBe('https://opencode.ai/inference/go/anthropic')
    const headers = registered[0]?.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer oc_sk_test_key')
    expect(headers['User-Agent']).toMatch(/^Proma\//)
    expect(headers['x-opencode-session']).toBe('sess-opencode-123')

    const builtResponses = await buildKernelModel(gateway, createInput({
      model: 'gpt-6-luna',
      sessionId: 'sess-opencode-456',
    }))

    expect(builtResponses.api).toBe('openai-responses')
    expect(builtResponses.baseUrl).toBe('https://opencode.ai/inference/go/openai/v1')
    expect(registered[1]?.headers?.['x-opencode-session']).toBe('sess-opencode-456')
  })

  test('存量渠道仍标记 openai-responses 但 baseUrl 为 OpenCode 官方端点时，同样注入 x-opencode-session', async () => {
    const { gateway, registered } = createCapturingGateway()

    const built = await buildKernelModel(gateway, createInput({
      provider: 'openai-responses',
      apiKey: 'oc_sk_legacy',
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      model: 'deepseek-v4.1-flash',
      sessionId: 'sess-legacy-opencode',
      channelName: 'OpenCode Go',
    }))

    expect(built.api).toBe('openai-responses')
    const headers = registered[0]?.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer oc_sk_legacy')
    expect(headers['User-Agent']).toMatch(/^Proma\//)
    expect(headers['x-opencode-session']).toBe('sess-legacy-opencode')
  })

  test('第三方代理地址不改写为官方域名，回退到 OpenAI Chat Completions', async () => {
    const { gateway } = createCapturingGateway()

    const built = await buildKernelModel(gateway, createInput({
      apiKey: 'oc_sk_proxy',
      baseUrl: 'https://proxy.example.com/opencode/v1',
      model: 'claude-haiku-5-5',
      sessionId: 'sess-proxy-1',
      channelName: 'OpenCode Proxy',
    }))

    expect(built.api).toBe('openai-completions')
    expect(built.baseUrl).toBe('https://proxy.example.com/opencode/v1')
  })

  test('视觉能力与 Vision Relay 正常识别 OpenCode Go 多模态模型', async () => {
    const { resolvePiImageInputCapability, resolvePiVisionRelayRoute } = await import('./pi-model-registry')
    expect(await resolvePiImageInputCapability('opencode-go-openai', 'kimi-k3.1-pro')).toBe('supported')
    expect(await resolvePiImageInputCapability('opencode-go-openai', 'deepseek-v4-pro')).toBe('unsupported')
    expect(await resolvePiVisionRelayRoute('opencode-go-openai', 'kimi-k3.1-pro')).toEqual({
      adapterProvider: 'opencode-go-openai',
    })
  })

  test('Given 官方端点且模型仅在其他 provider 目录（gemini-2.5-pro）When 构建模型 Then 不借用第三方 baseUrl 防止跨域外发 Key', async () => {
    const { gateway, registered } = createCapturingGateway()
    const built = await buildKernelModel(gateway, createInput({
      model: 'gemini-2.5-pro',
      sessionId: 'sess-foreign-catalog',
    }))

    expect(built.api).toBe('openai-completions')
    expect(built.baseUrl).toBe('https://opencode.ai/inference/go/openai/v1')
    const config = registered[0]
    expect(config?.baseUrl).toBe('https://opencode.ai/inference/go/openai/v1')
    expect(config?.headers?.Authorization).toBe('Bearer oc_sk_test_key')
  })
})
