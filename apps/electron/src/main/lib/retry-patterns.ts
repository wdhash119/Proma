/**
 * Proma 对 Pi 上游 `RETRYABLE_PROVIDER_ERROR_PATTERN` 的补丁单源。
 *
 * 背景：Pi 1.10.0 的 `dist/utils/retry.js` 用一个字面量数组拼成可重试错误正则。
 * Proma 需要补充若干上游尚未覆盖的瞬时断流措辞，这些补充只能通过
 * `patches/@earendil-works%2Fpi-ai@<version>.patch` 落到 node_modules。
 *
 * 问题：补丁正文、Proma 自身的错误分类（`error-patterns.ts`）与文档说明是同一份
 * 知识的三个副本，任何一处改动都要手工同步三条记录，并且上游升级后没人知道哪几条
 * 已经不需要再打补丁。
 *
 * 本文件是这份知识的唯一来源：每条记录带 id、来源说明、正则 source、若干条真实命中
 * 示例，以及命中时 Proma 终态展示的归类。`scripts/gen-pi-ai-patch.ts` 读取 pristine
 * 上游数组与本单源比较：
 *
 * - 上游命中不了全部示例（`samples` 里任意一条漏掉）→ 仍写进 patch；
 * - 上游命中该条目的**全部**示例 → 认为上游已完整覆盖，报告可从 patch 移除。
 *
 * 注意：报告只说「可以从 patch 移除」，从不说「可以从单源删除」。单源还要服务终态
 * 展示分类（`error-patterns.ts` 通过 `retrySourcesForTerminalCategory` 消费它），
 * 即使上游接管了重试判定，Proma 仍需要这些措辞来正确显示失败原因。
 *
 * 判定方向也很重要：用**上游正则匹配本条目的示例**，而不是用本条目正则去匹配上游
 * 字面量。后者会因 substring 关系误判——上游的 `upstream_stream_read_error` 里包含
 * `stream_read_error`，反向匹配会得出「上游已覆盖无前缀写法」的错误结论。因此示例必须
 * 写成上游不会命中的那种形状（见各条 `samples`）。
 *
 * 用「全部示例都要被命中」而不是「命中一条就算」的原因：一条正则往往覆盖多个变体，
 * 上游补上一个变体不等于补上全部。例如
 * `stream ended before (?:a )?terminal(?: response)? event` 覆盖
 * 「a terminal response event」「a terminal event」「terminal event」三种写法，
 * 上游只登记了第一种；只要还有变体漏网，这条就必须继续留在 patch 里。
 *
 * 正则插入位置由 `anchor` 指定：锚点是上游数组里某个已有字面量，新条目插在它后面。
 * 上游若删除了锚点行，生成脚本必须报错退出，不能猜位置。
 */

/**
 * 终态展示分类。
 *
 * 只决定 Proma 把「已经失败的终态错误」显示成哪一类，不参与任何重试执行：
 * 执行层永远是 Pi（`isRetryableAssistantError` / `retryAssistantCall`），
 * Proma 侧没有第二套重试循环。
 */
export type RetryTerminalCategory = 'network' | 'malformed'

/** 单条补丁记录：一行 patch 正文 + 用于判定「上游是否已完整覆盖」的命中示例集合。 */
export interface RetryPatternEntry {
  /** 稳定标识，用于报告与测试；不写入 patch。 */
  id: string
  /** 为什么 Proma 需要这条：上游缺口、线上实际错误形状。 */
  origin: string
  /** 正则 source，直接参与上游 `patterns.join("|")`。 */
  source: string
  /**
   * 真实错误消息集合；命中语义 = Proma 需要重试。
   *
   * 上游正则必须命中**全部**示例才算已覆盖。多写几个变体可以让「上游只补了其中一个
   * 写法」这种情况继续留在 patch 里，而不是被一处覆盖误判成整条已吸收。
   */
  samples: readonly string[]
  /** 该条命中时，Proma 终态展示应落到哪一类（error-patterns.ts 据此扩展分类正则）。 */
  terminal: RetryTerminalCategory
}

/**
 * 展平后额外带首条示例的条目。
 *
 * `sample` 只是 `samples[0]` 的便捷别名，给只需要一条代表消息的调用方（分类矩阵测试）
 * 使用；判定上游覆盖一律用 `samples` 全集。
 */
export interface RetryPatternEntryWithSample extends RetryPatternEntry {
  sample: string
}

/**
 * 一组共用一条注释的条目。
 *
 * `anchor` 是上游数组里已经存在的字面量（不带引号），本组条目插在它之后；
 * `comment` 是补丁注释正文，生成时写成 `// Proma patch: <comment>`。
 */
export interface RetryPatternGroup {
  anchor: string
  comment: string
  entries: readonly RetryPatternEntry[]
}

