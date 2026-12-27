import { describe, expect, test } from 'bun:test'
import { Type } from 'typebox'
import type {
  Provider,
  SimpleStreamOptions,
} from '@earendil-works/pi-ai'
import type { BuiltinProvider } from '@earendil-works/pi-ai/providers/all'
import type {
  ApiKeyProviderConfig,
  PiAiProtocolApi,
  KernelAssistantMessage,
  KernelContext,
  KernelSimpleStreamOptions,
  KernelStreamEvent,
  KernelThinkingBlock,
} from '../types/index.ts'
import { getBuiltinModels as catalogGetBuiltinModels, getBuiltinProviders as catalogGetBuiltinProviders } from './catalog.ts'
import { createPiAiGateway } from './pi-ai-gateway.ts'
import { createProbeProvider, makeModel, readOption } from './test-fixtures.ts'

async function collectEvents(
  stream: AsyncIterable<KernelStreamEvent>,
): Promise<KernelStreamEvent[]> {
  const events: KernelStreamEvent[] = []
  for await (const event of stream) {
    events.push(event)
  }
  return events
}

const simpleContext: KernelContext = {
  messages: [{ role: 'user', content: '你好', timestamp: Date.now() }],
}

describe('PiAiGateway 流式与单次请求', () => {
  test('Given faux provider 注册 When 流式输出文本/思考/工具调用 Then 事件序列与终态完整', async () => {
    const {
      fauxProvider,
      fauxAssistantMessage,
      fauxThinking,
      fauxText,
      fauxToolCall,
    } = await import('@earendil-works/pi-ai')
    const gateway = await createPiAiGateway()
    const faux = fauxProvider()
    gateway.registerProvider(faux.provider)
    const model = faux.getModel()
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxThinking('先分析问题'),
          fauxText('最终回答'),
          fauxToolCall('read_file', { path: 'README.md' }),
        ],
        { stopReason: 'toolUse' },
      ),
    ])

    const stream = gateway.stream(model, {
      systemPrompt: '你是测试助手',
      messages: [{ role: 'user', content: '读取 README', timestamp: Date.now() }],
    })
    const events = await collectEvents(stream)
    const result = await stream.result()

    const types = events.map((event) => event.type)
    expect(types[0]).toBe('start')
    expect(types.at(-1)).toBe('done')
    expect(types).toContain('thinking_start')
    expect(types).toContain('thinking_delta')
    expect(types).toContain('thinking_end')
    expect(types).toContain('text_start')
    expect(types).toContain('text_delta')
    expect(types).toContain('text_end')
    expect(types).toContain('toolcall_start')
    expect(types).toContain('toolcall_delta')
    expect(types).toContain('toolcall_end')

    const done = events.find(
      (event): event is Extract<KernelStreamEvent, { type: 'done' }> => event.type === 'done',
    )
    expect(done?.reason).toBe('toolUse')
    expect(done?.message).toBe(result)

    const thinking = result.content.find(
      (block): block is KernelThinkingBlock => block.type === 'thinking',
    )
    expect(thinking?.thinking).toBe('先分析问题')
    const textBlock = result.content.find((block) => block.type === 'text')
    expect(textBlock && textBlock.type === 'text' ? textBlock.text : undefined).toBe('最终回答')
    const toolCall = result.content.find((block) => block.type === 'toolCall')
    expect(toolCall && toolCall.type === 'toolCall' ? toolCall.name : undefined).toBe('read_file')
    expect(toolCall && toolCall.type === 'toolCall' ? toolCall.arguments : undefined)
      .toEqual({ path: 'README.md' })

    const thinkingDeltas = events
      .filter((event): event is Extract<KernelStreamEvent, { type: 'thinking_delta' }> => event.type === 'thinking_delta')
      .map((event) => event.delta)
      .join('')
    expect(thinkingDeltas).toBe('先分析问题')
    const textDeltas = events
      .filter((event): event is Extract<KernelStreamEvent, { type: 'text_delta' }> => event.type === 'text_delta')
      .map((event) => event.delta)
      .join('')
    expect(textDeltas).toBe('最终回答')

    expect(result.stopReason).toBe('toolUse')
    expect(result.provider).toBe('faux')
  })

  test('Given streamSimple 携带协议/传输/服务档位选项 When 请求 faux provider Then 底层收到 maxRetries=0 且选项透传、custom 消息被过滤', async () => {
    const { fauxProvider, fauxAssistantMessage } = await import('@earendil-works/pi-ai')
    const gateway = await createPiAiGateway()
    const faux = fauxProvider()
    gateway.registerProvider(faux.provider)
    const model = faux.getModel()

    let captured: (SimpleStreamOptions & { serviceTier?: unknown }) | undefined
    const receivedRoles: string[] = []
    faux.setResponses([
      (context, options) => {
        captured = options
        receivedRoles.push(...context.messages.map((message) => message.role))
        return fauxAssistantMessage('ok')
      },
    ])

    const controller = new AbortController()
    const options: KernelSimpleStreamOptions = {
      signal: controller.signal,
      serviceTier: 'priority',
      transport: 'websocket',
      timeoutMs: 4321,
      websocketConnectTimeoutMs: 987,
      reasoning: 'high',
      maxTokens: 512,
      temperature: 0.2,
      toolChoice: 'auto',
    }
    const context: KernelContext = {
      systemPrompt: '测试系统提示',
      messages: [
        { role: 'custom', customType: 'note', content: '仅展示，不发给模型', timestamp: 1 },
        { role: 'user', content: '你好', timestamp: 2 },
      ],
      tools: [{ name: 'calc', description: '计算', parameters: Type.Object({ a: Type.Number() }) }],
    }
    const stream = gateway.streamSimple(model, context, options)
    const events = await collectEvents(stream)
    const result = await stream.result()

    expect(events.at(-1)?.type).toBe('done')
    expect(result.content).toEqual([{ type: 'text', text: 'ok' }])
    expect(captured?.maxRetries).toBe(0)
    expect(captured?.serviceTier).toBe('priority')
    expect(captured?.transport).toBe('websocket')
    expect(captured?.timeoutMs).toBe(4321)
    expect(captured?.websocketConnectTimeoutMs).toBe(987)
    expect(captured?.reasoning).toBe('high')
    expect(captured?.maxTokens).toBe(512)
    expect(captured?.temperature).toBe(0.2)
    expect(captured?.toolChoice).toBe('auto')
    expect(captured?.signal).toBe(controller.signal)
    expect(receivedRoles).toContain('user')
    expect(receivedRoles).not.toContain('custom')
  })

  test('Given complete When 请求 faux provider Then 返回最终助手消息且强制 maxRetries=0', async () => {
    const { fauxProvider, fauxAssistantMessage } = await import('@earendil-works/pi-ai')
    const gateway = await createPiAiGateway()
    const faux = fauxProvider()
    gateway.registerProvider(faux.provider)
    const model = faux.getModel()

    let captured: SimpleStreamOptions | undefined
    faux.setResponses([
      (_context, options) => {
        captured = options
        return fauxAssistantMessage('完整回复')
      },
    ])

    const message = await gateway.complete(model, simpleContext, {
      serviceTier: 'flex',
      maxTokens: 256,
    })
    expect(message.content).toEqual([{ type: 'text', text: '完整回复' }])
    expect(message.stopReason).toBe('stop')
    expect(captured?.maxRetries).toBe(0)
    expect(readOption(captured, 'serviceTier')).toBe('flex')
    expect(captured?.maxTokens).toBe(256)
  })
})

