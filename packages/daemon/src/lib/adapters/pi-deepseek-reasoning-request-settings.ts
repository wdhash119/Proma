import {
  normalizeReasoningLevel,
  resolveReasoningProfile,
  type AgentThinkingLevel,
  type ReasoningProfile,
} from '@proma/shared'

type ProviderPayload = Record<string, unknown>

interface DeepSeekReasoningRequestSettings {
  profile?: ReasoningProfile
  thinkingLevel?: AgentThinkingLevel
}

function isProviderPayload(payload: unknown): payload is ProviderPayload {
  return typeof payload === 'object' && payload !== null && !Array.isArray(payload)
}

/**
 * Rewrites Pi's generic Anthropic extended-thinking body to DeepSeek V4's
 * Anthropic-compatible protocol. DeepSeek ignores `thinking.budget_tokens`;
 * strength must be carried by `output_config.effort`.
 */
function injectDeepSeekReasoningLevel(
  payload: unknown,
  settings: DeepSeekReasoningRequestSettings,
): unknown {
  if (!isProviderPayload(payload)) return payload

  const modelId = typeof payload.model === 'string' ? payload.model : undefined
  const profile = settings.profile ?? resolveReasoningProfile({
    modelId,
    transport: 'anthropic-messages',
  })
  const encoding = profile?.encodings['anthropic-messages']
  if (encoding?.kind !== 'deepseek-output-effort' || !settings.thinkingLevel) return payload

  const normalizedLevel = normalizeReasoningLevel(profile, settings.thinkingLevel)
  if (!normalizedLevel) return payload

  const { thinking: _upstreamThinking, output_config: _upstreamOutputConfig, ...body } = payload
  if (normalizedLevel === 'off') {
    return { ...body, thinking: { type: 'disabled' } }
  }

  const effort = encoding.effortMap[normalizedLevel]
  if (typeof effort !== 'string') return payload
  return {
    ...body,
    thinking: { type: 'enabled' },
    output_config: { effort },
  }
}

/** Pi inline extension for DeepSeek V4 Anthropic-compatible reasoning requests. */
interface ProviderRequestExtensionApi {
  on(event: 'before_provider_request', handler: (event: { payload: unknown }) => unknown): unknown
}

export function createDeepSeekReasoningRequestExtension(
  settings: DeepSeekReasoningRequestSettings,
): (pi: ProviderRequestExtensionApi) => void {
  return (pi) => {
    pi.on('before_provider_request', (event) => {
      const updatedPayload = injectDeepSeekReasoningLevel(event.payload, settings)
      return updatedPayload === event.payload ? undefined : updatedPayload
    })
  }
}
