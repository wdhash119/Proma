# Proma 记忆系统架构升级设计（v2）

本文档对照 Anthropic 研究文章 [The components of agent memory](https://www.anthropic.com/research/components-of-agent-memory)（2026-11-06）提出的**四层记忆架构与离线 Dreaming 机制**，结合 Proma 当前代码实现与架构评审结论，给出面向 P0～P2 三个阶段的完整技术设计方案。

## 1. 背景与参考框架

Anthropic 将 Agent Memory 明确界定为**跨会话持久化、以可读上下文保存的经验知识**（排除模型权重更新、单会话 in-context learning 与上下文 compaction），并将其拆解为自底向上的四层结构 + 一个离线维护过程（Dreaming）：

1. **Layer 1 · Transcripts（会话原始日志）**：最底层可检索的完整事件记录，是检验上层记忆真伪的 **Ground Truth**。
2. **Layer 2 · Memory Notes（会话内即时笔记）**：Agent 在执行任务时自主判断显著性（salience）后记录的规则、验证依据与陷阱警告。
3. **Layer 3 · Memory Representations（结构化表征）**：由离线过程基于 Transcripts 与 Notes 构建的高阶知识结构（典型形态为带双向链接的轻量 Wiki）。
4. **Layer 4 · Injected Context（顶层预注入上下文）**：每次新会话开场自动加载的一小块高密度索引/仪表盘，其余三层按需检索或读取。
5. **Dreaming（离线反思整理）**：不是第五层存储，而是独立于前台任务轮次的后台维护 pass，负责对照原始 Transcripts 纠错、提炼新笔记、演进 Wiki 表征、以及裁剪/提拔进入 Injected Context 的内容。

### 关键实验结论与工程启示

- **闭环学习优先于流水账**：强模型在 CL-Bench 1.0 中能形成“失败 → 假设 → 验证 → 写入规则 + 验证依据 + 陷阱警告”的学习闭环（Opus 5.5 均值从 `0.655` 提升至 `0.838`）；在 Pokémon Red 中，Fable 5 仅维护 10 个文件（约 4.3 万字符，`global.md` 仪表盘 + `locations/` + `gameplay/`）赢得 4 枚徽章，远胜无差别记录易变状态的 Sonnet 3.7（413 个文件、97.8 万字符、1 枚徽章）。
- **引导需兼顾强弱模型差异**：硬性写入禁令（如“只记录失败”）会导致强模型掉分（Opus 5 降 `0.234`，Opus 4.7 降 `0.150`）；但较弱模型（Sonnet 4.6）在显式引导“先读记忆再作答”后得分接近翻倍。因此应采用“主提示词精炼 + Skill 保留完整细则按需加载”的分层策略。
- **Dreaming 必须独立于任务 turn 且以 Transcript 为真值**：Pokémon Mt. Moon 案例中，Agent 误记精灵中心方位导致反复坠崖死循环；独立跑一次 Dreaming 对照原始 Transcript 纠错后顺利破局。同时 `Wiki + Search` 随 Dreaming 算力增长从 `54%` 提升至 `61%`，持续优于纯 Search（`53%`）。
- **多 Agent 并发写同一文件会丢失事实**：合同 Wiki 实验中，4 个 Agent 共同写同一份 `provisions.md` 仅保留了 `41/57` 条事实；改为“单写者负责单条/单文件”后保留全部 `57/57` 条。

---

## 2. Proma 现状盘点与差距分析

### 2.1 现有基础设施优势

Proma 已具备扎实的底层记忆治理与检索基础：
- **职责边界清晰**：`agent-prompt-builder.ts` 与 `default-skills/knowledge-maintenance/SKILL.md` 明确区分项目地图（`AGENTS.md`）、协作记忆（`memory/` + 全局 `user_profile.md`）、Skills、会话工作台与项目 Context。
- **高安全性写入契约**：`memory-service.ts` 提供 64 位内容哈希 `revision` 乐观锁、`withMemoryWriteLock` 串行写锁、历史快照与回滚（`snapshotMemory` / `MemoryHistory` / `restoreMemoryRevision`）、可恢复归档（`MemoryArchive` → `memory/.archive/` 与启动期 `recoverPendingMemoryArchives`）及全局画像预算保护（`100` 条 / `5,000` UTF-16 码元）。
- **已有基础会话搜索**：`agent-session-manager.ts` 已实现 `searchAgentSessionMessages`（全量流式扫描）和 `searchAgentSessionReferences`（按工作区、标题、消息片段），仅尚未以受控工具形式暴露给 Agent。
- **单条溯源元数据与 Diff 监控**：`memory-entry-metadata.ts` 支持 `add/update/remove` 单条 `- ` 操作并维护行尾 `〔记忆：来源=…｜发生=…｜记录=…〕`；`workspace-memory-change-watcher.ts` + `WorkspaceMemoryChangeShelf.tsx` 已实现记忆变更 Diff 侧栏，且以 `.` 开头的内部目录（如 `.dreams`、`.candidates`）会被 `isIgnoredMemoryEntryName` 自动忽略。
- **内置 SQLite 运行时**：Electron `43.8.13` 内置 Node 22 `node:sqlite`（`DatabaseSync`），已在 `planning-manager.ts` 落地，无需原生编译。

### 2.2 对照四层模型的结构性缺口

| 层级 / 机制 | Proma 现状 | 暴露的问题 | 对应改进阶段 |
| --- | --- | --- | --- |
| **Layer 4 · Injected Context** | `agent-prompt-builder.ts` 仅注入 `MEMORY.md` 路径与维护规范，未注入正文 | 新会话冷启动需额外工具调用或遗忘查记忆 | **P0** |
| **Layer 2 · Memory Notes** | `content` 路径已允许标题/引用/代码块（`assertMemoryContentEntries` 仅校验 `- ` 行），但 `operations`、`MemoryAudit`、`searchMemory` 仅认单行 `- ` | 缺乏配套的结构化经验块模板与块级治理（审计/检索/更新） | **P0（模板兼容）+ P2（块级治理）** |
| **Layer 1 · Transcripts** | 已有 `searchAgentSessionMessages` / `searchAgentSessionReferences`，但未暴露给 Agent，且规则要求显式授权后读取 | 历史会话难以按需核验记忆真伪，授权与工具边界需产品化 | **P1-a（复用暴露）+ P1-b（按需 FTS5）** |
| **Dreaming 离线维护** | `agent-memory-refresh-service.ts` 每 3 天在前台插入 `AskUserQuestion` 邀请；重整混在任务 turn 末尾 | 缺少独立后台语义纠错与整合，容易把“干活”与“审计”耦合 | **P1** |
| **Layer 3 · Wiki & 检索** | 扁平 `memory/*.md` + 纯词法 2-gram 逐行匹配（`searchMemory`） | 无跨主题双向链接，同义词/跨语言检索易漏召回 | **P2** |
| **多 Agent 并发写记忆** | 委派子会话与主控共享 `MemoryUpdate`，仅靠 `revision` 乐观锁拦截 | 委派树内并发写同一主题会碰撞或丢候选事实 | **P2** |

---

## 3. 目标架构与核心原则

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ Layer 4 · Injected Context (按会话类型分档预注入 + 静态快照过期提示)        │
│   主会话: user_profile.md (≤1,200) + MEMORY.md (≤1,500)                    │
│   子会话/自动化/Bridge: 仅极简 MEMORY.md 路由 (≤600) 或省略                 │
└───────────────────────────────────▲────────────────────────────────────────┘
                                    │ 提拔 / 裁剪
┌───────────────────────────────────┴────────────────────────────────────────┐
│ Layer 3 · Memory Representations (互链轻量 Wiki + 三路融合检索)             │
│   memory/*.md ([[wikilink]] 互链) + 词法 / FTS5(可选降级) / Embedding RRF   │
└───────────────────────────────────▲────────────────────────────────────────┘
                                    │ 拆分 / 合并 / 纠错 (Dream Proposal)
┌───────────────────────────────────┴────────────────────────────────────────┐
│ Layer 2 · Memory Notes (会话内即时沉淀，委派树内单写者)                     │
│   主控会话: MemoryUpdate (单条 + P2 块级寻址)                               │
│   委派子会话: 只读 Memory* + MemoryPropose (持久化 JSONL → 主控/Dream 落盘) │
└───────────────────────────────────▲────────────────────────────────────────┘
                                    │ 核验 Ground Truth (受工作区开关门禁)
┌───────────────────────────────────┴────────────────────────────────────────┐
│ Layer 1 · Transcripts (原始会话 JSONL + 可选可降级派生索引)                 │
│   P1-a: 复用 searchAgentSessionReferences (流式扫描，按 messageId 锚定)     │
│   P1-b: 按需启用 cache/transcript-index.sqlite (FTS5 探测 + 损坏自动降级)   │
└────────────────────────────────────────────────────────────────────────────┘
         ▲                                                │
         └────── MemoryDreamService (受控 headless 隔离) ─┴──▶ Diff 提案审批 UI
```

### 五条不可突破的设计原则
1. **本地优先，Markdown 与 JSONL 是唯一可信源**：`memory/*.md`、`user_profile.md` 和会话 JSONL 永远保持人类可读；任何 SQLite 索引库（`cache/*.sqlite`）**不承载任何记忆事实**，必须满足“可删除、可重建、损坏或 FTS5 不可用时自动降级回纯文件/流式路径”的硬门禁，防止滑向“第二份真相”。
2. **写路径零旁路**：任何记忆落盘（包括 Dreaming 提案应用与子代理候选合并）都必须经过 `memory-service.ts` 的 `withMemoryWriteLock`、`revision` 乐观锁与 `snapshotMemory` 快照机制。
3. **默认关闭自动写入，保持 Human-in-the-Loop**：Dreaming 默认不自动运行、更不自动应用；提案默认由用户在侧栏审阅批准后落盘。
4. **严格工作区隔离与显式授权边界**：`TranscriptSearch` / `TranscriptRead` 严格限定当前 `workspaceSlug` 且受工作区开关控制；Dreaming 会话与委派子会话从 Transcript 索引中排除，避免自我污染。
5. **IPC 严格遵守四层契约**：凡新增记忆相关 IPC，必须同步更新 `packages/shared/src/types/memory.ts`（`MEMORY_IPC_CHANNELS` 与类型）→ `apps/electron/src/main/ipc.ts` → `apps/electron/src/preload/index.ts` → Renderer 调用方。

---

## 4. P0 详细设计：分档有界预注入 + 兼容式经验块规范

### 4.1 分档预注入快照（`apps/electron/src/main/lib/memory-service.ts`）

```ts
export type InjectedMemoryTier = 'main' | 'subagent' | 'headless' | 'none'

export interface InjectedMemorySnapshot {
  tier: InjectedMemoryTier
  profileBlock?: string
  indexBlock?: string
  profileTruncated: boolean
  indexTruncated: boolean
  themeCount: number
}

export function buildInjectedMemorySnapshot(
  workspaceSlug?: string,
  tier: InjectedMemoryTier = 'main',
): InjectedMemorySnapshot
```

**按会话类型分档预算**（避免把 1,200+ 字符画像重复放大到每个子代理/自动化/Bridge 运行）：
- **`main`（用户前台主会话）**：`user_profile.md` 上限 `1,200` 字符 + `MEMORY.md` 上限 `1,500` 字符。
- **`subagent`（委派子会话）**：省略 `user_profile.md`，仅注入 `MEMORY.md` 路由表上限 `600` 字符（便于按需 `MemoryInspect`）。
- **`headless`（自动化 / 外部 Bridge）**：`user_profile.md` 上限 `400` 字符 + `MEMORY.md` 上限 `600` 字符（可配置）。
- **`none`（Dreaming 专用会话等）**：不注入静态快照，强制通过 `MemoryInspect` 读取最新原文。

**静态快照过期提示（防写入冲突与旧认知覆盖）**：
- 预注入是会话启动时的静态快照，会话中途调用 `MemoryUpdate` 后系统提示词不会动态刷新。
- 必须在 `## 当前记忆快照` 区块末尾固定附带约束提示：
  > 以上快照为本会话启动时的静态视图，可能因本轮更新或外部编辑而过期；任何写入或核对冲突前，必须重新调用 `MemoryInspect` 读取最新正文与 `revision`。

**实现要点**：复用 `readCachedMemoryFile`（mtime+size 缓存），工作区目录不存在时直接返回空块，绝不触发创建目录；跳过仅含默认空骨架的文件；超预算按完整行截断并附截断说明。

### 4.2 结构化经验块规范（兼容现有校验与治理）

鉴于 `assertMemoryContentEntries` 当前仅校验以 `- ` 开头的行（标题、引用、代码块在 `content` 路径下本就允许写入），而 `MemoryAudit.collectEntries`、`searchMemory` 和 `applyMemoryOperations` 均围绕 `- ` 行工作，P0 **不改动校验规则**，而是确立**兼容现有治理层的经验块书写模板**：

```markdown
### Electron 打包原生模块避坑
- 规则：优先使用 Node 22 内置 `node:sqlite`，不要引入 `better-sqlite3`。〔记忆：来源=session:<id>｜发生=2026-12-18｜记录=...〕
- 依据：`planning-manager.ts` 在 Windows/macOS 零 rebuild 通过真实 SQLite 回归测试。
- 陷阱：引入原生 addon 会导致 `electron-builder` 跨平台打包失败。
```

- **收益**：核心事实、依据、陷阱全部保持 `- ` 单行条目，天然被现有 `MemoryAudit`（重复/冲突检测）、`searchMemory`（逐行词法打分）与 `MemoryUpdate(operations)`（单行精准改写）完整覆盖；同时用 `###` 小节标题提供人类与模型可读的语义分组。
- **演进衔接**：真正的多行/按小节寻址 `operations` 与段落级检索/审计统一在 P2 与块级索引配套落地，避免“先放开无治理格式、后补救”的失控风险。

### 4.3 提示词与 Skill 分层（兼顾强弱模型 + 递增版本号）

- **`agent-prompt-builder.ts`**：
  - `SystemPromptContext` 新增 `injectedMemory?: InjectedMemorySnapshot`，在工作区信息后渲染 `## 当前记忆快照`。
  - 系统提示词保留精炼的**目的导向 + 安全底线**（记什么、不记什么、写前重读 `MemoryInspect`、删除/大改/冲突先确认），不再在每轮常驻大段机械写作细节。
- **`default-skills/knowledge-maintenance/SKILL.md`**：
  - **保留并承接完整写入细则**（而非删除），确保较弱模型在触发该 Skill 时仍能获得明确的操作步骤，同时补充“规则 / 依据 / 陷阱”经验块模板。
  - 按 `AGENTS.md` 规定，修改 `default-skills/knowledge-maintenance/SKILL.md` 时**必须将 frontmatter `version` 递增 patch**（当前 `1.0.6` → `1.0.7`），确保内置 Skill 同步机制正确生效。

### 4.4 P0 涉及文件与受影响测试

- **改动文件**：`memory-service.ts`、`agent-orchestrator.ts`、`agent-prompt-builder.ts`、`default-skills/knowledge-maintenance/SKILL.md`。
- **需同步检查/补充的测试**：
  - 新增 `agent-prompt-builder-memory-injection.test.ts`（验证 4 档预算、截断提示、静态快照过期提醒）；
  - 回归既有契约测试：`agent-prompt-builder-*.test.ts`、`agent-workspace-memory-guidance.test.ts`、`memory-tools-contract.test.ts`、`memory-service.test.ts`。

---

## 5. P1 详细设计：Layer 1 Transcript 工具 + 独立后台 Dreaming

为控制单阶段体量与风险，P1 拆分为 **P1-a（复用现有搜索 + Dreaming 核心闭环）** 和 **P1-b（按需 FTS5 派生索引加速）**。

### 5.1 P1-a：基于现有实现暴露受控 Transcript 工具

#### 授权与隐私边界（显式产品门禁）
- 当前 Proma 约束“历史会话仅在用户明确授权后读取”。因此 `TranscriptSearch` / `TranscriptRead` **不得默认对所有工作区静默开放**。
- 在工作区设置中新增显式开关 `transcriptSearchEnabled: boolean`（默认 `false`）；仅当用户在工作区设置或引导卡片中开启后，才向该工作区的主会话与 Dreaming 会话注入这两个只读工具。
- 隐私隔离：搜索结果只返回精简文本片段，剥离 base64 图片与超长工具原始输出（单条截断 ≤ 1,000 字符）。

#### 复用与归一化
- 直接封装 `agent-session-manager.ts` 现有的 `searchAgentSessionReferences` 与 `searchAgentSessionMessages`，新增工作区范围过滤函数：
  - **workspaceId 归一化**：历史 `AgentSessionMeta.workspaceId` 可能是工作区 ID 或 slug（与 `agent-orchestrator.ts` 兼容逻辑一致），过滤前统一经 `getAgentWorkspaceBySlug(workspaceSlug)` 解析为 `{ id, slug }` 双匹配集合。
  - **排除自我污染源**：默认过滤掉 `memoryDreamMode === true` 的 Dreaming 会话以及 `parentSessionId` 非空的委派子会话（除非显式调试参数）。
  - **稳定证据锚点**：返回与读取均使用会话内稳定的 **`messageId`**（结合 `piEntryBindings`），不再使用会在恢复/重排后漂移的数组下标 `msgIndex`。

#### 新增只读工具（`adapters/pi-agent-adapter.ts`）

| 工具名 | 参数 | 返回 | 安全约束 |
| --- | --- | --- | --- |
| `TranscriptSearch` | `query: string`, `limit?: number`（默认 10，上限 30）, `since?: string`, `until?: string` | `{ hits: Array<{ sessionId, title, messageId, role, createdAt, snippet, score }> }` | 仅在 `transcriptSearchEnabled === true` 时注入；强制限定当前 `workspaceSlug` |
| `TranscriptRead` | `sessionId: string`, `aroundMessageId: string`, `radius?: number`（默认 3，上限 8） | `{ sessionId, title, messages: Array<{ messageId, role, createdAt, text }> }` | 校验 `sessionId` 属于当前工作区且非 Dreaming 内部会话 |

### 5.2 P1-b：按需升级 `node:sqlite` FTS5 派生索引（可选性能优化）

当单个工作区历史会话数超过阈值（如 `> 50` 个或流式扫描耗时 `> 500ms`）时，启用 `apps/electron/src/main/lib/transcript-index-service.ts`：
- **路径**：`<configDir>/cache/transcript-index.sqlite`（纯派生缓存，可在设置页一键清空重建；提示用户该缓存会在本地保存裁剪后的会话文本片段）。
- **运行时 FTS5 能力探测与降级门禁**：首次打开库时执行 `CREATE TEMP VIRTUAL TABLE _fts5_probe USING fts5(x)` 探针；若 Electron 构建未编入 FTS5 或数据库损坏，记录告警并**自动降级回 P1-a 的流式扫描**，功能零中断。
- **外部内容表与同步维护**：若采用 `transcript_chunks_fts USING fts5(content, tokens_cjk, content='transcript_chunks', content_rowid='id')`，**必须配齐 `AFTER INSERT`、`AFTER DELETE`、`AFTER UPDATE` 触发器**（或在事务内显式维护 FTS5 删除/插入），严禁出现主表与 FTS 索引漂移。
- **归一化与排除**：入库时强制使用归一化后的 `workspace_slug`，并跳过 `memoryDreamMode === true` 与委派子会话。

### 5.3 离线 Dreaming 引擎：`memory-dream-service.ts`（新建）

#### 共享类型与四层 IPC 契约（`packages/shared/src/types/memory.ts`）

```ts
export type MemoryDreamTrigger = 'manual' | 'idle' | 'scheduled'
export type MemoryDreamAutoMode = 'off' | 'idle_propose' | 'idle_auto_safe'

export interface MemoryDreamEvidence {
  sessionId: string
  messageId: string
  quote: string
}

export interface MemoryDreamProposalItem {
  itemId: string
  kind: 'correct' | 'add' | 'merge' | 'archive' | 'index_sync'
  target: string
  /** 生成提案时目标文件的 64 位 revision；应用前必须复核。 */
  baseRevision: string
  rationale: string
  evidence: MemoryDreamEvidence[]
  operations?: MemoryFactOperationPayload[]
  content?: string
  indexRevision?: string
  indexContent?: string
  confidence: 'high' | 'medium'
  status: 'pending' | 'applied' | 'rejected' | 'stale'
  appliedSnapshotId?: string
}

