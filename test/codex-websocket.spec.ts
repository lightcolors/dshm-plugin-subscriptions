import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test, type TestContext } from 'node:test'
import { getGlobalDispatcher, ProxyAgent, WebSocket, type Dispatcher } from 'undici'
import { LlmError, MessageId, ReasoningEffortId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '../src/compat.js'
import { proxySetConfig } from '../src/http.js'
import { AccountTokenManager } from '../src/providers/accounts.js'
import { CODEX_API_URL, CodexAdapter } from '../src/providers/codex.js'
import { CodexMetrics } from '../src/providers/codex-metrics.js'
import { CodexSockets, type CodexTransport } from '../src/providers/codex-websocket.js'
import { deterministicSessionId, idleWatchdog } from '../src/providers/common.js'
import { isolatedProxyHome } from './isolated-proxy-home.js'
import './keep-alive.js'

const sid = (id: string) => id as NonNullable<GenerateOptions['sessionId']>
const user = (text: string) => ({ role: 'user' as const, content: [{ type: 'text' as const, text }] })
const source = { kind: 'model' as const, provider: 'codex', model: 'test' }
const first: GenerateOptions = { provider: 'codex', model: 'test', sessionId: sid('one'), messages: [user('hello')] }
const next: GenerateOptions = { ...first, messages: [user('hello'), {
  role: 'assistant', id: MessageId('answer'), source, content: [{ type: 'text', text: 'ok' }],
}, user('continue')] }
const delta = { type: 'response.output_text.delta', delta: 'ok' }
const completed = { type: 'response.completed', response: {
  id: 'response-1', status: 'completed', usage: { input_tokens: 5, output_tokens: 1 },
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
} }
const success = [delta, completed]
const stale = { type: 'error', error: { code: 'previous_response_not_found' } }

class Peer {
  readyState = WebSocket.CONNECTING as number
  onopen?: () => void
  onclose?: () => void
  onerror?: () => void
  onmessage?: (event: { data: unknown }) => void
  constructor(readonly send: (payload: string) => void) {}
  close() { this.readyState = WebSocket.CLOSED; this.onclose?.() }
  emit(event: unknown) { this.onmessage?.({ data: typeof event === 'string' ? event : JSON.stringify(event) }) }
}

async function fixture(t: TestContext, transport: CodexTransport = 'websocket-cached', timeout = 5000) {
  await isolatedProxyHome(t)
  const credentials = { accessToken: 'synthetic', refreshToken: 'fixture', expiresAt: Date.now() + 3600000, accountId: 'org' }
  const tokens = new AccountTokenManager({
    provider: 'codex', displayName: 'Fixture',
    makeOptions: () => ({ preemptMs: 0, refresh: async () => credentials, isPermanent: () => false }),
    io: { list: async () => [{ key: 'a', session: credentials }], get: async () => credentials,
      save: async () => {}, remove: async () => {} },
  })
  const http: RequestInit[] = []
  const peers: Peer[] = []
  const openings: { url: string; headers: Record<string, string>; dispatcher: Dispatcher }[] = []
  const sent: { input: unknown[]; previous_response_id?: string; type: string; store: boolean; stream: boolean }[] = []
  const behavior = {
    speed: (): boolean | Promise<boolean> => false,
    handshake: (peer: Peer) => { peer.readyState = WebSocket.OPEN; peer.onopen?.() },
    reply: (peer: Peer) => { for (const event of success) peer.emit(event) },
  }
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, CODEX_API_URL)
    http.push(init)
    return new Response(success.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''))
  })
  const metrics = new CodexMetrics()
  const adapter = new CodexAdapter({
    tokens, models: [], streamIdleTimeoutMs: timeout, discovery: false, transport, metrics,
    speedFor: () => behavior.speed(),
    openSocket: (url, headers, dispatcher) => {
      openings.push({ url, headers, dispatcher })
      const peer = new Peer(payload => { sent.push(JSON.parse(payload)); behavior.reply(peer) })
      peers.push(peer)
      queueMicrotask(() => behavior.handshake(peer))
      return peer as unknown as WebSocket
    },
  })
  t.after(() => adapter.dispose())
  const run = async (opts = first, account = 'a') => {
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.streamAccount(opts, account)) chunks.push(chunk)
    return chunks
  }
  return { adapter, run, behavior, credentials, sent, http, peers, openings, metrics }
}

