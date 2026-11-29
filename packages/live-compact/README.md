# @proma/live-compact

Proma 第一方维护的 Live Compact 算法层。本包是 **vendored 算法**（plan / select / cooldown / recall），不是 npm 发布包：`private: true`，只被 `apps/electron` 消费，运行时由 esbuild 打包进 `agent-runtime.cjs`。

自 2026-11-29 起，Proma **不再在运行时检查或同步上游**：没有 `active.json` 覆盖层、没有 jiti 现场编译、没有在线下载与激活。算法只有这里一份，随 App 发版。

## 来源

| 项 | 值 |
| --- | --- |
| Pi 端口基线 | [carrotciallo/pi-live-compact](https://github.com/carrotciallo/pi-live-compact) `0.13.0`（commit `b3474033`） |
| DSH 原版 | [MerkyorLynn/dsh-live-compact](https://github.com/MerkyorLynn/dsh-live-compact) `1.1.14` |
| Pi 原生独立实现（上游对照） | [MerkyorLynn/pi-live-compact](https://github.com/MerkyorLynn/pi-live-compact) `0.1.6` |
| 许可 | MIT，见 `LICENSE`，原作者 MerkyorLynn |
| 基线同步日期 | 2026-11-29 |

本包**不是** MerkyorLynn Pi 原生实现线的直接代码：算法语义来自 DSH 原版，经 carrotciallo 的 Pi 端口 vendored 进来。MerkyorLynn 的 Pi 原生仓库是同一作者的另一条独立实现线（按单个 toolResult 切、shadow 备份、分页召回），只用于上游对照与致谢，不参与本包运行。

逐项差异与 Proma 补丁台账在 `PORTING.md`；设置页「算法来源」也展示维护方式与上述出处。

## 受管文件与已登记差异

| 受管文件 | 上游路径 | 相对上游的差异 | 台账 |
| --- | --- | --- | --- |
| `src/cooldown.ts` | `extensions/cooldown.ts` | 逐字节一致（含上游遗留的 `latestOfficialCompaction(projected: any[])`） | — |
| `src/recall.ts` | `extensions/recall.ts` | 逐字节一致 | — |
| `src/plan.ts` | `extensions/plan.ts` | 导出 `CARD_HEADER_LINE_2` 供 `buildCard` 复用；`estimateTokens` 的 CJK 字符类扩为 Han＋Hangul＋Hiragana＋Katakana | `PORTING.md` #43、#49 |
| `src/select.ts` | `extensions/select.ts` | `isCardEntry` 认「toolResult + 完整普通卡头」为卡片 | `PORTING.md` #43 |
| `tests/plan.test.ts`、`tests/recall.test.ts`、`tests/cooldown.test.ts` | 同名 | 只把 `../extensions/*.ts` 导入改写为 `../src/*.ts`；`plan.test.ts` 另加 CJK 字符类回归 | `PORTING.md` #49 |
| `tests/select.test.ts` | 同名 | 导入本地化，另加 #43 的卡片识别与地板回归 | `PORTING.md` #43 |

`src/index.ts` 是 Proma 自有文件（只做再导出），不在上游受管集合内。

## 改动护栏

- **能在胶层解决的问题优先改胶层**：Pi 宿主适配、阈值、投影边界、输出恢复、召回存档都在 `apps/electron` 的胶层；本包只保留算法语义。
- **算法层改动必须登记**：确有需要时，在 `PORTING.md` 补台账行，重跑 `bun test packages/live-compact`，并执行 `bun run types:generate` 再提交 `types/`。没有在线同步，也就不存在「未登记改动会被下次同步覆盖」的问题；登记是为了让补丁与来源可追溯。
- **不要为了适配宿主改算法写法**：胶层能做的（token 估算、卡片落点、边界、存档）不要下沉到 vendored 文件；这能减少未来对照上游时的分叉。

## 测试

```bash
bun test packages/live-compact   # 99 例：算法四件与 Proma 补丁回归
bun run typecheck                # 根 --filter '*' 会带上本包
```

测试文件随包同行（`tests/`），是算法行为的唯一回归基线。上游 `tests/handler.test.ts` 未纳入：它测的是上游的 Pi 扩展胶层，Proma 用类型安全的工厂重写了那一层。

## 类型消费与声明生成

对外类型入口是 `types/index.d.ts`（Proma 生成物），运行时入口仍是 `src/index.ts`，两者在 `package.json` 的 `exports` 里分开声明（`types` 条件 → 声明，`import` / `default` → 实现）。因此 bun / esbuild 打包仍直接编译 `.ts` 实现，而 tsc 消费方只看到声明样板：宿主 `apps/electron` extends 根配置（`noUnusedLocals` / `noUnusedParameters` / `noUncheckedIndexedAccess` 全开），若直接检查 vendored 实现会产生约 94 条错误，走声明则完全避开，且不会把 `src/` 拉进宿主的类型检查图。

本包自己的 `bun run typecheck` 也只检查 `types/`（`strict: true`、`skipLibCheck: false`，确保声明真的被检查，而不是空跑）。实现的行为正确性由 `tests/` 守护。

### 重新生成声明

```bash
cd packages/live-compact && bun run types:generate
```

`types:generate` 做两件事：用 tsc 宽松模式（`--declaration --emitDeclarationOnly --noCheck`，`rootDir src --outDir types`）从 `src/index.ts` 产出 `types/*.d.ts`；再由 `scripts/add-dts-banner.ts` 给每份声明加一行中文横幅，并把上游源码里的 `./plan.ts` 这类显式扩展名导入改写为 `./plan`。

生成物必须在算法层变更后再生：改完 `src/` 后重跑该命令并提交 `types/`，否则声明会与实现漂移。**不要手改 `types/` 内容**，改动会在下次生成时丢失。