describe('PiAiGateway payload 钩子与响应观测', () => {
  test('Given 网关级与请求级 payload 钩子及抛错的观测器 When 经探针 Provider 请求 Then 钩子链式生效且观测异常不中断流', async () => {
    const gateway = await createPiAiGateway()
    const { provider, capture, model } = await createProbeProvider({
      id: 'probe-hooks',
      responseStatus: 429,
      responseHeaders: { 'Retry-After': '3' },
      responseText: 'probe done',
    })
    gateway.registerProvider(provider)

    const orderSeen: string[] = []
    gateway.addPayloadHook(async (payload) => {
      orderSeen.push('gateway-1')
      return { ...(payload as Record<string, unknown>), order: ['gateway-1'] }
    })
    gateway.addPayloadHook((payload) => {
      orderSeen.push('gateway-2')
      const order = (payload as { order: string[] }).order
      return { ...(payload as Record<string, unknown>), order: [...order, 'gateway-2'] }
    })
    gateway.addPayloadHook(() => {
      orderSeen.push('gateway-3-keep')
      return undefined
    })

    const observed: unknown[] = []
    gateway.addResponseObserver(() => {
      throw new Error('observer boom')
    })
    gateway.addResponseObserver(async () => {
      await Promise.resolve()
      throw new Error('async observer boom')
    })

    const originalWarn = console.warn
    const warnings: string[] = []
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((arg) => String(arg)).join(' '))
    }
    try {
      const stream = gateway.stream(model, simpleContext, {
        onPayload: (payload) => {
          orderSeen.push('request')
          const order = (payload as { order: string[] }).order
          return { ...(payload as Record<string, unknown>), order: [...order, 'request'] }
        },
        onResponse: (fact) => {
          observed.push(fact)
        },
      })
      const events = await collectEvents(stream)
      const result = await stream.result()
      expect(events.at(-1)?.type).toBe('done')
      expect(result.content).toEqual([{ type: 'text', text: 'probe done' }])
      // 等待异步观测器的拒绝被捕获后再恢复 console.warn
      await new Promise((resolve) => setTimeout(resolve, 0))
    } finally {
      console.warn = originalWarn
    }

    expect(warnings.some((line) => line.includes('observer boom'))).toBe(true)
    expect(warnings.some((line) => line.includes('async observer boom'))).toBe(true)
    expect(orderSeen).toEqual(['gateway-1', 'gateway-2', 'gateway-3-keep', 'request'])
    expect(capture.payload).toEqual({
      probe: true,
      messages: [],
      order: ['gateway-1', 'gateway-2', 'request'],
    })
    expect(observed).toEqual([{ status: 429, retryAfterMs: 3000 }])
    expect(capture.options?.maxRetries).toBe(0)
    expect(capture.onResponseCallCount).toBe(1)
  })

  test('Given addPayloadHook/addResponseObserver 返回取消函数 When 取消后再次请求 Then 不再触发对应钩子', async () => {
    const gateway = await createPiAiGateway()
    const { provider, capture, model } = await createProbeProvider({ id: 'probe-unsub' })
    gateway.registerProvider(provider)

    let hookCalls = 0
    let observerCalls = 0
    const removeHook = gateway.addPayloadHook((payload) => {
      hookCalls += 1
      return { ...(payload as Record<string, unknown>), hooked: true }
    })
    const removeObserver = gateway.addResponseObserver(() => {
      observerCalls += 1
    })

    await collectEvents(gateway.stream(model, simpleContext))
    expect(hookCalls).toBe(1)
    expect(observerCalls).toBe(1)
    expect(capture.payload).toEqual({ probe: true, messages: [], hooked: true })

    removeHook()
    removeObserver()

    await collectEvents(gateway.stream(model, simpleContext))
    expect(hookCalls).toBe(1)
    expect(observerCalls).toBe(1)
    // 取消最后一个 onPayload 钩子后，请求不再挂载 onPayload，探针自然读不到改写结果。
    expect(capture.payload).toBeUndefined()
  })

  test('Given complete 经探针 Provider When 携带 serviceTier Then 强制 maxRetries=0 并透传档位', async () => {
    const gateway = await createPiAiGateway()
    const { provider, capture, model } = await createProbeProvider({
      id: 'probe-complete',
      responseText: '探针完成',
    })
    gateway.registerProvider(provider)

    const message: KernelAssistantMessage = await gateway.complete(model, simpleContext, {
      serviceTier: 'priority',
      maxTokens: 128,
    })
    expect(message.content).toEqual([{ type: 'text', text: '探针完成' }])
    expect(capture.options?.maxRetries).toBe(0)
    expect(readOption(capture.options, 'serviceTier')).toBe('priority')
    expect(capture.options?.maxTokens).toBe(128)
  })
})

