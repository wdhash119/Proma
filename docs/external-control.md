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
  - 默认监听 `127.0.0.1:18765`；若端口被占用（`EADDRINUSE`），自动顺延探测最多 **20** 个端口（`18765..18784`）。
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
  - 单轮运行默认超时：**10 分钟**（`DEFAULT_RUN_TIMEOUT_MS`，可通过请求体 `timeoutMs` 或 CLI `--timeout` 覆盖）。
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

- **只存哈希**：Token 记录以原子写入方式保存在 `~/.proma/external-api.json`，磁盘仅保存 SHA-256 十六进制哈希（`tokenHash`）与脱敏前缀（`tokenPrefix`），不落盘明文。
- **常量时间校验**：请求鉴权时使用 `crypto.timingSafeEqual` 比对哈希，防范时序攻击。
- **鉴权请求头**：支持 `Authorization: Bearer <token>` 或 `x-api-key: <token>`。
- **删会话级联清理**：在桌面端或通过全局 API 删除会话时，`deleteAgentSession(id)` 会自动调用 `removeTokensForDeletedSession(id)` 吊销该会话关联的所有单会话 Token。

### 3.2 权限策略与并发策略

每个 Token 在创建时均可独立配置：

- **工具权限策略（`permissionPolicy`）**：
  - `bypassPermissions`（默认）：外部调用时自动放行工具执行，适合无人值守自动化。
  - `plan`：只读规划模式，禁止执行会产生副作用的写入/命令工具。
  - `inherit`：继承该会话当前在桌面端配置的权限模式。
- **并发策略（`concurrencyPolicy`）**：
  - `queue`（默认）：按会话维护 FIFO 串行队列，同一会话收到并发请求时排队顺序执行。
  - `reject`：目标会话正在运行时直接返回 `409 Conflict`（`error.code = "session_busy"`）。

---

## 4. HTTP / SSE / OpenAI / 微信 REST API 参考

所有受保护端点均要求携带 `Authorization: Bearer <token>` 或 `x-api-key: <token>`。

### 4.1 端点总览

| 方法与路径 | 鉴权与作用域 | 说明 |
| :--- | :--- | :--- |
| `GET /health` | 无需鉴权 | 健康检查，返回 `{ ok: true, service: "proma-external-api" }` |
| `GET /v1/models` | `session` / `global` | OpenAI 兼容模型列表（模型 ID 为 `proma-session:<sessionId>`） |
| `POST /v1/chat/completions` | `session` / `global` | OpenAI 兼容对话补全（支持 `stream: true/false`） |
| `GET /v1/sessions` | `session` / `global` | 列出可访问会话，支持 `?limit=N&workspaceId=...` |
| `POST /v1/sessions` | 仅 `global` | 创建新会话（返回 `201`） |
| `GET /v1/sessions/:sessionId` | 对应会话或 `global` | 获取会话元信息与 `busy` 状态 |
| `DELETE /v1/sessions/:sessionId` | 仅 `global` | 中止并删除指定会话 |
| `GET /v1/sessions/:sessionId/messages` | 对应会话或 `global` | 获取会话最近用户/助手消息摘要（`?limit=50`，最大 200） |
| `POST /v1/sessions/:sessionId/runs` | 对应会话或 `global` | 发起一轮运行，支持 `sync` / `sse` / `async` 三种模式 |
| `GET /v1/runs/:runId` | 对应会话或 `global` | 查询异步运行状态、回复文本与 Webhook 投递结果 |
| `POST /v1/sessions/:sessionId/stop` | 对应会话或 `global` | 中止该会话当前正在执行的任务 |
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
- `tool.start`：工具开始调用（含工具名与参数）
- `tool.end`：工具调用结束（含输出或错误）
- `run.completed` / `run.error`：本轮运行完成或失败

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
随后可通过 `GET /v1/runs/:runId` 轮询状态（`queued` -> `running` -> `completed | failed | timeout`），并查看 `text`、`error`、`durationMs`、`webhookDelivered` 等字段。

### 4.4 Webhook 回调与 HMAC-SHA256 验签

在 `async` 模式下提供 `webhookUrl`（仅允许 `http://` 或 `https://`）后，任务终态时 Proma 会向该 URL 发送 `POST` JSON 回调（失败时自动重试 1 次）。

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
- `POST /v1/channels/wechat/start` / `POST /v1/channels/wechat/stop`：启停微信长轮询（仅全局 Key）。
- `POST /v1/channels/wechat/bind`：请求体 `{ "chatId": "...", "sessionId": "..." }`，将微信聊天与 Proma 会话建立或切换绑定（仅全局 Key）。
- `POST /v1/channels/wechat/send`：请求体 `{ "text": "...", "chatId?": "...", "sessionId?": "...", "contextToken?": "..." }`。
  - 若省略 `contextToken`，服务端自动复用 `WeChatBridge` 缓存的该聊天最近 `lastContextTokens`。
  - 单会话 Key 只能推送到自身已绑定的微信聊天，越权或未绑定时返回 `403` / `404`。

---

## 5. CLI 工具（`proma api`）

`apps/cli` 提供 `proma api` 子命令，适合在终端、CI 脚本、定时任务或 Shell Agent 中直接操控 Proma。

