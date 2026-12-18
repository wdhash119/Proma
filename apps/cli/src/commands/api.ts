/**
 * `proma api <subcommand>` — 通过本地 External API 实时控制 Proma 会话。
 *
 * 子命令：
 *   proma api status                                      检查本地 API 服务状态
 *   proma api session [sessionId]                         查看会话状态与忙碌标志
 *   proma api messages [sessionId] [--limit N]            查看会话最近消息
 *   proma api ask [sessionId] <message...> [--stream]     向会话发送消息并等待回复
 *   proma api stop [sessionId]                            中止当前正在运行的会话
 *
 * 注：当未提供 sessionId（或传入 `auto`）时，自动根据 Token 绑定的会话推断。
 */

import { boolFlag, numFlag, strFlag } from '../args'
import { PromaApiClient, readApiDiscoveryFile } from '../api-client'
import { EXIT_ERROR, EXIT_OK, UsageError, emitJson, emitText, info } from '../output'
import { register } from '../registry'

function printApiHelp(): void {
  info('proma api — 通过本地外部 API 实时控制 Proma 会话\n')
  info('用法:')
  info('  proma api status                                       检查本地 API 服务健康状态')
  info('  proma api session [sessionId] [--token KEY]            查询会话元信息与忙碌状态')
  info('  proma api messages [sessionId] [--limit 20]            拉取会话最近消息')
  info('  proma api ask [sessionId] <message...> [--stream]      向会话提问并输出回复')
  info('  proma api stop [sessionId]                             中止当前运行中的任务')
  info('\n通用选项:')
  info('  --token KEY       会话 API Key（也可通过 PROMA_API_TOKEN 环境变量提供）')
  info('  --base-url URL    覆盖自动发现的服务地址（也可通过 PROMA_API_URL 提供）')
  info('  --timeout SEC     单轮运行超时秒数（仅 ask/run）')
  info('  --stream          流式输出回复文本（仅 ask/run）')
  info('  --json            输出机器可读 JSON')
}

async function resolveSessionArg(
  client: PromaApiClient,
  explicit?: string,
): Promise<string> {
  if (explicit && explicit !== 'auto') return explicit
  return client.resolveBoundSessionId()
}

register({
  name: 'api',
  summary: '通过本地外部 API 实时调用 Proma 会话（status/session/messages/ask/stop）',
  usage: 'api <status|session|messages|ask|stop> [args] [--token KEY]',
  async run({ args, pathOpts, json }) {
    const sub = args.positionals[0]
    if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
      printApiHelp()
      return EXIT_OK
    }

    const baseUrl = strFlag(args.flags, 'base-url')
    const token = strFlag(args.flags, 'token')

    if (sub === 'status') {
      const discovery = readApiDiscoveryFile(pathOpts)
      try {
        const client = new PromaApiClient({ baseUrl, pathOpts })
        const health = await client.health()
        if (json) {
          emitJson({ running: true, baseUrl: client.baseUrl, discovery, health })
        } else {
          emitText(`running: ${client.baseUrl} (service=${health.service})`)
        }
        return EXIT_OK
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        if (json) {
          emitJson({ running: false, discovery, error: message })
        } else {
          emitText(`stopped: ${message}`)
        }
        return EXIT_ERROR
      }
    }

    const client = new PromaApiClient({ baseUrl, token, pathOpts })

    if (sub === 'session') {
      const sessionId = await resolveSessionArg(client, args.positionals[1])
      const meta = await client.getSession(sessionId)
      if (json) {
        emitJson(meta)
      } else {
        emitText(`${meta.id}  [${meta.busy ? 'busy' : 'idle'}]  ${meta.title}`)
      }
      return EXIT_OK
    }

    if (sub === 'messages') {
      const sessionId = await resolveSessionArg(client, args.positionals[1])
      const limit = numFlag(args.flags, 'limit') ?? 20
      const result = await client.getMessages(sessionId, limit)
      if (json) {
        emitJson(result)
      } else {
        for (const msg of result.messages) {
          emitText(`[${msg.role}] ${msg.text}`)
        }
      }
      return EXIT_OK
    }

    if (sub === 'stop') {
      const sessionId = await resolveSessionArg(client, args.positionals[1])
      const result = await client.stopSession(sessionId)
      if (json) {
        emitJson(result)
      } else {
        emitText(`stopped: ${result.sessionId}`)
      }
      return EXIT_OK
    }

    if (sub === 'ask' || sub === 'run') {
      const explicitMessage = strFlag(args.flags, 'message', 'm')
      const explicitSession = strFlag(args.flags, 'session', 's')
      let sessionId: string
      let message: string

      if (explicitSession) {
        sessionId = await resolveSessionArg(client, explicitSession)
        message = explicitMessage ?? args.positionals.slice(1).join(' ').trim()
      } else if (explicitMessage) {
        sessionId = await resolveSessionArg(client, args.positionals[1])
        message = explicitMessage.trim()
      } else if (args.positionals.length >= 3) {
        sessionId = await resolveSessionArg(client, args.positionals[1])
        message = args.positionals.slice(2).join(' ').trim()
      } else if (args.positionals.length === 2) {
        // 仅传 1 个位置参数时，自动推断 Token 绑定的会话，并将该参数作为提问内容
        sessionId = await resolveSessionArg(client)
        message = args.positionals[1]!.trim()
      } else {
        throw new UsageError('缺少消息内容。示例：proma api ask <sessionId> "请汇报进展" 或 proma api ask "请汇报进展"')
      }

      if (!message) {
        throw new UsageError('消息内容不能为空')
      }

      const timeoutSec = numFlag(args.flags, 'timeout')
      const timeoutMs = timeoutSec !== undefined && timeoutSec > 0 ? Math.round(timeoutSec * 1000) : undefined
      const stream = boolFlag(args.flags, 'stream')

      if (stream) {
        let sawDelta = false
        const finalResult = await client.runStream(
          sessionId,
          message,
          (ev) => {
            if (json) {
              process.stdout.write(`${JSON.stringify(ev)}\n`)
              return
            }
            if (ev.event === 'text.delta' && ev.data && typeof ev.data === 'object') {
              const delta = (ev.data as { delta?: unknown }).delta
              if (typeof delta === 'string') {
                sawDelta = true
                process.stdout.write(delta)
              }
            }
          },
          timeoutMs,
        )

        if (!json) {
          if (sawDelta) {
            process.stdout.write('\n')
          } else if (finalResult?.text) {
            emitText(finalResult.text)
          }
        }

        if (finalResult && finalResult.status !== 'completed') {
          return EXIT_ERROR
        }
        return EXIT_OK
      }

      const result = await client.runSync(sessionId, message, timeoutMs)
      if (json) {
        emitJson(result)
      } else {
        emitText(result.text)
      }
      return result.status === 'completed' ? EXIT_OK : EXIT_ERROR
    }

    throw new UsageError(`未知 api 子命令: ${sub}`)
  },
})
