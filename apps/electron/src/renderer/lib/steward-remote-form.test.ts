/**
 * 管家「远程指挥」表单归一化测试。
 *
 * 白名单是 fail-closed 的唯一授权来源，渲染层解析错了就会让用户以为已授权、
 * 实际全部拒答，或者反过来写入脏项。这里用 BDD 覆盖 trim / 空行 / 去重 /
 * 顺序 / 大小写敏感 / 配置回填这些边界。
 */

import { describe, expect, test } from 'bun:test'
import {
  createStewardRemoteDraft,
  formatAllowedSenderIds,
  parseAllowedSenderIds,
  toStewardRemotePatch,
} from './steward-remote-form'

describe('parseAllowedSenderIds', () => {
  test('Given 每行一个 ID When 解析 Then 按原顺序逐条返回', () => {
    expect(parseAllowedSenderIds('wxid_a\nwxid_b\nwxid_c')).toEqual(['wxid_a', 'wxid_b', 'wxid_c'])
  })

  test('Given 行首行尾有空格或制表符 When 解析 Then 去掉首尾空白', () => {
    expect(parseAllowedSenderIds('  wxid_a  \n\twxid_b\t')).toEqual(['wxid_a', 'wxid_b'])
  })

  test('Given 含空行与纯空白行 When 解析 Then 丢弃空项', () => {
    expect(parseAllowedSenderIds('\n\n  wxid_a\n   \nwxid_b\n\n')).toEqual(['wxid_a', 'wxid_b'])
  })

  test('Given 同一 ID 重复出现 When 解析 Then 只保留第一次出现的顺序', () => {
    expect(parseAllowedSenderIds('wxid_b\nwxid_a\nwxid_b\n wxid_a ')).toEqual(['wxid_b', 'wxid_a'])
  })

  test('Given 大小写不同的两个 ID When 解析 Then 视为不同发送者并都保留', () => {
    // 主进程按字符串精确比较，这里不能擅自折叠大小写。
    expect(parseAllowedSenderIds('WXID_A\nwxid_a')).toEqual(['WXID_A', 'wxid_a'])
  })

  test('Given 空文本或只有空白 When 解析 Then 返回空白名单', () => {
    expect(parseAllowedSenderIds('')).toEqual([])
    expect(parseAllowedSenderIds('   \n\t\n')).toEqual([])
  })

  test('Given Windows 换行符 When 解析 Then 不残留回车', () => {
    expect(parseAllowedSenderIds('wxid_a\r\nwxid_b\r\n')).toEqual(['wxid_a', 'wxid_b'])
  })
})

describe('formatAllowedSenderIds', () => {
  test('Given 已保存的 ID 列表 When 回填 Then 一行一个且不带尾随换行', () => {
    expect(formatAllowedSenderIds(['wxid_a', 'wxid_b'])).toBe('wxid_a\nwxid_b')
  })

  test('Given 空列表 When 回填 Then 得到空文本', () => {
    expect(formatAllowedSenderIds([])).toBe('')
  })
})

describe('createStewardRemoteDraft', () => {
  test('Given 已保存的 remote 配置 When 生成草稿 Then 开关与白名单文本对应', () => {
    const draft = createStewardRemoteDraft({
      directMessageOnly: false,
      allowedSenderIds: ['wxid_a', 'wxid_b'],
    })

    expect(draft.directMessageOnly).toBe(false)
    expect(draft.allowedSenderIdsText).toBe('wxid_a\nwxid_b')
  })

  test('Given 空白名单 When 生成草稿 Then 文本为空且开关保持原值', () => {
    const draft = createStewardRemoteDraft({ directMessageOnly: true, allowedSenderIds: [] })

    expect(draft.directMessageOnly).toBe(true)
    expect(draft.allowedSenderIdsText).toBe('')
  })
})

describe('toStewardRemotePatch', () => {
  test('Given 草稿含空行与重复项 When 生成补丁 Then 白名单已归一化', () => {
    const patch = toStewardRemotePatch({
      directMessageOnly: true,
      allowedSenderIdsText: ' wxid_a \n\nwxid_a\nwxid_b\n',
    })

    expect(patch).toEqual({ directMessageOnly: true, allowedSenderIds: ['wxid_a', 'wxid_b'] })
  })

  test('Given 用户清空白名单 When 生成补丁 Then 提交空数组即拒绝所有远程指挥', () => {
    const patch = toStewardRemotePatch({ directMessageOnly: true, allowedSenderIdsText: '' })

    expect(patch.allowedSenderIds).toEqual([])
  })

  test('Given 用户关闭仅私聊 When 生成补丁 Then directMessageOnly 为 false', () => {
    const patch = toStewardRemotePatch({ directMessageOnly: false, allowedSenderIdsText: 'wxid_a' })

    expect(patch.directMessageOnly).toBe(false)
  })
})
