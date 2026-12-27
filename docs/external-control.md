# Proma 外部控制体系文档

Proma 内置了一套面向外部 Agent、自动化脚本、命令行工具与移动端（微信）的**本地外部控制体系**。通过这套体系，外部系统可以直接向 Proma 的指定会话（或全局跨会话编排）发起对话、流式订阅执行过程、提交异步长任务并接收 Webhook/微信回调，同时桌面端打开同一会话时可以实时同步看到外部调用的完整过程。

---

## 1. 架构与核心特性

### 1.1 系统拓扑

```
┌───────────────────┐  ┌──────────────────┐  ┌───────────────────┐  ┌──────────────┐
│ OpenAI SDK / cURL │  │   proma api CLI  │  │  proma mcp (Stdio)│  │ 微信远程控制 │
│ (Python/TS/HTTP)  │  │  (Shell / 脚本)  │  │(Claude/Cursor/Codex)│ │  (移动端)   │
└─────────┬─────────┘  └────────┬─────────┘  └─────────┬─────────┘  └──────┬───────┘
          │ HTTP / SSE          │ HTTP / SSE           │ JSON-RPC 2.0      │ 长轮询 / 推送
          └─────────────────────┴──────────────────────┘                   │
                                │ (127.0.0.1:18765)                        │
                                ▼                                          ▼
          ┌────────────────────────────────────────────────────────────────────────┐
          │                    Proma Electron Main Process                         │
          │  ┌──────────────────────┐        ┌──────────────────────────────────┐  │
          │  │  ExternalApiServer   │◄──────►│        WeChatBridge              │  │
          │  │  (node:http / SSE)   │        │  (绑定关系 / contextToken 缓存)  │  │
          │  └──────────┬───────────┘        └────────────────┬─────────────────┘  │
          │             │ Scoped Token 校验 + 串行队列        │                    │
          │             ▼                                     ▼                    │
          │  ┌──────────────────────────────────────────────────────────────────┐  │
          │  │        runAgentHeadless (source: 'api') + agentEventBus          │  │
          │  └───────────────────────────────┬──────────────────────────────────┘  │
          └──────────────────────────────────┼─────────────────────────────────────┘
                                             │ IPC 广播
                                             ▼
                             ┌───────────────────────────────┐
                             │   Proma 桌面端 Renderer UI    │
                             │  (打开同一会话时实时同步展示) │
                             └───────────────────────────────┘
```

### 1.2 核心设计要点

- **桌面端实时同步**：外部 API 直接复用主进程 `runAgentHeadless`（标记 `source: 'api'`）与 `agentEventBus`，因此桌面端打开对应会话时，能像本地发送一样实时看到输入消息、思考过程、工具调用与最终回复。
- **懒启动与零常驻开销**：主进程启动时调用 `initExternalApiServer()`，仅在 `enabled === true` 且本地存在至少一个未吊销的 API Token 时才绑定端口；创建新 Token 时通过 `ensureExternalApiServerRunning()` 自动拉起服务；应用退出（`before-quit`）时自动停服并清理服务发现文件。
- **自动端口探活与服务发现**：
  - 默认监听 `127.0.0.1:18765`；**仅允许回环地址**（`127.0.0.1` / `localhost` / `::1`），即使配置或 IPC 传入 `0.0.0.0` 等地址也会回落默认回环。若端口被占用（`EADDRINUSE`），自动顺延探测最多 **20** 个端口（`18765..18784`）。
  - 服务端校验请求 `Host` 必须为回环地址，且不下发 `Access-Control-Allow-Origin: *`（CLI/Node/SDK 客户端无需 CORS）。
  - 服务启动后在本地写入发现文件 `~/.proma/api-server.json`（开发模式为 `~/.proma-dev/api-server.json`），内容格式：
    ```json
    {
      "pid": 12345,
      "host": "127.0.0.1",
      "port": 18765,
      "baseUrl": "http://127.0.0.1:18765",
      "startedAt": 1766000000000
    }
    ```
  - `proma api` 与 `proma mcp` 会自动读取该发现文件，无需硬编码端口号。
- **单次请求与运行限制**：
  - 请求体大小上限：**4 MiB**（`MAX_BODY_BYTES`）。
  - 单轮运行默认超时：**10 分钟**（`DEFAULT_RUN_TIMEOUT_MS`，可通过请求体 `timeoutMs` 或 CLI `--timeout` 覆盖，服务端上限 **30 分钟**）；排队中的请求从入队时开始计时，排队超时直接返回 `timeout`。
  - 内存异步运行记录上限：最近 **200** 条（`MAX_TRACKED_RUNS`）。