test('Codex cached socket uses one handshake, deltas and store:false; usage still precedes finish', async t => {
  const { run, sent, http, openings, peers } = await fixture(t)
  const chunks = await run()
  assert.deepEqual(chunks.slice(-2), [{ type: 'usage', usage: { inputTokens: 5, outputTokens: 1 } },
    { type: 'finish', reason: { kind: 'stop' } }])
  await run(next)
  assert.equal(http.length, 0)
  assert.equal(openings.length, 1)
  assert.equal(openings[0].url, 'wss://chatgpt.com/backend-api/codex/responses')
  const h = new Headers(openings[0].headers)
  assert.equal(h.get('openai-beta'), 'responses_websockets=2026-02-06')
  assert.equal(h.get('authorization'), 'Bearer synthetic')
  assert.equal(h.get('chatgpt-account-id'), 'org')
  assert.equal(h.get('session-id'), deterministicSessionId('one'))
  assert.equal(h.get('x-client-request-id'), h.get('session-id'))
  for (const header of ['accept', 'content-type', 'content-encoding']) assert.equal(h.has(header), false)
  assert.deepEqual(sent.map(v => [v.type, v.store, v.stream, v.previous_response_id]), [
    ['response.create', false, true, undefined], ['response.create', false, true, 'response-1'],
  ])
  assert.deepEqual(sent[1].input, [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'continue' }] }])
  peers[0].emit(delta) // Unexpected frames while idle must never reach the next turn.
  assert.equal(peers[0].readyState, WebSocket.CLOSED)
})

test('Codex plain websocket reuses the connection but not previous_response_id', async t => {
  const { run, sent, peers, behavior } = await fixture(t, 'websocket')
  behavior.reply = peer => { peer.emit(delta); peer.emit({ ...completed, type: 'response.done' }) }
  await run(); await run(next)
  assert.equal(peers.length, 1)
  assert.equal(sent[1].input.length, 3)
  assert.equal(sent[1].previous_response_id, undefined)
})

test('Codex third turn continues from the second response ID but still validates the entire history', async t => {
  const { run, sent, behavior, peers } = await fixture(t)
  let sequence = 0
  behavior.reply = peer => {
    const id = `resp-${++sequence}`
    peer.emit({ type: 'response.created', response: { id } })
    peer.emit(delta)
    peer.emit({ ...completed, response: { ...completed.response, id } })
  }
  const third: GenerateOptions = { ...first, messages: [...next.messages, next.messages[1], user('last')] }
  await run(); await run(next); await run(third)
  await run({ ...first, messages: [user('edited'), ...third.messages.slice(1), next.messages[1], user('more')] })
  assert.equal(peers.length, 1)
  assert.deepEqual(sent.map(r => [r.previous_response_id, r.input.length]), [
    [undefined, 1], ['resp-1', 1], ['resp-2', 1], [undefined, 7],
  ])
})

test('Codex ambiguous or unrepresentable outputs cannot create cached continuations', async t => {
  const { run, sent, behavior, peers } = await fixture(t)
  for (const response of [
    { output: completed.response.output }, { id: 'r', output: [] }, { id: 'r', output: [{ type: 'reasoning' }] },
    { id: 'r', output: [{ type: 'web_search_call' }, ...completed.response.output] },
  ]) {
    behavior.reply = p => { p.emit(delta); p.emit({ type: 'response.completed', response }) }
    await run(); await run(next)
    assert.equal(sent.at(-1)?.previous_response_id, undefined)
    assert.equal(sent.at(-1)?.input.length, 3)
  }
  behavior.reply = p => { for (const event of [...success, delta]) p.emit(event) }
  await run()
  assert.equal(peers.at(-1)?.readyState, WebSocket.CLOSED)
})

test('Codex keeps session-less and auxiliary calls off the websocket', async t => {
  const { run, openings, http } = await fixture(t)
  const { sessionId: _id, ...noId } = first
  await run(noId)
  await run({ ...first, purpose: 'session-title' as NonNullable<GenerateOptions['purpose']> })
  assert.equal(openings.length, 0)
  assert.equal(http.length, 2)
})

test('Codex cached socket matches full settings, history and the previous output before sending a delta', async t => {
  const { run, sent } = await fixture(t)
  for (const change of [
    { system: 'new instructions' }, { reasoningEffort: ReasoningEffortId('high') },
    { tools: [{ name: 'read', description: 'example', parameters: {} }] },
    { messages: [user('edit'), ...next.messages.slice(1)] }, { messages: [user('hello'), user('missing'), user('continue')] },
  ]) {
    await run(); await run({ ...next, ...change })
    assert.equal(sent.at(-1)?.previous_response_id, undefined)
    assert.equal(sent.at(-1)?.input.length, 3)
  }
})

