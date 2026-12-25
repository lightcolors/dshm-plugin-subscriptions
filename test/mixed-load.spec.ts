import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as yieldLoop } from 'node:timers/promises'
import { WebSocket } from 'undici'
import { MessageId, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { AccountTokenManager } from '../src/providers/accounts.js'
import { CODEX_API_URL, CodexAdapter } from '../src/providers/codex.js'
import { CodexMetrics } from '../src/providers/codex-metrics.js'
import { CopilotReplay } from '../src/providers/copilot-replay.js'
import { isolatedProxyHome } from './isolated-proxy-home.js'
import './keep-alive.js'

// Run the compiled spec alone with --expose-gc and SUBSCRIPTIONS_SOAK_ROUNDS=2000
// for heap samples. CI checks deterministic resource invariants, not noisy heap deltas.
test('mixed load: concurrent routes, continuation, SSE spillover, large bodies, retries and disposal', async t => {
  await isolatedProxyHome(t)
  const rounds = Number(process.env.SUBSCRIPTIONS_SOAK_ROUNDS ?? 12)
  assert.ok(Number.isSafeInteger(rounds) && rounds >= 10 && rounds <= 100000)
  const sessions = ['a', 'b', 'c', 'd'].map(accountId => ({ accountId, accessToken: `test-${accountId}`,
    refreshToken: 'synthetic', expiresAt: Date.now() + 86_400_000 }))
  const tokens = new AccountTokenManager({ provider: 'codex', displayName: 'Test',
    makeOptions: () => ({ preemptMs: 0, refresh: async () => assert.fail('unexpected refresh'), isPermanent: () => false }),
    io: { list: async () => sessions.map(session => ({ key: session.accountId, session })),
      get: async key => sessions.find(s => s.accountId === key), save: async () => {}, remove: async () => {} },
  })
  const delta = JSON.stringify({ type: 'response.output_text.delta', delta: 'ok' })
  const end = JSON.stringify({ type: 'response.completed', response: { id: 'fixture', status: 'completed',
    usage: { input_tokens: 3, output_tokens: 1 },
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
  } })
  let opened = 0, closed = 0, peak = 0, compressed = 0, rejected = 0
  class Peer {
    readyState = Number(WebSocket.CONNECTING)
    onopen?: () => void
    onclose?: () => void
    onmessage?: (event: { data: string }) => void
    constructor() {
      opened++
      peak = Math.max(peak, opened - closed)
      queueMicrotask(() => { this.readyState = WebSocket.OPEN; this.onopen?.() })
    }
    send() { this.onmessage?.({ data: delta }); this.onmessage?.({ data: end }) }
    close() {
      if (this.readyState === WebSocket.CLOSED) return
      closed++
      this.readyState = WebSocket.CLOSED
      this.onclose?.()
    }
  }
  // Use a plain replacement rather than a mock that retains every request and response.
  const fetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), CODEX_API_URL)
    if (new Headers(init?.headers).get('content-encoding') === 'zstd' && ++compressed % 5 === 0) {
      rejected++
      return new Response('', { status: 415 })
    }
    return new Response(`data: ${delta}\n\ndata: ${end}\n\n`)
  }
  t.after(() => { globalThis.fetch = fetch })
  const metrics = new CodexMetrics()
  const adapter = new CodexAdapter({ tokens, models: [], streamIdleTimeoutMs: 10000, discovery: false,
    transport: 'websocket-cached', metrics, requestZstd: true, openSocket: () => new Peer() as unknown as WebSocket })
  const replay = new CopilotReplay()
  t.after(() => { adapter.dispose(); replay.clear() })
  const user = (text: string) => ({ role: 'user' as const, content: [{ type: 'text' as const, text }] })
  const run = async (id: string, account: string, text: string, next = false) => {
    const messages: GenerateOptions['messages'] = next ? [user(text), {
      role: 'assistant', id: MessageId('answer'), source: { kind: 'model', provider: 'codex', model: 'test' },
      content: [{ type: 'text', text: 'ok' }],
    }, user('continue')] : [user(text)]
    const opts = { provider: 'codex', model: 'test', sessionId: id as NonNullable<GenerateOptions['sessionId']>, messages }
    let finished = 0
    for await (const chunk of adapter.streamAccount(opts, account)) if (chunk.type === 'finish') finished++
    assert.equal(finished, 1)
  }
  const samples: number[] = []
  const large = 'x'.repeat(32768)
  const start = performance.now()
  for (let i = 0; i < rounds; i++) {
    const route = (k: number) => `session-${i}-${k}`
    const account = (k: number) => sessions[k % sessions.length].accountId
    await Promise.all(Array.from({ length: 12 }, (_, k) => run(route(k), account(k), k < 8 ? `turn-${i}` : large)))
    await Promise.all(Array.from({ length: 8 }, (_, k) => run(route(k), account(k), `turn-${i}`, true)))
    for (let j = 0; j < 4; j++) {
      replay.capture(`scope-${i % 32}`, [`${i}-${j}`, `alias-${i}-${j}`], [{ type: 'reasoning', encrypted_content: `${i}-${j}-${large}` }])
    }
    assert.ok(replay.retainedBytes <= 16 * 1024 * 1024)
    const state = adapter.diagnostics()!
    assert.ok(state.recent.length <= 12 && state.openSockets <= 8)
    assert.equal(state.openSockets, opened - closed)
    if ((i + 1) % Math.ceil(rounds / 10) === 0) {
      await yieldLoop()
      if (global.gc) { global.gc(); samples.push(process.memoryUsage().heapUsed) }
    }
  }
  const totals = metrics.snapshot()
  const retained = replay.retainedBytes
  adapter.dispose()
  replay.clear()
  assert.equal(opened, closed)
  assert.equal(peak, 8)
  assert.equal(replay.retainedBytes, 0)
  assert.equal(adapter.diagnostics()?.openSockets, 0)
  assert.equal(totals.usageReports, rounds * 20)
  assert.equal(totals.requests, rounds * 20 + rejected)
  assert.equal(totals.failed, rejected)
  assert.equal(totals.incremental, rounds * 8)
  assert.equal(adapter.diagnostics()?.zstdRejected, rejected)
  if (process.env.SUBSCRIPTIONS_SOAK_ROUNDS) {
    await yieldLoop()
    global.gc?.()
    t.diagnostic(JSON.stringify({ rounds, ms: Math.round(performance.now() - start), opened, closed, peak, compressed,
      rejected, retained, totals, heapAfterGC: samples, afterDispose: process.memoryUsage().heapUsed }))
  }
})