---

## 2. 快速开始

### 2.1 在桌面端创建 API Key

1. 打开任意 Agent 会话，点击会话顶部标题栏右侧菜单 -> **API 访问**（打开 `SessionApiDialog`）。
2. 确认顶部**本地外部 API 服务**开关已开启（服务会自动绑定本地端口并展示实际 `baseUrl`）。
3. 选择 Key 作用域：
   - **当前会话 Key（推荐）**：前缀 `pm_sess_...`，严格锁定当前会话，适合将单个专业会话安全暴露给外部 Agent。
   - **全局编排 Key（跨会话）**：前缀 `pm_glob_...`，可列举/创建/删除/调用所有会话，并控制微信桥接生命周期。
4. 按需设置名称、工具权限策略与并发策略，点击创建。**明文 Key 仅展示一次**，请立即复制保存。
5. 弹窗内置可直接复制的接入代码片段，涵盖 `OpenAI Python`、`REST cURL`、`OpenAI SSE`、`proma CLI` 与 `MCP 配置`。

### 2.2 最小调用示例

**cURL 同步对话**：
```bash
curl -X POST http://127.0.0.1:18765/v1/sessions/<sessionId>/runs \
  -H "Authorization: Bearer pm_sess_xxx" \
  -H "Content-Type: application/json" \
  -d '{"message": "总结当前工作区最近的改动"}'
```

**OpenAI Python SDK 接入**：
```python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:18765/v1",
    api_key="pm_sess_xxx",
)

resp = client.chat.completions.create(
    model="proma-session:<sessionId>",
    messages=[{"role": "user", "content": "帮我检查最近的构建日志"}],
)
print(resp.choices[0].message.content)
```

---

## 3. 安全与权限模型

### 3.1 Token 作用域与存储安全

| 作用域 | Token 前缀 | `sessionId` 字段 | 允许操作 |
| :--- | :--- | :--- | :--- |
| `session`（单会话） | `pm_sess_<base64url>` | 绑定单个会话 ID | 仅可读写、调用、中止绑定的会话；仅可查看/推送该会话已绑定的微信聊天 |
| `global`（全局编排） | `pm_glob_<base64url>` | `*` | 列出/创建/删除/调用所有会话；启停微信桥接、绑定微信会话、向任意聊天推送消息 |

- **只存哈希**：Token 记录通过 `safe-file.ts` 的 `writeJsonFileAtomic` 原子写入并保留 `.bak` 备份（尽量收紧为 0600 权限），保存在 `~/.proma/external-api.json`。磁盘仅保存 SHA-256 十六进制哈希（`tokenHash`）与脱敏前缀（`tokenPrefix`，包含少量随机字符），不落盘明文。
- **损坏保护**：配置文件无法解析时读取降级为禁用空配置、写入与鉴权失败关闭，绝不用空 Token 列表覆盖原文件。
- **常量时间校验**：请求鉴权时使用 `crypto.timingSafeEqual` 比对哈希，防范时序攻击；使用统计（`requestCount`/`lastUsedAt`）在内存累计并节流合并写盘。
- **鉴权请求头**：支持 `Authorization: Bearer <token>` 或 `x-api-key: <token>`。
- **删会话级联清理**：在桌面端或通过全局 API 删除会话时走同一完整删除流程（元墓碑 + 等待运行收束、权限/AskUser/ExitPlan/队列/浏览器/终端/预览/文件监听清理），**并级联删除该会话的委派子会话（`parentSessionId`/`rootSessionId` + `sourceDelegationId` 树）**，最后由 `deleteAgentSession(id)` 调用 `removeTokensForDeletedSession(id)` 吊销关联单会话 Token（清理失败仅告警，属尽力而为）。
- **启动孤儿 Token 清扫**：应用启动时按当前会话索引清扫已删除会话遗留的单会话 Token；会话索引或 Token 存储损坏时保守中止，不误删有效 Key。
- **创建 Key 不隐式启服**：若用户已把本地 API 服务开关关闭，创建 Token 不会自动把 `enabled` 改回 true 或启动监听；需在弹窗中手动开启服务。
- **创建确认**：生成全局编排 Key 或选择 `bypassPermissions` 时弹窗会要求二次确认，说明跨会话访问或自动执行工具的风险。

