import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PromaApiClient,
  PromaApiError,
  readApiDiscoveryFile,
  resolveApiBaseUrl,
} from './api-client'

describe('PromaApiClient', () => {
  let configDir: string
  let server: Server
  let baseUrl: string
  let lastAuthHeader: string | undefined
  let lastRelayQuery: string | undefined
  let lastCancelBody: Record<string, unknown> | undefined
  let lastExecutionModeBody: Record<string, unknown> | undefined

  beforeEach(async () => {
    configDir = mkdtempSync(join(tmpdir(), 'proma-cli-api-'))
    lastAuthHeader = undefined
    lastRelayQuery = undefined
    lastCancelBody = undefined
    lastExecutionModeBody = undefined

    server = createServer(async (req, res) => {
      lastAuthHeader = req.headers.authorization
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')

      if (req.method === 'GET' && url.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, service: 'proma-external-api' }))
        return
      }

      if (req.headers.authorization !== 'Bearer pm_sess_valid') {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'invalid_token', message: '无效 Token' } }))
        return
      }

      if (req.method === 'GET' && url.pathname === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          object: 'list',
          data: [{ id: 'proma-session:sess-123', object: 'model' }],
        }))
        return
      }

      if (req.method === 'GET' && url.pathname === '/v1/sessions/sess-123') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          id: 'sess-123',
          title: 'CLI Test Session',
          workspaceId: 'ws-1',
          modelId: 'claude-sonnet-4',
          busy: false,
          createdAt: 1700000000000,
          updatedAt: 1700000001000,
          workspaceKind: 'steward',
          steward: {
            role: 'cross_project_router',
            enabled: true,
            scope: 'all',
            selfExecutionMode: 'standard',
            dispatchedExecutionMode: 'collaboration',
            dispatchedDelegationPolicy: { executionMode: 'collaboration', mode: 'default' },
            managedProjects: [{ id: 'ws-1', name: 'Alpha WS', runningSessionCount: 1 }],
            runningRelaysCount: 1,
            capabilities: ['cross_project_dispatch', 'async_bidirectional_steer'],
            usageGuide: '智能会话派发指引',
          },
        }))
        return
      }

      if (req.method === 'GET' && url.pathname === '/v1/sessions/sess-123/messages') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          sessionId: 'sess-123',
          messages: [
            { role: 'user', text: 'hi' },
            { role: 'assistant', text: 'hello' },
            {
              uuid: 'w-1',
              role: 'worker',
              text: 'worker 完成',
              createdAt: 1700000003000,
              worker: {
                relayId: 'relay-1',
                assignmentId: 'as-1',
                workspaceId: 'ws-2',
                workspaceName: 'Beta WS',
                sessionId: 'worker-1',
                sessionTitle: '构建修复',
                messageKind: 'result',
                executionMode: 'collaboration',
              },
            },
          ],
        }))
        return
      }

      if (req.method === 'GET' && url.pathname === '/v1/sessions/sess-123/steward/relays') {
        lastRelayQuery = url.search
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          sessionId: 'sess-123',
          relays: [{
            relayId: 'relay-1',
            assignmentId: 'as-1',
            workspaceId: 'ws-2',
            sessionId: 'worker-1',
            sessionTitle: '构建修复',
            status: 'running',
            executionMode: 'collaboration',
            createdAt: 1700000000000,
            updatedAt: 1700000001000,
            elapsedMs: 1000,
            health: 'healthy',
          }],
        }))
        return
      }

      if (req.method === 'POST' && url.pathname === '/v1/sessions/sess-123/steward/relays/relay-1/cancel') {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(chunk as Buffer)
        lastCancelBody = chunks.length > 0
          ? JSON.parse(Buffer.concat(chunks).toString('utf-8')) as Record<string, unknown>
          : {}
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          ok: true,
          relay: { relayId: 'relay-1', assignmentId: 'as-1', status: 'cancelled' },
          alreadySettled: false,
        }))
        return
      }

      if (req.method === 'PATCH' && url.pathname === '/v1/sessions/sess-123/steward/execution-mode') {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(chunk as Buffer)
        lastExecutionModeBody = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as Record<string, unknown>
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          ok: true,
          sessionId: 'sess-123',
          dispatchedExecutionMode: lastExecutionModeBody.executionMode ?? 'standard',
          dispatchedDelegationPolicy: null,
        }))
        return
      }

      if (req.method === 'POST' && url.pathname === '/v1/sessions/sess-123/stop') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, sessionId: 'sess-123' }))
        return
      }

      if (req.method === 'POST' && url.pathname === '/v1/sessions/sess-123/runs') {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(chunk as Buffer)
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as {
          message: string
          stream?: boolean
        }

        if (body.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
          res.write(`event: run.started\ndata: ${JSON.stringify({ runId: 'r-1', sessionId: 'sess-123' })}\n\n`)
          res.write(`event: text.delta\ndata: ${JSON.stringify({ runId: 'r-1', delta: 'Part1 ' })}\n\n`)
          res.write(`event: text.delta\ndata: ${JSON.stringify({ runId: 'r-1', delta: body.message })}\n\n`)
          res.write(`event: run.completed\ndata: ${JSON.stringify({
            runId: 'r-1',
            sessionId: 'sess-123',
            status: 'completed',
            text: `Part1 ${body.message}`,
            durationMs: 12,
          })}\n\n`)
          res.end()
          return
        }

        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          runId: 'r-sync',
          sessionId: 'sess-123',
          status: 'completed',
          text: `Sync: ${body.message}`,
          durationMs: 10,
          pendingRelays: [{
            relayId: 'relay-1',
            assignmentId: 'as-1',
            workspaceId: 'ws-2',
            sessionId: 'worker-1',
            sessionTitle: '构建修复',
            status: 'running',
            executionMode: 'collaboration',
            createdAt: 1700000000000,
            updatedAt: 1700000001000,
          }],
        }))
        return
      }

      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'not_found', message: 'not found' } }))
    })

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    baseUrl = `http://127.0.0.1:${port}`

    writeFileSync(
      join(configDir, 'api-server.json'),
      JSON.stringify({ pid: process.pid, host: '127.0.0.1', port, baseUrl, startedAt: Date.now() }),
      'utf-8',
    )
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(configDir, { recursive: true, force: true })
  })

  test('discovers baseUrl from api-server.json and checks health', async () => {
    const info = readApiDiscoveryFile({ configDir })
    expect(info?.baseUrl).toBe(baseUrl)
    expect(resolveApiBaseUrl({ pathOpts: { configDir } })).toBe(baseUrl)

    const client = new PromaApiClient({ pathOpts: { configDir } })
    const health = await client.health()
    expect(health).toEqual({ ok: true, service: 'proma-external-api' })
  })

  test('infers bound sessionId, reads session/messages, runs sync & SSE, and stops', async () => {
    const client = new PromaApiClient({ pathOpts: { configDir }, token: 'pm_sess_valid' })

    const sessionId = await client.resolveBoundSessionId()
    expect(sessionId).toBe('sess-123')
    expect(lastAuthHeader).toBe('Bearer pm_sess_valid')

    const meta = await client.getSession(sessionId)
    expect(meta.title).toBe('CLI Test Session')

    const msgs = await client.getMessages(sessionId, 10)
    expect(msgs.messages).toHaveLength(3)
    expect(msgs.messages[2]?.role).toBe('worker')
    expect(msgs.messages[2]?.worker?.relayId).toBe('relay-1')

    const syncRes = await client.runSync(sessionId, 'hello')
    expect(syncRes.text).toBe('Sync: hello')

    const events: string[] = []
    const deltas: string[] = []
    const streamFinal = await client.runStream(sessionId, 'world', (ev) => {
      events.push(ev.event)
      if (ev.event === 'text.delta' && ev.data && typeof ev.data === 'object') {
        deltas.push(String((ev.data as { delta?: string }).delta ?? ''))
      }
    })
    expect(events).toEqual(['run.started', 'text.delta', 'text.delta', 'run.completed'])
    expect(deltas.join('')).toBe('Part1 world')
    expect(streamFinal?.text).toBe('Part1 world')

    const stopRes = await client.stopSession(sessionId)
    expect(stopRes.ok).toBe(true)
  })

  test('exposes steward capability, worker messages, relays, cancel, execution mode and pendingRelays', async () => {
    const client = new PromaApiClient({ pathOpts: { configDir }, token: 'pm_sess_valid' })

    const meta = await client.getSession('sess-123')
    expect(meta.workspaceKind).toBe('steward')
    expect(meta.steward?.role).toBe('cross_project_router')
    expect(meta.steward?.dispatchedExecutionMode).toBe('collaboration')
    expect(meta.steward?.managedProjects[0]?.name).toBe('Alpha WS')

    const msgs = await client.getMessages('sess-123', 10)
    expect(msgs.messages[2]?.role).toBe('worker')
    expect(msgs.messages[2]?.createdAt).toBe(1700000003000)
    expect(msgs.messages[2]?.worker).toMatchObject({
      relayId: 'relay-1',
      assignmentId: 'as-1',
      sessionTitle: '构建修复',
      executionMode: 'collaboration',
    })

    const relays = await client.listStewardRelays('sess-123', {
      status: 'running',
      workspaceId: 'ws-2',
      limit: 5,
    })
    expect(relays.sessionId).toBe('sess-123')
    expect(relays.relays[0]).toMatchObject({
      relayId: 'relay-1',
      status: 'running',
      health: 'healthy',
    })
    expect(lastRelayQuery).toBe('?status=running&workspaceId=ws-2&limit=5')

    const cancelled = await client.cancelStewardRelay('sess-123', 'relay-1', '方向跑偏')
    expect(cancelled.ok).toBe(true)
    expect(cancelled.alreadySettled).toBe(false)
    expect(cancelled.relay.status).toBe('cancelled')
    expect(lastCancelBody).toEqual({ reason: '方向跑偏' })

    const updated = await client.setStewardExecutionMode('sess-123', { executionMode: 'collaboration' })
    expect(updated.ok).toBe(true)
    expect(updated.dispatchedExecutionMode).toBe('collaboration')
    expect(updated.dispatchedDelegationPolicy).toBeNull()
    expect(lastExecutionModeBody).toEqual({ executionMode: 'collaboration' })

    const syncRes = await client.runSync('sess-123', 'dispatch')
    expect(syncRes.pendingRelays?.[0]).toMatchObject({
      relayId: 'relay-1',
      assignmentId: 'as-1',
      sessionTitle: '构建修复',
      status: 'running',
    })
  })

  test('throws PromaApiError on 401 unauthorized', async () => {
    const client = new PromaApiClient({ baseUrl, token: 'pm_sess_bad' })
    let caught: unknown = null
    try {
      await client.getSession('sess-123')
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(PromaApiError)
    expect((caught as PromaApiError).status).toBe(401)
    expect((caught as PromaApiError).code).toBe('invalid_token')
  })
})