export interface MemoryDreamProposal {
  id: string
  workspaceSlug: string
  createdAt: number
  trigger: MemoryDreamTrigger
  status: 'pending' | 'partially_applied' | 'applied' | 'dismissed'
  sourceSessionIds: string[]
  summary: string
  items: MemoryDreamProposalItem[]
}
```

**IPC 四层契约清单**（必须同步落地）：
1. **Shared（`packages/shared/src/types/memory.ts`）**：在 `MEMORY_IPC_CHANNELS` 新增 `DREAM_TRIGGER: 'memory:dream-trigger'`、`DREAM_LIST: 'memory:dream-list'`、`DREAM_APPLY: 'memory:dream-apply'`、`DREAM_DISMISS: 'memory:dream-dismiss'`、`DREAM_UPDATED: 'memory:dream-updated'` 及对应入参/出参类型。
2. **Main（`apps/electron/src/main/ipc.ts`）**：注册 4 个 `ipcMain.handle` 与事件广播。
3. **Preload（`apps/electron/src/preload/index.ts`）**：暴露 `triggerMemoryDream`、`listMemoryDreamProposals`、`applyMemoryDreamItems`、`dismissMemoryDreamProposal`、`onMemoryDreamUpdated` 桥接方法。
4. **Renderer**：`WorkspaceMemoryTab.tsx`、`WorkspaceMemoryChangeShelf.tsx`、`MemorySettings.tsx` 消费桥接并展示提案 Diff 与审批操作。

#### 受控 Headless 执行边界（新增 `memoryDreamMode`）
Dreaming 通过 `runAgentHeadless` 运行，**不宣称“绝对无副作用”**，而是通过显式新增 `memoryDreamMode: true` 参数收紧全部运行边界：
- **会话标记与防污染**：在 `AgentSessionMeta` 写入 `memoryDreamMode: true`（隐藏于普通会话列表，且被 `TranscriptSearch` 与下一轮 Dreaming 排除）；**禁用 `autoGenerateTitle`**。
- **工具白名单**：仅注入 `MemoryInspect`、`MemoryAudit`、`TranscriptSearch`、`TranscriptRead` 与专用结构化输出工具 `SubmitDreamProposal`；**严禁注入 `MemoryUpdate`、`Bash`、`Write`、`Edit`、`Terminal*`、`Browser*`、`collaboration`**。
- **独立 cwd 与权限模式**：使用工作区隔离的临时只读目录作为 cwd，强制非交互只读权限模式，不触发任何权限弹窗或 `AskUserQuestion`。

#### 触发、默认值与 `.dreams/` 生命周期治理
- **默认关闭自动应用**：工作区 `memoryDreamState.autoMode` **默认 `'off'`**（仅手动触发「整理记忆」）。用户可在 `MemorySettings.tsx` 中显式开启 `idle_propose`（工作区无活跃 run、距上次 Dream ≥ 24h 且新增 ≥ 3 个已完成主会话时后台生成待审提案）；`idle_auto_safe`（仅自动应用高置信度、无冲突、不涉及 `global-profile` 且不删改既有条目的 `add`）需用户二次显式勾选。
- **`.dreams/` 存储与回收**：
  - 存放于 `<workspaceRoot>/memory/.dreams/<proposalId>.json`（自动被 `workspace-memory-change-watcher.ts` 忽略）。
  - 单份提案上限 `256 KiB`；每工作区最多保留最近 **20** 份提案，超过 30 天的 `applied` / `dismissed` 提案自动 GC。
  - **明确边界**：`deleteMemoryTarget` 不触碰 `.dreams/`；记忆备份导出/导入（`MemoryExportBundle`）**不包含 `.dreams/`**（提案属瞬时待审状态，不作为长期记忆资产迁移）。
- **审批应用与冲突保护**：`applyDreamProposalItems` 在 `withMemoryWriteLock` 内逐项复核 `baseRevision`；一致则调用 `updateMemory` / `archiveMemoryTheme`（自动生成 `MemoryHistory` 快照）；不一致则标记 `stale` 并提示重新整理，绝不覆盖用户手动编辑。

---

## 6. P2 详细设计：块级治理 + 轻量 Wiki + 混合检索 + 委派单写者协议

### 6.1 块级寻址操作与双向链接审计

- **块级 `operations` 扩展（`memory-entry-metadata.ts` & `memory-service.ts`）**：
  - 在 `MemoryEntryOperation` 中新增按二级/三级标题寻址的块级操作（如 `op: 'upsert-section' | 'remove-section'`, `heading: string`, `body: string`），解决 Dreaming 修正结构化经验块时被迫整篇 `content` 覆盖导致高冲突率的问题。
  - `MemoryAudit` 扩展为同时检查 `- ` 条目与结构化小节标题重复。
- **轻量项目 Wiki 双向链接**：
  - 主题文件支持 `[[target.md]]` 与 `[说明](target.md)` 互链；`memory-audit.ts` 将 `collectRoutes` 扩展到全部主题文件，新增 `broken-wikilink` 与 `orphan-theme` 两类审计项。

### 6.2 混合检索与索引失效策略：`memory-index-service.ts`（新建）

- 派生缓存路径：`<configDir>/cache/memory-index.sqlite`（同样遵守 FTS5 探针 + 损坏自动降级回现有词法检索的硬门禁，带外部内容表同步触发器）。
- **索引失效与重建策略**：
  1. 订阅 `workspace-memory-change-watcher.ts` 的文件变更事件，对变更文件防抖（300ms）增量重新分块入库；
  2. 每次检索前轻量比对目标文件 `mtimeMs + size`（覆盖 watcher 未启动或外部离线编辑场景），发现不一致即惰性重索引；
  3. 用户可在设置页一键重建索引。
- **三路召回 + RRF 融合 + 1-hop 图谱扩展**：
  1. **精确词法路**：保留 `memory-service.ts` 现有逐行词法打分（确保版本号、路径、代码符号精准命中）；
  2. **FTS5 小节路**：按 Markdown 小节切分检索，适配结构化经验块；
  3. **可选 Embedding 语义路**：**默认关闭、本地优先**。启用前校验目标通道是否支持 Embedding API，并在 `MemorySettings.tsx` 明示“启用后记忆正文片段将发送至所选模型供应商以生成向量”。小规模库（`< 10,000` chunks）直接内存计算余弦相似度，三路通过 RRF（`Σ 1 / (60 + rank_i)`）融合，并在命中结果附带 1-hop `linkedTargets`。

### 6.3 多 Agent 委派树内的“单写者”记忆协议

- **明确边界**：该协议解决**同一委派树内多个并发子 Agent 写同一记忆文件丢失事实**的问题；跨并发主会话、自动化或外部 Bridge 的并发写入，仍由底层 `withMemoryWriteLock` 与 `revision` 乐观锁兜底。
- **工具层硬隔离**：
  - `adapters/pi-agent-adapter.ts`：`ctx.triggeredBy === 'delegation'` 时只注册只读记忆工具（`MemorySearch`、`MemoryInspect`、`MemoryHistory`、`MemoryAudit`），**不注入 `MemoryUpdate`**。
  - `adapters/pi-builtin-tools.ts`：`ctx.triggeredBy === 'delegation'` 时跳过 `buildMemoryExtraTools`（屏蔽 `MemoryInitialize`、`MemoryArchive`、`MemoryMigrateProfile`）。
- **持久化候选记忆通道（`MemoryPropose`）**：
  - 委派子会话获得 `MemoryPropose({ target?, rule, evidence, pitfall? })`。
  - **持久化落点**：不存放在进程内有 200 条上限的 `DelegationRecord` Map，也不写入高频全量加载的 `agent-sessions.json`，而是追加写入独立文件 `<workspaceRoot>/memory/.candidates/<parentSessionId>.jsonl`（以 `.` 开头被 watcher 忽略，每条记录自带 `candidateId`、`delegationId`、`status: 'pending' | 'consumed'`）。
  - **统一吸收**：主控异步唤醒（`buildCoordinatorAutoWakeMessage`）读取该父会话未消费的候选记忆摘要；主控可调用 `MemoryUpdate` 去重落盘并标记 `consumed`，未及时吸收的候选由下一轮 `MemoryDreamService` 兜底审阅与清理。

---

## 7. 验证门禁与本地记忆增益评测

### 7.1 既有契约测试与新增单测清单
- **必须同步回归的既有测试**：
  - `apps/electron/src/main/lib/agent-prompt-builder-*.test.ts`
  - `apps/electron/src/main/lib/agent-workspace-memory-guidance.test.ts`
  - `apps/electron/src/main/lib/memory-tools-contract.test.ts`
  - `apps/electron/src/main/lib/adapters/memory-extra-tools-contract.test.ts`
  - `apps/electron/src/main/lib/memory-service.test.ts`、`memory-security.test.ts`、`memory-audit.test.ts`
- **新增专项测试**：
  - P0：预注入分档预算、截断与静态过期提示单测；
  - P1：工作区授权开关门禁、`workspaceId/slug` 归一化、Dreaming 自我污染排除、`baseRevision` 冲突标 `stale`、Electron Node 22 真实 `node:sqlite` + FTS5 探测/触发器/降级回归（参照 `planning-manager.test.ts` 模式）；
  - P2：块级 `upsert-section`、双向链接断链审计、watcher 触发索引失效、委派子会话只读工具契约与 `.candidates/*.jsonl` 持久化端到端测试。

### 7.2 本地记忆增益评测集（衡量真实收益）
除功能单测外，建立一组固定的本地离线评测样本（包含：用户纠错、过期状态、重复事实、跨主题关联问题 4 类场景），在统一模型与提示词基线下对比三种配置：
1. **Baseline（无预注入、无 Dreaming）**
2. **P0（分档有界预注入）**
3. **P0 + P1（预注入 + Transcript 核验 + Dreaming 纠错）**

量化跟踪 5 项核心指标：
- **关键事实召回率**（首轮即正确引用既有决策/偏好的比例）；
- **错误/过期记忆被沿用次数**（Dreaming 纠错前后对比）；
- **记忆库重复条目率与悬空路由数**；
- **每会话平均额外输入 Token 成本**（验证分档预注入的性价比）；
- **工具调用轮次变化**（验证预注入是否减少了首轮冗余 `MemoryInspect`）。