### 3.2 权限策略与并发策略

每个 Token 在创建时均可独立配置：

- **工具权限策略（`permissionPolicy`）**：
  - `inherit`（默认）：继承该会话当前在桌面端配置的权限模式。
  - `plan`：只读规划模式，禁止执行会产生副作用的写入/命令工具。
  - `bypassPermissions`（高风险，需显式选择）：外部调用时自动放行工具执行，仅建议在无人值守自动化且可信调用方场景使用。
- **并发策略（`concurrencyPolicy`）**：
  - `queue`（默认）：按会话维护 FIFO 串行队列，同一会话收到并发请求时排队顺序执行。
  - `reject`：目标会话正在运行时直接返回 `409 Conflict`（`error.code = "session_busy"`）。
  - 请求体 `concurrency` 只能把策略收紧（`queue` → `reject`），不能把 Token 的 `reject` 策略放宽为 `queue`。
  - 全局最多 100 个在途/排队运行、单会话最多 20 个，超限返回 `429 queue_full`。

---

## 4. HTTP / SSE / OpenAI / 微信 REST API 参考

所有受保护端点均要求携带 `Authorization: Bearer <token>` 或 `x-api-key: <token>`。

### 4.1 端点总览

| 方法与路径 | 鉴权与作用域 | 说明 |
| :--- | :--- | :--- |
| `GET /health` | 无需鉴权 | 健康检查，返回 `{ ok: true, service: "proma-external-api" }` |
| `GET /v1/models` | `session` / `global` | OpenAI 兼容模型列表（模型 ID 为 `proma-session:<sessionId>`）；附带 `proma_session` 元数据（`title`、`workspaceKind`、`isSteward`，智能会话附 `dispatchedExecutionMode`、`managedProjectCount`） |
| `POST /v1/chat/completions` | `session` / `global` | OpenAI 兼容对话补全（支持 `stream: true/false`） |
| `GET /v1/sessions` | `session` / `global` | 列出可访问会话，支持 `?limit=N&workspaceId=...`；返回 `workspaceKind`，已启用智能会话附带脱敏 `steward` 能力画像 |
| `POST /v1/sessions` | 仅 `global` | 创建新会话（返回 `201`） |
| `GET /v1/sessions/:sessionId` | 对应会话或 `global` | 获取会话元信息、`busy` 状态、`workspaceKind`；智能会话附带 `steward` 能力画像 |
| `DELETE /v1/sessions/:sessionId` | 仅 `global` | 中止并删除指定会话 |
| `GET /v1/sessions/:sessionId/messages` | 对应会话或 `global` | 获取会话最近消息摘要（`?limit=50`，服务端钳制到 1–200）；包含派出会话以 `role: "worker"` 回复的群聊消息 |
| `POST /v1/sessions/:sessionId/runs` | 对应会话或 `global` | 发起一轮运行，支持 `sync` / `sse` / `async` 三种模式；智能会话结束仍有运行中派发时响应附带 `pendingRelays`，SSE 额外透传 `steward.worker_message` / `steward.relay_settled` |
| `GET /v1/runs/:runId` | 对应会话或 `global` | 查询异步运行状态、回复文本、Webhook 投递结果与智能会话 `pendingRelays` |
| `POST /v1/sessions/:sessionId/stop` | 对应会话或 `global` | 中止该会话当前正在执行的任务 |
| `GET /v1/sessions/:sessionId/steward/relays` | 智能会话或 `global` | 查看智能会话派发任务列表，支持 `?status=&workspaceId=&limit=` |
| `POST /v1/sessions/:sessionId/steward/relays/:relayId/cancel` | 智能会话或 `global` | 中止运行中派发任务（`permissionPolicy = plan` 返回 `403 permission_denied`） |
| `PATCH /v1/sessions/:sessionId/steward/execution-mode` | 智能会话或 `global` | 修改派出会话执行模式与委派策略（`plan` 权限同样拒绝写操作） |
| `GET /v1/channels/wechat/status` | `session` / `global` | 查询微信桥接状态、`hasQrCode` 与会话绑定列表 |
| `POST /v1/channels/wechat/start` | 仅 `global` | 启动微信长轮询桥接 |
| `POST /v1/channels/wechat/stop` | 仅 `global` | 停止微信长轮询桥接 |
| `POST /v1/channels/wechat/bind` | 仅 `global` | 将指定微信 `chatId` 绑定到指定 Proma `sessionId` |
| `POST /v1/channels/wechat/send` | 对应会话或 `global` | 主动向微信发送文本消息 |

