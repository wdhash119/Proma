import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { calculateContextUsageRatio, inferContextWindow } from '@proma/shared'
import type { SDKAssistantMessage, SDKResultMessage } from '@proma/shared'
import { reclaimEnvMocks, resetEnvMocks } from './test-support/env-mocks'

/**
 * 这些用例把 HOME/USERPROFILE 指向临时目录，通过 config-paths 把会话 JSONL 夹具
 * 写到临时目录的 .proma-dev/agent-sessions 下，不触碰真实 ~/.proma。
 *
 * 与 agent-workspace-memory-guidance.test.ts 一致：统一 mock 由 env-mocks 提供，
 * homedir() 跟随 HOME/USERPROFILE；业务模块必须在 reclaimEnvMocks() 之后动态加载。
 */
reclaimEnvMocks()

const { getSessionContextUsageRatio } = await import('./agent-session-usage')
const { resetConfigDirCacheForTests } = await import('./config-paths')

/** 与实现保持一致的块大小（用于构造恰好跨块边界的用例）。 */
const CHUNK_BYTES = 64 * 1024
const RESULT_MODEL = 'claude-sonnet-4-6'
const GPT_MODEL = 'gpt-5.4'
const UNKNOWN_MODEL = 'totally-unknown-model'
const GPT_WINDOW = inferContextWindow(GPT_MODEL) as number
const UNKNOWN_WINDOW = inferContextWindow(UNKNOWN_MODEL) as number
const MILLION_WINDOW = 1_000_000
const DEFAULT_RATIO_WINDOW = { [RESULT_MODEL]: { contextWindow: MILLION_WINDOW } }

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'proma-agent-session-usage-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  // 固定开发目录名 .proma-dev，避免依赖同进程其他测试的 electron mock 状态。
  process.env.PROMA_DEV = '1'
  resetConfigDirCacheForTests()
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = originalUserProfile
  if (originalPromaDev === undefined) delete process.env.PROMA_DEV
  else process.env.PROMA_DEV = originalPromaDev
  resetConfigDirCacheForTests()
  resetEnvMocks()
})

function sessionsDir(): string {
  return join(home, '.proma-dev', 'agent-sessions')
}

function sessionPath(sessionId: string): string {
  return join(sessionsDir(), `${sessionId}.jsonl`)
}

function writeSession(sessionId: string, content: string | Uint8Array): void {
  mkdirSync(sessionsDir(), { recursive: true })
  writeFileSync(sessionPath(sessionId), content)
}

function writeLines(
  sessionId: string,
  lines: string[],
  options: { eol?: string; trailingNewline?: boolean } = {},
): void {
  const eol = options.eol ?? '\n'
  const trailingNewline = options.trailingNewline ?? true
  writeSession(sessionId, lines.join(eol) + (trailingNewline ? eol : ''))
}

function usage(
  inputTokens: number,
  cacheReadTokens?: number,
  cacheCreationTokens?: number,
  outputTokens = 0,
): Record<string, unknown> {
  const tokens: Record<string, unknown> = { input_tokens: inputTokens, output_tokens: outputTokens }
  if (cacheReadTokens !== undefined) tokens.cache_read_input_tokens = cacheReadTokens
  if (cacheCreationTokens !== undefined) tokens.cache_creation_input_tokens = cacheCreationTokens
  return tokens
}

function resultMessage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'result',
    subtype: 'success',
    usage: usage(0),
    ...overrides,
  }
}

function assistantMessage(options: {
  model?: string
  channelModelId?: string
  usage: Record<string, unknown> | null
  content?: unknown[]
}): Record<string, unknown> {
  const message: Record<string, unknown> = {
    content: options.content ?? [],
    usage: options.usage,
  }
  if (options.model !== undefined) message.model = options.model
  const msg: Record<string, unknown> = {
    type: 'assistant',
    parent_tool_use_id: null,
    message,
  }
  if (options.channelModelId !== undefined) msg._channelModelId = options.channelModelId
  return msg
}

