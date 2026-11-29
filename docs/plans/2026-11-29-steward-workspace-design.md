# Proma 管家工作区设计（Draft 1）

> 日期：2026-11-29
> 范围：在现有 Agent 工作区模型上新增 `steward` 类型工作区，提供跨项目观察、指派、验收与远程对接能力。
> 前置决策：采用方案 B（新增独立管家工作区，默认项目保持原样）。

## 1. 定位

管家不是"另一个更聪明的 Agent"，而是**跨会话的问责层**：

- 项目内 Agent 负责执行；
- 管家负责知道谁在做什么、把活派下去、判断是否做完、把结果对外汇报；
- 管家不替代项目内执行，不接管项目会话的日常对话。

非目标：

- 不做 7×24 常驻服务。Proma 是单实例桌面应用，应用关闭即停。
- 不做全自动删除。项目与会话的硬删除只保留人工入口。
- 不做跨设备编排。
- 不新增第二套调度器。执行复用现有 headless runner 与 automation 运行记录。

## 2. 与默认项目的边界

| 维度 | 默认项目（slug=`default`） | 管家工作区（kind=`steward`） |
| --- | --- | --- |
| 职责 | 容错容器：无归属会话的展示与删除后的 fallback | 责任主体：观察、指派、验收、对外 |
| 权限 | 无跨项目能力 | 跨项目只读 + 受控写入 |
| 记忆 | 普通项目记忆 | 独立的编排记忆与验收标准 |
| 是否可删 | 否 | 否 |
| 是否可作远程默认落点 | 仅在管家未启用时兜底 | 是，默认落点 |
| UI | 普通项目，可折叠 | 固定置顶，不可拖拽排序 |

关键约束：管家的管辖范围、台账、记忆都不得与默认项目的杂项内容混用。默认项目里已有的无归属会话不会自动进入管家台账。

## 3. 概念模型

### 3.1 工作区类型

`AgentWorkspace` 增加：

```ts
kind?: 'project' | 'steward'   // 缺失视为 project，兼容旧索引
```

索引版本从 2 升到 3：迁移时把所有现有工作区补为 `kind: 'project'`，不自动创建管家。管家在用户首次启用功能时创建，slug 固定为 `steward`，`projectRootPath` 留空（使用 Proma 托管目录）。

保留 slug 但不作为唯一判据；所有分支以 `kind` 为准，避免魔法字符串扩散。

### 3.2 管家配置

存储在 `~/.proma/steward/config.json`，用 `writeJsonFileAtomic` 写入：

```ts
interface StewardConfig {
  version: 1
  enabled: boolean
  /** 管辖范围：all=全部项目；selected=仅 workspaceIds */
  scope: 'all' | 'selected'
  workspaceIds: string[]
  /** 验收权威 */
  reviewPolicy: 'manual' | 'auto_low_risk'
  /** 远程入口边界 */
  remote: {
    directMessageOnly: boolean
    allowedSenderIds: string[]
  }
  createdAt: number
  updatedAt: number
}
```

默认值取保守侧：`scope: 'all'`、`reviewPolicy: 'manual'`、`remote.directMessageOnly: true`、`allowedSenderIds: []`。`all` 表示管辖全部项目；跨项目读取默认只返回会话元数据，读取消息正文必须显式请求并在结果中标注来源项目。

### 3.3 指派（Assignment）

存储在 `~/.proma/steward/assignments.json`，独立于项目目录，避免项目删除或迁移时丢失台账：

```ts
type AssignmentStatus =
  | 'draft'        // 已创建，未派发
  | 'dispatched'   // 已派发，等待会话启动
  | 'running'      // 执行会话正在运行
  | 'submitted'    // 执行方报告完成，待验收
  | 'accepted'     // 验收通过
  | 'rejected'     // 验收不通过，可返工
  | 'blocked'      // 需要人决策
  | 'cancelled'

interface Assignment {
  id: string
  title: string
  /** 验收标准：人类可读的目标 */
  goal: string
  /** 可执行检查项；P1 仅记录，P2 由独立 verifier 执行 */
  checks?: Array<{ label: string; command?: string; expect?: string }>
  workspaceId: string
  /** 执行会话；派发后写入 */
  sessionId?: string
  /** 执行方式 */
  execution: {
    mode: 'new_session' | 'reuse_session'
    /** reuse 时的来源会话 */
    sourceSessionId?: string
    /** 关联的 automation；仅当该指派由定时任务生成 */
    automationId?: string
  }
  status: AssignmentStatus
  /** 验收证据，只追加 */
  evidence: Evidence[]
  /** 状态变更审计，只追加 */
  events: Array<{ at: number; from: AssignmentStatus; to: AssignmentStatus; by: 'steward' | 'user' | 'system'; note?: string }>
  createdAt: number
  updatedAt: number
}

interface Evidence {
  kind: 'session_turn' | 'diff' | 'change_request' | 'command' | 'artifact' | 'note'
  /** 引用：消息 uuid、文件路径、PR URL、命令摘要等 */
  ref: string
  summary: string
  capturedAt: number
  /** 证据来源：steward=管家独立采集；executor=执行会话自报 */
  source: 'steward' | 'executor'
}
```