### 4.2 OpenAI 兼容接口（`/v1/chat/completions`）

- **单会话 Key**：若请求中传了 `model: "proma-session:<otherId>"` 且与绑定会话不符，返回 `403`；若传普通模型名或省略前缀，则路由到绑定的会话。
- **全局 Key**：必须在 `model` 中显式指定 `proma-session:<sessionId>`，否则返回 `400`（`missing_session_id`）。
- **流式响应**：设置 `"stream": true` 后以标准 OpenAI SSE 块返回，结束时输出 `data: [DONE]`。

### 4.3 原生运行接口（`POST /v1/sessions/:sessionId/runs`）

请求体主要字段：

```json
{
  "message": "执行回归测试并汇总失败项",
  "mode": "sync",
  "stream": false,
  "timeoutMs": 600000,
  "webhookUrl": "https://example.com/proma-hook",
  "webhookSecret": "your-hmac-secret",
  "notifyWeChat": false,
  "notifyWeChatChatId": "optional-chat-id"
}
```

#### 模式 1：同步模式（`mode: "sync"`，默认）
等待本轮执行完成，返回 `200 OK`：
```json
{
  "runId": "uuid",
  "sessionId": "sess_xxx",
  "status": "completed",
  "text": "完整回复文本",
  "durationMs": 4210
}
```

#### 模式 2：SSE 流式模式（`mode: "sse"` 或 `stream: true`）
响应头为 `Content-Type: text/event-stream`，按顺序推送以下事件：
- `run.started`：运行开始（包含 `runId`、`sessionId`）
- `text.delta`：助手回复文本增量
- `thinking.delta`：思考过程增量
- `tool.start`：工具开始调用（当前仅包含 `runId`、工具调用 `id`、工具名 `name`，不含参数）
- `tool.end`：工具调用结束（当前仅包含 `runId`、工具调用 `id`、工具名 `name`，不含输出/错误；完整结果可通过非流式响应或会话消息读取）
- `run.completed` / `run.error`：本轮运行完成或失败
- 智能会话 SSE 额外透传：`steward.worker_message`（匹配当前来源会话的派出会话群聊消息）与 `steward.relay_settled`（属于当前智能会话的派发终态）

#### 模式 3：异步模式（`mode: "async"`）
立即返回 `202 Accepted`：
```json
{
  "runId": "uuid",
  "sessionId": "sess_xxx",
  "status": "queued",
  "createdAt": 1766000000000
}
```
随后可通过 `GET /v1/runs/:runId` 轮询状态（`queued` -> `running` -> `completed | failed | timeout`），并查看 `text`、`error`、`durationMs`、`webhookDelivered`、`wechatNotified`、`wechatError` 等字段。

> 运行状态映射：`onComplete` 的 `stoppedByUser`、非 `success` 的 `resultSubtype`、非空 `resultErrors` 均映射为 `failed`，不再伪装为 `completed`。OpenAI 兼容流式接口失败时会发送 `{"error": {...}}` 数据块而非正常 `stop` + `[DONE]`。

### 4.4 Webhook 回调与 HMAC-SHA256 验签

在 `async` 模式下提供 `webhookUrl` 后，任务终态时 Proma 会向该 URL 发送 `POST` JSON 回调（失败时自动重试 1 次）。Webhook 目标安全限制：
- 仅允许 `https://` 公网地址，拒绝 `http://`、`localhost`/`*.localhost`/`*.local`；
- 拒绝 IP 字面量与 DNS 解析结果落在回环、私网（10/8、172.16/12、192.168/16）、CGNAT、链路本地（169.254/16、fe80::/10）、组播/保留段的地址；
- DNS 解析后固定连接地址（防 rebinding），重定向最多 3 次且逐跳重新校验（仅 https 公网目标），请求超时 10s 且不读取响应体；
- HMAC 仅对 body 签名，不包含时间戳/nonce；接收方如需要防重放，应校验回调事件 `runId` 唯一性并限制接收时效。

若同时提供 `webhookSecret`，请求头会附带：
```
X-Proma-Signature: sha256=<hex_hmac_sha256_of_raw_body>
```

Node.js 验签示例：
```ts
import { createHmac, timingSafeEqual } from 'node:crypto'

export function verifyPromaWebhook(rawBody: string, signatureHeader: string, secret: string): boolean {
  const expected = 'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex')
  const a = Buffer.from(signatureHeader)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}
```