describe('PiAiGateway 内置目录查询', () => {
  test('Given 内置目录 When 查询 providers 与 models Then 返回 pi-ai catalog 且未知 provider 报错', async () => {
    const gateway = await createPiAiGateway()
    const providers = await gateway.getBuiltinProviders()
    for (const expected of ['anthropic', 'openai', 'openai-codex', 'github-copilot', 'xai']) {
      expect(providers).toContain(expected as BuiltinProvider)
    }
    expect(await catalogGetBuiltinProviders()).toEqual([...providers])

    const anthropicModels = await gateway.getBuiltinModels('anthropic')
    expect(anthropicModels.length).toBeGreaterThan(0)
    expect(anthropicModels.every((model) => model.provider === 'anthropic')).toBe(true)
    expect(await catalogGetBuiltinModels('xai')).toEqual(await gateway.getBuiltinModels('xai'))

    const codexModels = await gateway.getBuiltinModels('openai-codex')
    expect(codexModels.length).toBeGreaterThan(0)
    expect(codexModels.every((model) => model.api === 'openai-codex-responses')).toBe(true)

    await expect(gateway.getBuiltinModels('not-a-provider' as BuiltinProvider))
      .rejects.toThrow('未知的内置 Provider')
  })
})

describe('PiAiGateway 三大 OAuth 订阅 Provider 懒加载', () => {
  test('Given 预先写入 OAuth 凭据 When 调用 getModels/getAuth/getAvailable Then 按需加载并按凭据解析鉴权', async () => {
    const gateway = await createPiAiGateway()
    const expires = Date.now() + 60 * 60 * 1000
    await gateway.credentials.modify('openai-codex', async () => ({
      type: 'oauth',
      access: 'codex-access',
      refresh: 'codex-refresh',
      expires,
    }))
    await gateway.credentials.modify('github-copilot', async () => ({
      type: 'oauth',
      access: 'copilot-token-without-proxy-ep',
      refresh: 'copilot-refresh',
      expires,
    }))
    await gateway.credentials.modify('xai', async () => ({
      type: 'oauth',
      access: 'xai-access',
      refresh: 'xai-refresh',
      expires,
    }))

    const codexModels = await gateway.getModels('openai-codex')
    expect(codexModels.length).toBeGreaterThan(0)
    expect(codexModels.every((model) => model.provider === 'openai-codex')).toBe(true)

    const copilotModels = await gateway.getModels('github-copilot')
    expect(copilotModels.length).toBeGreaterThan(0)
    expect(copilotModels.every((model) => model.provider === 'github-copilot')).toBe(true)

    const xaiModels = await gateway.getModels('xai')
    expect(xaiModels.length).toBeGreaterThan(0)
    expect(xaiModels.every((model) => model.provider === 'xai')).toBe(true)

    const codexAuth = await gateway.getAuth('openai-codex')
    expect(codexAuth?.auth.apiKey).toBe('codex-access')
    expect(codexAuth?.source).toBe('OAuth')

    const xaiAuth = await gateway.getAuth('xai')
    expect(xaiAuth?.auth.apiKey).toBe('xai-access')

    const copilotAuth = await gateway.getAuth('github-copilot')
    expect(copilotAuth?.auth.apiKey).toBe('copilot-token-without-proxy-ep')
    expect(copilotAuth?.auth.baseUrl).toBe('https://api.individual.githubcopilot.com')

    const available = await gateway.getAvailable()
    const availableProviders = new Set(available.map((model) => model.provider))
    expect(availableProviders.has('openai-codex')).toBe(true)
    expect(availableProviders.has('github-copilot')).toBe(true)
    expect(availableProviders.has('xai')).toBe(true)

    const xaiAvailable = await gateway.getAvailable('xai')
    expect(xaiAvailable.length).toBeGreaterThan(0)
    expect(xaiAvailable.every((model) => model.provider === 'xai')).toBe(true)
  })

  test('Given 全新网关未显式注册 OAuth Provider When 无参 getModels/getModel Then 自动按需加载三大 Provider', async () => {
    const gateway = await createPiAiGateway()
    const allModels = await gateway.getModels()
    const providers = new Set(allModels.map((model) => model.provider))
    expect(providers.has('openai-codex')).toBe(true)
    expect(providers.has('github-copilot')).toBe(true)
    expect(providers.has('xai')).toBe(true)

    const xaiModels = allModels.filter((model) => model.provider === 'xai')
    const firstXaiModel = xaiModels[0]
    expect(firstXaiModel).toBeDefined()
    if (firstXaiModel) {
      const found = await gateway.getModel('xai', firstXaiModel.id)
      expect(found?.id).toBe(firstXaiModel.id)
    }
  })
})

