/** Combined transport boundaries through the real adapter, without a server or credentials. */
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import * as zlib from 'node:zlib'
import { WebSocket } from 'undici'
import { MessageId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { AccountTokenManager } from '../src/providers/accounts.js'
import { CODEX_API_URL, CodexAdapter } from '../src/providers/codex.js'
import { CodexMetrics } from '../src/providers/codex-metrics.js'
import { isolatedProxyHome } from './isolated-proxy-home.js'

const zstd = { skip: !zlib.zstdCompress || !zlib.zstdDecompressSync }
const prompt = '压缩后的完整历史'.repeat(1800)
const user = (text: string) => ({ role: 'user' as const, content: [{ type: 'text' as const, text }] })
const start: GenerateOptions = { provider: 'codex', model: 'test', system: prompt,
  sessionId: 'fixture' as NonNullable<GenerateOptions['sessionId']>, messages: [user('first')] }
const next: GenerateOptions = { ...start, messages: [...start.messages, {
  id: MessageId('one'), role: 'assistant', source: { kind: 'model', provider: 'codex', model: 'test' },
  content: [{ type: 'text', text: 'ok' }],
}, user('next')] }
const delta = { type: 'response.output_text.delta', delta: 'ok' }
const done = { type: 'response.completed', response: { id: 'resp-1', status: 'completed',
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
  usage: { input_tokens: 5, output_tokens: 1 } } }
const sse = (...events: object[]) => new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''))
const stale = { type: 'error', error: { code: 'previous_response_not_found' } }

async function recovery(t: TestContext, respond: (attempt: number) => Response) {
  await isolatedProxyHome(t)
  const session = { accountId: 'org', accessToken: 'fixture', refreshToken: 'unused', expiresAt: Date.now() + 3600_000 }
  const tokens = new AccountTokenManager({
    provider: 'codex', displayName: 'Fixture',
    makeOptions: () => ({ preemptMs: 0, refresh: async () => ({ ...session, accessToken: 'renewed' }), isPermanent: () => false }),
    io: { list: async () => [{ key: 'a', session }], get: async () => session, save: async () => {}, remove: async () => {} },
  })
  const http: { encoding: string | null; auth: string | null; json: string; bytes: number }[] = []
  const sockets: { input: unknown[]; previous_response_id?: string }[] = []
  const control = { handshake: true, frames: [delta, done] as object[], close: false }
  const metrics = new CodexMetrics()
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, CODEX_API_URL)
    const headers = new Headers(init.headers)
    assert.equal(headers.get('accept'), 'text/event-stream')
    assert.equal(headers.has('openai-beta'), false)
    const encoding = headers.get('content-encoding')
    const json = init.body instanceof Uint8Array ? zlib.zstdDecompressSync(init.body).toString() : String(init.body)
    assert.equal(JSON.parse(json).instructions, prompt)
    assert.equal(JSON.parse(json).previous_response_id, undefined)
    http.push({ encoding, auth: headers.get('authorization'), json,
      bytes: init.body instanceof Uint8Array ? init.body.byteLength : Buffer.byteLength(json) })
    return respond(http.length)
  })
  const adapter = new CodexAdapter({
    models: [{ id: 'test' }], tokens, discovery: false, streamIdleTimeoutMs: 5000, metrics,
    requestZstd: true, transport: 'websocket-cached',
    openSocket: () => {
      const peer = {
        readyState: WebSocket.CONNECTING as number,
        onopen: undefined as (() => void) | undefined,
        onclose: undefined as (() => void) | undefined,
        onmessage: undefined as ((event: { data: string }) => void) | undefined,
        close() { peer.readyState = WebSocket.CLOSED; peer.onclose?.() },
        send(payload: string) {
          sockets.push(JSON.parse(payload))
          for (const frame of control.frames) peer.onmessage?.({ data: JSON.stringify(frame) })
          if (control.close) peer.close()
        },
      }
      queueMicrotask(() => {
        if (!control.handshake) return peer.close()
        peer.readyState = WebSocket.OPEN
        peer.onopen?.()
      })
      return peer as unknown as WebSocket
    },
  })
  t.after(() => adapter.dispose())
  const chunks: StreamChunk[] = []
  const run = async (options: GenerateOptions) => {
    chunks.length = 0
    for await (const chunk of adapter.streamAccount(options, 'a')) chunks.push(chunk)
  }
  return { run, chunks, control, http, sockets, metrics, adapter }
}

