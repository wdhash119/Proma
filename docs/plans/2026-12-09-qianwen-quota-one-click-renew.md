# 千问额度一键续期 Implementation Plan

> **For the agent:** Use the `executing-plans` skill to implement this plan task-by-task.

**Goal:** 千问 Token Plan 额度凭据过期时，用保留账号登录态的应用内授权窗口把"重新登录"降级为"一键续期"，并提供按渠道的自动续期显式开关。

**Architecture:** 上游无 refresh 契约（官方 CLI 1.13.0 实测确认），续期 = 重跑 device-code 登录。新增主进程 `qianwen-auth-window.ts`：持久 partition 的 BrowserWindow 打开经域名校验的授权页，登录态存活时自动点击"授权"按钮（用户点击登录/续期即构成同意）；通过 `loginQianwenOAuth` 已有的 `openExternal` 依赖注入接管打开浏览器环节，登录服务本身不改。额度结果新增 `requiresLogin` 结构化标记驱动徽标"续期"按钮；自动续期由额度查询路径触发，带 in-flight 去重与失败冷却。

**Tech Stack:** Electron BrowserWindow（persist partition）、Bun test、Jotai、既有 IPC 四层契约。

**背景证据（2026-12-09 排查）：** 官方 CLI 1.13.0 bundle 无 refresh_token；t.qianwenai.com 候选续期路由全 404；社区 dsh-token-plan 的"静默续期"= 持久浏览器 profile + 自动点授权。本机凭据 expires=2026-11-30 22:02，过期判定正确。

**工作区注意：** 当前 checkout 有用户未提交改动（`apps/electron/package.json` 版本 .217、`LeftSidebar.tsx`、`sidebar-layout.test.ts`）。只提交本计划涉及文件；package.json 版本在 .217 基础上递增到 .218。

---

### Task 1: shared 类型扩展

**Files:**
- Modify: `packages/shared/src/types/channel.ts`（ChannelPlanQuotaResult ~628、Channel ~469、ChannelUpdateInput ~501）
- Modify: `packages/shared/package.json`（0.1.113 → 0.1.114）

**改动：**
1. `ChannelPlanQuotaResult` 增加 `requiresLogin?: boolean`（注释：凭据缺失/无效/过期/失效，重新登录即可恢复；驱动 UI 续期入口）。
2. `Channel` 增加 `planQuotaAutoRenew?: boolean`（注释：仅千问 Token Plan；过期时自动重跑授权，需浏览器保留登录态；默认关闭）。
3. `ChannelUpdateInput` 增加 `planQuotaAutoRenew?: boolean`。

类型-only，无运行时逻辑；验证 = typecheck。

### Task 2: 主进程授权窗口服务

**Files:**
- Create: `apps/electron/src/main/lib/qianwen-auth-window.ts`
- Create: `apps/electron/src/main/lib/qianwen-auth-window.test.ts`

**导出：**
- `QIANWEN_AUTH_PARTITION = 'persist:proma-qianwen-auth'`（账号级稳定 profile，跨渠道/跨会话复用登录态）。
- `isQianwenAutoConsentUrl(url: string): boolean`：https + 精确 host `account.qianwenai.com` + 默认端口（复用 `QIANWEN_VERIFICATION_HOST`）。
- `QIANWEN_AUTO_CONSENT_SCRIPT: string`：IIFE；在 `button, [role=button], a` 中找 trim 后**精确等于** `授权 / 同意授权 / 确认授权 / Authorize / Allow` 的可见元素，点击一次，返回是否点击。不做模糊匹配、不读页面其他数据。
- `openQianwenAuthWindow(url: string, onClosed?: () => void): Promise<void>`：先用 `isQianwenVerificationUri` 校验（不通过抛固定文案）；已有窗口则聚焦并导航，否则新建 BrowserWindow（520×700、标题"千问账号授权"、autoHideMenuBar、webPreferences: partition/contextIsolation/sandbox/nodeIntegration:false）；`did-finish-load` 时若 `isQianwenAutoConsentUrl(webContents.getURL())` 则 executeJavaScript(脚本)；`closed` 清理引用并回调 onClosed。
- `closeQianwenAuthWindow(): void`：存活则 destroy。

**测试（BDD，mock electron BrowserWindow，参照 qianwen-oauth-service.test.ts 的 mock.module 方式）：**
- 非信任 host / http / 带端口 → open 抛错且不建窗口。
- 信任 URL → 建窗口使用持久 partition；二次 open 复用窗口。
- did-finish-load 在信任 URL 触发 executeJavaScript，非信任 URL 不触发。
- closed 回调触发、closeQianwenAuthWindow 幂等。
- 脚本字符串断言：精确匹配文案列表、无 innerHTML/eval。

### Task 3: IPC 登录 handler 接管浏览器