### 4.5 微信渠道接口（`/v1/channels/wechat/*`）

- `GET /v1/channels/wechat/status`：返回桥接连接状态、`hasQrCode` 与 `bindings`。单会话 Key 仅能看到绑定到自身 `sessionId` 的记录；全局 Key 可见全部绑定。
- `POST /v1/channels/wechat/start` / `POST /v1/channels/wechat/stop`：启停微信长轮询（仅全局 Key）。`start` 在已连接时幂等返回，不会重启连接。
- `POST /v1/channels/wechat/bind`：请求体 `{ "chatId": "...", "sessionId": "..." }`，将微信聊天与 Proma 会话建立或切换绑定（仅全局 Key）。绑定保持 **chatId ↔ sessionId 一对一**：同一会话重新绑定新聊天时会清理旧聊天绑定。
- `POST /v1/channels/wechat/send`：请求体 `{ "text": "...", "chatId?": "...", "sessionId?": "...", "contextToken?": "..." }`。
  - `contextToken` 仅全局 Key 可显式覆盖；单会话 Key 传入的 `contextToken` 会被忽略，只使用 `WeChatBridge` 为该聊天缓存的最近令牌（内存 Map，上限 200 条、TTL 24 小时；`stop`/`logout`/重新扫码登录会清空，重启后需先收到该聊天的微信消息才会重新缓存）。
  - 显式指定 `sessionId` 时必须存在有效绑定，否则返回 `wechat_send_failed`（400），不会回退到其它聊天或账号本人；同时指定 `chatId` 与 `sessionId` 时校验二者绑定一致（不一致返回 409）。
  - 单会话 Key 只能推送到自身已绑定的微信聊天，越权返回 `403`、未绑定返回 `404`、微信未连接返回 `503 wechat_not_connected`。

### 4.6 智能会话能力自描述与控制

已启用的智能会话（steward 工作区）既是普通会话也是跨项目调度中枢，外部 API 会显式暴露其能力：

- **会话能力画像**：`GET /v1/sessions`、`GET /v1/sessions/:sessionId` 返回 `workspaceKind: "project" | "steward"`；已启用智能会话附带脱敏 `steward` 对象：
  - `role: "cross_project_router"`、`enabled`、`scope: "all" | "selected"`
  - `selfExecutionMode: "standard"`、`dispatchedExecutionMode`、`dispatchedDelegationPolicy?`
  - `managedProjects: [{ id, name, runningSessionCount }]`、`runningRelaysCount`
  - `capabilities: string[]`（`cross_project_dispatch`、`async_bidirectional_steer`、`group_chat_worker_reply`、`dispatched_execution_mode_control`、`project_session_management`）
  - `usageGuide`：中文使用指引；不包含 IM 凭证、Token、origin 或原始消息。
- **模型自描述**：`GET /v1/models` 的每个模型条目附带 `proma_session`：`{ title, workspaceKind, isSteward, dispatchedExecutionMode?, managedProjectCount? }`。
- **群聊消息投影**：`GET /v1/sessions/:sessionId/messages` 会把 `subtype = steward_worker_message` 的系统消息投影为 `role: "worker"` 条目：`{ uuid?, role: "worker", text, createdAt?, worker: { relayId, assignmentId, workspaceId, workspaceName, sessionId, sessionTitle, messageKind, executionMode? } }`。
- **后台派发提示**：`POST /v1/sessions/:sessionId/runs` 完成本轮与 `GET /v1/runs/:runId` 在仍有 `running` 派发时附带 `pendingRelays` 数组（`relayId`、`assignmentId`、`workspaceId`、`sessionId`、`sessionTitle`、`status`、`executionMode?`、`modelId?`、`createdAt`、`updatedAt`、`elapsedMs?`、`health?`、`note?`），避免把“已派发”误判为“已完成”。
- **派发任务管理**：
  - `GET /v1/sessions/:sessionId/steward/relays?status=running&workspaceId=...&limit=50`：返回 `{ sessionId, relays }`（脱敏 `StewardRelayDto[]`）。
  - `POST /v1/sessions/:sessionId/steward/relays/:relayId/cancel`：请求体可选 `{ "reason": "方向跑偏" }`，返回 `{ ok: true, relay, alreadySettled }`；重复取消幂等（`alreadySettled: true`）。
  - `PATCH /v1/sessions/:sessionId/steward/execution-mode`：支持完整策略 `{ "delegationPolicy": { ... } | null }`，或简写 `{ "executionMode": "standard | delegation | collaboration | deep_research", "mode?": "default | inherit | specified", "channelId?", "modelId?", "maxConcurrent?", "thinkingLevel?", ... }`；经 `normalizeDelegationPolicy` 校验后写入该智能会话元数据，返回 `{ ok: true, sessionId, dispatchedExecutionMode, dispatchedDelegationPolicy }`。
