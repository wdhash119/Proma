import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import { CHANNEL_IPC_CHANNELS, serializeCodexCredentials, serializeGithubCopilotCredentials, serializeXaiCredentials } from '@proma/shared'
import { electronMockState, reclaimEnvMocks, resetEnvMocks } from './test-support/env-mocks'

type ChannelManagerModule = typeof import('./channel-manager')

/**
 * 三个后台凭据回写点（Codex / GitHub Copilot / xAI）必须广播 channel:changed。
 *
 * 回归背景：这些路径都由主进程自行刷新并写盘，调用方拿不到任何 invoke 返回值；
 * 只写盘不广播时，设置页和模型选择器会一直显示旧凭据（例如已经续期成功却还提示
 * 「登录已过期」），直到用户重新打开面板。这里用真实 channel-manager + 假窗口
 * 验证「写盘成功之后广播、且广播失败不影响保存」。
 */

let channelManager: ChannelManagerModule
let tempHome: string
const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

/** 广播到达渲染层时读到的磁盘凭据，用来证明「先保存后广播」。 */
interface BroadcastCall {
  channel: string
  channelId: string
  /** 广播瞬间 channels.json 里该渠道的 apiKey 明文（本文件 safeStorage 关闭，存的就是明文）。 */
  apiKeyOnDisk: string | undefined
}

let broadcasts: BroadcastCall[] = []

function channelsPath(): string {
  return join(tempHome, '.proma', 'channels.json')
}

function readStoredApiKey(channelId: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(channelsPath(), 'utf-8')) as {
      channels: Array<{ id: string; apiKey: string }>
    }
    return parsed.channels.find((channel) => channel.id === channelId)?.apiKey
  } catch {
    return undefined
  }
}

function writeChannels(channels: unknown[]): void {
  const configDir = join(tempHome, '.proma')
  mkdirSync(configDir, { recursive: true })
  writeFileSync(channelsPath(), JSON.stringify({ version: 2, channels }), 'utf-8')
}

/** 注册一个「存活窗口」，send 时记录事件并快照磁盘内容。 */
function installFakeWindow(options: { throwOnSend?: boolean } = {}): void {
  electronMockState.windows = [{
    isDestroyed: () => false,
    webContents: {
      send: (channel: string, channelId: string) => {
        if (options.throwOnSend) throw new Error('webContents 已销毁（模拟广播失败）')
        broadcasts.push({ channel, channelId, apiKeyOnDisk: readStoredApiKey(channelId) })
      },
    },
  }]
}

