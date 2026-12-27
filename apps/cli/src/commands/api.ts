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
  info('  proma api status                                           检查本地 API 服务健康状态')
  info('  proma api sessions [--limit 20] [--workspace ID]           列出可访问会话（全局 Key 列全部）')
  info('  proma api create [--title 标题] [--workspace ID]           新建会话（需全局编排 Key）')
  info('  proma api delete <sessionId>                               删除会话（需全局编排 Key）')
  info('  proma api session [sessionId] [--token KEY]                查询会话元信息与忙碌状态')
  info('  proma api messages [sessionId] [--limit 20]                拉取会话最近消息')
  info('  proma api ask [sessionId] <message...> [--stream|--async]  向会话提问并输出回复')
  info('  proma api run-status <runId>                               查询异步运行状态与结果')
  info('  proma api stop [sessionId]                                 中止当前运行中的任务')
  info('  proma api relays [sessionId] [--status S] [--workspace ID] [--limit N]  查看智能会话派发任务')
  info('  proma api relay-cancel [sessionId] <relayId> [--reason R]  中止智能会话运行中派发')
  info('  proma api execution-mode [sessionId] --mode <standard|delegation|collaboration|deep_research>  切换派出执行模式')
  info('  proma api wechat <status|start|stop|bind|send> [args]      微信远程控制与消息推送')
  info('\n通用选项:')
  info('  --token KEY             API Key（也可通过 PROMA_API_TOKEN 环境变量提供）')
  info('  --base-url URL          覆盖自动发现的服务地址（也可通过 PROMA_API_URL 提供）')
  info('  --timeout SEC           单轮运行超时秒数（仅 ask/run）')
  info('  --stream                流式输出回复文本（仅 ask/run）')
  info('  --async                 异步提交并立即返回 runId（仅 ask/run）')
  info('  --notify-wechat         异步完成后自动推送结果到微信（配合 --async）')
  info('  --webhook URL           异步完成后回调的 Webhook 地址（配合 --async）')
  info('  --webhook-secret SECRET Webhook HMAC-SHA256 签名密钥（可选）')
  info('  --json                  输出机器可读 JSON')
}

async function resolveSessionArg(
  client: PromaApiClient,
  explicit?: string,
): Promise<string> {
  const envSession = process.env.PROMA_SESSION_ID?.trim()
  const chosen = explicit && explicit !== 'auto' ? explicit : (envSession && envSession !== 'auto' ? envSession : undefined)
  if (chosen) return chosen
  return client.resolveBoundSessionId()
}