test('Codex rejected continuation -> Zstd 415 -> plain 401 -> refreshed plain SSE, one successful completion', zstd, async t => {
  const { run, chunks, control, http, sockets, metrics, adapter } = await recovery(t, n => n === 3 ? sse(delta, done)
    : new Response(null, { status: n === 1 ? 415 : 401 }))
  await run(start)
  control.frames = [stale]
  await run(next)
  assert.equal(sockets.length, 2)
  assert.equal(sockets[1].previous_response_id, 'resp-1')
  assert.deepEqual(http.map(h => [h.encoding, h.auth]), [['zstd', 'Bearer fixture'], [null, 'Bearer fixture'], [null, 'Bearer renewed']])
  assert.equal(new Set(http.map(h => h.json)).size, 1)
  assert.deepEqual(JSON.parse(http[0].json).input, [...sockets[0].input, ...done.response.output, ...sockets[1].input])
  assert.equal(chunks.filter(c => c.type === 'finish').length, 1)
  const m = metrics.snapshot()
  assert.deepEqual([m.requests, m.websocket, m.sse, m.failed, m.usageReports], [5, 2, 3, 3, 2])
  const diag = adapter.diagnostics()!
  assert.equal(diag.configured, 'websocket-cached')
  assert.equal(diag.last?.kind, 'sse')
  assert.equal(diag.last?.outcome, 'success')
  assert.equal(diag.incrementalSuccess, 0, 'stale response ID is not a successful cache hit')
  assert.deepEqual([diag.zstdEnabled, diag.zstdRequests, diag.zstdRejected], [true, 1, 1])
  assert.equal(diag.zstdBaselineBytes, Buffer.byteLength(http[0].json))
  assert.equal(diag.zstdSentBytes, http[0].bytes)
  assert.equal(m.baselineBytes - m.sentBytes, diag.incrementalSavedBytes + diag.zstdBaselineBytes - diag.zstdSentBytes)
  assert.deepEqual(diag.recent.map(e => e.kind), ['refresh', 'zstdRejected', 'stale'])
  assert.doesNotMatch(JSON.stringify(diag), /fixture|resp-1|renewed|压缩后的完整历史/)
  assert.deepEqual([http.length, sockets.length], [3, 2])
})

test('Codex handshake fallback stops after a second 415 even with compression enabled', zstd, async t => {
  const { run, control, http, sockets } = await recovery(t, () => new Response(null, { status: 415 }))
  control.handshake = false
  await assert.rejects(run(start), { code: 'HTTP_415' })
  assert.equal(sockets.length, 0)
  assert.deepEqual(http.map(h => h.encoding), ['zstd', null])
  assert.equal(http[0].json, http[1].json)
})

test('Codex socket close never replays; next call falling back via 415 stops at partial SSE output', zstd, async t => {
  const { run, chunks, control, http, sockets, adapter } = await recovery(t, n => n === 1 ? new Response(null, { status: 415 }) : sse(delta))
  control.frames = [delta]
  control.close = true
  await assert.rejects(run(start), { code: 'STREAM_CLOSED' })
  assert.deepEqual([sockets.length, http.length], [1, 0])
  const check = { ...start, messages: [user('check-progress')] }
  await assert.rejects(run(check), { code: 'STREAM_CLOSED' })
  assert.equal(sockets.length, 1)
  assert.deepEqual(http.map(h => h.encoding), ['zstd', null])
  assert.equal(http[0].json, http[1].json)
  assert.deepEqual(JSON.parse(http[1].json).input, [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'check-progress' }] }])
  assert.equal(chunks.filter(c => c.type === 'text-delta').length, 1)
  assert.equal(chunks.some(c => c.type === 'finish'), false)
  const { recent } = adapter.diagnostics()!
  assert.deepEqual(recent.map(event => event.kind), ['failure', 'zstdRejected', 'bypass', 'closed'])
  assert.equal(recent[0].code, 'STREAM_CLOSED')
})

test('Codex settles a suspended SSE attempt immediately when the adapter is unloaded', async t => {
  const { adapter, metrics } = await recovery(t, () => sse(delta, done))
  const { sessionId: _, ...sseOnly } = start
  const reader = adapter.streamAccount(sseOnly, 'a')[Symbol.asyncIterator]()
  await reader.next()
  assert.equal(adapter.diagnostics()?.last?.kind, 'sse')
  assert.equal(adapter.diagnostics()?.last?.outcome, 'pending')
  adapter.dispose()
  assert.equal(adapter.diagnostics()?.last?.outcome, 'failed')
  assert.equal(metrics.snapshot().failed, 1)
  await reader.return?.()
  assert.equal(metrics.snapshot().failed, 1)
})

test('Codex cancellation at Zstd rejection after a stale ID prevents any plain replay', zstd, async t => {
  const controller = new AbortController()
  const { run, control, http, sockets } = await recovery(t, () => {
    controller.abort()
    return new Response(null, { status: 415 })
  })
  await run(start)
  control.frames = [stale]
  await assert.rejects(run({ ...next, signal: controller.signal }), { code: 'ABORTED' })
  assert.equal(sockets.length, 2)
  assert.equal(sockets[1].previous_response_id, 'resp-1')
  assert.deepEqual(http.map(h => h.encoding), ['zstd'])
})
