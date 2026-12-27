# @proma/live-compact

> **v0.23.0 统一三层架构收敛**：本包已收敛为严格 TypeScript 单核，废除旧“四条线 + `origin` 兼容档”配置与 `SPINE_*` fork env 注入，统一由 `fusion`（L1 入站 + L2 自适应裁剪 + L3 阶段折叠）、`pure_penro`（L1 + L3）、`local_only`（L1 + L2）三种模式驱动，并新增 `structure-view.ts`（`@@json-layout` / `@@continued`）无损可读排版视图。

Proma 第一方维护的 Live Compact 算法层。本包是 **vendored 算法**（`text-utils` / `local-cut` / `read-targets` / `cooldown` / `penro` / `penro-fold` / `structure-view`），不是 npm 发布包：`private: true`，只被 `apps/electron` 消费，运行时由 esbuild 打包进 `agent-runtime.cjs`。

自 2026-11-29 起，Proma **不再在运行时检查或同步上游**：没有 `active.json` 覆盖层、没有 jiti 现场编译、没有在线下载与激活。算法只有这里一份，随 App 发版。

## 来源

| 项 | 值 |
| --- | --- |
| Pi 端口基线 | [carrotciallo/pi-live-compact](https://github.com/carrotciallo/pi-live-compact) `0.21.0`（commit `dfbfe70`） |
| DSH 原版 | [MerkyorLynn/dsh-live-compact](https://github.com/MerkyorLynn/dsh-live-compact) `1.1.20`–`1.1.23` |
| Pi 原生独立实现（上游对照） | [MerkyorLynn/pi-live-compact](https://github.com/MerkyorLynn/pi-live-compact) `0.1.8` |
| 许可 | MIT，见 `LICENSE`，原作者 MerkyorLynn |
| 基线同步日期 | 2026-12-25（上一基线 0.20.0 / `9ce266b`，2026-12-20） |

本包**不是** MerkyorLynn Pi 原生实现线的直接代码：算法语义来自 DSH 原版，经 carrotciallo 的 Pi 端口 vendored 进来。MerkyorLynn 的 Pi 原生仓库是同一作者的另一条独立实现线（按单个 toolResult 切、shadow 备份、分页召回），只用于上游对照与致谢，不参与本包运行；`safeSliceStart/End` 与 Latin-1 估算快路借鉴了它的 0.1.7 思路（`PORTING.md` #66）。

逐项差异与 Proma 补丁台账在 `PORTING.md`；设置页「算法来源」也展示维护方式与上述出处。

## 受管文件与已登记差异

| 受管文件 | 上游路径 | 相对上游的差异 | 台账 |
| --- | --- | --- | --- |
| `src/cooldown.ts` | `extensions/cooldown.ts` | 逐字节一致（0.20.0 的 `ProjectedCompactionEntry` 类型化与冷却窗口原样保留） | — |
| `src/recall.ts` | `extensions/recall.ts` | 导入本地化 + 两处 500 字预览改用 `safeSliceStart`，避免在 emoji／扩展汉字代理对处截断；0.20.0 的 `mode: 0o600`、`tmpdir()` 兜底与写文件失败降级原样保留 | `PORTING.md` #66 |
| `src/plan.ts` | `extensions/plan.ts` | 按 0.20.0 同步：中文决策误拒三次收窄（#61）、轮中卡片证据折叠与 cwd 相对路径标签（#64）、`safeSliceStart/End` 与 Latin-1 估算快路（#66）。Proma 差异：导出 `CARD_HEADER_LINE_2` 供 `buildCard` 复用、`POINTER_CARD_FOOTER_LINE` 供 `pointerOnlyText`／`isCardEntry` 共用；保留 `callFilePath` 与 `CardSpan.filePath`；`safeSliceStart/End` 另替换卡片可见文本截断 | `PORTING.md` #43、#49、#53、#55、#61、#64、#66（`estimateTokens` 的 CJK 字符类在 0.17.0 已与上游一致：那是相对 DSH 1.1.13 的历史差异，只剩测试台账 #49） |
| `src/select.ts` | `extensions/select.ts` | 按 0.21.0 同步：`CallInfo.seq` 配对（#62）、`SelectOptions.midTurn/cwd`、`MID_TURN_*` 常量与 `midTurnSkipReason`（`urgentTokens` 入参，缺省 48000）、轮中保留/尾校验/单窗与 `toCardSpan` 的 midTurn 路径门（#64）；1.1.23 的轮中待办保护（`visibleTodoUpdates`／`protectedTodoIndex`、`calls`/`todos`/`todoSplit`、缩段与 `todo-rewrite-margin`）与「最后一个 system 条目」地板及 `EvalOptions.minStart`（#68）。Proma 差异：`isCardEntry` 认「toolResult + 完整普通卡头」与「toolResult + 指针卡页脚」为卡片；`CallInfo` 保留必填 `filePath`；`SelectOptions` 另有 `monotonicFloor`、`estimate`、`prefixBase`、`leftUncompactedBase` 四个可选注入 | `PORTING.md` #43、#53、#54、#55、#56、#59、#60、#62、#64、#68 |
| `tests/plan.test.ts`、`tests/recall.test.ts`、`tests/cooldown.test.ts` | 同名 | 只把 `../extensions/*.ts` 导入改写为 `../src/*.ts`；`plan.test.ts` 另加 CJK 字符类、指针卡页脚、决策收窄、代理对截断、Latin-1 快路与轮中证据/路径回归；`recall.test.ts` 另加 safeSlice 预览边界回归 | `PORTING.md` #49、#53、#61、#64、#66 |
| `tests/select.test.ts` | 同名 | 导入本地化与 `CallInfo.filePath` 夹具，另加 #43/#53/#54/#56/#59/#60/#64/#68 的卡片识别、地板、指针卡、单调地板、估算器注入、窗口 prefix／未压缩量基数、轮中选段与 `urgentTokens` 锚点、轮中待办保护与系统地板回归 | `PORTING.md` #43、#53、#54、#55、#56、#59、#60、#64、#68 |

`src/index.ts` 是 Proma 自有文件（只做再导出），不在上游受管集合内。

### 胶层接入的可选 API 与算法入口

- `SelectOptions.estimate?: (text: string) => number`：1.1.19 新增的卡片尺寸门（卡片不缩小就不切）默认用 `plan.estimateTokens`。胶层应该传自己的 CJK 校准估算器，让逐条目 tokens 与卡片尺寸判定同一个来源：`algorithm.selectNewestChunk(entries, { …, estimate: estimateLiveCompactTokens })`（`PORTING.md` #56；#66 起 `estimateTokens` 与胶层估算器都带 Latin-1 快路）。
- `SelectOptions.monotonicFloor?: boolean`：单调地板守护，防止先切更靠后的长读轮（或右裁落到长读轮起点）把左侧数万 token 的未压缩历史冻结到官方压缩。胶层在迟滞模式下按压力线开启（`PORTING.md` #54）。
- `SelectOptions.prefixBase?: number`：截断窗口左侧**全部** token 的基数。胶层为跳过未信任 custom 边界会 `work.slice(windowStart)` 重选，此时必须把 `work.slice(0, windowStart)` 的 token 和传进来，否则窗口内 `prefix` 会变小甚至为 0，drain 1% 门与卡片用量行的判断会被放宽（`PORTING.md` #59）。
- `SelectOptions.leftUncompactedBase?: number`：截断窗口左侧**未压缩普通历史**的基数（只算左侧最新 checkpoint 之后、非 checkpoint 的 tokens，并与算法 `first` 一致跳过数组首条的 system）。单调地板靠它才能在右移窗口里看到窗口外的陈旧历史；窗口内已有 checkpoint 时算法忽略该基数并从该卡之后重扫，不会双计（`PORTING.md` #60）。
- `SelectOptions.midTurn?: boolean` 与 `cwd?: string`：轮中小切模式（`PORTING.md` #64）。`midTurn` 下保留最新 3 轮（含长读轮）、要求最新轮结束在可见尾、禁用长读抢占与多窗口，只返回单窗单刀；`cwd` 让轮中卡片把已配对的 `read/write/edit` 路径剥成安全相对路径。
- `midTurnSkipReason(chunk, total, framed, spent, urgentTokens?)` 与 `MID_TURN_MAX_CUTS / MID_TURN_MIN_GAIN / MID_TURN_REWRITE_LIMIT / MID_TURN_STEP_GAP / MID_TURN_WINDOW`：轮中成本门与每 run 预算常量。胶层显式传 `thresholds.urgentTokens` 作为缓存前缀/重复门锚点；其余绝对值保持上游值（理由见 `PORTING.md` #64/#65）。
- `CallInfo.seq?: number`：调用条目自身位置；结果条目的 `callSeq` 优先取配对调用自己的 `seq`，供复用 `toolCallId` 时正确配对（`PORTING.md` #62）。`toCardSpan` 的 `filePath` 只在 `midTurn` 趟投影（`PORTING.md` #64）。
- `safeSliceStart(text, maxChars)` / `safeSliceEnd(text, maxChars)`：按 UTF-16 码元数截断且不劈开代理对（`PORTING.md` #66），供卡片、召回与摘要预览共享。

`prefixBase` 与 `leftUncompactedBase` 的口径不同，**不能互相替代**：前者含 user 与 checkpoint，只服务卡片用量与 1% 门；后者只服务单调地板的未压缩量判断。

`Chunk` 在 0.17.0 新增 `prefix`（切段左侧保留的 token 数），供胶层做最小节省与卡片用量侧判断；传入 `prefixBase` 后它同样是全量口径。

## 改动护栏

- **能在胶层解决的问题优先改胶层**：Pi 宿主适配、阈值、投影边界、输出恢复、召回存档都在 `apps/electron` 的胶层；本包只保留算法语义。
- **算法层改动必须登记**：确有需要时，在 `PORTING.md` 补台账行，重跑 `bun test packages/live-compact`，并执行 `bun run types:generate` 再提交 `types/`。没有在线同步，也就不存在「未登记改动会被下次同步覆盖」的问题；登记是为了让补丁与来源可追溯。
- **不要为了适配宿主改算法写法**：胶层能做的（token 估算、卡片落点、边界、存档）不要下沉到 vendored 文件；这能减少未来对照上游时的分叉。

## 测试

```bash
bun test packages/live-compact   # 134 例：算法四件与 Proma 补丁回归
bun run typecheck                # 根 --filter '*' 会带上本包
```

测试文件随包同行（`tests/`），是算法行为的唯一回归基线。上游 `tests/handler.test.ts` 未纳入：它测的是上游的 Pi 扩展胶层，Proma 用类型安全的工厂重写了那一层。

## 类型消费与声明生成

对外类型入口是 `types/index.d.ts`（Proma 生成物），运行时入口仍是 `src/index.ts`，两者在 `package.json` 的 `exports` 里分开声明（`types` 条件 → 声明，`import` / `default` → 实现）。因此 bun / esbuild 打包仍直接编译 `.ts` 实现，而 tsc 消费方只看到声明样板：宿主 `apps/electron` extends 根配置（`noUnusedLocals` / `noUnusedParameters` / `noUncheckedIndexedAccess` 全开），若直接检查 vendored 实现会产生大量错误，走声明则完全避开，且不会把 `src/` 拉进宿主的类型检查图。

本包自己的 `bun run typecheck` 也只检查 `types/`（`strict: true`、`skipLibCheck: false`，确保声明真的被检查，而不是空跑）。实现的行为正确性由 `tests/` 守护。

### 重新生成声明

```bash
cd packages/live-compact && bun run types:generate
```

`types:generate` 做两件事：用 tsc 宽松模式（`--declaration --emitDeclarationOnly --noCheck`，`rootDir src --outDir types`）从 `src/index.ts` 产出 `types/*.d.ts`；再由 `scripts/add-dts-banner.ts` 给每份声明加一行中文横幅，并把上游源码里的 `./plan.ts` 这类显式扩展名导入改写为 `./plan`。

生成物必须在算法层变更后再生：改完 `src/` 后重跑该命令并提交 `types/`，否则声明会与实现漂移。**不要手改 `types/` 内容**，改动会在下次生成时丢失。

| `src/penro.ts` | —（新增，PORTING #69） | Penro Loop v1.2.0 策略核：carrot 0.22.0 `extensions/penro.ts` 对齐 DSH 1.3.0；Apache-2.0 衍生部分见 `NOTICE`/`LICENSE-PENRO`，原始 Live Compact 代码仍 MIT |

| `src/penro-fold.ts` | —（新增，PORTING #70） | Penro L2 阶段折叠纯规划：groupsOf/makeGrant/planFold/foldDrafts/directory 与 checkpoint 识别 |
