/**
 * bot-config-store 公共层测试
 *
 * 覆盖：CRUD 正常路径、safeStorage 不可用时的明文回退与回读、
 * 旧版本迁移、坏 JSON 回落默认、空 Bot 列表、规范化写盘钩子。
 *
 * 注意：本仓 mock.module 会跨测试文件泄漏（见 scripts/check-mock-module-conflicts.ts），
 * electron mock 通过可变标志 encryptionAvailable 控制行为，并在 afterEach 还原。
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import { readJsonFileSafe } from './safe-file'
import type { BotConfigStore, BotConfigStoreOptions, BotInputLike, BotLike } from './bot-config-store'

type BotConfigStoreModule = typeof import('./bot-config-store')

let mod: BotConfigStoreModule
let tempDir: string | null = null
let configPath = ''
let encryptionAvailable = true
const ENCRYPT_PREFIX = 'enc:'

interface TestBot extends BotLike {
  secret: string
}

interface TestInput extends BotInputLike {
  secret: string
}

interface TestStored {
  version: number
  bots: TestBot[]
}

// 伪 safeStorage：密文 = base64('enc:' + 明文)，可逆，便于断言加密与解密路径。
// 形状对齐仓内其他测试的 electron mock：mock.module 会泄漏给后续文件的静态导入，
// 缺导出（如 shell）会让后加载的文件整文件报 ModuleNotFound/ExportNotFound。
mock.module('electron', () => {
  class FakeBrowserWindow {
    static getAllWindows(): unknown[] { return [] }
    static fromWebContents(): unknown { return null }
    webContents = { isDestroyed: () => true, send: () => {} }
    isDestroyed(): boolean { return true }
  }
  return {
    app: {
      isPackaged: true,
      getPath: () => join(tempDir ?? os.tmpdir(), 'app-data'),
      getName: () => 'Proma',
    },
    BrowserWindow: FakeBrowserWindow,
    ipcMain: { handle: () => {} },
    dialog: {},
    clipboard: {},
    screen: {},
    shell: {},
    nativeTheme: {},
    powerMonitor: {},
    powerSaveBlocker: {},
    nativeImage: { createFromPath: () => ({}) },
    safeStorage: {
      isEncryptionAvailable: () => encryptionAvailable,
      encryptString: (value: string) => Buffer.from(`${ENCRYPT_PREFIX}${value}`, 'utf-8'),
      decryptString: (buffer: Buffer) => {
        const text = buffer.toString('utf-8')
        // 模拟真 safeStorage：解不开的非本 mock 密文直接抛错
        if (!text.startsWith(ENCRYPT_PREFIX)) throw new Error('mock safeStorage 解密失败')
        return text.slice(ENCRYPT_PREFIX.length)
      },
    },
  }
})

let fileSeq = 0
let botIdSeq = 0

function makeCipher() {
  return mod.createSecretCipher({ label: '测试配置', secretLabel: 'Secret', plaintextFallback: true })
}

function makeStore(
  overrides: Partial<BotConfigStoreOptions<TestBot, TestInput, TestStored>> = {},
): BotConfigStore<TestBot, TestInput, TestStored> {
  return mod.createBotConfigStore<TestBot, TestInput, TestStored>({
    label: '测试配置',
    configPath: () => configPath,
    emptyConfig: () => ({ version: 2, bots: [] }),
    parseStored(data) {
      const candidate = data as TestStored
      if (candidate.version === 2 && Array.isArray(candidate.bots)) return candidate
      return null
    },
    buildUpdated(existing, input) {
      return {
        ...existing,
        name: input.name,
        secret: input.secret || existing.secret,
      }
    },
    buildNew(input) {
      return {
        id: `bot-${++botIdSeq}`,
        name: input.name,
        secret: input.secret ? makeCipher().encrypt(input.secret) : '',
      }
    },
    ...overrides,
  })
}

function writeRawJson(content: string): void {
  writeFileSync(configPath, content, 'utf-8')
}

function readRawJson(): TestStored {
  return JSON.parse(readFileSync(configPath, 'utf-8')) as TestStored
}

beforeAll(async () => {
  tempDir = mkdtempSync(join(os.tmpdir(), 'proma-bot-config-store-'))
  configPath = join(tempDir, 'bots.json')
  mod = await import('./bot-config-store')
})

beforeEach(() => {
  configPath = join(tempDir!, `bots-${++fileSeq}-${Date.now()}.json`)
  rmSync(configPath, { force: true })
})

afterEach(() => {
  // 还原 electron mock 的可变行为（mock.module 本身跨文件持续，见文件头注释）
  encryptionAvailable = true
})

afterAll(() => {
  rmSync(tempDir!, { recursive: true, force: true })
})

describe('createSecretCipher', () => {
  test('Given safeStorage 可用 When 加密再解密 Then 密文不是明文且能还原', () => {
    encryptionAvailable = true
    const cipher = makeCipher()

    const stored = cipher.encrypt('hunter2')

    expect(stored).not.toBe('hunter2')
    expect(cipher.decrypt(stored)).toBe('hunter2')
  })

  test('Given safeStorage 不可用 When 加密 Then 明文回退且回读一致', () => {
    encryptionAvailable = false
    const cipher = makeCipher()

    const stored = cipher.encrypt('hunter2')

    expect(stored).toBe('hunter2')
    expect(cipher.decrypt(stored)).toBe('hunter2')
  })

  test('Given 空密文 When 解密 Then 返回空字符串不抛错', () => {
    const cipher = makeCipher()
    expect(cipher.decrypt('')).toBe('')
  })

  test('Given 设置 tag When 解密无 tag 的旧密文 Then 仍兼容解开', () => {
    encryptionAvailable = true
    const tag = 'safeStorage:v1:'
    const cipher = mod.createSecretCipher({ label: '测试配置', secretLabel: 'token', tag })

    const tagged = cipher.encrypt('xoxb-1')
    expect(tagged.startsWith(tag)).toBe(true)
    expect(cipher.decrypt(tagged)).toBe('xoxb-1')
    // 旧密文（无 tag 前缀的纯 base64）也要能解开
    expect(cipher.decrypt(tagged.slice(tag.length))).toBe('xoxb-1')
  })

  test('Given 严格模式且 safeStorage 不可用 When 加密或解密 Then 抛出指定文案', () => {
    encryptionAvailable = false
    const cipher = mod.createSecretCipher({
      label: '测试配置',
      secretLabel: 'token',
      unavailableMessage: '安全存储不可用',
    })

    expect(() => cipher.encrypt('x')).toThrow('安全存储不可用')
    expect(() => cipher.decrypt('anything')).toThrow('安全存储不可用')
  })

  test('Given 密文损坏 When 解密 Then 抛出带字段名的默认文案', () => {
    encryptionAvailable = true
    const cipher = makeCipher()

    expect(() => cipher.decrypt('!!!not-base64-safeStorage!!!')).toThrow('解密 Secret 失败')
  })
})

describe('createBotConfigStore：空列表与坏数据回落', () => {
  test('Given 配置文件不存在 When load Then 返回空 Bot 列表', () => {
    const store = makeStore()

    const config = store.load()

    expect(config).toEqual({ version: 2, bots: [] })
  })

  test('Given 主文件缺失但 .bak 仍在 When 自定义 readFile 为 readJsonFileSafe Then 从备份恢复', () => {
    // 依赖 safe-file 的恢复链：主文件缺失时依次尝试 .tmp 残留与 .bak。
    const backup = { version: 2, bots: [{ id: 'from-bak', name: '备份助手', secret: 's' }] }
    writeFileSync(`${configPath}.bak`, JSON.stringify(backup, null, 2), 'utf-8')
    const store = makeStore({ readFile: (path) => readJsonFileSafe<unknown>(path) })

    const config = store.load()

    expect(config.bots).toHaveLength(1)
    expect(config.bots[0]!.id).toBe('from-bak')
    // .bak 恢复会顺带回填主文件，后续读取不再依赖备份
    expect(existsSync(configPath)).toBe(true)
    expect(readRawJson().bots[0]!.id).toBe('from-bak')
  })

  test('Given 主文件与 .bak 都缺失 When 自定义 readFile 返回 null Then 回落空配置且不写盘', () => {
    const store = makeStore({ readFile: () => null })

    expect(store.load()).toEqual({ version: 2, bots: [] })
    expect(existsSync(configPath)).toBe(false)
  })

  test('Given 文件内容是 JSON null When load Then 回落空配置且不迁移、不写盘', () => {
    writeRawJson('null')
    let migrated = false
    const store = makeStore({
      migrate: () => {
        migrated = true
        return { version: 2, bots: [] }
      },
    })

    expect(store.load()).toEqual({ version: 2, bots: [] })
    expect(migrated).toBe(false)
    expect(readFileSync(configPath, 'utf-8')).toBe('null')
  })

  test('Given 坏 JSON When load Then 回落空配置且不覆盖原文件', () => {
    writeRawJson('{ broken json')
    const store = makeStore()

    const config = store.load()

    expect(config).toEqual({ version: 2, bots: [] })
    // 回落不写盘，坏文件保持原样
    expect(readFileSync(configPath, 'utf-8')).toBe('{ broken json')
  })

  test('Given 磁盘数据不是当前版本且无 migrate When load Then 回落空配置', () => {
    writeRawJson(JSON.stringify({ version: 1, bots: [] }))
    const store = makeStore()

    expect(store.load()).toEqual({ version: 2, bots: [] })
  })

  test('Given 空列表 When remove 不存在的 id Then 返回 false 且不写盘', () => {
    const store = makeStore()

    expect(store.remove('ghost')).toBe(false)
    expect(existsSync(configPath)).toBe(false)
  })
})

describe('createBotConfigStore：CRUD 正常路径', () => {
  test('Given 空集合 When save 新建 Then 追加并原子写盘，getById 可回读', () => {
    const store = makeStore()

    const created = store.save({ name: '研发助手', secret: 'plain-secret' })

    expect(created.id).toBe(`bot-${botIdSeq}`)
    expect(store.getById(created.id)?.name).toBe('研发助手')

    // 磁盘上是密文，解密后还原
    const onDisk = readRawJson()
    expect(onDisk.version).toBe(2)
    expect(onDisk.bots).toHaveLength(1)
    expect(onDisk.bots[0]!.secret).not.toBe('plain-secret')
    expect(makeCipher().decrypt(onDisk.bots[0]!.secret)).toBe('plain-secret')
  })

  test('Given 已有 Bot When save 更新 Then 原位替换并写盘', () => {
    const store = makeStore()
    const created = store.save({ name: '研发助手', secret: 's1' })

    const updated = store.save({ id: created.id, name: '运维助手', secret: '' })

    expect(updated.id).toBe(created.id)
    expect(updated.name).toBe('运维助手')
    // 空 secret 表示保留原密文
    expect(updated.secret).toBe(created.secret)
    expect(readRawJson().bots).toHaveLength(1)
    expect(store.load().bots[0]!.name).toBe('运维助手')
  })

  test('Given 已有 Bot When remove Then 删除并写盘', () => {
    const store = makeStore()
    const created = store.save({ name: '研发助手', secret: 's1' })

    expect(store.remove(created.id)).toBe(true)

    expect(store.load()).toEqual({ version: 2, bots: [] })
    expect(readRawJson().bots).toHaveLength(0)
  })

  test('Given 不存在的 id When 更新 Then 抛默认文案；自定义 botNotFound 生效', () => {
    const store = makeStore()
    expect(() => store.save({ id: 'ghost', name: 'x', secret: '' })).toThrow('Bot ghost 不存在')

    const custom = makeStore({ botNotFound: (id) => `自定义 ${id} 缺失` })
    expect(() => custom.save({ id: 'ghost', name: 'x', secret: '' })).toThrow('自定义 ghost 缺失')
  })

  test('Given 不存在的 id When 查询 Then getById 返回 undefined', () => {
    const store = makeStore()
    expect(store.getById('ghost')).toBeUndefined()
  })
})

describe('createBotConfigStore：旧版本迁移', () => {
  test('Given v1 单账号文件 When load Then 迁移为 v2 并不可逆写盘', () => {
    writeRawJson(JSON.stringify({ version: 1, enabled: true, appId: 'cli_old', appSecret: 'old-secret' }))
    const store = makeStore({
      migrate: (data) => {
        const v1 = data as { version?: number; appId?: string }
        if (!v1.appId) return { version: 2, bots: [] }
        return { version: 2, bots: [{ id: 'migrated-bot', name: '迁移助手', secret: 'kept' }] }
      },
    })

    const config = store.load()

    expect(config.bots).toHaveLength(1)
    expect(config.bots[0]!.id).toBe('migrated-bot')
    // 迁移写盘不可逆：文件已是 v2
    expect(readRawJson().version).toBe(2)
    expect(readRawJson().bots[0]!.id).toBe('migrated-bot')
    // 再次读取不再触发迁移
    expect(store.load().bots[0]!.id).toBe('migrated-bot')
  })

  test('Given v1 文件缺少关键字段 When load Then 迁移为空 v2 且仍写盘', () => {
    writeRawJson(JSON.stringify({ version: 1, enabled: false, appId: '' }))
    const store = makeStore({
      migrate: () => ({ version: 2, bots: [] }),
    })

    const config = store.load()

    expect(config).toEqual({ version: 2, bots: [] })
    expect(readRawJson().version).toBe(2)
  })
})

describe('createBotConfigStore：规范化写盘钩子', () => {
  test('Given normalize 返回 true When load Then 写盘规范化结果', () => {
    writeRawJson(JSON.stringify({ version: 2, bots: [{ id: 'b1', name: 'A', secret: 's' }] }))
    const store = makeStore({
      normalize(config) {
        config.bots[0]!.name = 'B'
        return true
      },
    })

    const config = store.load()

    expect(config.bots[0]!.name).toBe('B')
    // 磁盘上已是规范化后的内容
    expect(readRawJson().bots[0]!.name).toBe('B')
  })

  test('Given normalize 返回字符串 When load Then 写盘（日志消息走字符串分支）', () => {
    writeRawJson(JSON.stringify({ version: 2, bots: [{ id: 'b1', name: 'A', secret: 's' }] }))
    const store = makeStore({
      normalize(config) {
        config.bots[0]!.name = 'C'
        return '已规范化'
      },
    })

    expect(store.load().bots[0]!.name).toBe('C')
    expect(readRawJson().bots[0]!.name).toBe('C')
  })

  test('Given normalize 返回 false When load Then 不写盘', () => {
    writeRawJson(JSON.stringify({ version: 2, bots: [{ id: 'b1', name: 'A', secret: 's' }] }))
    const store = makeStore({ normalize: () => false })

    store.load()

    expect(readRawJson().bots[0]!.name).toBe('A')
  })

  test('Given normalize 返回空字符串 When load Then 仍视为已规范化并写盘', () => {
    writeRawJson(JSON.stringify({ version: 2, bots: [{ id: 'b1', name: 'A', secret: 's' }] }))
    const store = makeStore({
      normalize(config) {
        config.bots[0]!.name = 'D'
        // 空字符串是「有变更但没有日志文案」，不能被真值判断当成未变更
        return ''
      },
    })

    expect(store.load().bots[0]!.name).toBe('D')
    expect(readRawJson().bots[0]!.name).toBe('D')
  })
})