**Files:**
- Modify: `apps/electron/src/main/ipc.ts`（QIANWEN_OAUTH_LOGIN handler ~1837）
- Modify: `apps/electron/src/renderer/components/settings/ChannelForm.tsx`（~1513 提示文案）

**改动：**
- handler 调 `loginQianwenOAuth({onDeviceCode…}, {openExternal: async (url) => openQianwenAuthWindow(url, () => cancelQianwenOAuthLogin())})`；`finally` 中 `closeQianwenAuthWindow()`。用户提前关窗 → 取消登录（固定脱敏文案）。
- preload 签名不变（无新参数），IPC 常量不变。
- ChannelForm 授权提示改为"已打开应用内授权窗口；登录态有效时会自动完成授权。也可手动打开链接："，保留二维码兜底。

**验证：** 现有 qianwen-oauth-service.test.ts 全绿（服务未改）；typecheck。

### Task 4: requiresLogin 标记 + 自动续期

**Files:**
- Modify: `apps/electron/src/main/lib/qianwen-plan-quota.ts`（MESSAGES.expiredLogin/authFailed 的 unavailable 结果带 requiresLogin:true）
- Modify: `apps/electron/src/main/lib/channel-manager.ts`（createUnsupportedPlanQuota 加可选 requiresLogin；queryQianwenChannelPlanQuota 无凭据/凭据无效分支置位；updateChannel 持久化 planQuotaAutoRenew，非千问 Token Plan provider 时清除；查询返回前触发自动续期）
- Create: `apps/electron/src/main/lib/qianwen-quota-auto-renew.ts`
- Create: `apps/electron/src/main/lib/qianwen-quota-auto-renew.test.ts`
- Modify: `apps/electron/src/main/lib/channel-qianwen-plan-quota.test.ts`（requiresLogin 断言）

**qianwen-quota-auto-renew.ts：**
- 纯函数 `shouldAutoRenew(input: {enabled: boolean, requiresLogin: boolean, inflight: boolean, lastFailedAt: number | undefined}, now: number): boolean`：enabled && requiresLogin && !inflight && (lastFailedAt 为空或 now-lastFailedAt ≥ 15min)。
- `triggerQianwenAutoRenewIfNeeded(channel: Channel, result: ChannelPlanQuotaResult): void`：门控通过后 fire-and-forget：`loginQianwenOAuth({}, {openExternal: url => openQianwenAuthWindow(url)})` → 成功 `updateChannel(channel.id, {planQuotaCredential: serialize…})` + `invalidateQianwenDerivedToken(channel.id)`；失败记录 lastFailedAt。模块级 Map 按 channelId 去重/冷却。登录服务自身保证同一时刻只有一个登录流程。
- 依赖注入（login/save/window）便于测试。

**测试：** 门控真值表（开关关/不需登录/进行中/冷却期内外）；成功路径保存凭据并失效派生缓存；失败路径写冷却且不保存；并发触发只跑一次。

### Task 5: renderer 续期入口 + 自动续期开关

**Files:**
- Modify: `apps/electron/src/renderer/lib/channel-plan-quota.ts`（新增 `isQianwenQuotaLoginActionable(quota, provider)` 纯函数 + `renewQianwenPlanQuota(channel)`：login IPC → updateChannel → 清缓存）
- Create: `apps/electron/src/renderer/lib/channel-plan-quota.test.ts`（actionable 纯函数 BDD 测试）
- Modify: `apps/electron/src/renderer/components/models/ChannelPlanQuotaBadge.tsx`（actionable 时徽标旁渲染"续期"小按钮，loading 态 + toast；成功后 listChannels 刷新 channelsAtom）
- Modify: `apps/electron/src/renderer/components/settings/ChannelForm.tsx`（千问额度卡片加"凭据过期时自动续期"Checkbox，随 updateChannel 保存；说明文案提示需浏览器保留登录态、登录态失效时会弹出授权窗口）

**验证：** 新纯函数测试 + typecheck + 手动冒烟（dev 运行）。

### Task 6: 版本、验证与提交

- `apps/electron/package.json` 0.19.217 → 0.19.218；`packages/shared/package.json` 0.1.113 → 0.1.114。
- `bun test apps/electron/src/main/lib/qianwen-auth-window.test.ts apps/electron/src/main/lib/qianwen-quota-auto-renew.test.ts apps/electron/src/main/lib/channel-qianwen-plan-quota.test.ts apps/electron/src/main/lib/qianwen-oauth-service.test.ts apps/electron/src/renderer/lib/channel-plan-quota.test.ts`
- `bun run typecheck`
- 只提交本计划文件（含 package.json 版本行）；不碰 LeftSidebar.tsx / sidebar-layout.test.ts。提交信息中文、无 Proma 归因。