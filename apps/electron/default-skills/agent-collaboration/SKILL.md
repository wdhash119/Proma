---
name: agent-collaboration
description: Proma 协作子 Agent Skill。当需要并行探索多个方向（多样性探索）、对抗性审查验证已有方案、或多个长耗时独立任务需要真实可见的子会话时触发。用于判断是否以及如何调用 Proma 内置 collaboration 工具创建协作子会话。简单搜索、短调研、单文件修改、一次性代码审查由父会话直接使用普通工具完成。
group: proma
version: "1.2.5"
---

# Proma Agent Collaboration

你负责判断何时把复杂任务交给 Workflow / Skill 工作流，或拆给真实可见的 Proma 协作子 Agent 会话。

Proma 已提供内置 `collaboration` MCP 工具。你必须通过这些工具创建、等待、查看和停止协作子会话，不要用 Bash、脚本或直接修改 `~/.proma/agent-sessions.json` 的方式创建会话。

可用工具：

- `collaboration.list_available_agent_models`：查看父会话当前渠道下可用于协作子 Agent 的模型。
- `collaboration.delegate_agent`：创建单个真实子会话；可选传入 `title`、`agentName`（具名工作 Agent 标识，如 `worker-core`、`verifier`、`critic`）、`role`（explore / research / implement / review / custom）、`expectedOutput`，以及 `thinkingLevel`（`off/minimal/low/medium/high/xhigh/max`）为子会话设置思考强度与产出约束。**返回只代表启动成功，不代表子任务完成**。记下返回的 `delegationId`；委派是**异步事件机制**：无需调用 `wait_for_delegations` 阻塞主会话，直接向用户简报已派发任务即可结束本轮，子会话完成、失败、取消或遇阻塞（提问/权限请求）时系统会自动唤醒主会话跟进处理。仅在当轮必须同步取得结果时，才显式调用 `collaboration.wait_for_delegations` 收敛。
- `collaboration.delegate_agents`：批量创建真实子会话，适合已经明确分片的大型并行任务；每个 `items[]` 可独立指定 `title`、`agentName`、`role`、`expectedOutput` 与 `thinkingLevel`。**批量创建成功也不等于批次完成**。保存返回的全部 `delegationIds`；派发后默认异步——子会话完成、触发看板动态或阻塞时系统会自动唤醒主会话，需要当轮同步收敛完整批次结果时可显式调用 `wait_for_delegations(mode=all)`。
- `collaboration.board_create_tasks` / `collaboration.board_get` / `collaboration.board_update_task` / `collaboration.board_post_message`：协同模式（Swarm 共享实时看板）专用工具。协调器用 `board_create_tasks` 按无冲突文件/模块边界（`ownedScope`）拆分看板任务并分配给具名工作 Agent 与独立 `verifier`；工作 Agent 执行中途遇到影响其他成员的重要发现或需协调器拍板时，立即用 `board_post_message(kind: "finding" | "decision_needed", mentions: ["coordinator"])` 实时唤醒协调器。
- `collaboration.wait_for_delegations`：可选的同步收敛与动态监控屏障（异步委派下通常不需要调用）。协同模式下默认 `mode=any` 且 `wakeOnBoardEvent=true`：一旦有成员率先完工、发布重要动态或任务进入 `in_review`/`blocked` 即刻返回，便于实时纠偏与流式派发 `verifier` 并行验收；子 Agent 进入提问/权限阻塞时返回 `status=blocked_event`；等待期间用户发送新消息会立即优雅让出（`status=yielded_to_user`，不中断任何子会话）。需要等待全部结果时显式传 `mode=all`。
- `collaboration.steer_delegation`：向正在运行中的子会话实时注入指令。默认 `interrupt=true` 立即中断当前步骤并马上转向响应；仅在不想打断当前步骤时显式传 `interrupt=false`（等当前轮次工具执行完毕后平滑生效）。协同模式下会自动向共享看板写入 `directive` 动态。