设计要点：

- `executor` 来源的证据不能单独作为验收通过依据；`manual` 策略下最终必须有人确认。
- `events` 只追加，用于回答"谁在什么时候把状态改成了什么"。
- 台账不写进 todo，也不写进项目记忆。todo 是用户任务，assignment 是委托契约。

## 4. 工具契约

工具族 `steward_*`，仅在 `workspace.kind === 'steward'` 时注入（在 `buildPiBuiltinTools` 中按 `ctx.workspaceId` 判定）。普通项目 Agent 与委派子会话不可见。

### 4.1 只读

| 工具 | 作用 | 关键约束 |
| --- | --- | --- |
| `steward_list_projects` | 列出管辖内项目：名称、slug、根目录状态、会话数、7 天活跃数、最近活动时间 | 不返回会话内容 |
| `steward_get_project` | 单项目详情：会话列表（标题、状态、更新时间、来源）、待办、变更请求、最近失败 | 仅返回管辖内项目；会话内容摘要需显式 `includeMessages` |
| `steward_list_assignments` | 台账查询：按状态、项目、时间过滤 | 只读 |
| `steward_get_assignment` | 单条指派详情与证据 | 只读 |
| `steward_bridge_status` | 远程连接状态：平台、启用、最近消息、绑定数 | 不返回凭证 |

### 4.2 受控写入

| 工具 | 作用 | 确认要求 |
| --- | --- | --- |
| `steward_create_project` | 新建项目（名称、可选根目录） | 需用户确认；创建后自动建首个会话 |
| `steward_archive_project` | 归档项目（不是硬删） | 需用户确认；列出受影响会话数 |
| `steward_move_session` | 会话移动到项目或归档 | 需用户确认 |
| `steward_assign` | 创建并派发指派 | 默认先创建 draft 并请求确认，确认后才 dispatch |
| `steward_cancel_assignment` | 取消未完成的指派 | 需确认 |
| `steward_submit_review` | 提交验收结论与证据 | 不改变 `accepted`；只能置 `submitted` 或 `rejected` |

不提供 `steward_delete_project` / `steward_delete_session`。硬删除仍走 UI 现有入口，需要用户手动操作。

### 4.3 确认机制

现有权限模式已下线，`AgentPermissionService` 只服务 Slack 与协作链路。因此破坏性工具必须在工具层自带确认：

1. 工具首次调用只创建 `pending_action` 并返回"等待确认"；
2. 通过 `AskUserQuestion` 或专用的批准 UI 取得确认；
3. 确认后再次调用并携带 `confirmToken`，工具校验 token 与参数摘要一致才执行。

Token 绑定参数哈希，防止确认后被替换参数。

## 5. 执行流程

### 5.1 派发

```
steward_assign
  → 校验 workspace 在管辖内
  → 写 draft + 返回待确认
  → 用户确认
  → mode=new_session: createAgentSession(title, channelId, workspaceId, modelId)
    mode=reuse_session: 校验 sourceSessionId 属于同一 workspace 且当前空闲
  → updateAgentSessionMeta(sessionId, { sourceStewardAssignmentId: id })
  → runRegisteredHeadlessAgent({ sessionId, userMessage: 任务书, triggeredBy: 'steward' })
  → status=dispatched → running
```

任务书由管家生成，必须包含：目标、范围、验收标准、禁止事项、交付格式。执行会话的 `triggeredBy` 走 headless 的 `external` 语义，因此不获得终端等需要用户在场监督的本机副作用工具，这与现有 automation 行为一致。