- **作用域与权限**：三个子路由严格校验路径 `sessionId` 与 Token 归属（跨会话 `403 token_scope_mismatch`、会话不存在 `404`、非启用智能会话 `400 not_steward_session`）；`POST cancel` 与 `PATCH execution-mode` 在 `permissionPolicy = "plan"` 时返回 `403 permission_denied`。SSE 模式透传 `steward.worker_message` 与 `steward.relay_settled` 事件（仅匹配当前智能会话）。

---

## 5. CLI 工具（`proma api`）

`apps/cli` 提供 `proma api` 子命令，适合在终端、CI 脚本、定时任务或 Shell Agent 中直接操控 Proma。

### 5.1 环境变量

| 环境变量 | 说明 |
| :--- | :--- |
| `PROMA_API_TOKEN` | API Key（可省去每次传 `--token`） |
| `PROMA_API_URL` | 覆盖自动发现的服务地址（等价于 `--base-url`） |
| `PROMA_SESSION_ID` | 默认目标会话 ID（`proma api` 与 `proma mcp` 在未显式传 `--session` 时都会读取；单会话 Key 仍可省略并由 `/v1/models` 推断，全局 Key 不允许自动推断） |
| `PROMA_DEV=1` | 读取开发模式配置目录 `~/.proma-dev/api-server.json` |

### 5.2 子命令速查

| 命令 | 说明 |
| :--- | :--- |
| `proma api status` | 检查本地 External API 服务健康状态与发现文件 |
| `proma api sessions [--limit 20] [--workspace ID]` | 列出当前 Key 可访问的会话 |
| `proma api create [--title 标题] [--workspace ID]` | 新建会话（需全局 Key） |
| `proma api delete <sessionId>` | 删除会话（需全局 Key） |
| `proma api session [sessionId]` | 查看会话元信息与忙碌状态 |
| `proma api messages [sessionId] [--limit 20]` | 拉取会话最近消息记录 |
| `proma api ask [sessionId] <message...> [--stream\|--async]` | 向会话发送消息（支持 `--timeout`、`--webhook`、`--webhook-secret`、`--notify-wechat`、`--wechat-chat-id`） |
| `proma api run-status <runId>` | 查询异步运行状态与输出结果 |
| `proma api stop [sessionId]` | 中止指定会话当前正在运行的任务 |
| `proma api relays [sessionId] [--status S] [--workspace ID] [--limit N]` | 查看智能会话派发任务列表（支持状态/项目筛选） |
| `proma api relay-cancel [sessionId] <relayId> [--reason R]` | 中止智能会话运行中的派发任务 |
| `proma api execution-mode [sessionId] --mode <standard\|delegation\|collaboration\|deep_research>` | 切换智能会话派出执行模式（可选 `--channel-id` / `--model-id`） |
| `proma api wechat status` | 查看微信桥接状态与绑定列表 |
| `proma api wechat start \| stop` | 启动或停止微信桥接（需全局 Key） |
| `proma api wechat bind <chatId> <sessionId>` | 绑定微信聊天到指定会话（需全局 Key） |
| `proma api wechat send <message...> [--chat-id ID] [--session ID]` | 向微信推送文本消息（`--session` 兼容 `--session-id` 别名） |

所有子命令均支持 `--json` 输出机器可读 JSON。

### 5.3 常用示例

```bash
export PROMA_API_TOKEN="pm_sess_xxx"

# 流式提问（自动推断单会话 Key 绑定的 sessionId）
proma api ask "帮我运行单测并分析失败原因" --stream

# 提交异步长任务，完成后自动推送微信并回调 Webhook
proma api ask "全量跑完回归套件并生成报告" \
  --async \
  --notify-wechat \
  --webhook https://example.com/hook \
  --webhook-secret mysecret

# 查询异步结果
proma api run-status <runId> --json

# 智能会话：派发后查看 / 中止后台任务，并切换派出执行模式
proma api relays --status running
proma api relay-cancel relay_xxx --reason "方向跑偏"
proma api execution-mode --mode collaboration
```