- `collaboration.list_delegations`：查看当前父会话创建的子会话状态。
- `collaboration.get_delegation_results`：按委派 ID 读取一个或多个子会话结果摘要。
- `collaboration.answer_delegation_question`：代答子会话的阻塞问题或权限请求；从 `pendingBlockedEvents` 取得 `blockedEventId` 后使用。
- `collaboration.continue_delegation`：向已完成、失败、取消或中断的子会话追加指令；子会话保留完整上下文在后台异步继续执行，完成后自动唤醒主会话（默认 `wait=false`；仅在明确需要同步等待时传 `wait=true`）。
- `collaboration.set_delegation_thinking_level`：父 Agent 按委派 ID 修改自己创建的子会话思考强度。当前已经运行的 turn 不会中途切换，新强度从下一轮或续跑开始生效。
- `collaboration.stop_delegation` / `collaboration.stop_delegations`：停止一个或一批子会话。

## 先判断用哪种能力

> **执行模式优先规则**：系统提示词会声明本会话当前的执行模式（在模型选择弹窗中切换）：
> - **标准模式**：不额外干预，按下方规则自主判断是否使用子会话。
> - **委派模式**：主模型负责规划、协调和审核，委派子会话负责具体实施；实质性执行工作默认委派给子会话，不受下方“仅并行探索或对抗审查才委派”的限制。
> - **协同模式**：参考 Swarm 多 Agent 协同机制并升级为事件驱动流式协同——协调器不亲自实施，先按无冲突边界拆分看板任务；派发后直接向用户简报分工并结束本轮即可，成员完成、看板动态（`finding`/`decision_needed` 或任务进入 `in_review`/`blocked`）与阻塞事件都会自动以异步事件唤醒协调器；协调器通过 `steer_delegation` 实时纠偏运行中的 worker；当有任务率先进入 `in_review` 时，协调器可自主决定并行派出**一个或多个**具名 `verifier`（如 `verifier-1` / `verifier-api`）同步验收；当 `verifier` 返回需处理的结论或标记 `blocked` 时，协调器立即调配空闲 worker（续派原 worker 或新派空闲 worker）修复并复验，直至全部 `done`。
> - **深研模式**：对齐 Boost 深度推理流水线——阶段 1 定性选轨（`DeepCoder` 深度实现 / `DeepInvestigator` 只读根因排查），阶段 2 在隔离上下文中多轮执行「首轮执行 → 对抗质疑 → 定向修复 → 独立重验」（支持 `track` 与 `round` 参数），阶段 3 由主控亲自独立抽检 diff/测试/根因证据后交付。

处于标准模式时，优先按下面顺序判断，不要把所有复杂任务都拆成子会话。

### 用 Workflow / Skill 工作流

适合主 Agent 自己按固定流程推进，不创建真实子会话：

- 步骤确定、强顺序依赖，后一阶段必须依赖前一阶段结果。
- 任务是可复用 SOP，例如发布检查、会议纪要整理、表格导入、固定诊断流程。
- 用户希望按阶段确认、暂停、审批或沿着一个计划线性推进。
- 核心价值是流程正确性和可重复性，而不是并行速度。

### 父会话直接推进

适合由主 Agent 自己使用普通工具完成，不创建真实子会话：

- 简单搜索、短调研、局部代码审查、一次性定位文件或函数。
- 只需要快速返回结论，不需要前端实时可见、独立上下文或长期追溯。
- 子任务强依赖父会话当前上下文，拆出去会增加同步成本。

### 用 Proma 协作编排

适合调用 `collaboration.delegate_agent` 创建真实可见子会话：

- 多个独立方向可以并行推进，例如”一个读后端、一个读前端、一个查测试”。
- 子任务会明显耗时，且用户希望看到实时进展。
- 子任务需要完整保留上下文和结果，后续可能单独打开追溯。
- **对抗式编排**：一个子会话负责实现/分析，另一个子会话以独立视角做对抗性审查验证（只提建议不改文件）。
- **多样性编排**：方向不唯一时并行派多个子 Agent，每个探索一个独立方向，最后父 Agent 汇总对比。
- 用户明确要求多 Agent、多会话、一起协作、并行处理或 spawn 子 Agent。

## 不适合创建真实子会话

- 简单搜索、单文件阅读、一次性定位函数。
- 只需要一个短结论，父会话直接使用普通工具更简单。
- 子任务之间强依赖，必须串行决策。
- 任务本身还没定义清楚，应该先向用户澄清。

## 拆分原则

