import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildSshInteractiveCommand } from './ssh-service'
import {
  createWorkspaceProvider,
  LocalWorkspaceProvider,
  SshWorkspaceProvider,
} from './workspace-provider'

describe('WorkspaceProvider 抽象与工厂路由', () => {
  let tempRoot: string

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'proma-ws-provider-'))
  })

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true })
  })

  test('LocalWorkspaceProvider 应支持目录创建、文件读写、目录列举与命令执行', async () => {
    const provider = new LocalWorkspaceProvider(tempRoot)

    expect(provider.kind).toBe('local')
    expect(await provider.checkRootHealth()).toBe('available')

    const subDir = await provider.createDirectory(join(tempRoot, 'src'))
    expect(subDir).toBe(join(tempRoot, 'src'))

    const filePath = join(tempRoot, 'src', 'hello.txt')
    await provider.writeFile(filePath, 'hello proma')
    expect(await provider.readFile(filePath)).toBe('hello proma')

    await expect(provider.readFile(filePath, 4)).rejects.toThrow('文件超过大小限制')

    const listing = await provider.listDirectory()
    expect(listing.currentPath).toBe(tempRoot)
    expect(listing.entries[0]?.name).toBe('src')
    expect(listing.entries[0]?.isDirectory).toBe(true)

    const execResult = await provider.exec('echo proma-ok')
    expect(execResult.exitCode).toBe(0)
    expect(execResult.stdout.trim()).toBe('proma-ok')
  })

  test('createWorkspaceProvider 应根据 sshTarget 自动路由到 SshWorkspaceProvider 或 LocalWorkspaceProvider', () => {
    const sshProvider = createWorkspaceProvider(
      {
        sshTarget: {
          hostAlias: 'gpu-dev',
          host: '10.0.0.10',
          username: 'ubuntu',
          remotePath: '/home/ubuntu/repo',
        },
      },
      tempRoot,
    )
    expect(sshProvider).toBeInstanceOf(SshWorkspaceProvider)
    expect(sshProvider.kind).toBe('ssh')
    expect(sshProvider.getRootDisplayPath()).toBe('ubuntu@gpu-dev:/home/ubuntu/repo')

    const localProvider = createWorkspaceProvider({ projectRootPath: tempRoot }, '/fallback')
    expect(localProvider).toBeInstanceOf(LocalWorkspaceProvider)
    expect(localProvider.kind).toBe('local')
    expect(localProvider.getRootDisplayPath()).toBe(tempRoot)
  })

  test('buildSshInteractiveCommand 应生成进入远端项目目录的交互式 SSH 命令', () => {
    const launch = buildSshInteractiveCommand({
      host: '10.0.0.12',
      port: 2222,
      username: 'dev',
      remotePath: '/srv/my app',
    })
    expect(launch.command).toBe('ssh')
    expect(launch.args[0]).toBe('-t')
    expect(launch.args).toContain('dev@10.0.0.12')
    expect(launch.args[launch.args.length - 1]).toContain("cd '/srv/my app'")
  })
})
