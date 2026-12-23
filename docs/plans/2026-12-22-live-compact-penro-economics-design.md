# Proma Live Compact v2：Penro 动态缓存经济学融合优化设计

- **日期**：2026-12-22
- **状态**：设计定稿（待分阶段实施）
- **对标上游**：`Tranquillitatis-Lab/dsh-live-compact` v1.2.1（`fe2bd66`，含 1.2.0 Penro Loop 1.1.0 融合与 1.1.23 引擎修复）；`carrotciallo/pi-live-compact` v0.21.0（`dfbfe70`）
- **Proma 基线**：`main @ 84fb9753`，`@proma/live-compact` 0.20.1，`@proma/electron` 0.19.273+
- **前置调研**：
  - `.context/upstream-live-compact-2026-12-22/2026-12-22-Penro融合架构评估.md`
  - `.context/upstream-live-compact-2026-12-22/2026-12-22-1.1.23与1.2.1引擎增量对照.md`

---

## 1. 背景与设计目标

DSH Live Compact v1.2.x 将 Penro Loop 的缓存成本模型与在线估计器引入上下文压缩体系，提出了“入站归档 + 本地小切 + 阶段折叠”的三层结构。经源码核查：

1. DSH 1.2.x 中 Penro 的 `PolicyController` 仅驱动**入站动态归档门槛**与**模型阶段折叠**，并未替代本地小切的静态触发线。
2. Proma 已有比上游更克制的 **L1 `observation_masking`**（不改写 `user`/`assistant`/推理骨架，仅替换陈旧 `toolResult` 大载荷与过期图片）、可调的 **四线包络（`ratio / absolute / origin`）**、以及 **#48 fail-closed `LiveCompactRecallStore`**。
3. Proma 当前存在三个真实缺口：
   - **缺 L0 入站防洪**：大工具结果必须先全量付费发送一次，等到后续 `turn_end` 才能掩码或切割。
   - **缺费率感知与回读闭环**：`observation_masking` 的热缓存门控使用硬编码 `0.15` 后缀比例和 `0.04W` 门槛，无法适配 50× 缓存价差模型（如 DeepSeek Flash）与 2× 价差模型（如 GPT-4o），也无法感知 200K/272K **定价悬崖（Pricing Cliff）**。
   - **`spine_recall` 缺少分页与过滤**：只能整条返回或落文件，模型为查几行日志不得不把整段大输出重新拉回上下文。

本设计的目标是：**吸收 Penro 缓存经济学闭环思想，在不引入额外模型调用、不破坏对话骨架、不接管 Pi 官方 compaction（PORTING #7）的前提下，构建 Proma 的 L0 入站防洪 → L1 费率感知掩码/小切 → L2 官方兜底体系。**

---

## 2. 架构取舍矩阵

| DSH 1.2.1 Penro 机制 | Proma 现状与宿主边界 | 本次决策 | 理由 |
| --- | --- | --- | --- |
| **缓存等价计价 + 在线估计器**（`rIn/rCached/rOut`、Beta-Binomial $q$、复用距离 $\tau$、步长分位刹车边际） | `observation_masking` 使用固定 `0.15` 后缀比例，无回读反馈闭环 | **核心吸收** | 沉淀为共享经济核，同时驱动 L0 与 L1 |
| **L0 入站动态归档**（`ingressOffload`） | 无；Pi 1.10 已原生提供可改写 `content` 的 `tool_result` 钩子 | **重点新增** | 消除大输出首次全量发送成本，全策略受益（`origin` 除外） |
| **定价悬崖与动态刹车边际** | 四线比例（`0.5W/0.35W/0.75W/0.9W`）对阶梯计费悬崖无感知 | **核心吸收** | 在 1M 窗口但含 200K/272K 阶梯计费的模型上提前完成无损掩码 |
| **按行分页 + 关键词过滤回读** | `spine_recall` 仅整条返回或导出文件 | **重点升级** | 降低回读时的二次上下文膨胀 |
| **L2 模型阶段折叠**（`stageFold` / `live_compact_context(fold)`） | Pi 1.10 `context_edit` 无法新建 `user/message` checkpoint；且与官方 compaction 职责重叠 | **明确不做** | 违反 PORTING #7，引入额外模型回合与模仿风险 |
| **`PolicyController` 接管四线阈值** | Proma 已有用户可调的 `ratio / absolute / origin` 四线体系 | **明确不做** | 四线保留为物理安全包络，经济核在包络内做精算决策 |

