/**
 * Live Compact 追加只读（append-only）路由保护守卫。
 *
 * 对齐上游 `references/pi-live-compact/src/penro-route.js`（v0.3.2 修复）：
 * - 严格识别受保护的签名推理历史（`reasoning_opaque`、受保护 `reasoning_details`、
 *   `redacted_thinking`、`thoughtSignature`、Google `textSignature`、`pi-ai v2` `replayState`）；
 * - 修复 `api === 'openai-completions'` 明文思考块误拦截：放行 `@earendil-works/pi-ai`
 *   在 `thinkingSignature` 中写入的普通源字段名（`reasoning_content` / `reasoning` /
 *   `reasoning_text`），并对 OpenRouter JSON 数组逐项检查是否含签名字段（非法 JSON 或非数组 fail-closed）；
 * - 识别 OpenAI Responses 路由上的 `o3` / `o4` / `gpt-6.2+` 模型。
 *
 * 命中时应同时阻止 L2 本地切段（`observation_masking` / `spine_cards`）、冷缓存预压缩
 * 与 L3 阶段折叠改写历史，避免破坏签名推理前缀触发提供商 400。
 */

export type AppendOnlyGuardMode = 'auto' | 'on' | 'off'
export type AppendOnlyReason = 'forced' | 'protected-replay' | 'responses'

export interface RouteModelLike {
  id?: string
  api?: string
}

/** `@earendil-works/pi-ai` 在 openai-completions 回放时写入 thinkingSignature 的明文源字段名。 */
const PLAIN_REASONING_FIELDS = new Set(['reasoning_content', 'reasoning', 'reasoning_text'])

const RESPONSES_API_PATTERN = /(?:^|-)(?:openai-)?responses$/i

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function present(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function responsesApi(api: unknown): boolean {
  return typeof api === 'string' && RESPONSES_API_PATTERN.test(api)
}

function protectedDetails(value: Record<string, unknown>): boolean {
  if (present(value.reasoning_opaque)) return true
  const details = value.reasoning_details ?? value.reasoningDetails
  if (!Array.isArray(details)) return false
  return details.some((item) => {
    const rec = asRecord(item)
    if (!rec) return false
    return [
      rec.data,
      rec.signature,
      rec.encrypted_content,
      rec.encryptedContent,
      rec.thinkingSignature,
      rec.thoughtSignature,
    ].some(present)
  })
}

function signedThinkingSignature(value: unknown, api: unknown): boolean {
  if (!present(value)) return false
  if (api !== 'openai-completions') return true
  const trimmed = value.trim()
  if (PLAIN_REASONING_FIELDS.has(trimmed)) return false
  // pi-ai 会把 OpenRouter reasoning_details 编码为 JSON 数组，或把 Copilot reasoning_opaque 编码为 JSON 对象。
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (Array.isArray(parsed) && parsed.length > 0) {
        return protectedDetails({ reasoning_details: parsed })
      }
    } catch {
      return true
    }
    return true
  }
  return true
}

function signedBlock(block: unknown, api: unknown): boolean {
  const view = asRecord(block)
  if (!view) return false
  if (view.type === 'redacted_thinking') return true
  // Pi 可能把 thoughtSignature 绑定到后续工具调用或文本块上。
  if (present(view.thoughtSignature) || protectedDetails(view)) return true
  if (view.type !== 'thinking' && view.type !== 'reasoning' && view.type !== 'reasoning.encrypted') {
    return false
  }
  return (
    view.redacted === true
    || signedThinkingSignature(view.thinkingSignature, api)
    || [view.signature, view.encrypted_content, view.encryptedContent, view.data].some(present)
  )
}

/**
 * 识别 `pi-ai v2` 挂在 `source.replayState` 上的受保护推理回放元数据。
 * 仅当来源、协议版本、provider/model 与每个内容块类型完全一致时采信。
 */
function protectedReplay(message: Record<string, unknown>): boolean {
  const source = asRecord(message.source)
  const replay = asRecord(source?.replayState)
  const response = asRecord(replay?.response)
  const content = message.content
  if (!Array.isArray(content)) return false
  if (source?.kind !== 'model' || response?.kind !== 'pi-ai' || response?.version !== 2) return false
  if (response.api !== 'anthropic-messages' && !responsesApi(response.api)) return false
  if (!present(source.provider) || !present(source.model)) return false
  if (response.provider !== source.provider || response.model !== source.model) return false
  if (!Array.isArray(replay?.blocks) || replay.blocks.length !== content.length) return false
  const blocksMatch = replay.blocks.every((block, index) => {
    const blockRec = asRecord(block)
    const contentRec = asRecord(content[index])
    return blockRec !== undefined && blockRec.type === contentRec?.type
  })
  if (!blocksMatch) return false
  return replay.blocks.some((block) => asRecord(block)?.type === 'reasoning' && signedBlock(block, response.api))
}

function protectedMessage(message: unknown): boolean {
  const record = asRecord(message)
  if (record?.role !== 'assistant') return false
  if (protectedDetails(record)) return true
  if (!Array.isArray(record.content)) return false
  // Google 在 textSignature 中保存 thought signature；其他 API 仅将其用作普通块 ID。
  const google = record.api === 'google-generative-ai' || record.api === 'google-vertex'
  const hasSignedContent = record.content.some((block) => {
    const view = asRecord(block)
    return signedBlock(view, record.api) || (google && view?.type === 'text' && present(view.textSignature))
  })
  return hasSignedContent || protectedReplay(record)
}

/**
 * 判定当前模型与消息历史是否处于追加只读（append-only）保护模式。
 */
export function appendOnlyReason(
  mode: AppendOnlyGuardMode,
  model: RouteModelLike | undefined,
  messages: readonly unknown[],
): AppendOnlyReason | undefined {
  if (mode === 'on') return 'forced'
  if (mode === 'off') return undefined
  if (messages.some(protectedMessage)) return 'protected-replay'
  const name = String(model?.id ?? '').split('/').at(-1) ?? ''
  const match = /^gpt-(\d+)(?:\.(\d+))?/i.exec(name)
  const isProtectedModel =
    /^(?:o3|o4)\b/i.test(name)
    || (match !== null && (Number(match[1]) > 6 || (Number(match[1]) === 6 && Number(match[2] ?? 0) >= 2)))
  if (isProtectedModel && responsesApi(model?.api)) return 'responses'
  return undefined
}