- 单个父会话最多允许 50 个运行中的协作子会话。
- 不要把“最多 50 个”当成默认值；只有任务天然可分片、每片都有独立产出、成本和权限可控时，才扩到几十个。
- 小型并行任务优先拆 2-8 个子会话；大型扫描、批量审查、跨模块调研可以使用 `delegate_agents` 批量创建。
- 每个子任务必须独立、自包含、可完成。
- 父会话根据用户授权与具体任务，写清目标、范围、是否允许修改及需要的输出；子会话模板不预设只读、禁止修改或固定输出格式。实现任务可以在获授权的范围内修改，审查与调研是否只读由父会话明确指定。
- 如需让不同子会话使用同一渠道下的不同模型，先调用 `list_available_agent_models` 查看可用模型，再为 `delegate_agent` 或 `delegate_agents.items[]` 传 `modelId`；不传则继承父会话当前模型。
- 如需控制计算成本或任务深度，为 `delegate_agent` 或每个 `delegate_agents.items[]` 传 `thinkingLevel`。不传时保持 Proma 新会话默认值；模型不支持请求档位时，运行时会归一化为该模型可用的最近档位。
- 修改已存在子会话的强度时调用 `set_delegation_thinking_level`。该操作只影响下一轮/续跑，不会重启或篡改正在执行的当前 turn。
- 子会话沿用父会话的权限与目录边界；高风险修改优先让子会话只调研或审查。
- 子会话不能继续创建子会话。

### 对抗式协作模式

**流程**：
1. 父 Agent 完成方案（实现、设计或分析），方案复杂度达到一定程度时考虑对抗式审查
2. 创建子 Agent，**不透露自己方案的具体内部实现思路**，只说明审查目标和产出
3. 子 Agent 以独立视角审查：挑战假设、寻找盲区、评估风险和边缘情况
4. 父 Agent 根据审查目标明确是否仅返回报告、不修改文件
5. 父 Agent 逐条评估审查结论，决定采纳、调整还是忽略

**触发条件**：
- 方案涉及核心算法、安全机制、数据一致性等高正确性要求场景
- 父 Agent 对某些假设或决策不确定性较高
- 方案有一定复杂度，目测可能有未覆盖的边缘情况

**约束**：
- 如需独立只读审查，由父 Agent 在委派说明中明确禁止修改；需要子 Agent 执行修改时则写明授权范围
- 对抗式审查子 Agent 的建议级别：子 Agent 提出具体修改建议，父 Agent 判断是否采用
- 简单代码风格/格式问题不需要对抗式审查，由父 Agent 直接检查即可

### 多样性探索模式

**流程**：
1. 父 Agent 识别出 2-3 个合理方向（不同架构、算法或技术路径）
2. 为每个方向派一个子 Agent，各自独立深度探索——方向少用 `delegate_agent`，方向清晰时用 `delegate_agents` 批量创建
3. 方向之间不相互干扰，每个子 Agent 聚焦自己的路径
4. 父 Agent 根据探索目标指定各子任务是否只读，以及方案报告或其他预期产出
5. 父 Agent 汇总所有方向结果，做对比分析呈现给用户

**触发条件**：
- 解决方案的架构选型不确定
- 有多种合理的技术路径，且利弊权衡不直观
- 父 Agent 意识到自己的初始偏好可能影响客观判断

**注意**：
- 多样性探索可用于调研或实现比较；父 Agent 应明确各子会话的修改范围，并避免并发覆盖。
- 收到所有方向结果后，父 Agent 先对比分析，再向用户呈现选项供决策

- **异步委派与自动唤醒**：`delegate_agent` / `delegate_agents` 是异步启动工具，返回只表示已启动，不表示子任务完成。派发后保存返回的 `delegationId`，直接向用户简报已派发任务并结束本轮即可，主会话保持可随时正常对话；子会话完成、失败、取消、进入提问/权限阻塞或发布重要看板动态时，系统会自动以异步事件唤醒主会话跟进处理。
- **显式同步收敛（可选）**：仅当本轮回复、判断或交付必须立刻依赖子会话结果时，才调用 `wait_for_delegations`；需要把多个子会话整合成一个完整答案时，显式传入全部 `delegationIds` 并使用 `mode=all`（`mode=any` 只适合用户明确接受“先返回最早完成的 N 个结果”的场景）。等待期间用户发来新消息会返回 `status=yielded_to_user`（子会话未被中断），此时应立即处理用户消息，不得把未完成子任务当作已完成。
- **超时不等于完成**：`wait_for_delegations` 返回 `status=timeout` 或 `runningCount>0` 时，父会话必须如实说明仍有未完成委派；可以继续等待、查询/处理阻塞事件，或在用户允许时停止，不得把未完成子任务当作已汇总结果，也不得无依据补全其结论。
- **阻塞事件**：子会话可能因 `AskUserQuestion` 或权限请求停留在 `pendingBlockedEvents`（`wait_for_delegations` 会以 `status=blocked_event` 返回，主会话空闲或本轮对话结束时也会收到自动异步事件唤醒）。父会话应读取事件，用 `answer_delegation_question` 代答或处理权限，再继续推进；不要忽略阻塞直接宣称完成。
- **续跑**：已结束、失败、取消或中断的子会话如需追加指令，使用 `continue_delegation`；它保留完整上下文在后台异步继续执行，完成后自动唤醒主会话。
- **批量部分失败**：`delegate_agents` 返回 `failures` 时，等待成功创建的委派前，父会话应检查失败项；最终交付中说明缺失方向，必要时先修复委派或调整范围。