test('Codex incremental tool result is paired after full-body reconciliation and never replays reasoning text', async t => {
  const { run, behavior, sent } = await fixture(t)
  const callId = ToolCallId('call-1')
  const call = { type: 'function_call', id: 'wire-id', call_id: callId, name: 'read', arguments: '{}' }
  behavior.reply = peer => {
    peer.emit({ type: 'response.output_item.added', item: call })
    peer.emit({ type: 'response.output_item.done', item: call })
    peer.emit({ type: 'response.completed', response: { id: 'tool-response', output: [{ type: 'reasoning' }, call] } })
  }
  assert.deepEqual((await run()).at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
  await run({ ...first, messages: [user('hello'), {
    id: MessageId('assistant'), role: 'assistant', source, content: [
      { type: 'reasoning', text: 'private' }, { type: 'tool-call', id: callId, name: 'read', arguments: '{}' },
    ],
  }, { id: MessageId('result'), role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId,
    content: [{ type: 'text', text: 'file contents' }] }] })
  assert.equal(sent[1].previous_response_id, 'tool-response')
  assert.deepEqual(sent[1].input, [{ type: 'function_call_output', call_id: callId, output: 'file contents' }])
})

test('Codex separates accounts, sessions, models, token changes and logouts', async t => {
  const { run, sent, credentials, adapter, peers } = await fixture(t)
  await run(); await run(next, 'b'); await run({ ...next, sessionId: sid('two') }); await run({ ...next, model: 'other' })
  credentials.accessToken = 'rotated'
  await run(next)
  assert.equal(peers.length, 5)
  assert.equal(peers[0].readyState, WebSocket.CLOSED)
  assert.ok(sent.every(request => !request.previous_response_id))
  adapter.clearConnections('a')
  assert.equal(peers[1].readyState, WebSocket.OPEN)
  assert.ok(peers.slice(2).every(peer => peer.readyState === WebSocket.CLOSED))
  adapter.dispose()
  assert.equal(peers[1].readyState, WebSocket.CLOSED)
  await assert.rejects(run(), { code: 'ABORTED' })
})

test('Codex separates session keys even when one equals the other mapped header UUID', async t => {
  const { run, openings } = await fixture(t)
  await run(); await run({ ...next, sessionId: sid(deterministicSessionId('one')) })
  assert.equal(openings.length, 2)
  assert.equal(openings[0].headers['session-id'], openings[1].headers['session-id'])
})

test('Codex bounds the pool to eight sockets and expires idle leases at one minute', async t => {
  const { run, peers, http } = await fixture(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (let i = 0; i < 9; i++) await run({ ...first, sessionId: sid(String(i)) })
  assert.equal(peers.length, 9)
  assert.equal(peers[0].readyState, WebSocket.CLOSED)
  t.mock.timers.tick(59_999)
  assert.equal(peers.filter(p => p.readyState === WebSocket.OPEN).length, 8)
  t.mock.timers.tick(1)
  assert.ok(peers.every(p => p.readyState === WebSocket.CLOSED))
  assert.equal(http.length, 0)
})

test('Codex handshake timeout falls back before send and never waits out the full stream timeout', async t => {
  const { run, behavior, peers, sent, http } = await fixture(t, 'websocket', 60_000)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  behavior.handshake = () => t.mock.timers.tick(5_000)
  await run()
  assert.equal(peers[0].readyState, WebSocket.CLOSED)
  assert.equal(sent.length, 0)
  assert.equal(http.length, 1)
})

test('Codex proxy change cannot reuse the previous direct connection, bypass returns to host dispatcher', async t => {
  const { run, openings, sent } = await fixture(t)
  const url = 'http://127.0.0.1:1'
  await run()
  await proxySetConfig({ enabled: true, url })
  await run(next)
  await proxySetConfig({ enabled: true, url, bypass: ['chatgpt.com'] })
  await run()
  assert.equal(openings[0].dispatcher, getGlobalDispatcher())
  assert.ok(openings[1].dispatcher instanceof ProxyAgent)
  assert.equal(openings[2].dispatcher, getGlobalDispatcher())
  assert.equal(sent[1].previous_response_id, undefined)
})

test('Codex reverts to a full SSE request only for failed handshake or first-frame stale ID rejection', async t => {
  const { run, behavior, sent, http, openings, metrics } = await fixture(t)
  await run()
  behavior.reply = peer => peer.emit(stale)
  await run(next)
  assert.equal(sent[1].previous_response_id, 'response-1')
  behavior.handshake = peer => peer.close()
  await run(next)
  assert.equal(http.length, 2)
  const total = metrics.snapshot()
  // A rejected delta counts once, an unsuccessful upgrade sent no application payload.
  assert.deepEqual([total.requests, total.sse, total.websocket, total.incremental, total.failed, total.usageReports], [4, 2, 2, 1, 1, 3])
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
  const sse = Buffer.byteLength(String(http[0].body))
  assert.equal(total.sentBytes, size(sent[0]) + size(sent[1]) + 2 * sse)
  assert.equal(total.baselineBytes, size(sent[0]) + size({ type: 'response.create', ...JSON.parse(String(http[0].body)) }) + 2 * sse)
  assert.ok(total.baselineBytes > total.sentBytes)
  for (const [i, request] of http.entries()) {
    const headers = new Headers(request.headers)
    assert.equal(headers.get('session-id'), openings[i].headers['session-id'])
    assert.equal(headers.has('openai-beta'), false)
    const full = JSON.parse(String(request.body))
    assert.equal(full.input.length, 3)
    assert.equal(full.previous_response_id, undefined)
    assert.equal(full.type, undefined)
  }
})

test('Codex never sends an HTTP fallback on ambiguous close, partial stream, bad JSON or provider failure', async t => {
  const { run, behavior, http, peers } = await fixture(t)
  for (const [reply, code] of [
    [(p: Peer) => p.close(), 'STREAM_CLOSED'], [(p: Peer) => { p.emit(delta); p.close() }, 'STREAM_CLOSED'],
    [(p: Peer) => p.emit('not-json private'), 'MALFORMED_RESPONSE'], [(p: Peer) => p.emit(stale), 'SERVER'],
    [(p: Peer) => p.emit(' '.repeat(4 * 1024 * 1024) + JSON.stringify(delta)), 'MALFORMED_RESPONSE'],
    [(p: Peer) => p.emit({ type: 'response.completed', response: { output: [null] } }), 'MALFORMED_RESPONSE'],
    [(p: Peer) => { p.emit({ type: 'response.created', response: { id: 'other' } }); p.emit(completed) }, 'MALFORMED_RESPONSE'],
    [(p: Peer) => p.emit({ type: 'error', status: 400, error: { message: 'private' } }), 'HTTP_400'],
    [(p: Peer) => p.emit({ type: 'error', status_code: 401 }), 'AUTH'],
    [(p: Peer) => p.emit({ type: 'error', status: 400, code: 'context_window_exceeded' }), 'CONTEXT_WINDOW_EXCEEDED'],
    [(p: Peer) => p.emit({ type: 'response.done', response: { status: 'failed' } }), 'SERVER'],
  ] as const) {
    behavior.reply = reply
    await assert.rejects(run(), (error: Error & { code: string }) => error.code === code && !error.message.includes('private'))
  }
  assert.equal(http.length, 0)
  assert.ok(peers.every(p => p.readyState === WebSocket.CLOSED))
})

test('Codex subscription limits prefer the rejected window to a short retry hint', async t => {
  const { run, behavior, http } = await fixture(t)
  for (const [event, wait] of [
    [{ type: 'error', status: 429, headers: { 'retry-after': '3' }, error: { resets_in_seconds: 60 } }, 62_000],
    [{ type: 'response.failed', response: { error: { code: 'usage_limit_reached', resets_in_seconds: 10 } } }, 12_000],
    [{ type: 'error', code: 'rate_limit_exceeded', headers: { 'retry-after-ms': '1500' } }, 3_500],
  ] as const) {
    behavior.reply = p => p.emit(event)
    await assert.rejects(run(), error => error instanceof LlmError && error.code === 'RATE_LIMIT'
      && error.failure.providerRetryAfterMs === wait)
  }
  assert.equal(http.length, 0)
})

test('Codex never falls back after receiving output even for a stale ID error', async t => {
  const { run, behavior, sent, http } = await fixture(t)
  await run()
  behavior.reply = p => { p.emit(delta); p.emit(stale) }
  await assert.rejects(run(next), { code: 'SERVER' })
  assert.equal(sent[1].previous_response_id, 'response-1')
  assert.equal(http.length, 0)
})

test('Codex abort while the reader is suspended or stop before finish drops the socket immediately', async t => {
  const { adapter, run, sent, peers } = await fixture(t)
  const controller = new AbortController()
  const it = adapter.streamAccount({ ...first, signal: controller.signal }, 'a')[Symbol.asyncIterator]()
  await it.next()
  controller.abort()
  assert.equal(peers[0].readyState, WebSocket.CLOSED)
  await assert.rejects(it.next(), { code: 'ABORTED' })
  for await (const chunk of adapter.streamAccount(first, 'a')) {
    if (chunk.type === 'usage') break
  }
  assert.equal(peers[1].readyState, WebSocket.CLOSED)
  await run(next)
  assert.equal(sent[2].previous_response_id, undefined)
})

test('Codex concurrent turns cannot steal the active stream; closing a reader drops its socket', async t => {
  const { adapter, run, http, peers, sent, behavior } = await fixture(t)
  behavior.reply = peer => peer.emit(delta)
  const it = adapter.streamAccount(first, 'a')[Symbol.asyncIterator]()
  assert.equal((await it.next()).done, false)
  await run(next)
  assert.equal(http.length, 1)
  assert.equal(sent.length, 1)
  await it.return?.()
  assert.equal(peers[0].readyState, WebSocket.CLOSED)
})

test('Codex logout during preparation invalidates only the affected account before any send', async t => {
  const { adapter, run, behavior, http, peers } = await fixture(t)
  behavior.speed = () => { adapter.clearConnections('a'); return false }
  await assert.rejects(run(), { code: 'ABORTED' })
  assert.equal(peers.length, 0)
  await run(first, 'b')
  assert.equal(peers.length, 1)
  assert.equal(http.length, 0)
})

test('Codex cancellation releases a pending settings lookup without opening either transport', async t => {
  const { adapter, run, behavior, peers, http, metrics } = await fixture(t)
  behavior.speed = () => new Promise<boolean>(() => queueMicrotask(() => adapter.clearConnections('a')))
  await assert.rejects(run(), { code: 'ABORTED' })
  assert.deepEqual([peers.length, http.length, metrics.snapshot().requests], [0, 0, 0])
})

test('Codex abort during handshake, logout during read and idle timeout all release the lease without replay', async t => {
  const { adapter, run, behavior, http, peers } = await fixture(t, 'websocket', 100)
  const original = behavior.handshake
  const controller = new AbortController()
  behavior.handshake = () => controller.abort()
  await assert.rejects(run({ ...first, signal: controller.signal }), { code: 'ABORTED' })
  behavior.handshake = original
  behavior.reply = () => adapter.clearConnections('a')
  await assert.rejects(run(), { code: 'ABORTED' })
  behavior.reply = () => {}
  await assert.rejects(run(), { code: 'TIMEOUT' })
  assert.equal(http.length, 0)
  assert.ok(peers.every(p => p.readyState === WebSocket.CLOSED))
})

test('Codex native undici websocket upgrades on loopback with headers and reads actual text and binary frames', async t => {
  await isolatedProxyHome(t)
  const server = createServer()
  let auth: string | undefined
  let beta: string | undefined
  server.on('upgrade', (req, socket) => {
    auth = req.headers.authorization
    beta = String(req.headers['openai-beta'])
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    socket.once('data', () => {
      for (const [opcode, event] of [[0x81, delta], [0x82, { type: 'response.done', response: { status: 'completed' } }]] as const) {
        const payload = Buffer.from(JSON.stringify(event))
        socket.write(Buffer.concat([Buffer.from([opcode, payload.length]), payload]))
      }
      socket.once('data', () => socket.destroy())
    })
    socket.on('error', () => socket.destroy())
    t.after(() => socket.destroy())
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const sockets = new CodexSockets(false)
  const watchdog = idleWatchdog(undefined, 5000)
  try {
    const stream = sockets.stream(`ws://127.0.0.1:${address.port}/responses`, 'a',
      { authorization: 'Bearer fixture', 'session-id': 'test-session' }, { model: 'local', input: [] }, watchdog)
    const chunks: StreamChunk[] = []
    for await (const chunk of stream) chunks.push(chunk)
    assert.equal(auth, 'Bearer fixture')
    assert.equal(beta, 'responses_websockets=2026-02-06')
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  } finally {
    watchdog.stop()
    sockets.dispose()
    server.close()
  }
})