### 5.1 环境变量

| 环境变量 | 说明 |
| :--- | :--- |
| `PROMA_API_TOKEN` | API Key（可省去每次传 `--token`） |
| `PROMA_API_URL` | 覆盖自动发现的服务地址（等价于 `--base-url`） |
| `PROMA_SESSION_ID` | 默认目标会话 ID（单会话 Key 可省略，会自动通过 `/v1/models` 推断） |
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
| `proma api wechat status` | 查看微信桥接状态与绑定列表 |
| `proma api wechat start \| stop` | 启动或停止微信桥接（需全局 Key） |
| `proma api wechat bind <chatId> <sessionId>` | 绑定微信聊天到指定会话（需全局 Key） |
| `proma api wechat send <message...> [--chat-id ID] [--session-id ID]` | 向微信推送文本消息 |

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
```

---

## 6. MCP Server（`proma mcp`）

`proma mcp` 是一个**零外部依赖**的 Stdio MCP Server（JSON-RPC 2.0 over newline-delimited stdin/stdout，`protocolVersion: "2024-11-05"`），可直接接入 Claude Code、Cursor、Codex、Gemini CLI 等外部 Agent。

### 6.1 启动参数

```bash
proma mcp [--session <sessionId>] [--token <apiKey>] [--base-url <url>]
```
也支持直接通过环境变量 `PROMA_API_TOKEN`、`PROMA_SESSION_ID`、`PROMA_API_URL` 注入。使用单会话 Key 且未传 `--session` 时，启动后会自动通过 `/v1/models` 推断绑定的会话 ID。

### 6.2 暴露工具列表（共 8 个）

| 工具名 | 作用 | 权限要求 |
| :--- | :--- | :--- |
| `proma_list_sessions` | 列出当前 Key 可访问的会话（支持 `limit`、`workspaceId`） | `session` / `global` |
| `proma_create_session` | 在 Proma 中新建 Agent 会话（支持 `title`、`workspaceId`） | 仅 `global` |
| `proma_send_message` | 向 Proma 会话发送消息/任务并返回完整回复（支持 `sessionId`、`message`、`timeoutSec`） | `session` / `global` |
| `proma_get_session` | 获取会话元信息与忙碌状态 | `session` / `global` |
| `proma_get_messages` | 读取会话最近消息记录（支持 `limit`） | `session` / `global` |
| `proma_stop_session` | 中止会话当前正在执行的任务 | `session` / `global` |
| `proma_wechat_status` | 查看微信桥接连接状态与绑定关系 | `session` / `global` |
| `proma_wechat_send` | 主动向微信发送消息（支持 `text`、`chatId`、`sessionId`） | 对应会话或 `global` |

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
   - 提交耗时较长的异步任务（`mode: "async"` 或 `proma api ask --async`）时，开启 `notifyWeChat: true`（或 `--notify-wechat`），任务完成或失败后会自动把结果推送到该会话绑定的微信聊天（也可通过 `notifyWeChatChatId` / `--wechat-chat-id` 指定目标聊天）。

---

## 8. 源码模块索引

| 层级 | 文件路径 | 职责 |
| :--- | :--- | :--- |
| 共享类型 | `packages/shared/src/types/external-api.ts` | Token 作用域、权限/并发策略、服务状态、IPC 通道常量 |
| 主进程服务 | `apps/electron/src/main/lib/external-api-server.ts` | 本地 HTTP/SSE 控制面、OpenAI 兼容层、异步运行队列、Webhook 签名、微信路由 |
| Token 存储 | `apps/electron/src/main/lib/external-api-token-store.ts` | Token 生成、SHA-256 哈希持久化、`timingSafeEqual` 校验、删会话级联清理 |
| 微信桥接 | `apps/electron/src/main/lib/wechat-bridge.ts` | 微信长轮询、`lastContextTokens` 缓存、绑定管理与主动消息推送 |
| 会话级联 | `apps/electron/src/main/lib/agent-session-manager.ts` | 删除会话时自动清理关联的单会话 API Token |
| 桌面端 UI | `apps/electron/src/renderer/components/agent/SessionApiDialog.tsx` | 服务开关、会话 Key / 全局 Key 管理、多语言接入片段一键复制 |
| 入口菜单 | `apps/electron/src/renderer/components/agent/AgentHeader.tsx` | 会话顶部下拉菜单中的「API 访问」入口 |
| CLI 客户端 | `apps/cli/src/api-client.ts` | 自动读取 `api-server.json`、封装 HTTP/SSE/WeChat 请求 |
| CLI 命令 | `apps/cli/src/commands/api.ts` | `proma api` 全量子命令实现 |
| MCP 服务 | `apps/cli/src/commands/mcp.ts` | `proma mcp` 零依赖 Stdio JSON-RPC 2.0 MCP Server |
| 单元测试 | `apps/electron/src/main/lib/__tests__/external-api-server.test.ts` | 鉴权、作用域隔离、OpenAI/SSE、异步 Webhook、微信路由测试 |
| 单元测试 | `apps/cli/src/__tests__/api-mcp.test.ts` | CLI 客户端、服务发现与 MCP 8 工具协议测试 |