---

## 6. MCP Server（`proma mcp`）

`proma mcp` 是一个**零外部依赖**的 Stdio MCP Server（JSON-RPC 2.0 over newline-delimited stdin/stdout；默认协议版本 `2024-11-05`，`initialize` 对客户端传入的 `2024-11-05`/`2025-03-26`/`2025-06-18` 做协商，未知版本回落默认版本），可直接接入 Claude Code、Cursor、Codex、Gemini CLI 等外部 Agent。请求按行并发派发（`send_message` 等长耗时工具不会阻塞 `ping`/`stop_session` 等其它请求）；`tools/list` 对单会话 Key 隐藏全局专属的 `proma_create_session`；未知或畸形 JSON 请求会返回标准 JSON-RPC 错误而不是终止进程。连接为已启用智能会话时，握手会在 `InitializeResult.instructions` 中先告知主控者智能会话能力（跨项目异步调度、群聊 `role: "worker"` 回复、`pendingRelays` 提示与派发管理工具），并动态暴露 3 个 `proma_steward_*` 工具。

### 6.1 启动参数

```bash
proma mcp [--session <sessionId>] [--token <apiKey>] [--base-url <url>]
```
也支持直接通过环境变量 `PROMA_API_TOKEN`、`PROMA_SESSION_ID`、`PROMA_API_URL` 注入。使用单会话 Key 且未传 `--session`/`PROMA_SESSION_ID` 时，会通过 `/v1/models` 推断绑定的会话 ID；**全局编排 Key 不会自动推断目标会话，必须显式传 `--session` 或 `PROMA_SESSION_ID`**。`proma api` 的会话推断与读取也遵循同一规则，且 CLI HTTP 请求带超时、禁止自动重定向并限制响应体大小。

### 6.2 暴露工具列表（8 个基础工具 + 3 个智能会话专属工具）

| 工具名 | 作用 | 权限要求 |
| :--- | :--- | :--- |
| `proma_list_sessions` | 列出当前 Key 可访问的会话（支持 `limit`、`workspaceId`） | `session` / `global` |
| `proma_create_session` | 在 Proma 中新建 Agent 会话（支持 `title`、`workspaceId`） | 仅 `global` |
| `proma_send_message` | 向 Proma 会话发送消息/任务并返回完整回复（支持 `sessionId`、`message`、`timeoutSec`）；智能会话下用于跨项目派发与实时纠偏，若存在运行中派发会在文本末尾附带 `pendingRelays` 提示 | `session` / `global` |
| `proma_get_session` | 获取会话元信息与忙碌状态 | `session` / `global` |
| `proma_get_messages` | 读取会话最近消息记录（支持 `limit`）；智能会话下包含派出会话以 `role: "worker"` 提交的群聊回复 | `session` / `global` |
| `proma_stop_session` | 中止会话当前正在执行的任务 | `session` / `global` |
| `proma_wechat_status` | 查看微信桥接连接状态与绑定关系 | `session` / `global` |
| `proma_wechat_send` | 主动向微信发送消息（支持 `text`、`chatId`、`sessionId`） | 对应会话或 `global` |
| `proma_steward_list_relays` | 查看智能会话后台派发任务列表（支持 `sessionId`、`status`、`workspaceId`、`limit`） | 仅智能会话或 `global` |
| `proma_steward_cancel_relay` | 中止一条运行中的派发任务（支持 `sessionId`、`relayId`、`reason`） | 仅智能会话或 `global` |
| `proma_steward_set_execution_mode` | 修改派出会话执行模式与委派策略（支持 `executionMode`、`mode`、渠道/模型、并发与思考强度等） | 仅智能会话或 `global` |

> 动态暴露规则：仅当绑定会话为已启用智能会话，或使用 `global` 作用域 Key 时，才暴露 3 个 `proma_steward_*` 工具并增强 `proma_send_message` / `proma_get_messages` 描述；普通单会话 Key 自动隐藏这些工具且 `initialize` 不返回 Steward `instructions`。握手时的能力查询会缓存，网络异常时优雅降级为 `undefined` 不阻断连接。

### 6.3 客户端配置示例（Claude Code / Cursor / Codex）