register({
  name: 'api',
  summary: '通过本地外部 API 实时调用 Proma 会话（status/session/messages/ask/stop/relays）',
  usage: 'api <status|session|messages|ask|stop|relays|relay-cancel|execution-mode> [args] [--token KEY]',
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

    if (sub === 'sessions') {
      const limit = numFlag(args.flags, 'limit') ?? 20
      const workspaceId = strFlag(args.flags, 'workspace', 'workspace-id')
      const result = await client.listSessions({ limit, workspaceId })
      if (json) {
        emitJson(result)
      } else {
        for (const s of result.sessions) {
          emitText(`${s.id}  [${s.busy ? 'busy' : 'idle'}]  ${s.title}`)
        }
      }
      return EXIT_OK
    }

    if (sub === 'create') {
      const title = strFlag(args.flags, 'title') ?? args.positionals.slice(1).join(' ').trim()
      const workspaceId = strFlag(args.flags, 'workspace', 'workspace-id')
      const channelId = strFlag(args.flags, 'channel-id')
      const modelId = strFlag(args.flags, 'model-id')
      const created = await client.createSession({
        ...(title ? { title } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        ...(channelId ? { channelId } : {}),
        ...(modelId ? { modelId } : {}),
      })
      if (json) {
        emitJson(created)
      } else {
        emitText(`${created.id}  ${created.title}`)
      }
      return EXIT_OK
    }

    if (sub === 'delete') {
      const sessionId = args.positionals[1]?.trim()
      if (!sessionId) throw new UsageError('请指定要删除的 sessionId：proma api delete <sessionId>')
      const result = await client.deleteSession(sessionId)
      if (json) {
        emitJson(result)
      } else {
        emitText(`deleted: ${result.sessionId}`)
      }
      return EXIT_OK
    }

    if (sub === 'run-status') {
      const runId = args.positionals[1]?.trim()
      if (!runId) throw new UsageError('请指定 runId：proma api run-status <runId>')
      const status = await client.getRunStatus(runId)
      if (json) {
        emitJson(status)
      } else {
        emitText(`${status.runId}  [${status.status}]  session=${status.sessionId}`)
        if (status.text) emitText(status.text)
        if (status.error) emitText(`error: ${status.error}`)
      }
      return status.status === 'failed' || status.status === 'timeout' ? EXIT_ERROR : EXIT_OK
    }

    if (sub === 'wechat') {
      const action = args.positionals[1]
      if (!action || action === 'status') {
        const st = await client.getWeChatStatus()
        if (json) {
          emitJson(st)
        } else {
          emitText(`wechat: ${st.status} (bindings=${st.bindings.length})`)
          for (const b of st.bindings) {
            emitText(`  chat=${b.chatId} -> session=${b.sessionId}${b.hasContextToken ? ' [reply-ready]' : ''}`)
          }
        }
        return EXIT_OK
      }
      if (action === 'start') {
        const res = await client.startWeChat()
        if (json) emitJson(res)
        else emitText(`wechat: ${res.status}`)
        return EXIT_OK
      }
      if (action === 'stop') {
        const res = await client.stopWeChat()
        if (json) emitJson(res)
        else emitText(`wechat: ${res.status}`)
        return EXIT_OK
      }
      if (action === 'bind') {
        const chatId = args.positionals[2]?.trim()
        const sessionId = args.positionals[3]?.trim()
        if (!chatId || !sessionId) {
          throw new UsageError('用法：proma api wechat bind <chatId> <sessionId>')
        }
        const res = await client.bindWeChat(chatId, sessionId)
        if (json) emitJson(res)
        else emitText(`bound: ${res.binding.chatId} -> ${res.binding.sessionId}`)
        return EXIT_OK
      }
      if (action === 'send') {
        const chatId = strFlag(args.flags, 'chat-id')
        const sessionId = strFlag(args.flags, 'session', 's') ?? strFlag(args.flags, 'session-id')
        const text = (strFlag(args.flags, 'message', 'm') ?? args.positionals.slice(2).join(' ')).trim()
        if (!text) {
          throw new UsageError('用法：proma api wechat send "消息内容" [--chat-id ID] [--session ID]')
        }
        const res = await client.sendWeChat({ text, chatId, sessionId })
        if (json) emitJson(res)
        else emitText(`sent to wechat chat=${res.chatId}`)
        return EXIT_OK
      }
      throw new UsageError(`未知 wechat 子命令: ${action}`)
    }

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

    if (sub === 'relays') {
      const sessionId = await resolveSessionArg(client, args.positionals[1])
      const status = strFlag(args.flags, 'status')
      const workspaceId = strFlag(args.flags, 'workspace', 'workspace-id')
      const limit = numFlag(args.flags, 'limit')
      const result = await client.listStewardRelays(sessionId, {
        ...(status ? { status } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        ...(limit !== undefined ? { limit } : {}),
      })
      if (json) {
        emitJson(result)
      } else {
        for (const relay of result.relays) {
          const modePart = relay.executionMode ? `  mode=${relay.executionMode}` : ''
          emitText(`${relay.relayId}  [${relay.status}]  ${relay.sessionTitle}  (assignmentId=${relay.assignmentId})${modePart}`)
        }
      }
      return EXIT_OK
    }

    if (sub === 'relay-cancel') {
      const first = args.positionals[1]?.trim()
      const second = args.positionals[2]?.trim()
      let sessionId: string
      let relayId: string
      if (second) {
        sessionId = await resolveSessionArg(client, first)
        relayId = second
      } else if (first) {
        sessionId = await resolveSessionArg(client)
        relayId = first
      } else {
        throw new UsageError('请指定 relayId：proma api relay-cancel [sessionId] <relayId> [--reason R]')
      }
      const reason = strFlag(args.flags, 'reason')
      const result = await client.cancelStewardRelay(sessionId, relayId, reason)
      if (json) {
        emitJson(result)
      } else {
        emitText(`${result.alreadySettled ? 'already-settled' : 'cancelled'}: ${result.relay.relayId} [${result.relay.status}]`)
      }
      return EXIT_OK
    }

    if (sub === 'execution-mode') {
      const sessionId = await resolveSessionArg(client, args.positionals[1])
      const mode = strFlag(args.flags, 'mode')?.trim()
      if (mode !== 'standard' && mode !== 'delegation' && mode !== 'collaboration' && mode !== 'deep_research') {
        throw new UsageError('请通过 --mode 指定执行模式：standard | delegation | collaboration | deep_research')
      }
      const body: Record<string, unknown> = { executionMode: mode }
      const channelId = strFlag(args.flags, 'channel-id')
      const modelId = strFlag(args.flags, 'model-id')
      if (channelId) body.channelId = channelId
      if (modelId) body.modelId = modelId
      const result = await client.setStewardExecutionMode(sessionId, body)
      if (json) {
        emitJson(result)
      } else {
        emitText(`${result.sessionId}  dispatchedExecutionMode=${result.dispatchedExecutionMode}`)
      }
      return EXIT_OK
    }

    if (sub === 'ask' || sub === 'run') {
      const explicitMessage = strFlag(args.flags, 'message', 'm')
      const explicitSession = strFlag(args.flags, 'session', 's') ?? strFlag(args.flags, 'session-id')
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
      const asyncMode = boolFlag(args.flags, 'async')
      const notifyWeChat = boolFlag(args.flags, 'notify-wechat')
      const notifyWeChatChatId = strFlag(args.flags, 'wechat-chat-id')
      const webhookUrl = strFlag(args.flags, 'webhook', 'webhook-url')
      const webhookSecret = strFlag(args.flags, 'webhook-secret')
      const stream = !asyncMode && boolFlag(args.flags, 'stream')

      if (asyncMode) {
        const accepted = await client.runAsync(sessionId, message, {
          timeoutMs,
          webhookUrl,
          webhookSecret,
          notifyWeChat,
          notifyWeChatChatId,
        })
        if (json) {
          emitJson(accepted)
        } else {
          emitText(`queued: ${accepted.runId} (session=${accepted.sessionId})`)
        }
        return EXIT_OK
      }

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

        if (!finalResult) {
          if (!json) emitText('错误：流式响应未包含最终结果（连接可能已中断）')
          return EXIT_ERROR
        }
        if (finalResult.status !== 'completed') {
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