/** 等动态 import + promise 链跑完（广播是异步 fire-and-forget）。 */
async function flushBroadcast(): Promise<void> {
  // `notifyChannelChanged` 是 `void import('./channel-events').then(...)`：模块**首次**加载要
  // 读盘，单个 setTimeout(0) 不够，会把广播推到断言（甚至下一例）之后。先预热模块，
  // 再等一轮宏任务，结果就与「channel-events 是否已被其它文件加载」无关。
  await import('./channel-events')
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function channelFixture(input: {
  id: string
  provider: 'openai-codex' | 'github-copilot' | 'xai'
  apiKey: string
}): Record<string, unknown> {
  return {
    id: input.id,
    name: input.id,
    provider: input.provider,
    baseUrl: '',
    apiKey: input.apiKey,
    models: [],
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  }
}

const codexStored = { access: 'codex-access-old', refresh: 'codex-refresh-old', expires: 1, accountId: 'acct-1' }
const copilotStored = {
  access: 'copilot-access-old',
  refresh: 'copilot-refresh-old',
  expires: 1,
  availableModelIds: ['gpt-4o'],
}
const xaiStored = { access: 'xai-access-old', refresh: 'xai-refresh-old', expires: 1 }

beforeAll(async () => {
  tempHome = mkdtempSync(join(os.tmpdir(), 'proma-channel-broadcast-'))
  process.env.HOME = tempHome
  process.env.USERPROFILE = tempHome
  process.env.PROMA_DEV = '0'
  // 关闭加密：渠道文件里直接存明文凭据，测试可断言广播瞬间磁盘上已是新值。
  electronMockState.safeStorage.available = false
  electronMockState.app.appDataDir = join(tempHome, 'app-data')
  const { resetConfigDirCacheForTests } = await import('./config-paths')
  resetConfigDirCacheForTests()
  channelManager = await import('./channel-manager')
})

beforeEach(() => {
  rmSync(join(tempHome, '.proma'), { recursive: true, force: true })
  resetBroadcastLog()
  electronMockState.safeStorage.available = false
  electronMockState.app.appDataDir = join(tempHome, 'app-data')
})

function resetBroadcastLog(): void {
  broadcasts = []
  electronMockState.windows = []
}

afterEach(() => {
  resetEnvMocks()
})

afterAll(async () => {
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = originalUserProfile
  if (originalPromaDev === undefined) delete process.env.PROMA_DEV
  else process.env.PROMA_DEV = originalPromaDev
  const { resetConfigDirCacheForTests } = await import('./config-paths')
  resetConfigDirCacheForTests()
  rmSync(tempHome, { recursive: true, force: true })
  resetEnvMocks()
})

// 文件头抢占 mock 注册槽（必须在动态加载业务模块之前执行）。
reclaimEnvMocks()

describe('后台上写渠道后的变更广播', () => {
  test('Given Codex 凭据刷新回写 When 保存成功 Then 广播 channel:changed 且广播时磁盘已是新凭据', async () => {
    writeChannels([channelFixture({ id: 'codex-ch', provider: 'openai-codex', apiKey: serializeCodexCredentials(codexStored) })])
    installFakeWindow()

    channelManager.persistCodexOAuthCredentials('codex-ch', {
      access: 'codex-access-new',
      refresh: 'codex-refresh-new',
      expires: 999,
    })
    await flushBroadcast()

    expect(broadcasts).toHaveLength(1)
    expect(broadcasts[0]!.channel).toBe(CHANNEL_IPC_CHANNELS.CHANGED)
    expect(broadcasts[0]!.channelId).toBe('codex-ch')
    // 先写盘再广播：渲染层收到事件立刻回读就能拿到新凭据。
    expect(JSON.parse(broadcasts[0]!.apiKeyOnDisk!)).toMatchObject({
      access: 'codex-access-new',
      refresh: 'codex-refresh-new',
      // 旧账号标识在刷新时保留，避免同一渠道换号丢失展示身份。
      accountId: 'acct-1',
    })
  })

  test('Given GitHub Copilot 凭据刷新回写 When 条件匹配 Then 保存并广播', async () => {
    writeChannels([channelFixture({ id: 'copilot-ch', provider: 'github-copilot', apiKey: serializeGithubCopilotCredentials(copilotStored) })])
    installFakeWindow()

    const accepted = channelManager.persistGithubCopilotOAuthCredentials(
      'copilot-ch',
      { ...copilotStored, access: 'copilot-access-new', expires: 999 },
      copilotStored,
    )
    await flushBroadcast()

    expect(accepted).toBe(true)
    expect(broadcasts.map((call) => call.channelId)).toEqual(['copilot-ch'])
    expect(JSON.parse(broadcasts[0]!.apiKeyOnDisk!).access).toBe('copilot-access-new')
  })

  test('Given GitHub Copilot 旧会话凭据 When 已不匹配当前渠道 Then 不写盘也不广播', async () => {
    writeChannels([channelFixture({ id: 'copilot-ch', provider: 'github-copilot', apiKey: serializeGithubCopilotCredentials(copilotStored) })])
    installFakeWindow()

    const accepted = channelManager.persistGithubCopilotOAuthCredentials(
      'copilot-ch',
      { ...copilotStored, access: 'stale-access', expires: 999 },
      { ...copilotStored, access: 'other-account' },
    )
    await flushBroadcast()

    // 旧快照被忽略时渠道没变，广播只会让渲染层白拉一次列表。
    expect(accepted).toBe(false)
    expect(broadcasts).toEqual([])
  })

  test('Given xAI 凭据刷新回写 When 保存成功 Then 广播 channel:changed', async () => {
    writeChannels([channelFixture({ id: 'xai-ch', provider: 'xai', apiKey: serializeXaiCredentials(xaiStored) })])
    installFakeWindow()

    channelManager.persistXaiOAuthCredentials('xai-ch', { access: 'xai-access-new', refresh: 'xai-refresh-new', expires: 999 })
    await flushBroadcast()

    expect(broadcasts.map((call) => call.channelId)).toEqual(['xai-ch'])
    expect(JSON.parse(broadcasts[0]!.apiKeyOnDisk!)).toEqual({
      access: 'xai-access-new',
      refresh: 'xai-refresh-new',
      expires: 999,
    })
  })

  test('Given 广播抛错 When 后台回写凭据 Then 凭据仍然保存成功且不向上抛错', async () => {
    writeChannels([channelFixture({ id: 'xai-ch', provider: 'xai', apiKey: serializeXaiCredentials(xaiStored) })])
    installFakeWindow({ throwOnSend: true })

    expect(() => {
      channelManager.persistXaiOAuthCredentials('xai-ch', { access: 'xai-access-2', refresh: 'xai-refresh-2', expires: 999 })
    }).not.toThrow()
    await flushBroadcast()

    expect(JSON.parse(readStoredApiKey('xai-ch')!).access).toBe('xai-access-2')
  })
})
