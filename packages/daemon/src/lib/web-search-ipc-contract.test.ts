import { describe, expect, test } from 'bun:test'
import { readAppFile } from './test-support/read-app-file'

describe('联网搜索 IPC 四层契约', () => {
  test('Given 主进程 IPC When 检查 Then 注册设置读取/更新/测试搜索三个通道', () => {
    const ipc = readAppFile('src/main/ipc.ts')

    expect(ipc).toContain('WEB_SEARCH_IPC_CHANNELS.GET_SETTINGS')
    expect(ipc).toContain('WEB_SEARCH_IPC_CHANNELS.UPDATE_SETTINGS')
    expect(ipc).toContain('WEB_SEARCH_IPC_CHANNELS.TEST_SEARCH')
    expect(ipc).toContain('getWebSearchSettings')
    expect(ipc).toContain('updateWebSearchSettings')
    expect(ipc).toContain('testWebSearchConnection')
    // IPC 层只允许读视图（脱敏），不得返回包含明文密钥的运行时配置。
    expect(ipc).not.toContain('getWebSearchRuntimeConfig')
  })

  test('Given preload When 检查 Then 暴露 getWebSearchSettings/updateWebSearchSettings/testWebSearchConnection', () => {
    const preload = readAppFile('src/preload/index.ts')

    expect(preload).toContain('WEB_SEARCH_IPC_CHANNELS.GET_SETTINGS')
    expect(preload).toContain('WEB_SEARCH_IPC_CHANNELS.UPDATE_SETTINGS')
    expect(preload).toContain('WEB_SEARCH_IPC_CHANNELS.TEST_SEARCH')
    expect(preload).toContain('getWebSearchSettings:')
    expect(preload).toContain('updateWebSearchSettings:')
    expect(preload).toContain('testWebSearchConnection:')
    expect(preload).toContain('WebSearchSettingsView')
    expect(preload).toContain('WebSearchTestResult')
  })

  test('Given 共享类型 When 检查 Then 包含 8 个引擎 ID 与 IPC 通道常量', () => {
    const shared = readAppFile('src/../../../packages/shared/src/types/web-search.ts')

    for (const id of ['tavily', 'brave', 'exa', 'serper', 'bocha', 'searxng', 'duckduckgo', 'bing_html']) {
      expect(shared).toContain(`'${id}'`)
    }
    expect(shared).toContain("GET_SETTINGS: 'web-search:get-settings'")
    expect(shared).toContain("UPDATE_SETTINGS: 'web-search:update-settings'")
    expect(shared).toContain("TEST_SEARCH: 'web-search:test-search'")
  })
})