`AgentSessionMeta` 增加 `sourceStewardAssignmentId?: string`，并在侧栏按需展示来源角标。不新建虚拟项目组：这些会话仍归属目标项目，因为它们的工作内容属于该项目。

### 5.2 完成与验收

执行会话结束时，`runRegisteredHeadlessAgent` 的 `onComplete` 回调把状态推进到 `submitted`，并追加一条 `session_turn` 证据（指向最终 assistant 消息 uuid）。管家随后：

1. 独立采集只读证据：目标项目 cwd 的 `git diff --stat`、关联的 change request 状态、会话最终消息；
2. 按 `reviewPolicy` 处理：
   - `manual`：置 `submitted`，通知用户验收；
   - `auto_low_risk`：仅当无代码改动、或检查项全部通过且变更限于文档时自动 `accepted`，其余仍转人工；
3. 人工验收通过后 `accepted`；不通过则 `rejected`，可再次 `steward_assign` 返工，保留原证据链。

P2 增加独立 verifier：在目标项目启动一个短会话执行 `checks`，产出结构化结果。验收会话与执行会话分离，避免"自己验自己"。P1 不实现，避免成本与复杂度前置。

## 6. 远程对接

现状：各 Bridge 的默认工作区解析分散且不一致：

- 飞书：显式 > `botConfig.defaultWorkspaceId` > `settings.agentWorkspaceId` > 按更新时间取 default/第一个
- 钉钉：`botConfig.defaultWorkspaceId ?? settings.agentWorkspaceId ?? ''`
- Slack：`settings.agentWorkspaceId`
- 微信：`BridgeCommandHandler.resolveValidWorkspaceId(settings.agentWorkspaceId)`

改动：

1. 新增共享函数 `resolveBridgeDefaultWorkspaceId(platformDefaultId?)`，顺序为：平台显式配置 > 管家工作区（若 enabled）> `settings.agentWorkspaceId` > 默认项目 > 第一个项目。
2. 四个 Bridge 统一改用该函数，消除四份不一致逻辑。
3. `BridgeCommandHandler` 增加可选的 `senderId` 透传；微信用 `from_user_id`，钉钉用 `senderId`，飞书用 open_id，Slack 用 user id。
4. 非白名单发送者（`remote.allowedSenderIds`）只能得到固定拒答，不能进入管家会话。
5. 群聊默认拒绝；`directMessageOnly=false` 时才允许，且仍受白名单约束。
6. 破坏性操作在 IM 侧必须回复确认码，确认码与 `steward` 的 pending action 绑定，5 分钟过期。

远程侧的能力边界：只能触发管家已有的工具，不新增"远程专用"写操作。这样审计口径统一。

## 7. UI

1. 侧栏顶部固定"管家"入口，与项目组视觉区分（独立图标、不可拖拽、不参与项目排序）。
2. 管家会话列表不显示无归属会话；只显示管家自己的会话。
3. 新增"台账"面板：按状态分组的 assignment、证据、验收操作。可作为管家的项目级组件入口，复用现有右侧 Tab 机制。
4. 项目删除确认弹窗保持现状；管家的归档操作复用同一风险提示文案，但走软删除。
5. 首次启用引导：确认已启用全部项目管辖（可收窄为 selected）、验收策略、远程边界。

## 8. 权限与安全

- 管家工具只对 `kind='steward'` 工作区注入；其他工作区即使手工调用 IPC 也必须在主进程校验。
- 所有跨项目读取先过 `scope` 校验；`all` 模式下仍默认只返回会话元数据，`selected` 模式下未授权项目只返回名称和根目录状态。
- 台账与配置使用原子写；台账损坏时可从 `events` 重建状态，不能静默丢弃。
- 归档项目保留目录与记忆，只从侧栏隐藏；恢复入口在设置页。
- 防止编排循环：单个 assignment 最多触发 3 次返工；管家不能在验收中被要求再派活给自己。

## 9. 分期与验收标准

### P0 观察者

范围：`kind` 迁移、管家工作区创建、只读工具、侧栏入口、首次引导。

验收：能在管家会话里列出 9 个项目的状态与会话统计；无法读取未授权项目的会话内容；删除项目仍只能走 UI。

### P1 调度者

范围：assignment 台账、`steward_assign`、headless 派发、只读证据采集、人工验收、通知。