---

## 3. 目标架构与数据流

```mermaid
flowchart TD
    T["工具执行完毕 (Pi tool_result)"] --> L0["L0 入站动态归档\nD * carryFactor > q * kRt"]
    L0 -->|超过经济门槛| S0["Fail-closed 写入 Sidecar\n(ingress:<toolCallId>)"]
    S0 --> P0["替换为结构化/诊断预览\n+ 分页回读提示"]
    L0 -->|未超门槛或写失败| RAW["原样进入上下文"]

    P0 --> LLM["LLM 推理 (turn_end)"]
    RAW --> LLM

    LLM --> ECON["共享经济核在线观测\n更新 stepDeltas / cacheRead / 租金"]
    ECON --> GATE{"门控判定\n物理刹车 / 定价悬崖 / 租金回本?"}
    GATE -->|否: 热缓存保前缀| HOLD["cache_warm_hold"]
    GATE -->|是| L1["L1 批量压缩\n默认 observation_masking / 可选 spine_cards"]
    L1 --> S1["原子归档 Sidecar"]
    L1 -->|"hostTotal >= bigGateTokens"| L2["L2 交接 Pi 官方 Compaction"]

    LLM -.->|"spine_recall(ref, offset, limit, query)"| R["分页/过滤回读"]
    R -.->|"更新 q (Beta-Binomial) & τ"| ECON
```

---

## 4. 核心模块详细设计

### 4.1 共享经济核：`LiveCompactEconomics`

**建议文件**：`apps/electron/src/main/lib/adapters/live-compact-economics.ts`（纯 TypeScript，零宿主 I/O，独立按 MIT 协议重写）。

#### 4.1.1 统一计价单位与费率解析

以单 token 缓存读取单价 $r_C = \max(10^{-9}, r_{\text{cacheRead}})$ 为基准，将所有成本折算为**缓存等价 token**：

- **写入倍率**：$k_{\text{in}} = \frac{r_{\text{in}} \cdot c_w}{r_C}$
- **后缀重写倍率**：$k_{\text{rewrite}} = \text{isCacheCold} ? 0 : \max(0, k_{\text{in}} - 1)$
- **输出倍率**：$k_{\text{out}} = \frac{r_{\text{out}}}{r_C}$

费率来源优先级：
1. Pi 运行时模型对象：`ctx.model.cost.{input, cacheRead, cacheWrite, output}`（`cacheWrite` 缺省按 `input` 处理，即 $c_w = 1$）；
2. 内置精简参考价目表（仅覆盖主流家族与阶梯悬崖，如 `gemini-2.5-pro`: `pricingCliffTokens = 200_000`、`gpt-5.4`: `pricingCliffTokens = 272_000`）；
3. 保守兜底：`[input: 10, cacheRead: 1, output: 50]`。

#### 4.1.2 在线估计器与常数表

| 参数 | 初值 | 边界 / 衰减 | 含义与更新时机 |
| --- | --- | --- | --- |
| `offloadAlpha / offloadBeta` | `1 / 9` | 有效样本上限 `20`，`q` 钳制 `[uncertaintyFloor, 0.85]` | Beta-Binomial 估算归档后被回读的概率 $q$ |
| `tau` | `10` | 钳制 `[4, 40]`，单次最大步进 `8`，`alpha = 0.25` | 工具内容复用步距；`spine_recall` 命中时按实测距离更新，未命中回读时 `*= 1.35` |
| `stepDeltas` | `[480, 915, 1584, 2024]` | 滑动窗口 `20`，单步正向增量截尾上限 `12,000` | 计算 `gP90` / `gMax` 与物理刹车边际 |
| `rentMask` | `0` | 仅热缓存迟滞区间累积，执行掩码后清零 | L1 掩码的 Ski-Rental 累计租金 |

