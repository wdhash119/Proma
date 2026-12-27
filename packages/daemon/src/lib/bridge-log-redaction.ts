/**
 * Bridge 日志脱敏工具。
 *
 * 外部 SDK 的错误、响应和回调载荷可能回显凭证；写入日志前必须经过这里。
 *
 * 规则分两类：
 *   1. 上下文规则：敏感键名 + 值（`api_key=...`、`Authorization: Bearer ...`、`?access_token=...`）；
 *   2. 裸密钥兜底：没有键名上下文、只有 token 本身（SDK 直接把凭证拼进错误消息）时按前缀+长度识别。
 *
 * 两条约束必须同时满足：
 *   - 占位符 `[REDACTED]` 不能被后续规则再次命中（否则 `Authorization: [REDACTED]]` 这类畸形输出会进日志）；
 *   - 兜底规则不能误伤普通词（`task-scheduler-identifier` 里的 `sk-` 不是密钥），因此要求左侧词边界与足够长度。
 */

const REDACTED = '[REDACTED]'

/** 占位符负向断言：值已经是 `[REDACTED]` 时不再重复替换。 */
const PLACEHOLDER_GUARD = `(?!${REDACTED.replace(/[[\]]/g, '\\$&')})`

// `[a-z0-9_-]{0,48}token`：前缀长度必须有界。无界的 `*` 与字面量 `token` 字符集重叠，
// 在长连续标识符上会逐位回溯成超线性（'e'×3000 约 15 ms/次）；48 覆盖常见 *token 键名。
const SENSITIVE_KEY_SOURCE = 'api[-_]?key|client[-_]?secret|app[-_]?secret|(?:access|refresh)[-_]?token|authorization|authentication|credential|password|session[-_]?webhook|webhook|download[-_]?code|[a-z0-9_-]{0,48}token'
const SENSITIVE_KEY_PATTERN = new RegExp(`(?:${SENSITIVE_KEY_SOURCE})`, 'i')
const SENSITIVE_KEY_VALUE_PATTERN = new RegExp(
  `((?:["']?(?:${SENSITIVE_KEY_SOURCE})["']?)\\s*[:=]\\s*)${PLACEHOLDER_GUARD}(?:"[^"]*"|'[^']*'|[^,\\s}\\]]+)`,
  'gi',
)
const SENSITIVE_QUERY_PATTERN = new RegExp(
  `([?&](?:${SENSITIVE_KEY_SOURCE})=)${PLACEHOLDER_GUARD}[^&#\\s]+`,
  'gi',
)
const AUTHORIZATION_VALUE_PATTERN = new RegExp(
  `((?:authorization|authentication)\\s*[:=]\\s*)(?:bearer|basic)\\s+${PLACEHOLDER_GUARD}[^\\s,;]+`,
  'gi',
)

/**
 * 裸密钥兜底正则。
 *
 * 每条都要求左侧不是标识符字符（字母/数字/下划线/连字符），并要求足够长度，
 * 避免把 `task-scheduler-identifier`、`risk-assessment` 这类普通文本当成密钥。
 */
const BARE_SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  // OpenAI / Anthropic 风格：sk-xxx、sk-proj-xxx
  /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{16,}/g,
  // GitHub 经典 token：ghp_/gho_/ghu_/ghs_/ghr_
  /(?<![A-Za-z0-9_-])gh[pousr]_[A-Za-z0-9]{20,}/g,
  // GitHub fine-grained token
  /(?<![A-Za-z0-9_-])github_pat_[A-Za-z0-9_]{20,}/g,
  // JWT：eyJ 开头 header.payload.signature 三段
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
]

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key)
}

/** 脱敏自由文本中的键值、Authorization header、URL query 参数与裸密钥。 */
export function redactSensitiveLogText(text: string): string {
  let output = text
    .replace(AUTHORIZATION_VALUE_PATTERN, `$1${REDACTED}`)
    .replace(SENSITIVE_KEY_VALUE_PATTERN, `$1${REDACTED}`)
    .replace(SENSITIVE_QUERY_PATTERN, `$1${REDACTED}`)
  // 兜底放最后：上面的上下文规则已经处理过的片段不会再被识别为裸密钥。
  for (const pattern of BARE_SECRET_PATTERNS) {
    output = output.replace(pattern, REDACTED)
  }
  return output
}

/**
 * 递归脱敏准备输出到 Bridge 日志的值。
 * 仅删除秘密字段，保留 bot ID、client ID、HTTP 状态等排障信息。
 */
export function redactSensitiveLogValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return redactSensitiveLogText(value)
  if (value === null || typeof value !== 'object') return value

  if (seen.has(value)) return '[Circular]'
  seen.add(value)

  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactSensitiveLogText(value.message),
      stack: value.stack ? redactSensitiveLogText(value.stack) : undefined,
      cause: redactSensitiveLogValue(value.cause, seen),
    }
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveLogValue(item, seen))
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      isSensitiveKey(key) ? REDACTED : redactSensitiveLogValue(item, seen),
    ]),
  )
}