验收：派发一个任务到指定项目，会话在目标项目下可见并可接管；执行完成后台账出现 `submitted` 与至少一条独立证据；用户可 `accepted`/`rejected`；全流程有 events 审计。

### P2 管理者与 verifier

范围：新建/归档项目、会话移动与批量归档、独立 verifier、`auto_low_risk` 策略。

验收：归档项目后目录与记忆仍可恢复；verifier 在目标项目执行 checks 并产出结构化结果；低风险自动通过有明确白名单条件。

## 10. 待确认

| 决策 | 推荐默认 | 影响 |
| --- | --- | --- |
| 管辖范围 | `all`（已确认） | 决定读取权限与台账噪音 |
| 验收权威 | `manual` | 决定 P1 是否必须有人工确认环节 |
| 远程边界 | 仅私聊 + 发送者白名单 | 决定群聊支持与身份映射工作量 |

## 11. 测试计划

- 工作区索引 v2→v3 迁移：旧数据补 `kind`，管家不被自动创建。
- 工具注入：普通项目、委派子会话、automation 子会话均拿不到 `steward_*`。
- scope 校验：未授权项目只返回元数据，读取会话内容被拒。
- 确认 token：参数被替换后执行失败。
- 派发：新会话与复用会话两条路径；复用会话 busy 时拒绝。
- 验收：`executor` 证据不能单独通过；`events` 完整。
- Bridge：四平台默认落点一致；非白名单发送者被拒；群聊默认拒绝。
- 台账原子写与损坏恢复。
## 12. P0 实现进度（2026-11-29）

已完成：

- `AgentWorkspace.kind` 与索引 v3 迁移（`workspace-kind-policy.ts`）。
- `ensureStewardWorkspace()`：固定 slug `steward`、幂等创建、复制默认 Skills；管家与默认项目共用 `assertWorkspaceDeletable` 保护。
- `reorderAgentWorkspaces` 把管家固定在第一位，不参与拖拽排序。
- `~/.proma/steward/config.json` 原子读写；`enableSteward` / `disableSteward` / `updateStewardConfig`；默认 `scope: 'all'`、`reviewPolicy: 'manual'`、仅私聊且发送者白名单为空。
- 只读工具 `steward_list_projects` / `steward_get_project` / `steward_status`，仅在管家工作区注入；委派子会话与 automation 子会话不可见。
- `automation` 拒绝把管家工作区作为执行目标。
- 侧栏管家入口：无管家时显示"启用管家"，创建后置顶、禁止拖拽、隐藏删除；选择管家不写入应用级默认工作区。
- 测试：`steward-policy.test.ts`（纯策略）与 `steward-workspace.test.ts`（临时 homedir 集成）。

与设计的偏差：

- 远程默认路由与发送者白名单仍属 P1；P0 不改变四个 Bridge 的现有行为。启用管家后不要把微信绑定到管家会话。
- 停用只有 IPC，没有设置页入口；工作区与台账保留。
- `Assignment` 台账、派发与验收尚未实现（P1）。

## 13. P1 实现进度（2026-11-29）

已完成：

- `StewardAssignment` 台账：`~/.proma/steward/assignments.json`，状态机 `draft → dispatched → running → submitted → accepted/rejected/cancelled`，`events` 只追加。
- 工具：`steward_assign`（只建 draft，返回确认 token）、`steward_dispatch_assignment`（token 校验）、`steward_list_assignments`、`steward_get_assignment`、`steward_review_assignment`、`steward_cancel_assignment`。
- 派发：在目标项目创建执行会话并写入 `sourceStewardAssignmentId`；headless 运行使用 `source: 'steward'`、`triggeredBy: 'automation'`、`bypassPermissions`，与无人值守语义一致。
- 证据：管家独立采集最终 assistant 消息、变更请求、项目 diff；无任何证据时置 `blocked` 而不是 `submitted`。
- 超时：2 小时；应用启动时把残留的 `dispatched/running` 统一回收为 `blocked`，`listStewardAssignments` 仍保留超时惰性回收。
- UI：管家项目下新增"指派台账" Tab，支持确认派发、通过/不通过（附原因）、取消；侧栏执行会话显示盾牌来源标识。
- 测试：`steward-assignment.test.ts` 覆盖 draft、token 校验、派发、完成、验收状态机与取消。

与设计的偏差：