物理刹车边际计算：
$$\text{brakingMargin} = \text{clamp}\big(\max(2 \cdot g_{P90}, g_{\max}) + 400,\; \min(12000, 0.35W),\; \min(24000, 0.35W)\big)$$

#### 4.1.3 跨进程持久化（消除冷启动退化）

由于 Proma utility 进程在每次请求时可能重建工厂，必须在 `packages/shared/src/types/agent.ts` 的 `LiveCompactSessionState` 中新增可选的 `economics` 字段，随现有 `emitStateChange()` 持久化至 `AgentSessionMeta.liveCompactState`：

```ts
export interface LiveCompactEconomicsState {
  offloadAlpha: number
  offloadBeta: number
  tau: number
  stepDeltas: number[]
  rentMask: number
  lastCliffHeadroom?: number
}
```

载入时逐项校验有限性与边界，脏值安全回落先验。

---

### 4.2 L0 入站动态归档：`live-compact-ingress.ts`

**建议文件**：`apps/electron/src/main/lib/adapters/live-compact-ingress.ts`（在 `pi-live-compact-extension.ts` 注册 `pi.on('tool_result', ...)` 钩子）。

#### 4.2.1 适用范围与安全守卫

- 开关条件：`settings.liveCompact.ingressOffload === true`（首期默认 `false`）且 `process.env.SPINE_INGRESS_OFFLOAD !== '0'` 且 `lineMode !== 'origin'`。
- **排除名单**：`spine_recall`、`edit`、`write`、规划/元工具（`mcp__planning__*`）、参数涉及 sidecar 目录/路径的调用、已中止调用。
- **多模态保留**：非文本块（如 `image`）原样保留，仅对文本块做预览替换。
- **工具分类门槛**：
  - 主动读文件类工具（`read` / `view` / `read_file`）：门槛硬顶 `readHardCap = 12_000` tokens，避免干扰代码精读；
  - 错误结果（`isError === true` 或命中失败特征正则）：保护地板 `ERROR_INGRESS_FLOOR_TOKENS = 8_000` tokens；
  - 其它工具（命令输出、搜索、MCP 大载荷）：按经济不等式动态计算。

#### 4.2.2 经济准入不等式

单次重读往返的缓存等价成本：
$$k_{\text{rt}} = \text{latestTokens} + k_{\text{out}} \cdot 350 + k_{\text{rewrite}} \cdot 400 + k_{\text{in}} \cdot \min(\text{total}, \text{readHardCap})$$

持有因子：$\text{carryFactor} = k_{\text{in}} + \max(0, \text{round}(\tau))$。

设净节省 $D = \text{total} - \text{previewTokens}$。仅当 $\text{total} \ge 2 \cdot \text{previewTokens}$ 且满足以下条件时执行归档（原始字符数 `> 200_000` 的超大输出跳过粗筛直接进入预览构造）：
$$D \cdot \text{carryFactor} > q \cdot k_{\text{rt}}$$

#### 4.2.3 预览模板与原子落盘

- **非错误 JSON / NDJSON**：提取顶层 keys / 记录总数 + 首尾样例（单样例上限 500–700 字符）；
- **普通文本 / 日志**：首 30 行 + 首个诊断匹配行（前后上下文）+ 末 35 行；
- 预览末尾附 `[Live Compact · 入站预览]` 与精确回读提示：`spine_recall(ref="ingress:<toolCallId>", offset=1, limit=160)` 或 `query="..."`。
- **回落保护**：若 `estimateTokens(preview) >= total`，直接放弃；写入 `LiveCompactRecallStore` 沿用 #48 v2 sha256 校验与 `64 MiB / 8 MiB` 容量上限，任何失败均 **fail-open 原样返回**。
- **`spine_cards` 指针继承**：当 L1 本地小切随后切掉一条已经入站归档的预览时，在生成的卡片中保留 `ingress:<toolCallId>` 引用，防止二重失链。