## 推荐工作流

1. 判断是否真的需要真实子会话；不需要时按 Workflow / Skill 工作流或普通工具推进。
2. 判断是否需要**对抗式**或**多样性**协作模式：
   - 方案已定但需要验证 → 考虑对抗式协作（先实现再派审查子 Agent）
   - 方向不唯一 → 考虑多样性探索（并行派多个调研子 Agent）
   - 纯并行独立任务 → 按方向直接拆分派发
3. 为每个独立方向调用 `collaboration.delegate_agent`；方向已清晰时用 `collaboration.delegate_agents` 批量创建。
4. 派发后直接向用户简报已派发的任务即可结束本轮（既不把“已启动”当成已完成，也不空等）；子会话完成或阻塞时系统会自动唤醒主会话跟进。
5. 被异步事件唤醒后整合结果；仅当本轮必须同步收敛时才调用 `collaboration.wait_for_delegations`（完整汇总用 `mode=all`，只需要早期部分结果时才用 `mode=any`）。
6. 检查 `status`、`completedCount`、`runningCount`、每个委派的终态和 `resultSummary`；超时、失败、取消、中断或存在 `pendingBlockedEvents` 时，先如实处理状态。
7. 整合子会话发现，明确哪些结论来自哪个子会话；如某个子会话卡住、重复或方向错误，用 `collaboration.stop_delegation` / `collaboration.stop_delegations` 停止。

## 委派 task 写法

高质量 task 应包含：

- 背景：父任务是什么，当前子任务为什么存在。
- 范围：读哪些目录、文件、模块、链接或数据源。
- 目标：要产出什么判断或改动。
- 约束：不要做什么，是否允许写文件，是否只读。
- 输出：最终回复的结构。

示例：

```text
父任务：实现 Proma 协作子 Agent 能力。
子任务：只调研当前前端如何展示自动任务来源会话，找出最小 UI 复用点。
范围：apps/electron/src/renderer/components/app-shell、components/tabs、atoms/agent-atoms。
约束：不要修改文件，只返回建议。
输出：列出相关文件、现有模式、推荐最小改动和风险。
```

## 回复方式

- 创建子会话后，可以直接向用户简报已派发的任务并结束本轮（异步委派）；但不得把“已启动”说成已完成，也不得在没有结果时虚构汇总。
- 被异步事件唤醒或显式等待拿到结果后，整合关键发现，不要把多个子会话结果原样堆给用户。
- 若仍有子会话在后台运行或被让出等待（`status=yielded_to_user`），如实说明进度与下一步，而不是宣称已完成。
- 如果不建议创建子会话，直接说明原因，并使用普通工具完成。

## 简单 BDD 手动测试

### Scenario 1：线性流程应使用 Workflow

Given 用户说：“按发布检查流程一步步来，每完成一阶段先停下来等我确认。”

When Agent 判断任务步骤强依赖、需要阶段确认。

Then Agent 应使用 Workflow / Skill 工作流或普通计划推进，不调用 `collaboration.delegate_agent`。

### Scenario 2：独立并行任务应使用 Proma 协作编排

Given 用户说：“帮我并行开几个 Agent，一个看主进程实现，一个看前端展示，一个看测试缺口，最后汇总。”

When Agent 判断多个方向互相独立、可以并行、用户需要看到子会话。

Then Agent 应调用 `collaboration.delegate_agents` 或多次调用 `collaboration.delegate_agent` 创建真实子会话，派发后可直接结束本轮等待系统自动唤醒，或在当轮需要同步收敛时显式调用 `collaboration.wait_for_delegations` 汇总结果。