- 完成通知只有 IPC 广播与台账刷新，没有系统级通知。
- 未实现返工循环与 `auto_low_risk` 自动验收；所有验收均为人工。
- 台账面板不提供新建表单，创建入口仍是管家对话。
- 执行方自报证据的写入接口 `appendExecutorEvidence` 已就绪，但尚未暴露为工具。

## 14. P2 实现进度（2026-11-29）

已完成：

- 项目归档：`AgentWorkspace.archivedAt`；`archiveAgentWorkspace` / `restoreAgentWorkspace` 只改索引，保留目录、会话、记忆与技能；默认项目与管家不可归档。
- 工具：`steward_archive_project`、`steward_restore_project`、`steward_move_session`、`steward_archive_session`；源项目与目标项目都经过 scope 校验。
- 侧栏过滤归档项目；归档当前项目后自动回落到第一个未归档项目；台账面板提供已归档项目恢复入口。
- 独立 verifier：`steward-check-runner.ts` 在主进程用 `execFile`（不经 shell）执行 checks，120 秒超时，输出截断 4K；只允许 `bun test`、`bun run typecheck/lint/build/test`、git 只读子命令与 `ls/dir`，拒绝写操作、串联、管道与重定向。
- 验收流程：执行结束后先采集会话、变更请求与 diff 证据，再执行 checks；结果写入 `verification`；无任何证据时置 `blocked`。
- `auto_low_risk`：仅当 checks 全部通过且改动限于文档/测试或无文件改动时自动 `accepted`，事件 `by='system'` 并写明依据；默认仍为 `manual`。
- 台账面板：状态筛选（全部/待验收/进行中/已结束）、checks 结果与拒绝原因展示、已归档项目恢复。
- 测试：命令白名单、低风险判定、auto_low_risk 集成、项目归档/恢复、会话移动与归档。

与设计的偏差：

- verifier 不是独立 Agent 会话，而是主进程直接执行白名单命令。理由：结果可验证、成本低；代价是命令能力限于白名单。
- checks 不支持 npm/pnpm/yarn（Windows 上多为 .cmd，`execFile` 无 shell 无法直接启动），当前以 bun 与 git 为主。
- 项目归档没有二次确认 token，依赖工具描述与可逆性；会话移动同样没有确认。
- 没有项目批量归档与会话批量整理入口。

## 15. 方向调整：从问责层改为会话中继（P3，以此为准）

前 14 节记录的是“项目之上的问责层”设计。实际验证后发现，用户的核心诉求不是任务管理，而是**降低切换不同会话的操作成本**，尤其在 IM 侧没有多会话视窗的场景。台账、验收、checks、auto_low_risk 属于工程协作管理体系，超出目标。

新的定位：

- 管家是**统一对话入口 + 会话中继**，不是任务管理系统。
- 用户只面对管家；管家把消息转给目标项目的活跃会话，完成后把结果带回来。
- 目标是让用户不必在 IM 里执行 `/list`、`/switch`、`/workspace` 这类多步操作。

新模型：

- `StewardRelay`：来源管家会话、来源 IM/chat、目标项目与会话、原始消息、状态、结果摘要；存放在 `~/.proma/steward/relays.json`。
- `steward_route(message, workspaceId, sessionId?)`：指定项目内优先复用最近活跃的普通会话，没有则新建；异步 headless 执行；立即返回 `relayId`。
- `steward_list_relays` / `steward_get_relay`：管家回答“刚才那个任务怎么样了”。
- 完成时读取目标会话最终 assistant 文本作为摘要；来源是 IM 时通过 Bridge 出站把结果发回原聊天。
- 清理：目标会话被归档或删除时，惰性清理对应 relay；来源会话明确归档时也清理。

移除：

- 台账面板与 SidePanel Tab、LeftSidebar 入口。
- assignment 状态机、验收工具、checks、verifier、auto_low_risk。
- 旧台账数据文件保留在磁盘（只读），不再写入。

保留并复用：

- 管家工作区、管辖范围、只读项目/会话工具。
- 项目归档/恢复、会话移动/归档。
- headless 执行通道与会话来源标记。

未完成：

- 桌面侧没有 relay 通知 UI；结果通过管家工具查询。
- 微信 contextToken 过期时不补发，只在下次入站消息时重新建立来源。
- 飞书/Slack 暂未接入 Bridge 出站回传，仅微信与钉钉接入了来源记录。