---

### 4.3 L1 `observation_masking` 费率感知升级

在 `live-compact-observation-masking.ts` 与 `pi-live-compact-extension.ts` 实施三项改造：

1. **费率感知 Cache ROI 门控（替换固定 `0.15` 系数）**
   - 当 `economicsGate !== false` 且 `lineMode !== 'origin'` 时，批量掩码成本改为：
     $$C_{\text{batch}} = k_{\text{rewrite}} \cdot \text{invalidatedSuffixTokens} + q \cdot \text{maskedCount}_{\text{eff}} \cdot k_{\text{rt\_slice}}$$
   - 冷缓存时 $k_{\text{rewrite}} = 0$，自然放宽门槛并趁冷一次清理；
   - 热缓存且处于 `[minPressureTokens, effectiveUrgent)` 区间时，每轮累积 `rentMask += candidateSavedTokens`：当 `rentMask >= lambda * C_batch` 且 `candidateSavedTokens * maxPaybackCalls >= C_batch` 时放行批量掩码并清零 `rentMask`。

2. **动态紧急线（四线 × 物理刹车 × 定价悬崖）**
   $$\text{effectiveUrgent} = \min\big(\text{thresholds.urgentTokens},\; W_{\text{usable}} - \text{brakingMargin},\; \text{pricingCliff} ? (\text{pricingCliff} - \text{brakingMargin}) : \infty\big)$$
   `pricingCliff` 仅当 `pricingCliff < W_usable` 时生效。

3. **基于 $\tau$ 的弹性尾部保护**
   - `keepRounds`（默认 `3`）保持为不可突破的最小物理保护下限；
   - 对超出 `keepRounds` 但仍位于当前活跃用户回合内的工具结果，按 $q_i = e^{-\text{stepsAgo}/\tau}$ 计算净收益 $\tau \cdot \text{saved}_i - q_i \cdot k_{\text{rt}, i}$，仅在净值为正或触发 `effectiveUrgent` 时掩码。

---

### 4.4 `spine_recall` 分页/过滤增强与闭环反馈

向后兼容地扩展 `spine_recall` 工具参数：

- `ref: string`（既有 `entryId`、新增 `ingress:<toolCallId>`，亦支持裸 `toolCallId` 自动匹配 `ingress:`）；
- `offset?: number`（1-based 起始行号，默认 `1`）；
- `limit?: number`（最大返回行数，默认 `160`，同时受单页 `~3_900` tokens 软预算限制；遇超长行截断并返回 `nextOffset` / `nextColumn` 续读提示）；
- `query?: string`（字面量行过滤，仅返回命中行及前后少量上下文）。

**闭环反馈**：
- 入站归档写入时记录 `pendingIngress.set(target, currentStep)`；
- 在 `tau` 窗口内被 `spine_recall` 命中 → `economics.observeOffload(true)` 且 `economics.observeReuse(distance, true)`；
- 超过窗口仍未被回读 → 结算 `economics.observeOffload(false)`；
- 命中被 `observation_masking` 掩码的条目 → 同样调用 `economics.observeReuse(distance, true)`。

---

## 5. 配置、UI 与可观测性

### 5.1 设置项（极简原则）

在 `AppSettings.liveCompact` 新增两个可选字段（必须同步在 `normalizeLiveCompactSettings` 归一化，防止“读取→保存”丢失）：

| 字段 | 默认值 | 说明 | 环境变量 Kill Switch |
| --- | --- | --- | --- |
| `ingressOffload` | `false` | 启用 L0 入站大结果预归档（灰度阶段默认关） | `SPINE_INGRESS_OFFLOAD=0` |
| `economicsGate` | `true` | 启用费率感知 Cache ROI 与定价悬崖 | `SPINE_ECONOMICS_GATE=0` |

`lineMode === 'origin'` 时两者强制视作 `false`。