function ratioResult(): string {
  return JSON.stringify(
    resultMessage({
      usage: usage(500_000),
      modelUsage: DEFAULT_RATIO_WINDOW,
    }),
  )
}

/** 旧实现（全量读取 + split + 逆序 JSON.parse），用作等价性对照。 */
function referencePickContextWindow(result: SDKResultMessage): number | undefined {
  if (!result.modelUsage) return undefined
  let best: number | undefined
  for (const [modelId, info] of Object.entries(result.modelUsage)) {
    const fallbackModelId = result._channelModelId ?? modelId
    const fallbackWindow = inferContextWindow(fallbackModelId)
    const win = Math.max(info?.contextWindow ?? 0, fallbackWindow ?? 0) || undefined
    if (win === undefined) continue
    if (best === undefined || win > best) best = win
  }
  return best
}

function referenceUsageRatio(sessionId: string): number | undefined {
  let lines: string[]
  try {
    lines = readFileSync(sessionPath(sessionId), 'utf-8').split('\n')
  } catch {
    return undefined
  }

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (!line || !line.trim()) continue

    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (parsed === null || typeof parsed !== 'object') continue

    const msg = parsed as { type?: string }
    if (msg.type === 'result') {
      const result = parsed as SDKResultMessage
      if (!result.usage) continue
      const usedTokens =
        result.usage.input_tokens +
        (result.usage.cache_read_input_tokens ?? 0) +
        (result.usage.cache_creation_input_tokens ?? 0)
      return calculateContextUsageRatio(usedTokens, referencePickContextWindow(result))
    }
    if (msg.type === 'assistant') {
      const asst = parsed as SDKAssistantMessage
      const tokens = asst.message?.usage
      if (!tokens) continue
      const usedTokens =
        tokens.input_tokens +
        (tokens.cache_read_input_tokens ?? 0) +
        (tokens.cache_creation_input_tokens ?? 0)
      return calculateContextUsageRatio(
        usedTokens,
        inferContextWindow(asst._channelModelId ?? asst.message?.model),
      )
    }
  }
  return undefined
}

function makeRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x1_0000_0000
  }
}

function randomInt(rand: () => number, maxExclusive: number): number {
  return Math.floor(rand() * maxExclusive)
}

function pickOne<T>(rand: () => number, items: readonly T[]): T {
  return items[randomInt(rand, items.length)]!
}

function buildRandomSession(caseIndex: number): string {
  const rand = makeRandom(0x51ed270b + caseIndex * 7919)
  const models = [GPT_MODEL, RESULT_MODEL, UNKNOWN_MODEL, undefined] as const
  const eol = rand() < 0.25 ? '\r\n' : '\n'
  const lineCount = randomInt(rand, 14) + 1
  const includesHugeLine = caseIndex % 4 === 0
  const lines: string[] = []

  for (let i = 0; i < lineCount; i++) {
    const kind = randomInt(rand, 9)
    switch (kind) {
      case 0:
        lines.push(
          JSON.stringify({
            type: 'user',
            parent_tool_use_id: null,
            message: { content: [{ type: 'text', text: 'hi' }] },
          }),
        )
        break
      case 1: {
        const model = pickOne(rand, models)
        const withUsage = rand() < 0.65
        lines.push(
          JSON.stringify(
            assistantMessage({
              model,
              usage: withUsage
                ? usage(
                    randomInt(rand, 150_000),
                    randomInt(rand, 50_000),
                    randomInt(rand, 50_000),
                  )
                : null,
            }),
          ),
        )
        break
      }
      case 2: {
        const model = pickOne(rand, models)
        const withUsage = rand() < 0.75
        const modelUsage =
          rand() < 0.5
            ? undefined
            : {
                [model ?? UNKNOWN_MODEL]:
                  rand() < 0.5 ? { contextWindow: randomInt(rand, 500_000) } : {},
              }
        lines.push(
          JSON.stringify(
            resultMessage({
              ...(withUsage
                ? { usage: usage(randomInt(rand, 300_000), randomInt(rand, 100_000)) }
                : { usage: undefined }),
              ...(modelUsage ? { modelUsage } : {}),
              ...(rand() < 0.35 ? { _channelModelId: model ?? GPT_MODEL } : {}),
            }),
          ),
        )
        break
      }
      case 3:
        lines.push(JSON.stringify({ type: 'result', subtype: 'success' }))
        break
      case 4:
        lines.push(pickOne(rand, ['{bad json', '{"type":', '[1,2,3]']))
        break
      case 5:
        lines.push(pickOne(rand, ['', '   ', '\t', '\r']))
        break
      case 6:
        lines.push(JSON.stringify({ type: 'system', subtype: 'init', usage: usage(999_999) }))
        break
      case 7:
        lines.push(
          JSON.stringify({
            type: 'assistant',
            parent_tool_use_id: null,
            message: { model: pickOne(rand, models), usage: null },
          }),
        )
        break
      default:
        lines.push(pickOne(rand, ['null', '42', '"result"']))
        break
    }
  }

  if (includesHugeLine) {
    lines.push(
      JSON.stringify(
        assistantMessage({
          model: pickOne(rand, models),
          usage: rand() < 0.5 ? usage(randomInt(rand, 150_000)) : null,
          content: [{ type: 'text', text: '汉😀'.repeat(13_000) }],
        }),
      ),
    )
  }

  const trailingNewline = rand() < 0.7
  const trailingBlank = rand() < 0.3 ? pickOne(rand, ['\n', '\n\n', '   \n']) : ''
  return lines.join(eol) + (trailingNewline ? eol : '') + trailingBlank
}

