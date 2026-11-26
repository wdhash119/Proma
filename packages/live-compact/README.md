# @proma/live-compact

Proma 的 live compact 算法层。本包以**上游基线 + 已登记 Proma 补丁**的方式托管 `pi-live-compact` 的算法四件（plan / select / cooldown / recall）：基线是上游 `0.12.0`（commit `6da2d086`），补丁只有 `PORTING.md` #43 登记的卡片落点相关改动（`src/plan.ts`、`src/select.ts` 与 `tests/select.test.ts`）。其余受管文件与 pinned 上游一致：`src/cooldown.ts`、`src/recall.ts` 逐字节相同，另三份测试只把 `../extensions/*.ts` 导入改写为 `../src/*.ts`。

## 两个版本号，含义不同

| 位置 | 含义 |
| --- | --- |
| `package.json` 的 `version`（`@proma/live-compact`） | Proma 自己的**包补丁版本**，随本包任何改动递增 |
| `UPSTREAM.json` 的 `version` / `commit` | **上游基线**版本与 commit，只在真的换上游基线时改 |

两者无需对齐：`0.12.5` 表示「上游基线 0.12.0 + Proma 补丁若干」，不是上游发布过 0.12.5。

## 来源

| 项 | 值 |
| --- | --- |
| 上游仓库 | https://github.com/carrotciallo/pi-live-compact |
| 上游 commit | `6da2d086f111171446e0eda610527732b1800f4a` |
| 上游版本 | 0.12.0（port 自 dsh-live-compact 1.1.12，原作者 MerkyorLynn） |
| vendored 日期 | 2026-11-22 |
| 许可 | MIT，见 `LICENSE` |

机器可读的溯源与哈希登记在 `UPSTREAM.json` 的 `integrity` 段（字段与校验口径见 `scripts/check-upstream-drift.ts`），逐函数移植说明在 `PORTING.md`，上游原始 README 保留为 `README.upstream.md`。

## 受管文件与已登记差异

| 受管文件 | 上游路径 | 相对上游的差异 | 台账 |
| --- | --- | --- | --- |
| `src/cooldown.ts` | `extensions/cooldown.ts` | 逐字节一致（含上游遗留的 `latestOfficialCompaction(projected: any[])`） | — |
| `src/recall.ts` | `extensions/recall.ts` | 逐字节一致 | — |
| `src/plan.ts` | `extensions/plan.ts` | 导出 `CARD_HEADER_LINE_2` 供 `buildCard` 复用 | `PORTING.md` #43 |
| `src/select.ts` | `extensions/select.ts` | `isCardEntry` 认「toolResult + 完整普通卡头」为卡片 | `PORTING.md` #43 |
| `tests/plan.test.ts`、`tests/recall.test.ts`、`tests/cooldown.test.ts` | 同名 | 只把 `../extensions/*.ts` 导入改写为 `../src/*.ts` | — |
| `tests/select.test.ts` | 同名 | 导入本地化，另加 #43 的卡片识别与地板回归 | `PORTING.md` #43 |

`src/index.ts` 是 Proma 自有文件（只做再导出），不在上游受管集合内。

## 改动护栏

- **能在胶层解决的问题优先改胶层**：设置页的「同步上游」只替换算法四件，胶层（`apps/electron` 内的 live compact 扩展工厂）永久随 App 发版。
- **不得未登记手改 vendored 文件**：确有算法层改动时，必须同时做三件事——更新 `UPSTREAM.json` 的 `integrity` 条目、在 `PORTING.md` 补台账行、跑通漂移检查。未登记的改动会让检查失败。
- 上游同步拿到的新算法文件若改变行为，同样要重跑检查并在 `UPSTREAM.json` 重新登记。

## 上游漂移检查

```bash
bun run check:live-compact-upstream                        # 离线：重算 current sha256 与登记比对
bun run check:live-compact-upstream --upstream <检出目录>  # 追加：校验 pinned 上游文件的 sha256
```

