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

  beforeEach(async () => {
    configDir = mkdtempSync(join(tmpdir(), 'proma-cli-api-'))
    lastAuthHeader = undefined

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
          ],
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
    expect(msgs.messages).toHaveLength(2)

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