```json
{
  "mcpServers": {
    "proma": {
      "command": "proma",
      "args": ["mcp"],
      "env": {
        "PROMA_API_TOKEN": "pm_sess_your_token_here"
      }
    }
  }
}
```

---

## 7. 微信远程控制联动

微信远程控制（`WeChatBridge`）已与外部控制体系打通，支持双向协同：

1. **微信 -> Proma**：用户在手机微信发消息，经由 `WeChatBridge` 路由到绑定的 Proma 会话执行，同时桌面端实时同步展示，且桥接会缓存该聊天的 `lastContextTokens`。
2. **外部 Agent / CLI / MCP -> 微信**：
   - 外部 Agent 可直接调用 `POST /v1/channels/wechat/send`、`proma api wechat send` 或 MCP 工具 `proma_wechat_send` 主动向微信推送汇报或提醒。
   - 提交耗时较长的异步任务（`mode: "async"` 或 `proma api ask --async`）时，开启 `notifyWeChat: true`（或 `--notify-wechat`），任务完成或失败后会自动把结果推送到该会话绑定的微信聊天（也可通过 `notifyWeChatChatId` / `--wechat-chat-id` 指定目标聊天，但单会话 Key 只能指定自身绑定聊天，指定其它 chatId 返回 `403 token_scope_mismatch`）。`notifyWeChat` 仅支持 `async` 模式，sync/SSE 请求携带该字段返回 `400`；推送文本超过 2000 字符会截断，送达结果记录在 `GET /v1/runs/:runId` 的 `wechatNotified`/`wechatError` 字段中。

---

## 8. 源码模块索引

| 层级 | 文件路径 | 职责 |
| :--- | :--- | :--- |
| 共享类型 | `packages/shared/src/types/external-api.ts` | Token 作用域、权限/并发策略、服务状态、IPC 通道常量 |
| 主进程服务 | `apps/electron/src/main/lib/external-api-server.ts` | 本地 HTTP/SSE 控制面、OpenAI 兼容层、异步运行队列、Webhook 签名、微信路由 |
| Token 存储 | `apps/electron/src/main/lib/external-api-token-store.ts` | Token 生成、SHA-256 哈希持久化、`timingSafeEqual` 校验、删会话级联清理 |
| 微信桥接 | `apps/electron/src/main/lib/wechat-bridge.ts` | 微信长轮询、`lastContextTokens` 缓存、绑定管理与主动消息推送 |
| 会话级联 | `apps/electron/src/main/lib/agent-session-delete.ts` | 桌面端与外部 API 共用的完整删除流程（墓碑/排空/权限/队列/浏览器/终端/监听器等），最终由 `deleteAgentSession` 清理关联单会话 Token |
| 微信目标解析 | `apps/electron/src/main/lib/wechat-external-target.ts` | 外部推送微信目标的一对一绑定与严格解析纯函数 |
| 桌面端 UI | `apps/electron/src/renderer/components/agent/SessionApiDialog.tsx` | 服务开关、会话 Key / 全局 Key 管理、智能会话能力卡与跨项目调度接入片段 |
| 入口菜单 | `apps/electron/src/renderer/components/agent/AgentHeader.tsx` | 会话顶部下拉菜单中的「API 访问」入口 |
| CLI 客户端 | `apps/cli/src/api-client.ts` | 自动读取 `api-server.json`、封装 HTTP/SSE/WeChat 与智能会话 relays/cancel/execution-mode 请求 |
| CLI 命令 | `apps/cli/src/commands/api.ts` | `proma api` 全量子命令实现 |
| MCP 服务 | `apps/cli/src/commands/mcp.ts` | `proma mcp` 零依赖 Stdio JSON-RPC 2.0 MCP Server；动态返回智能会话 `instructions` 与 3 个派发管理工具 |
| 单元测试 | `apps/electron/src/main/lib/external-api-server.test.ts` | 鉴权、作用域隔离、OpenAI/SSE、异步 Webhook、微信路由与通知作用域测试 |
| 单元测试 | `apps/electron/src/main/lib/external-api-token-store.test.ts` | Token 哈希存储、损坏保护、作用域与默认策略测试 |
| 单元测试 | `apps/electron/src/main/lib/wechat-external-target.test.ts` | 外部微信发送目标严格解析测试 |
| 单元测试 | `apps/cli/src/api-client.test.ts`、`apps/cli/src/commands/mcp.test.ts` | CLI 客户端、服务发现、智能会话接口与 MCP 工具/能力感知协议测试 |