- 退出码：`0` 一致、`1` 有漂移、`2` 用法或环境错误。
- 默认离线、不联网，常规测试与 CI 只需前者。`--upstream <检出目录>` 用于核对「本地登记的上游 hash 是否真的来自 pinned commit」（例如升级基线时先核对一份 pi-live-compact 检出）；日常同步拿到的 HEAD 与 pinned commit 不同属正常，不应强行对齐。
- 登记状态三态：`identical`（与上游逐字节一致）、`import-paths`（只做了导入本地化，逆转后必须与上游逐字节一致）、`proma-patch`（显式补丁，必须用 `portingRefs` 指向 `PORTING.md` 台账行）。
- `upstreamSha256` 只用 pinned 上游字节计算（证据来源写在 `UPSTREAM.json` 的 `integrity.evidence`），不得用当前文件反填。

## 更新方式

后续批次会在设置页提供「检查 / 同步 / 回退」服务：主进程直连 GitHub 拉取默认分支 HEAD 的 tarball，经版本号、导出形状、随包测试三重闸校验后原子激活，失败则保留现状。升级本包 vendored 基线时，同步更新 `UPSTREAM.json`（`commit` / `version` / `integrity` 全部 hash）与本文件中的 commit / 版本，并保证 `tests/` 仍来自同一 commit。

## 测试

```bash
bun test packages/live-compact   # 121 例：94 例上游算法测试 + 4 例 #43 补丁回归 + 23 例漂移检查
bun run typecheck                # 根 --filter '*' 会带上本包
```

测试文件随包同行（`tests/`），既是本地回归，也是 P3a 同步闸的行为基线。`tests/upstream-integrity.test.ts` 是 Proma 自有测试，守护 `UPSTREAM.json` 登记与工作树的一致性。上游 `tests/handler.test.ts` 未纳入：它测的是上游的 Pi 扩展胶层，Proma 会用类型安全的工厂重写那一层。

## 类型消费与声明生成

对外类型入口是 `types/index.d.ts`（Proma 生成物），运行时入口仍是 `src/index.ts`，两者在 `package.json` 的 `exports` 里分开声明（`types` 条件 → 声明，`import` / `default` → 实现）。因此 bun / esbuild 打包仍直接编译 `.ts` 实现，而 tsc 消费方只看到声明样板：宿主 `apps/electron` extends 根配置（`noUnusedLocals` / `noUnusedParameters` / `noUncheckedIndexedAccess` 全开），若直接检查 vendored 实现会产生 94 条错误，走声明则完全避开，且不会把 `src/` 拉进宿主的类型检查图。

本包自己的 `bun run typecheck` 也只检查 `types/`（`strict: true`、`skipLibCheck: false`，确保声明真的被检查，而不是空跑）。

实现免检的两个原因：

1. 上游 `src/plan.ts:407` 有 1 处自身类型收窄瑕疵（`ids instanceof Set` 的 false 分支推出 `Set<unknown>`），消除它要动算法文件，而 Proma 只保留已登记的补丁、不顺手改上游写法；
2. 根配置的未使用变量与索引访问检查会被上游写法大面积违反。

实现的行为正确性由随包的 121 例测试守护。

### 重新生成声明

```bash
cd packages/live-compact && bun run types:generate
```

`types:generate` 做两件事：用 tsc 宽松模式（`--declaration --emitDeclarationOnly --noCheck`，`rootDir src --outDir types`）从 `src/index.ts` 产出 `types/*.d.ts`；再由 `scripts/add-dts-banner.ts` 给每份声明加一行中文横幅，并把上游源码里的 `./plan.ts` 这类显式扩展名导入改写为 `./plan`（否则消费方解析不到 `types/plan.ts`）。

生成物必须随算法层同步再生：改完 `src/` 后重跑该命令并提交 `types/`，否则声明会与实现漂移。**不要手改 `types/` 内容**，改动会在下次生成时丢失。