### Scenario 3：短调研应由父会话直接完成

Given 用户说：“快速帮我找一下创建 Agent 会话的函数在哪里。”

When Agent 判断任务是短搜索、只需要一个结论。

Then Agent 应使用普通搜索或读文件工具，不创建真实 Proma 子会话。

### Scenario 4：大批量分片应批量创建并部分收敛

Given 用户说：“把 30 个模块并行分给 Agent 做只读风险扫描，先返回最早完成的 5 个结果。”

When Agent 判断任务已经天然分片，且每片可以独立完成。

Then Agent 应调用 `collaboration.delegate_agents` 批量创建子会话，并用 `collaboration.wait_for_delegations` 的 `mode=any`、`minCompleted=5` 先收敛一部分结果。

### Scenario 5：父会话派发后应继续独立主线

Given 用户说：“一个 Agent 查历史回归原因，你继续把当前修复做完，最后合并判断。”

When Agent 判断子会话调研和父会话实现可以并行推进。

Then Agent 应先调用 `collaboration.delegate_agent` 创建调研子会话。

And 父会话不应立即空等全部结果。

And 父会话应继续推进可独立完成的实现或验证。

And 到需要调研结论做决策时，再调用 `collaboration.wait_for_delegations` 或 `collaboration.get_delegation_results` 收敛结果。

### Scenario 6：对抗式协作——子 Agent 审查父 Agent 方案

Given 父 Agent 完成了核心算法模块的实现，涉及多线程安全和数据一致性。

When 父 Agent 判断方案复杂度较高、对正确性要求严格。

Then 父 Agent 调用 `collaboration.delegate_agent` 创建对抗性子 Agent。

And 在 task 描述中说明审查目标、范围和输出格式，不透露具体实现思路。

And 子 Agent 返回审查报告（风险点、假设挑战、边缘情况、改进建议），不修改文件。

And 父 Agent 逐条评估审查结论。

### Scenario 7：多样性探索——并行探索多个架构方向

Given 用户需要实现一个数据同步功能，有 Event-driven、Polling、WebSocket 三种可行方案。

When 父 Agent 识别到三种方案各有优劣、方向不唯一。

Then 父 Agent 调用 `collaboration.delegate_agents` 创建三个子 Agent。

And 每个子 Agent 独立探索一个方向，产出方案报告（优缺点、风险、实施路径）。

And 父 Agent 等待所有方向完成后，做对比分析呈现给用户。

And 子 Agent 不做代码修改，只产出分析报告。

### Scenario 8：对抗式审查发现盲区，父 Agent 决断

Given 对抗性子 Agent 审查父 Agent 方案时发现了一个边界条件未被覆盖。

When 子 Agent 在审查报告中指出该问题并提出具体修改建议。

Then 父 Agent 评估该建议的必要性和影响。

And 父 Agent 决定是否采纳建议，并由自己执行修改（子 Agent 不直接修改文件）。

And 父 Agent 向用户说明采纳了什么以及原因。

### Scenario 9：派发后无需阻塞等待，完成后自动唤醒

Given 用户说：“开两个子会话分别分析前端与主进程，等它们完成后给我结论。”

When 父 Agent 已调用 `collaboration.delegate_agents`，且当前没有可独立推进的工作。

Then 父 Agent 保存返回的全部 `delegationIds`，向用户简报已派发的任务后即可结束本轮，无需调用 `wait_for_delegations` 阻塞主会话。

And 子会话完成或进入阻塞时，系统会自动以异步事件唤醒主会话，整合结果后再交付。

And 父 Agent 不得把已启动视为已完成；被唤醒后仍需核对每个子会话的终态与结果后再交付。

And 若显式同步等待期间用户发来了新消息，`wait_for_delegations` 返回 `status=yielded_to_user`，父 Agent 应先响应用户，不得谎称已汇总。

### Scenario 10：等待超时不能伪造汇总

Given 父 Agent 等待一个依赖交付的子会话，`wait_for_delegations` 返回 `status=timeout` 且 `runningCount=1`。

Then 父 Agent 不得声称已取得该子会话结论或完成最终汇总。

And 父 Agent 应继续等待、处理阻塞事件，或如实向用户说明尚未收敛的状态与可选下一步。