describe('PiAiGateway 自定义 API-Key Provider 注册', () => {
  test('Given 自定义 Provider 配置 When 注册 Then 模型字段继承/覆盖、鉴权头与登录写回正确', async () => {
    const gateway = await createPiAiGateway()
    const config: ApiKeyProviderConfig = {
      id: 'custom-openai',
      name: 'Custom OpenAI',
      api: 'openai-completions',
      baseUrl: 'https://api.example.invalid/v1',
      apiKey: 'configured-secret',
      headers: { 'X-Custom-Header': 'proma' },
      compat: { supportsStore: false, thinkingFormat: 'deepseek' },
      thinkingLevelMap: { high: 'deepseek-reasoner' },
      cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0.25 },
      contextWindow: 64_000,
      maxTokens: 4096,
      input: ['text', 'image'],
      models: [
        { id: 'model-a', name: 'Model A' },
        {
          id: 'model-b',
          api: 'openai-responses',
          contextWindow: 32_000,
          headers: { 'X-Model': 'b' },
        },
      ],
    }
    const provider = await gateway.registerApiKeyProvider(config)
    expect(provider.id).toBe('custom-openai')

    const models = await gateway.getModels('custom-openai')
    expect(models.map((model) => model.id)).toEqual(['model-a', 'model-b'])

    const modelA = await gateway.getModel('custom-openai', 'model-a')
    expect(modelA?.api).toBe('openai-completions')
    expect(modelA?.provider).toBe('custom-openai')
    expect(modelA?.baseUrl).toBe('https://api.example.invalid/v1')
    expect(modelA?.contextWindow).toBe(64_000)
    expect(modelA?.maxTokens).toBe(4096)
    expect(modelA?.input).toEqual(['text', 'image'])
    expect(modelA?.cost).toEqual({ input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0.25 })
    expect(modelA?.compat).toEqual({ supportsStore: false, thinkingFormat: 'deepseek' })
    expect(modelA?.thinkingLevelMap).toEqual({ high: 'deepseek-reasoner' })

    const modelB = await gateway.getModel('custom-openai', 'model-b')
    expect(modelB?.api).toBe('openai-responses')
    expect(modelB?.contextWindow).toBe(32_000)
    expect(modelB?.maxTokens).toBe(4096)
    expect(modelB?.headers).toEqual({ 'X-Model': 'b' })

    const configuredAuth = await gateway.getAuth('custom-openai')
    expect(configuredAuth?.auth.apiKey).toBe('configured-secret')
    expect(configuredAuth?.auth.headers).toEqual({ 'X-Custom-Header': 'proma' })
    expect(configuredAuth?.source).toBe('configured')

    // 登录：提示输入 secret，Models.login 通过 CredentialStore.modify 写入回读
    const prompts: string[] = []
    const controller = new AbortController()
    const credential = await gateway.login('custom-openai', 'api_key', {
      signal: controller.signal,
      prompt: async (prompt) => {
        prompts.push(prompt.message)
        return 'stored-secret'
      },
      notify: () => {},
    })
    expect(credential).toEqual({ type: 'api_key', key: 'stored-secret' })
    expect(prompts[0]).toContain('Custom OpenAI')

    const stored = await gateway.credentials.read('custom-openai')
    expect(stored).toEqual({ type: 'api_key', key: 'stored-secret' })

    const storedAuth = await gateway.getAuth('custom-openai')
    expect(storedAuth?.auth.apiKey).toBe('stored-secret')
    expect(storedAuth?.auth.headers).toEqual({ 'X-Custom-Header': 'proma' })
    expect(storedAuth?.source).toBe('stored credential')

    // 以 Model 入参解析鉴权：模型级 headers 与 provider 级 headers 合并返回
    if (!modelB) {
      throw new Error('model-b 应当存在')
    }
    const modelAuth = await gateway.getAuth(modelB)
    expect(modelAuth?.auth.apiKey).toBe('stored-secret')
    expect(modelAuth?.auth.headers).toMatchObject({
      'X-Custom-Header': 'proma',
      'X-Model': 'b',
    })
  })

  test('Given 非法自定义 Provider 配置 When 注册 Then 抛出明确的中文错误', async () => {
    const gateway = await createPiAiGateway()
    const base: ApiKeyProviderConfig = {
      id: 'bad-provider',
      api: 'openai-completions',
      baseUrl: 'https://api.example.invalid/v1',
      models: [{ id: 'model-a' }],
    }

    await expect(gateway.registerApiKeyProvider({
      ...base,
      models: [],
    })).rejects.toThrow('至少需要声明一个模型')

    await expect(gateway.registerApiKeyProvider({
      ...base,
      baseUrl: '',
    })).rejects.toThrow('缺少 baseUrl')

    await expect(gateway.registerApiKeyProvider({
      ...base,
      models: [{ id: 'dup' }, { id: 'dup' }],
    })).rejects.toThrow('模型 id 重复')

    await expect(gateway.registerApiKeyProvider({
      ...base,
      api: 'mistral-conversations' as unknown as ApiKeyProviderConfig['api'],
    })).rejects.toThrow('协议不受支持')
  })
})

