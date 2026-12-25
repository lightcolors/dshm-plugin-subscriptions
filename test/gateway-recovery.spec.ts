import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WebSocket } from 'undici'
import { LlmError, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { CodexSockets } from '../src/providers/codex-websocket.js'
import { httpLlmError, idleWatchdog } from '../src/providers/common.js'
import { classifyPoolFailure } from '../src/providers/pool-health.js'
import { streamResponses } from '../src/translate/responses.js'
import { isolatedProxyHome } from './isolated-proxy-home.js'

async function failed(stream: AsyncIterable<StreamChunk>): Promise<LlmError> {
  try {
    for await (const chunk of stream) assert.fail(`unexpected ${chunk.type}`)
  } catch (error) {
    assert.ok(error instanceof LlmError)
    return error
  }
  assert.fail('expected an in-band failure')
}

async function both(event: unknown) {
  const frame = JSON.stringify(event)
  const sse = await failed(streamResponses(new Response(`data: ${frame}\n\n`).body!))
  const peer = {
    readyState: WebSocket.OPEN as number,
    onmessage: undefined as ((e: { data: string }) => void) | undefined,
    send() { this.onmessage?.({ data: frame }) },
    close() { this.readyState = WebSocket.CLOSED },
  }
  const sockets = new CodexSockets(false, () => peer as unknown as WebSocket)
  const watchdog = idleWatchdog(undefined, 1000)
  try {
    const ws = await failed(sockets.stream('https://fixture.invalid', 'a', { 'session-id': 's' }, { input: [] }, watchdog))
    return [sse, ws]
  } finally {
    watchdog.stop()
    sockets.dispose()
  }
}

for (const [status, code] of [[429, 'RATE_LIMIT'], [502, 'SERVER'], [503, 'SERVER'], [504, 'TIMEOUT']] as const) {
  test(`HTTP ${status} and equivalent SSE / WebSocket failures preserve retry and cooldown scope`, async t => {
    await isolatedProxyHome(t)
    const headers = { 'Retry-After': '120' }
    const http = await httpLlmError(new Response(null, { status, headers }), 'fixture')
    const error = { code: status === 429 ? 'rate_limit_exceeded' : 'server_error', message: 'private' }
    const flat = await both({ type: 'error', status, headers, error })
    const nested = await both({ type: 'response.failed', status_code: status, response: { error: {
      ...error, headers: { 'Retry-After-Ms': '120000', 'retry-after': '5' },
    } } })
    for (const failure of [http, ...flat, ...nested]) {
      assert.equal(failure.code, code)
      assert.equal(failure.failure.status, status)
      assert.equal(failure.failure.providerRetryAfterMs, 122_000)
      assert.doesNotMatch(failure.message, /private/)
      assert.deepEqual(classifyPoolFailure(failure, 'codex'), {
        action: 'switch', scope: status === 429 ? 'account' : 'member', cooldownMs: 122_000, reason: code,
      })
    }
  })
}

test('streamed 429 honors the subscription window; a 503 ignores unrelated rollover metadata', async t => {
  await isolatedProxyHome(t)
  const now = 1_800_000_000_000
  t.mock.method(Date, 'now', () => now)
  for (const status of [429, 503]) {
    const headers = { 'Retry-After': new Date(now + 20_000).toUTCString() }
    for (const failure of await both({ type: 'error', status, headers, error: { resets_in_seconds: 120 } })) {
      assert.equal(failure.failure.providerRetryAfterMs, status === 429 ? 122_000 : 22_000)
    }
  }
})

test('plain overload delays keep their units, malformed hints leave the transient default intact', async t => {
  await isolatedProxyHome(t)
  for (const failure of await both({ type: 'error', error: { code: 'server_is_overloaded', headers: { 'retry-after-ms': 9876 } } })) {
    assert.equal(failure.failure.providerRetryAfterMs, 9876)
  }
  for (const failure of await both({ type: 'error', status: 504, headers: { 'Retry-After': '-5', 'retry-after-ms': '9e99' } })) {
    assert.equal(failure.failure.providerRetryAfterMs, undefined)
    assert.deepEqual(classifyPoolFailure(failure, 'codex'), { action: 'switch', scope: 'member', cooldownMs: 60_000, reason: 'TIMEOUT' })
  }
})