/**
 * 补丁单源。
 *
 * 顺位与注释文本刻意与现有 `patches/@earendil-works%2Fpi-ai@1.10.0.patch` 保持一致：
 * 生成脚本以「重新生成的 patch 与磁盘 patch 逐字节相同」为通过条件。
 */
export const PI_RETRY_PATCH_GROUPS: readonly RetryPatternGroup[] = [
  {
    anchor: 'ended without',
    comment: 'Pi 的精确断流错误码；部分 OpenAI 兼容网关会省略 "upstream_" 前缀。',
    entries: [
      {
        id: 'stream-read-error',
        origin:
          '上游只登记了带前缀的 upstream_stream_read_error；部分 OpenAI 兼容网关直接把 Pi 的断流错误码作为 message 抛出，没有前缀。',
        source: 'stream_read_error',
        samples: ['Error: stream_read_error', 'llm call failed: stream_read_error'],
        terminal: 'network',
      },
      {
        id: 'stream-ended-before-terminal-event',
        origin:
          '上游只有 "stream ended before message_stop" 与 "stream ended before a terminal response event" 两条完整字面量；OpenAI Responses 兼容网关会省略 "response" 或冠词，写成 "a terminal event" / "terminal event"。三个变体都要，上游只覆盖第一条不等于覆盖整条。',
        source: 'stream ended before (?:a )?terminal(?: response)? event',
        samples: [
          'Responses stream ended before a terminal event',
          'OpenAI Responses stream ended before terminal event',
          'stream ended before a terminal response event',
        ],
        terminal: 'network',
      },
    ],
  },
  {
    anchor: 'http2 request did not get a response',
    comment: 'HTTP chunked/SSE 代理在响应体完整到达前断开。',
    entries: [
      {
        id: 'unexpected-non-whitespace-after-json',
        origin:
          'JavaScriptCore 在完整 JSON 之后收到代理注入的脏数据时的措辞；上游数组没有这条，Proma 侧原本只在 isMalformedResponseError 里覆盖。',
        source: 'unexpected non-whitespace character after JSON',
        samples: ['SyntaxError: Unexpected non-whitespace character after JSON at position 199'],
        terminal: 'malformed',
      },
      {
        id: 'peer-closed-connection',
        origin: 'HTTP chunked 响应体未收完时对端关闭连接，Node/undici 的原始措辞。',
        source: 'peer closed connection',
        samples: ['peer closed connection', 'curl: (18) peer closed connection'],
        terminal: 'network',
      },
      {
        id: 'incomplete-chunked-read',
        origin: '与 peer closed connection 同源的 chunked 读取中断尾巴，代理层常单独复述。',
        source: 'incomplete chunked read',
        samples: ['undici: incomplete chunked read'],
        terminal: 'network',
      },
    ],
  },
  {
    anchor: 'http2 request did not get a response',
    comment: '浏览器/undici 措辞 `TypeError: Failed to fetch`；上游只有 "fetch failed"。',
    entries: [
      {
        id: 'failed-to-fetch',
        origin:
          '浏览器与 undici 抛出 `TypeError: Failed to fetch`，与 Node 的 "fetch failed" 是同一故障但词序不同；上游只有后者。',
        source: 'failed to fetch',
        samples: ['TypeError: Failed to fetch', 'Failed to fetch'],
        terminal: 'network',
      },
    ],
  },
]

/** 单源展平后的条目列表（生成脚本与分类矩阵的复用入口）。 */
export const PI_RETRY_PATCH_ENTRIES: readonly RetryPatternEntryWithSample[] =
  PI_RETRY_PATCH_GROUPS.flatMap((group) =>
    group.entries.map((entry) => ({ ...entry, sample: entry.samples[0] ?? '' })),
  )

/** 单源里全部正则 source，顺序与写入 patch 的顺序一致。 */
export const PI_RETRY_PATCH_SOURCES: readonly string[] = PI_RETRY_PATCH_ENTRIES.map(
  (entry) => entry.source,
)

/**
 * 按终态展示分类取补丁 source。
 *
 * 这是「同一份知识只写一次」的第二条消费路径：`error-patterns.ts` 用它在终态展示正则里
 * 追加补丁覆盖到的措辞，避免出现「Pi 会因为这条重试，但 Proma 把它显示成别的东西」的漏分类。
 * 上游吸收后 patch 会缩小，但这里仍然保留全部 source，终态展示不依赖 patch 现状。
 */
export function retrySourcesForTerminalCategory(
  category: RetryTerminalCategory,
): readonly string[] {
  return PI_RETRY_PATCH_ENTRIES.filter((entry) => entry.terminal === category).map(
    (entry) => entry.source,
  )
}