describe('PiAiGateway 自定义 Provider 协议懒加载', () => {
  test('Given 五种受支持协议 When 分别注册 Then 各协议模块均可懒加载并生成对应模型', async () => {
    const gateway = await createPiAiGateway()
    const protocols: PiAiProtocolApi[] = [
      'anthropic-messages',
      'openai-completions',
      'openai-responses',
      'google-generative-ai',
      'openai-codex-responses',
    ]
    for (const protocol of protocols) {
      const providerId = `proto-${protocol}`
      await gateway.registerApiKeyProvider({
        id: providerId,
        name: protocol,
        api: protocol,
        baseUrl: 'https://proto.invalid/v1',
        apiKey: 'proto-key',
        models: [{ id: 'm1', name: 'M1' }],
      })
      const models = await gateway.getModels(providerId)
      expect(models).toHaveLength(1)
      expect(models[0]?.api).toBe(protocol)
      expect((await gateway.getAuth(providerId))?.auth.apiKey).toBe('proto-key')
    }
  })
})

describe('CredentialStore 刷新回写契约', () => {
  test('Given 已过期 OAuth 凭据并被并发请求 When getAuth Then 只刷新一次并回写新凭据', async () => {
    const gateway = await createPiAiGateway()
    const model = makeModel({ id: 'oauth-probe-model', provider: 'oauth-probe' })
    let refreshCount = 0
    const provider: Provider = {
      id: 'oauth-probe',
      name: 'OAuth Probe',
      auth: {
        oauth: {
          name: 'OAuth Probe',
          isSubscription: true,
          login: async () => ({
            type: 'oauth',
            access: 'access-initial',
            refresh: 'refresh-initial',
            expires: Date.now() + 60 * 60 * 1000,
          }),
          refresh: async (credential) => {
            refreshCount += 1
            await new Promise((resolve) => setTimeout(resolve, 10))
            return {
              ...credential,
              access: 'access-refreshed',
              refresh: 'refresh-rotated',
              expires: Date.now() + 60 * 60 * 1000,
            }
          },
          toAuth: async (credential) => ({ apiKey: credential.access }),
        },
      },
      getModels: () => [model],
      stream: () => {
        throw new Error('stream 不应被调用')
      },
      streamSimple: () => {
        throw new Error('streamSimple 不应被调用')
      },
    }
    gateway.registerProvider(provider)

    // OAuth 登录链路：Models.login 执行 provider.auth.oauth.login 并经 CredentialStore.modify 回写
    const loginCredential = await gateway.login('oauth-probe', 'oauth', {
      signal: new AbortController().signal,
      prompt: async () => {
        throw new Error('OAuth 探针不应触发 prompt')
      },
      notify: () => {},
    })
    expect(loginCredential).toMatchObject({
      type: 'oauth',
      access: 'access-initial',
      refresh: 'refresh-initial',
    })
    expect(await gateway.credentials.read('oauth-probe')).toMatchObject({
      type: 'oauth',
      access: 'access-initial',
    })

    await gateway.credentials.modify('oauth-probe', async () => ({
      type: 'oauth',
      access: 'expired-access',
      refresh: 'expired-refresh',
      expires: Date.now() - 1000,
    }))

    const [auth1, auth2] = await Promise.all([
      gateway.getAuth('oauth-probe'),
      gateway.getAuth('oauth-probe'),
    ])
    expect(refreshCount).toBe(1)
    expect(auth1?.auth.apiKey).toBe('access-refreshed')
    expect(auth2?.auth.apiKey).toBe('access-refreshed')

    const stored = await gateway.credentials.read('oauth-probe')
    expect(stored).toMatchObject({
      type: 'oauth',
      access: 'access-refreshed',
      refresh: 'refresh-rotated',
    })

    await gateway.logout('oauth-probe')
    expect(await gateway.credentials.read('oauth-probe')).toBeUndefined()
  })
})
