/**
 * Shared type definitions for proma
 */

// Placeholder types - will be expanded as needed
export interface Workspace {
  id: string
  name: string
  path: string
}

// 运行时相关类型
export * from './runtime'

// 应用诊断日志与渲染进程异常上报相关类型
export * from './diagnostics'

// 渠道（AI 供应商）相关类型
export * from './channel'

// 代理配置相关类型
export * from './proxy'

// 文件附件与文件对话框相关类型
export * from './attachment'

// 供应商请求消息（中立类型，供 core 适配器使用）
export * from './provider'

// 会话消息搜索（Agent 迷你地图）相关类型
export * from './session-search'

// Agent 相关类型
export * from './agent'
// 管家（跨项目编排）相关类型
export * from './steward'
export * from './browser'
export * from './reasoning-profile'

// Agent Provider 适配器接口
export * from './agent-provider'
export * from './agent-runtime'
export * from './terminal'

// 环境检测相关类型
export * from './environment'

// 第三方安装包（Git、Node.js 等）相关类型
export * from './installer'

// GitHub Release 相关类型
export * from './github'

// 人设（Persona）相关类型
export * from './persona'

// 飞书集成相关类型
export * from './feishu'

// 钉钉集成相关类型
export * from './dingtalk'

// Slack 集成相关类型
export * from './slack'

// 微信集成相关类型
export * from './wechat'

// 定时任务（Automation）相关类型
export * from './automation'
// 本地任务与日程（Planning）相关类型
export * from './planning'


// 变更请求（Pull Request）追踪相关类型
export * from './change-request'

// 记忆维护（全局画像 + 项目记忆）相关类型
export * from './memory'

// 用户授权的 Markdown Vault 相关类型
export * from './vault'

// Computer Use 窗口镜像预览相关类型
export * from './computer-use'

// Live Compact 上游同步与设置页相关类型

// SSH 远端项目相关类型
export * from './ssh'

// 外部控制 / 会话级 API 相关类型
export * from './external-api'

// 应用设置与用户档案（M5 从 apps/electron/src/types 迁入）
export * from './settings'
export * from './user-profile'
export * from './web-search'