### 5.2 前端 UI

仅在 `LiveCompactSettings.tsx` 的「压缩模式」区域增加 1 个「入站大结果预归档」Switch（附 hover tooltip 说明），不新增复杂滑块面板或二级设置页。

### 5.3 结构化事件日志

在 `live-compact-events.ts` 扩展可选事件字段（严禁写入工具正文或路径敏感信息）：
- `ingress_offload`：`{ target, originalTokens, previewTokens, savedTokens, qOffload, thresholdTokens }`
- `cut` / `skip` 补充：`{ effectiveUrgent?, cliffActive?, cacheRewriteCost?, rentMask?, qOffload?, tau? }`
- `maintenance` 终态补充：`{ midTurn?: boolean, step?: number }`（顺带补齐上游 1.1.23 #100 的区分能力）

---

## 6. 许可证合规边界

- **选定路线：纯 MIT 独立重写**。仅借鉴 Penro Loop 论文与 DSH 1.2.1 的数学公式和架构思想，基于 Proma 的 Pi 数据结构与 `LiveCompactSessionState` 独立实现，不复制 `penro-*.js` 源码。`@proma/live-compact` 维持纯 `MIT` 许可证。
- 若后续任一阶段需要直接移植上游 `penro-*.js` 代码，必须先在 `packages/live-compact` 补齐 `NOTICE`、`LICENSE-PENRO`（Apache-2.0 全文）、文件头修改声明，并将 `package.json` 的 `license` 改为 `MIT AND Apache-2.0`。

---

## 7. 分阶段实施与验收计划

### Phase 1：回读增强 + 经济核底座 + 1.1.23 引擎同步
- **触点文件**：
  - `packages/shared/src/types/agent.ts`（`LiveCompactEconomicsState`）
  - `packages/live-compact/src/select.ts`、`tests/select.test.ts`（可选同步 carrot 0.21.0 的 `system` 地板与 `todo_write` 保护）
  - `apps/electron/src/main/lib/adapters/live-compact-economics.ts`（新增）及单测
  - `apps/electron/src/main/lib/adapters/live-compact-recall-store.ts`（分页/过滤读取）及单测
  - `apps/electron/src/main/lib/adapters/pi-live-compact-extension.ts`（`spine_recall` 参数扩展与经济核挂载）
- **验收**：单测覆盖分页、长行续读、`query` 过滤、费率倍率计算、Beta-Binomial 更新、跨进程序列化/脏值回落；现有 Live Compact 测试集全绿。

### Phase 2：L0 入站动态归档（灰度）
- **触点文件**：
  - `apps/electron/src/main/lib/adapters/live-compact-ingress.ts`（新增）及单测
  - `apps/electron/src/main/lib/adapters/pi-live-compact-extension.ts`（`pi.on('tool_result')` 接线 + `spine_cards` 指针继承）
  - `apps/electron/src/types/settings.ts`、`apps/electron/src/main/lib/settings-service.ts`、`apps/electron/src/main/lib/live-compact-settings.ts`
  - `apps/electron/src/renderer/components/settings/LiveCompactSettings.tsx`
- **验收**：大 JSON/NDJSON/日志在首次进入上下文前被预览替换并可通过 `spine_recall` 分页完整取回；模拟 sidecar 满容/写失败 100% fail-open 原样放行；`origin` 模式零影响。

### Phase 3：L1 费率感知门控与定价悬崖刹车
- **触点文件**：
  - `apps/electron/src/main/lib/adapters/live-compact-observation-masking.ts` 及单测
  - `apps/electron/src/main/lib/adapters/pi-live-compact-extension.ts`（`effectiveUrgent`、Ski-Rental 租金与 `spine_recall` 闭环反馈）
  - `apps/electron/src/main/lib/live-compact-events.ts`
- **验收**：高价差模型（50×）与低价差模型（2×）在相同负载下呈现符合预期的缓存保护差异；200K/272K 悬崖模型能在越线前提前触发掩码；回读命中后 $q$ 与 $\tau$ 正确上调。