describe('agent-session-usage 尾部按块倒读', () => {
  describe('usage 计算与窗口选择', () => {
    test('result：input + cache_read + cache_creation 计入已用 token', () => {
      writeLines('result-cache', [
        JSON.stringify(
          resultMessage({
            usage: usage(1000, 2000, 500, 999),
            modelUsage: { [RESULT_MODEL]: { contextWindow: MILLION_WINDOW } },
          }),
        ),
      ])

      expect(getSessionContextUsageRatio('result-cache')).toBe(3500 / MILLION_WINDOW)
    })

    test('result：多条 modelUsage 取最大 contextWindow（与顺序无关）', () => {
      const variants = [
        {
          'claude-haiku-4-5': { contextWindow: 200_000 },
          [RESULT_MODEL]: { contextWindow: MILLION_WINDOW },
        },
        {
          [RESULT_MODEL]: { contextWindow: MILLION_WINDOW },
          'claude-haiku-4-5': { contextWindow: 200_000 },
        },
      ]
      for (const modelUsage of variants) {
        writeLines('result-max-window', [
          JSON.stringify(resultMessage({ usage: usage(500_000), modelUsage })),
        ])
        expect(getSessionContextUsageRatio('result-max-window')).toBe(0.5)
      }
    })

    test('result：modelUsage 缺失 contextWindow 时按模型推断回退', () => {
      writeLines('result-fallback-window', [
        JSON.stringify(
          resultMessage({
            usage: usage(GPT_WINDOW),
            modelUsage: { [GPT_MODEL]: {} },
          }),
        ),
      ])

      expect(getSessionContextUsageRatio('result-fallback-window')).toBe(1)
    })

    test('result：_channelModelId 优先作为回退推断模型', () => {
      writeLines('result-channel-model', [
        JSON.stringify(
          resultMessage({
            usage: usage(GPT_WINDOW),
            _channelModelId: GPT_MODEL,
            modelUsage: { [UNKNOWN_MODEL]: {} },
          }),
        ),
      ])

      // 若忽略 _channelModelId 会按 UNKNOWN_MODEL 的默认窗口计算，得到 != 1 的结果。
      expect(getSessionContextUsageRatio('result-channel-model')).toBe(1)
    })

    test('result：modelUsage 报告的 contextWindow 与推断窗口取较大者', () => {
      expect(inferContextWindow(RESULT_MODEL)).toBe(MILLION_WINDOW)
      writeLines('result-max-reported-inferred', [
        JSON.stringify(
          resultMessage({
            usage: usage(500_000),
            modelUsage: { [RESULT_MODEL]: { contextWindow: 200_000 } },
          }),
        ),
      ])

      expect(getSessionContextUsageRatio('result-max-reported-inferred')).toBe(0.5)
    })

    test('assistant：按 message.model 推断，_channelModelId 优先于 message.model', () => {
      writeLines('assistant-model', [
        JSON.stringify(
          assistantMessage({ model: RESULT_MODEL, usage: usage(250_000) }),
        ),
      ])
      expect(getSessionContextUsageRatio('assistant-model')).toBe(0.25)

      writeLines('assistant-channel-model', [
        JSON.stringify(
          assistantMessage({
            model: UNKNOWN_MODEL,
            channelModelId: GPT_MODEL,
            usage: usage(GPT_WINDOW),
          }),
        ),
      ])
      expect(getSessionContextUsageRatio('assistant-channel-model')).toBe(1)
    })

    test('assistant：未知模型回退默认窗口', () => {
      writeLines('assistant-unknown-model', [
        JSON.stringify(assistantMessage({ model: UNKNOWN_MODEL, usage: usage(50_000) })),
      ])

      expect(getSessionContextUsageRatio('assistant-unknown-model')).toBe(
        50_000 / UNKNOWN_WINDOW,
      )
    })

    test('assistant：cache token 同样计入已用 token', () => {
      writeLines('assistant-cache', [
        JSON.stringify(
          assistantMessage({
            model: RESULT_MODEL,
            usage: usage(1000, 2000, 3000),
          }),
        ),
      ])

      expect(getSessionContextUsageRatio('assistant-cache')).toBe(6000 / MILLION_WINDOW)
    })
  })

  describe('逆序命中与跳过', () => {
    test('返回最后一条带 usage 的消息（assistant / result 均按从后向前）', () => {
      writeLines('last-wins-assistant', [
        ratioResult(),
        JSON.stringify(assistantMessage({ model: RESULT_MODEL, usage: usage(100_000) })),
        JSON.stringify({ type: 'user', parent_tool_use_id: null, message: { content: [] } }),
      ])
      expect(getSessionContextUsageRatio('last-wins-assistant')).toBe(0.1)

      writeLines('last-wins-result', [
        JSON.stringify(assistantMessage({ model: RESULT_MODEL, usage: usage(100_000) })),
        JSON.stringify(
          resultMessage({
            usage: usage(250_000),
            modelUsage: DEFAULT_RATIO_WINDOW,
          }),
        ),
      ])
      expect(getSessionContextUsageRatio('last-wins-result')).toBe(0.25)
    })

    test('命中带 usage 但无法计算占用率时返回 undefined，且不回退到更早消息', () => {
      const cases: Array<{ id: string; blocker: string }> = [
        {
          id: 'blocker-assistant-no-model',
          blocker: JSON.stringify(assistantMessage({ usage: usage(10_000) })),
        },
        {
          id: 'blocker-result-no-model-usage',
          blocker: JSON.stringify(resultMessage({ usage: usage(10_000) })),
        },
      ]

      for (const { id, blocker } of cases) {
        writeLines(`control-${id}`, [ratioResult()])
        expect(getSessionContextUsageRatio(`control-${id}`)).toBe(0.5)

        writeLines(id, [ratioResult(), blocker])
        expect(getSessionContextUsageRatio(id)).toBeUndefined()
      }
    })

    test('跳过非 usage、非法 JSON、空白行与非消息 JSON', () => {
      writeLines('skip-junk', [
        JSON.stringify(
          resultMessage({
            usage: usage(250_000),
            modelUsage: DEFAULT_RATIO_WINDOW,
          }),
        ),
        JSON.stringify(assistantMessage({ model: RESULT_MODEL, usage: null })),
        JSON.stringify({ type: 'assistant', parent_tool_use_id: null, message: {} }),
        JSON.stringify({ type: 'system', subtype: 'init', usage: usage(999_999) }),
        JSON.stringify(resultMessage({ usage: undefined })),
        '',
        '   \t  ',
        '{bad json',
        'null',
        '42',
        '"result"',
        '[]',
        JSON.stringify({ type: 'user', parent_tool_use_id: null, message: { content: [] } }),
      ])

      expect(getSessionContextUsageRatio('skip-junk')).toBe(0.25)
    })

    test('全文件没有 usage 或只有空白行返回 undefined', () => {
      writeLines('no-usage-mixed', [
        JSON.stringify({ type: 'user', parent_tool_use_id: null, message: { content: [] } }),
        JSON.stringify({
          type: 'assistant',
          parent_tool_use_id: null,
          message: { content: [], model: GPT_MODEL },
        }),
        JSON.stringify({ type: 'result', subtype: 'success' }),
        JSON.stringify({ type: 'system', subtype: 'compact_boundary' }),
      ])
      expect(getSessionContextUsageRatio('no-usage-mixed')).toBeUndefined()

      writeLines('no-usage-blank', ['', '   ', '\t\r'])
      expect(getSessionContextUsageRatio('no-usage-blank')).toBeUndefined()
    })
  })

  describe('文件与行边界', () => {
    test('文件末尾无换行仍命中', () => {
      writeLines(
        'no-trailing-newline',
        [
          JSON.stringify(
            resultMessage({
              usage: usage(250_000),
              modelUsage: DEFAULT_RATIO_WINDOW,
            }),
          ),
        ],
        { trailingNewline: false },
      )

      expect(getSessionContextUsageRatio('no-trailing-newline')).toBe(0.25)
    })

    test('CRLF 行分隔仍命中（含/不含末尾换行）', () => {
      const lines = [
        JSON.stringify({ type: 'user', parent_tool_use_id: null, message: { content: [] } }),
        ratioResult(),
        '',
      ]
      for (const trailingNewline of [true, false]) {
        const id = `crlf-${trailingNewline}`
        writeLines(id, lines, { eol: '\r\n', trailingNewline })
        expect(getSessionContextUsageRatio(id)).toBe(0.5)
      }
    })

    test('空文件返回 undefined', () => {
      writeSession('empty-file', '')
      expect(getSessionContextUsageRatio('empty-file')).toBeUndefined()
    })

    test('文件不存在返回 undefined', () => {
      expect(getSessionContextUsageRatio('missing-session')).toBeUndefined()
    })

    test('不可读路径（同名目录）返回 undefined', () => {
      mkdirSync(sessionPath('directory-session'), { recursive: true })
      expect(getSessionContextUsageRatio('directory-session')).toBeUndefined()
    })

    test('超长单行（超过块大小）命中尾部 result', () => {
      writeLines('huge-result-line', [
        JSON.stringify(
          resultMessage({
            usage: usage(250_000),
            modelUsage: DEFAULT_RATIO_WINDOW,
            debug: 'x'.repeat(CHUNK_BYTES + 5_000),
          }),
        ),
      ])

      expect(getSessionContextUsageRatio('huge-result-line')).toBe(0.25)
    })

    test('超长非 usage 行跨多个块时跳过并命中更早的 result', () => {
      writeLines('huge-non-usage-line', [
        JSON.stringify(
          resultMessage({
            usage: usage(250_000),
            modelUsage: DEFAULT_RATIO_WINDOW,
          }),
        ),
        JSON.stringify(
          assistantMessage({
            model: RESULT_MODEL,
            usage: null,
            content: [{ type: 'text', text: '汉😀'.repeat(30_000) }],
          }),
        ),
      ])

      expect(getSessionContextUsageRatio('huge-non-usage-line')).toBe(0.25)
    })

    test('块边界落在 UTF-8 多字节字符中间时仍能解析尾部 usage 行', () => {
      const usageLine = `${ratioResult()}\n`
      const prefix = '{"type":"user","parent_tool_use_id":null,"message":{"content":"'
      const suffix = '"}}\n'
      const runChars = 26_000
      let content: Buffer | undefined

      for (let tailPad = 0; tailPad < 3; tailPad++) {
        const text = '汉'.repeat(runChars) + 'b'.repeat(tailPad)
        const candidate = Buffer.concat([
          Buffer.from(prefix, 'utf8'),
          Buffer.from(text, 'utf8'),
          Buffer.from(suffix, 'utf8'),
          Buffer.from(usageLine, 'utf8'),
        ])
        const boundary = candidate.length - CHUNK_BYTES
        const runStart = Buffer.byteLength(prefix, 'utf8')
        const runEnd = runStart + runChars * 3
        if (
          boundary > runStart &&
          boundary < runEnd &&
          (boundary - runStart) % 3 !== 0
        ) {
          content = candidate
          break
        }
      }

      expect(content).toBeDefined()
      writeSession('utf8-boundary-tail', content as Buffer)
      expect(getSessionContextUsageRatio('utf8-boundary-tail')).toBe(0.5)
    })

    test('跨块的多字节 usage 行且无末尾换行可命中', () => {
      writeLines(
        'huge-utf8-usage-line',
        [
          JSON.stringify(
            assistantMessage({
              model: RESULT_MODEL,
              usage: usage(250_000),
              content: [{ type: 'text', text: '中文😀'.repeat(20_000) }],
            }),
          ),
        ],
        { trailingNewline: false },
      )

      expect(getSessionContextUsageRatio('huge-utf8-usage-line')).toBe(0.25)
    })

    test('目标行距尾部多个块时仍能命中（一直读到文件头）', () => {
      const filler = JSON.stringify({
        type: 'user',
        parent_tool_use_id: null,
        message: { content: [{ type: 'text', text: 'y'.repeat(8_000) }] },
      })
      const lines = [
        JSON.stringify(
          resultMessage({
            usage: usage(250_000),
            modelUsage: DEFAULT_RATIO_WINDOW,
          }),
        ),
        ...Array.from({ length: 40 }, () => filler),
      ]
      writeLines('far-from-tail', lines)

      expect(getSessionContextUsageRatio('far-from-tail')).toBe(0.25)
    })

    test('大量空白尾部不影响结果', () => {
      writeSession(
        'blank-tail',
        `${ratioResult()}\n${'\n'.repeat(5_000)}${' '.repeat(CHUNK_BYTES + 500)}\n`,
      )

      expect(getSessionContextUsageRatio('blank-tail')).toBe(0.5)
    })
  })

  describe('与全量读取实现等价', () => {
    test('构造的混合会话（非法行/CRLF/无末尾换行/跨块大行）结果一致', () => {
      let definedCount = 0
      for (let caseIndex = 0; caseIndex < 36; caseIndex++) {
        const sessionId = `equiv-${caseIndex}`
        writeSession(sessionId, buildRandomSession(caseIndex))
        const actual = getSessionContextUsageRatio(sessionId)
        expect(actual).toBe(referenceUsageRatio(sessionId))
        if (actual !== undefined) definedCount++
      }
      // 保证样本同时覆盖「找到占用率」和「返回 undefined」两种情况，避免等价性空转。
      expect(definedCount).toBeGreaterThan(10)
      expect(definedCount).toBeLessThan(36)
    })

    test('空内容、无 usage 与无末尾换行会话结果一致', () => {
      const cases: Array<[string, string]> = [
        ['equiv-empty', ''],
        ['equiv-newlines', '\n\n\r\n'],
        [
          'equiv-no-usage',
          `${JSON.stringify({ type: 'user', parent_tool_use_id: null })}\n`,
        ],
        [
          'equiv-valid-no-trailing',
          JSON.stringify(
            resultMessage({
              usage: usage(123),
              modelUsage: { [RESULT_MODEL]: { contextWindow: 1000 } },
            }),
          ),
        ],
      ]

      for (const [sessionId, content] of cases) {
        writeSession(sessionId, content)
        expect(getSessionContextUsageRatio(sessionId)).toBe(referenceUsageRatio(sessionId))
      }
    })
  })
})
