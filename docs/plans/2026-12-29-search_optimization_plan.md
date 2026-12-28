# Proma 搜索能力全链路诊断与优化设计方案

> 基于当前代码库实勘（`packages/daemon`、`apps/electron`、`packages/shared`、`packages/agent-kernel`），覆盖 **联网搜索（WebSearch）**、**全局会话搜索（SearchDialog）**、**历史会话 & 记忆检索（Transcript / Memory FTS5）** 与 **工作区文件搜索（FileSearchBar）** 四大子系统。

---

## 1. 现状根因审计（代码级证据）

当前 Proma 存在四套彼此割裂的搜索实现，各自存在显著缺陷：

| 子系统 | 现状核心文件 | 已定位的关键缺陷 |
| --- | --- | --- |
| **1. 联网搜索 (`WebSearch`)** | [web-search-service.ts](file:///d:/workspace/src/proma/Proma/packages/daemon/src/lib/web-search-service.ts)、[web-fetch-service.ts](file:///d:/workspace/src/proma/Proma/packages/daemon/src/lib/web-fetch-service.ts)、[web-search-result.tsx](file:///d:/workspace/src/proma/Proma/apps/electron/src/renderer/components/agent/tool-result-renderers/web-search-result.tsx) | 1. **完全绕过全局代理**：Proma 已有 [proxy-settings-service.ts](file:///d:/workspace/src/proma/Proma/packages/daemon/src/lib/proxy-settings-service.ts) 与 [proxy-fetch.ts](file:///d:/workspace/src/proma/Proma/packages/daemon/src/lib/proxy-fetch.ts)，但 `web-search-service` 和 `web-fetch-service` 直接调用全局 `fetch`，配置代理后仍直连超时。<br>2. **单点脆弱爬虫**：仅硬编码抓取 `html.duckduckgo.com`，使用机器人特征 UA（`Proma/1.0 WebSearch`）+ 正则解析 HTML。<br>3. **HTTP 202 反爬误判为空结果**：DDG 限流/验证码页常返回 `HTTP 202`，`response.ok` 为 `true`，导致解析出 0 条并误导模型「换更宽关键词」。<br>4. **无多引擎与配置能力**：不支持 Tavily / Brave / Exa / Serper / 博查 / SearXNG 等引擎，无降级链、无缓存、无时间/域名过滤，且 query 硬限 128 字符。<br>5. **渲染器缺陷**：`parseSearchResults` 要求 `blocks.length >= 2`，仅 1 条结果时降级为纯文本；结果 URL 仅渲染为静态 `<div>` 无法点击打开。 |
| **2. 全局会话搜索 (`SearchDialog`)** | [SearchDialog.tsx](file:///d:/workspace/src/proma/Proma/apps/electron/src/renderer/components/app-shell/SearchDialog.tsx)、[agent-session-manager.ts](file:///d:/workspace/src/proma/Proma/packages/daemon/src/lib/agent-session-manager.ts#L1955-L2096)、[search-matching.ts](file:///d:/workspace/src/proma/Proma/packages/shared/src/utils/search-matching.ts) | 1. **未接入已有 FTS5 索引**：`searchAgentSessionMessages` 每次搜索都流式全量读取磁盘 JSONL，并对每条消息执行字符级编辑距离（`findBestSearchMatch`），导致 IO/CPU 阻塞，被迫禁用实时搜索、强迫手动回车。<br>2. **点击结果不跳转目标消息**：[AgentMessages.tsx](file:///d:/workspace/src/proma/Proma/apps/electron/src/renderer/components/agent/AgentMessages.tsx#L893) 已有 `scrollToMessage`，但 `navigateToResult` 只调 `openSession('agent', result.id, ...)`，完全丢弃 `messageId`。<br>3. **标题命中吞掉内容命中**：`filter((r) => !titleIds.has(r.sessionId))` 使标题命中的会话不再展示正文片段。<br>4. **缺少筛选与多域统一**：无工作区/角色/时间/归档筛选，单字中文（如「锁」「树」）被 `q.length < 2` 拒绝。<br>5. **硬编码模型 ID**：`handleAgentSearch` 硬编码查找 `deepseek-v4-flash`，且引导 Agent 直接扫 `~/.proma/agent-sessions/*.jsonl` 而非调用受控检索工具。 |
| **3. Transcript / Memory FTS5** | [transcript-index-service.ts](file:///d:/workspace/src/proma/Proma/packages/daemon/src/lib/transcript-index-service.ts)、[transcript-search-service.ts](file:///d:/workspace/src/proma/Proma/packages/daemon/src/lib/transcript-search-service.ts)、[memory-index-service.ts](file:///d:/workspace/src/proma/Proma/packages/daemon/src/lib/memory-index-service.ts) | 1. **1000 字静默截断丢命中**：`MAX_CHUNK_CHARS = 1000` / `MAX_MESSAGE_TEXT_CHARS = 1000` 直接截断长消息尾部，超过 1000 字的助手长回答（代码、方案、报告）完全无法被搜到。<br>2. **多词查询 `OR` 稀释精度**：`buildFts5MatchQuery` 用 `OR` 拼接多词，导致搜 `electron build error` 召回大量仅含 `error` 的噪声；同时单字中文在多字词内未建索引（仅 `run.length === 1` 入 `tokens_cjk`）。<br>3. **每次查询冷启 + 全量 stat 风暴**：`searchWorkspaceTranscriptIndex` 每次调用都 `openDatabase → probeFts5Support → initializeSchema → statSync 全部会话 → close`，既无连接复用也无写时增量队列。<br>4. **工作区孤岛**：缺少跨工作区检索接口，无法服务 `SearchDialog` 全局面板。 |
| **4. 工作区文件搜索 (`FileSearchBar`)** | [ipc.ts](file:///d:/workspace/src/proma/Proma/apps/electron/src/main/ipc.ts#L4554-L4760)、[FileSearchBar.tsx](file:///d:/workspace/src/proma/Proma/apps/electron/src/renderer/components/file-browser/FileSearchBar.tsx) | 1. **主进程同步阻塞**：`SEARCH_WORKSPACE_FILES` 直接在 Electron 主进程同步递归 `readdirSync` + `statSync`（上限 10,000 条/组），大仓库下卡死主进程 IPC。<br>2. **3 秒 TTL 反复重建**：缓存仅活 3 秒，用户稍作停顿即重新全盘同步扫描。<br>3. **无视 `.gitignore`**：仅硬编码 8 个忽略目录，漏掉 `.worktrees`、`target`、`coverage`、`out`、`vendor` 等产物目录；未复用 `agent-kernel` 已验证的异步 `rg` 能力。<br>4. **路径模糊与排序薄弱**：子序列匹配仅看 `nameLower` 不看 `pathLower`，排序只看前缀/目录优先/路径长度，缺少路径边界加权与内容搜索模式。 |

---

## 2. 目标总体架构

遵循 [Proma/AGENTS.md](file:///d:/workspace/src/proma/Proma/AGENTS.md) 约束：**本地优先（JSON/JSONL 为唯一真相，SQLite 仅作 `<configDir>/cache/` 下的可重建派生缓存）、零 Electron 依赖下沉至 `packages/daemon`、密钥统一走 `host-secret-codec.ts`（`proma-enc:v2:`）、IPC 严格对齐四层契约、不引入重型新依赖**。

```mermaid
flowchart TD
    subgraph UI["消费层（Renderer / Agent / CLI / Headless Daemon）"]
        SD["SearchDialog 统一搜索面板"]
        FSB["FileSearchBar 文件与内容搜索"]
        SET["SearchSettings 搜索设置页"]
        AGT["Pi Agent 工具（WebSearch / WebFetch / Transcript / Memory）"]
        CLI["proma CLI & Control RPC"]
    end

    subgraph Daemon["packages/daemon/src/lib 统一搜索服务层"]
        WS["WebSearchRouter 多引擎路由 + 降级链 + 缓存 + 代理"]
        FTS["SearchFtsCore 共享 SQLite 连接池 + 分级查询 + 分块索引"]
        TIS["TranscriptIndexService 跨工作区 & 增量队列"]
        MIS["MemoryIndexService 三路 RRF + 图扩散"]
        WFI["WorkspaceFileIndexService 异步 rg --files + 路径模糊评分 + Watcher"]
    end

    subgraph Infra["复用基础设施"]
        PRX["proxy-settings-service + proxy-fetch"]
        SEC["host-secret-codec (proma-enc:v2)"]
        SAFE["safe-file 原子写 JSON 配置"]
        RG["ripgrep (rg) / fs.promises 回退"]
        SQL["node:sqlite / bun:sqlite WAL 派生缓存"]
    end

    AGT --> WS
    SET --> WS
    SD --> TIS
    SD --> MIS
    SD --> WFI
    CLI --> TIS
    CLI --> WS
    FSB --> WFI

    WS --> PRX
    WS --> SEC
    WS --> SAFE
    TIS --> FTS
    MIS --> FTS
    FTS --> SQL
    WFI --> RG
```

---

## 3. 分模块详细设计

### P0 · 联网搜索（`WebSearch` + `WebFetch`）多引擎与配置重构

> 核心目标：根治「搜不到 / 被 DDG 限流 / 代理不生效 / 无配置能力」。

#### 3.1 统一 Provider 抽象与多引擎清单

在 `packages/daemon/src/lib/web-search/` 拆分清晰模块（保持 `web-search-service.ts` 作为兼容 facade 导出）：

```ts
export type WebSearchProviderId =
  | 'tavily'
  | 'brave'
  | 'exa'
  | 'serper'
  | 'bocha'
  | 'searxng'
  | 'duckduckgo'
  | 'bing_html'

export type WebSearchErrorCode =
  | 'invalid_query'
  | 'missing_credentials'
  | 'auth_failed'
  | 'rate_limited'
  | 'captcha_challenge'
  | 'network_error'
  | 'timeout'
  | 'parse_empty'
  | 'provider_error'

export interface WebSearchRequest {
  query: string
  count?: number
  timeRange?: 'day' | 'week' | 'month' | 'year'
  topic?: 'general' | 'news' | 'docs'
  includeDomains?: string[]
  excludeDomains?: string[]
  language?: string
  provider?: WebSearchProviderId
  signal?: AbortSignal
}

export interface WebSearchItem {
  title: string
  url: string
  snippet?: string
  publishedAt?: string
  source?: string
  score?: number
}

export interface WebSearchOutcomeSuccess {
  ok: true
  query: string
  provider: WebSearchProviderId
  fallbackUsed?: boolean
  triedProviders: Array<{ provider: WebSearchProviderId; status: 'ok' | WebSearchErrorCode; durationMs: number }>
  resultCount: number
  results: WebSearchItem[]
  cached?: boolean
  note?: string
}

export interface WebSearchOutcomeFailure {
  ok: false
  query: string
  errorCode: WebSearchErrorCode
  error: string
  triedProviders: Array<{ provider: WebSearchProviderId; status: WebSearchErrorCode; detail?: string; durationMs: number }>
  hint?: string
}
```

**内置引擎矩阵（零新增依赖，全部基于标准 HTTP/JSON 或轻量 HTML 解析）**：

| 引擎 | 类型 | 适用场景 | 鉴权 / 配置项 |
| --- | --- | --- | --- |
| **Tavily** | API | AI Agent 检索质量最佳，支持 `topic`、`time_range`、`include_domains` | API Key（加密存储） |
| **Brave Search** | API | 独立索引、免费额度友好、支持 `freshness` / `search_lang` | API Key（加密存储） |
| **Exa** | API | 语义/神经检索，极适合技术文档、论文、开源项目 | API Key（加密存储） |
| **Serper** | API | Google SERP 质量，支持 `tbs` 时间过滤与地区语言 | API Key（加密存储） |
| **Bocha（博查）** | API | 中文互联网高质量检索（国内直连稳定、无需代理） | API Key（加密存储） |
| **SearXNG** | 自建 JSON API | 零供应商绑定、自托管聚合引擎（`/search?format=json`） | `baseUrl` + 可选 Bearer/Basic Header |
| **DuckDuckGo（重构版）** | 零密钥内置 | 零配置开箱即用兜底 | 无（修复反爬识别 + 代理接入） |
| **Bing HTML / Lite** | 零密钥内置 | 国内无代理环境下 DDG 的免费降级兜底 | 无（受代理策略控制） |

#### 3.2 关键修复与可靠性机制

1. **全链路接入 Proma 代理**：
   - `WebSearch` 与 `WebFetch` 统一调用 `getEffectiveProxyUrl()`（来自 [proxy-settings-service.ts](file:///d:/workspace/src/proma/Proma/packages/daemon/src/lib/proxy-settings-service.ts)）与 `createManagedProxyFetch()`（并在 `finally` 中 `close()`）。
   - 支持三级代理策略：`inherit`（默认继承全局代理）、`direct`（直连，适合博查/本地 SearXNG）、`custom`（独立代理地址）。
2. **彻底修复 DuckDuckGo HTTP 202 / 验证码误判**：
   - 显式识别 `response.status === 202` 或响应体包含 `anomaly-modal` / `bots` / `challenge` / `captcha` 特征，归类为 `captcha_challenge` / `rate_limited`，**立即触发降级链切换到下一引擎**，不再静默返回「没有解析到结果」。
   - 使用常规浏览器 UA 池 + `Accept-Language` 对齐，保留 `df=d|w|m|y` 时间过滤参数映射；改进 HTML 提取器，同时兼容 `html.duckduckgo.com` 与 `lite.duckduckgo.com`。
3. **自动降级链 + 短熔断 + 查询缓存**：
   - 按用户配置的 `fallbackOrder` 顺序执行（默认：已配置 API Key 的主引擎 → 其他已配置引擎 → `duckduckgo` → `bing_html`）。
   - 触发 `rate_limited` / `captcha_challenge` / `timeout` / `network_error` 时自动切下一个引擎；对连续失败 2 次的引擎施加 120s 进程内短熔断（避免并行 4 条查询反复撞限流）。
   - 增加 5 分钟 TTL、最多 100 条的内存 LRU 缓存（按规范化 query + filter + provider 键缓存），显著降低重复搜索延迟与 API 配额消耗。
4. **放宽并增强 `WebSearch` 工具契约**：
   - [pi-builtin-tools.ts](file:///d:/workspace/src/proma/Proma/packages/daemon/src/lib/adapters/pi-builtin-tools.ts#L1619-L1638)：query 上限由 128 放宽至 **512 字符**；新增可选参数 `timeRange`、`domains`、`excludeDomains`、`topic`、`provider`。
   - 返回给模型的文本附带 `[来源引擎: Tavily · 耗时 420ms]` 或清晰降级说明，失败时列出尝试过的引擎和具体原因，帮助模型决定是否改用 `BrowserNavigate`。
5. **配置持久化与设置 UI**：
   - 配置文件：`~/.proma/web-search-settings.json`（走 `safe-file.ts` 原子写），所有 API Key 通过 [host-secret-codec.ts](file:///d:/workspace/src/proma/Proma/packages/daemon/src/lib/host-secret-codec.ts) 加密存储，IPC 返回给 Renderer 时仅暴露 `hasApiKey: boolean` + 脱敏后缀。
   - 新增设置分区 `SearchSettings.tsx`（复用 `SettingsCard` / `SettingsSecretInput` / `SettingsSelect`）：主引擎选择、降级顺序拖拽/排序、各引擎密钥与自定义 URL 配置、代理模式选择、**一键「测试搜索」连通性诊断**（显示耗时、命中条数、是否触发降级）。
6. **修复渲染器 [web-search-result.tsx](file:///d:/workspace/src/proma/Proma/apps/electron/src/renderer/components/agent/tool-result-renderers/web-search-result.tsx)**：
   - 优先消费结构化 `details`（或支持 1 条以上结果的文本解析，移除 `blocks.length < 2` 误杀）。
   - 结果链接改为可点击（调用外部浏览器打开）、展示来源域名 / 发布日期 / 引擎标识标签，并展示降级/限流提示条。

---

### P1 · 统一全文检索引擎底座（Transcript + Memory FTS5 升级）

> 核心目标：根治「1000 字截断丢命中」「多词 `OR` 精度差」「单字中文漏召回」「每次冷开库 + 全量 stat 慢」。

#### 3.3 抽离共享底座 `packages/daemon/src/lib/search-fts-core.ts`

将 [transcript-index-service.ts](file:///d:/workspace/src/proma/Proma/packages/daemon/src/lib/transcript-index-service.ts) 与 [memory-index-service.ts](file:///d:/workspace/src/proma/Proma/packages/daemon/src/lib/memory-index-service.ts) 中重复的 SQLite 打开、FTS5 探测、CJK 分词与 MATCH 构造逻辑统一收口：

1. **连接池 + 空闲自动回收**：
   - 按 `dbPath` 维护轻量连接单例（WAL 模式 + `busy_timeout = 3000` + `cache_size = -8000`），避免每次查询重复 `open → _fts5_probe → CREATE TABLE IF NOT EXISTS → close`。
   - 闲置 60s 自动关闭释放文件句柄；`clear*Index` / `rebuild*Index` 或检测到损坏时主动失效并安全重建。
2. **长消息滑窗分块（根治 1000 字截断 Bug）**：
   - 将单条消息截断（当前 `MAX_CHUNK_CHARS = 1000`）替换为**重叠滑窗分块**：
     - `CHUNK_SIZE = 1200` 字符、`CHUNK_OVERLAP = 150` 字符、单条消息最多 32 块（覆盖 ~34,000 字符正文，超过后头尾保留）。
     - 表结构升级（`schema_version = 2`，旧缓存检测到版本不一致直接清空并异步重建）：`transcript_chunks` 增加 `chunk_index INTEGER NOT NULL DEFAULT 0` 与 `char_offset INTEGER NOT NULL DEFAULT 0`。
     - 同一 `message_id` 多块命中时取最高分块，避免单条消息霸屏；同时仍完整保留精确 `message_id` 与上下文片段。
3. **分级查询构造（`AND` 优先 → 宽松回退）+ CJK 完整性修复**：
   - **分级匹配**：多词查询（如 `electron build error`）先执行 **严格 `AND`**；若命中数 `< limit`，再执行 **宽松 `OR` / Quorum** 补足并对降级命中乘以 `0.6` 权重系数，同时对精确短语命中与近期时间（指数时间衰减）加权。
   - **CJK 单字与短词支持**：
     - `tokens_cjk` 同时写入 **2-gram** 与去重 **1-gram（针对 ≤300 个唯一汉字的短块或通过 `tokens_cjk_uni` 辅助）**，使单字查询（如搜「锁」「栈」「权」）可正常命中，不再被 `run.length === 1` 的索引漏洞漏掉。
     - 取消无区分的 `MAX_CJK_BIGRAMS_PER_CHUNK = 600` 硬截断（因已拆分为 1200 字滑窗块，每块自然在合理上限内）。
   - **轻量搜索操作符解析**：支持 `"精确短语"`、`-排除词`、`role:user` / `role:assistant`、`ws:<slug>`。
4. **写时增量索引队列（消除查询期全量 `statSync`）**：
   - 在 `agent-session-manager.ts` 的消息追加、标题修改、归档、删除路径发布轻量回调/事件 `markTranscriptSessionDirty(sessionId)`。
   - 后台 500ms 防抖批量同步脏会话（每次只解析发生变更的 1–2 个会话）；仅在索引库为空或距上次全量校验超过 5 分钟时做一次轻量增量巡检。
5. **新增跨工作区检索 API**：
   - 导出 `searchAllTranscriptsIndex({ query, workspaceSlug?, role?, includeArchived?, since?, until?, limit })`，返回统一命中结构（含 `sessionId`、`sessionTitle`、`workspaceId`、`messageId`、`role`、`snippet`、`matchStart`、`matchLength`、`score`、`archived`、`createdAt`）。

---

### P2 · 全局搜索面板重构（`SearchDialog` 统一搜索体验）

> 核心目标：毫秒级实时搜索、精准跳转高亮目标消息、多域统一与筛选能力、修复 Agent 语义搜索。

1. **后端接入 FTS5 索引**：
   - [agent-session-manager.ts](file:///d:/workspace/src/proma/Proma/packages/daemon/src/lib/agent-session-manager.ts#L1955) 的 `searchAgentSessionMessages(query, options)` 改为优先调用 `searchAllTranscriptsIndex`，仅当 FTS5 不可用时降级回流式扫描（且移除流式扫描中耗时极高的字符级编辑距离，改为高效规范化子串 + 多词打分）。
   - 同步更新 IPC 四层契约：支持传入 `{ query, workspaceId?, includeArchived?, role?, since?, until?, limit? }`（保持单字符串入参向后兼容）。
2. **恢复毫秒级实时防抖搜索（150ms）**：
   - 因为 FTS5 检索在几毫秒内完成，[SearchDialog.tsx](file:///d:/workspace/src/proma/Proma/apps/electron/src/renderer/components/app-shell/SearchDialog.tsx) 恢复 150ms 防抖自动搜索（同时保留 Enter 立即触发/打开选中项与 IME `composition` 保护），并放开单字中文搜索（CJK 单字允许触发，ASCII 仍保持 ≥2 字符防噪）。
3. **精准跳转到命中消息 + 短暂高亮脉冲**：
   - 新增 `pendingScrollToMessageAtom`（`{ sessionId: string; messageId: string; query?: string; ts: number } | null`）。
   - [useOpenSession.ts](file:///d:/workspace/src/proma/Proma/apps/electron/src/renderer/hooks/useOpenSession.ts) 扩展可选参数 `targetMessageId?: string`。
   - [AgentMessages.tsx](file:///d:/workspace/src/proma/Proma/apps/electron/src/renderer/components/agent/AgentMessages.tsx) 在目标会话消息加载完成后消费该 atom，调用已有 `scrollToMessage(messageId)` 并对目标消息元素施加 2s 主题色高亮脉冲动画。
4. **修复「标题命中吞掉内容命中」与结果组织**：
   - 同一会话同时命中标题和正文时，不再丢弃正文片段，而是合并呈现为「标题高亮 + 命中的消息摘要行 + 命中条数角标」。
5. **统一多域搜索 Tab 与筛选条**：
   - 顶部轻量 Tab：`全部` / `会话` / `记忆` / `文件`（按需并行请求对应 IPC，保持最小 UI 复杂度）。
   - 筛选条：`当前工作区` 切换、`包含归档` 切换、`用户/助手` 角色筛选、`时间范围`（7 天 / 30 天 / 全部）。
6. **重构 `Agent 搜索` 兜底路径**：
   - 移除硬编码 `deepseek-v4-flash`，改为使用用户当前 Agent 渠道（或可选的搜索偏好渠道）。
   - Prompt 改为明确指引 Agent 优先使用受控工具（`TranscriptSearch` / `MemorySearch`）进行语义扩展检索，不再要求 Agent 暴力扫描 `~/.proma/agent-sessions/` 原始目录。

---

### P3 · 工作区文件搜索重构（异步化 + `.gitignore` + 路径模糊 + 内容模式）

> 核心目标：消除主进程同步 IO 卡顿、尊重 `.gitignore`、提升模糊匹配与排序准确度、补齐文件内内容搜索。

1. **服务下沉与异步非阻塞索引**：
   - 从 [ipc.ts](file:///d:/workspace/src/proma/Proma/apps/electron/src/main/ipc.ts#L4554) 抽离 `packages/daemon/src/lib/workspace-file-index-service.ts`（同时供 Electron IPC 与 `control-rpc-handlers.ts` 复用）。
   - **引擎策略**：
     - 优先异步调用 `rg --files --hidden --glob !.git`（复用 `agent-kernel` 已验证的 `rg` 探测机制），天然遵守 `.gitignore` / `.ignore`，非阻塞且在大仓库下速度提升 10–50 倍。
     - `rg` 不可用时降级为异步 `fs.promises.readdir`（批量并发限流 + 读取根 `.gitignore` 规则 + 扩充默认忽略目录集：含 `.worktrees`、`target`、`coverage`、`out`、`vendor` 等）。
   - **缓存与增量失效**：
     - 缓存 TTL 从 **3s 提升至 60s**，采用 **Stale-While-Revalidate**（命中旧缓存先瞬间返回结果，后台静默刷新），并接入已有工作区文件变更监听做精确失效。
2. **fzf 风格路径模糊评分 + 高亮坐标**：
   - 替换现有仅支持 `nameLower` 子序列与简陋长度排序的逻辑，实现轻量零依赖路径打分器（~120 行纯 TS）：
     - 精确文件名匹配 > 文件名前缀 > 文件名驼峰/分隔符首字母缩写（如 `wss` → `web-search-service.ts`）> 文件名连续子串 > 相对路径分段匹配（如 `lib/web` → `packages/daemon/src/lib/web-search-service.ts`）> 路径子序列。
     - 返回 `matchIndices` 供 [FileSearchBar.tsx](file:///d:/workspace/src/proma/Proma/apps/electron/src/renderer/components/file-browser/FileSearchBar.tsx) 高亮命中字符。
3. **`FileSearchBar` 增加内容搜索模式（Grep 模式）**：
   - 输入框右侧提供轻量切换按钮（`文件名` / `内容`，或输入前缀 `grep:` 自动切换），内容模式调用异步 `rg`（或复用 `LocalWorkspaceBackend.grep`）返回 `file:line:snippet`。
   - 点击内容搜索命中项时，打开文件预览并直接定位到对应行号。

---

## 4. 实施路线图与验收标准

| 阶段 | 交付范围 | 关键文件 / 契约变更 | 验收标准（BDD 测试 + 实测） |
| --- | --- | --- | --- |
| **P0 · WebSearch 重构** | 多引擎 Router + 8 引擎适配 + 代理接入（含 WebFetch）+ 降级熔断缓存 + `SearchSettings` + 渲染器修复 | `packages/daemon/src/lib/web-search/*`<br>`packages/daemon/src/lib/web-fetch-service.ts`<br>`packages/shared` + IPC 四层契约<br>`SearchSettings.tsx` / `web-search-result.tsx` | 1. 开代理后 `WebSearch`/`WebFetch` 走代理成功。<br>2. 模拟 DDG 返回 HTTP 202/验证码时，自动降级至备用引擎并带 `triedProviders`。<br>3. API Key 经 `proma-enc:v2:` 落盘，IPC 不泄露明文。<br>4. 渲染器正确渲染 1 条结果且链接可外链打开。 |
| **P1 · FTS5 统一底座** | `search-fts-core.ts` + 连接池 + 1200 字重叠滑窗 + AND→OR 分级查询 + CJK 单字支持 + 写时增量队列 + 跨工作区接口 | `packages/daemon/src/lib/search-fts-core.ts`<br>`transcript-index-service.ts`<br>`memory-index-service.ts`<br>`agent-session-manager.ts` | 1. 5000 字长消息第 4200 字处的关键词可稳定搜出。<br>2. 多词查询精确全部命中项始终排在单词部分命中之前。<br>3. 单字中文可搜出；连续搜索不再重复全量 `statSync`。<br>4. 索引库删除/损坏时自动降级并可一键重建。 |
| **P2 · 全局搜索升级** | `SearchDialog` 接 FTS5 + 150ms 实时防抖 + 跳转高亮目标消息 + 多域 Tab/筛选 + 修复 Agent 搜索 | `SearchDialog.tsx`、`search-atoms.ts`<br>`useOpenSession.ts`、`AgentMessages.tsx`<br>`ipc.ts` + `preload/index.ts` | 1. 500 会话量级下打字搜索 P95 < 50ms，无主进程卡顿。<br>2. 点击正文命中自动打开会话并滚动高亮对应 `messageId`。<br>3. 标题与正文同时命中时合并展示不丢失摘要。<br>4. `Agent 搜索` 不再依赖硬编码模型 ID。 |
| **P3 · 文件搜索升级** | `workspace-file-index-service.ts`（异步 `rg --files` + SWR 缓存 + `.gitignore`）+ 路径模糊评分 + `FileSearchBar` 内容模式 | `packages/daemon/src/lib/workspace-file-index-service.ts`<br>`ipc.ts`、`control-rpc-handlers.ts`<br>`FileSearchBar.tsx` | 1. 10,000+ 文件仓库搜索不阻塞 Electron 主进程。<br>2. `.gitignore` 目录不再污染结果。<br>3. `wss` / `lib/web` 等缩写与跨目录查询排名前 3 且高亮准确。<br>4. 内容模式支持跳转到指定文件与行号。 |
| **P4 · 可观测性与收尾** | 索引健康态集成（数据管理/设置页）、全量回归测试、`bun run typecheck`、受影响包 patch 版本递增 | `DataManagementSettings.tsx`<br>各子模块 `.test.ts`<br>`package.json` 版本号 | 1. 全量 `bun test`（含换序防 mock 污染验证）与 `bun run typecheck` 通过。<br>2. Headless Daemon 与 Electron 桌面端双路径验证通过。 |

---

## 5. 待确认的设计决策

在开始编码前，有以下 3 个边界问题建议先确认（均有推荐默认项）：

1. **P0 联网搜索内置引擎优先级**：是否按「用户配置的高质量 API（Tavily / Brave / Exa / Serper / 博查 / SearXNG） → 改进版 DuckDuckGo → Bing HTML」作为默认降级链？（国内直连不挂代理时，博查 API 或 Bing HTML 可显著提升中文召回率）
2. **P2 全局搜索面板范围**：是否在 `SearchDialog` 中直接增加 `全部 / 会话 / 记忆 / 文件` 四个轻量 Tab，还是优先把 `会话 + 记忆` 做透、文件搜索保留在侧栏 `FileSearchBar`？（推荐：支持 `全部 / 会话 / 记忆 / 文件` 统一入口，同时保留侧栏 `FileSearchBar`）
3. **实施节奏**：是否按 **P0 → P1 → P2 → P3 → P4** 分阶段提交（每阶段独立通过测试与 `typecheck`），还是您希望先优先落地其中某一个阶段（例如先解决 P0 联网搜索）？
