/**
 * Request-body construction for the two Responses-wire providers: the tool
 * trio (`tools` / `tool_choice` / `parallel_tool_calls`) must render together
 * or not at all. These offline tests verify emitted requests, not the
 * acceptance policy of a live provider endpoint.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as zlib from 'node:zlib'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { codexRequestBody, CodexAdapter, CODEX_API_URL } from '../src/providers/codex.js'
import { CodexMetrics } from '../src/providers/codex-metrics.js'
import { grokRequestBody, GrokAdapter, GROK_API_URL } from '../src/providers/grok.js'
import { copilotResponsesRequestBody } from '../src/providers/copilot.js'
import { AccountTokenManager } from '../src/providers/accounts.js'
import { toResponsesInput } from '../src/translate/responses.js'
import { isolatedProxyHome } from './isolated-proxy-home.js'

const TOOL = {
  name: 'echo',
  description: 'echo',
  parameters: { type: 'object', properties: {} },
}

function options(tools?: GenerateOptions['tools']): GenerateOptions {
  return {
    provider: 'grok',
    model: 'grok-4.20-0309-non-reasoning',
    messages: [],
    system: 'judge',
    maxTokens: 16,
    ...tools === undefined ? {} : { tools },
  }
}

const resolved = toResponsesInput([], 'judge')

test('Responses providers preserve optional escalation fields and apply strict opt-out only where intended', () => {
  const parameters = {
    type: 'object',
    properties: {
      command: { type: 'string' },
      description: { type: 'string' },
      sandbox_permissions: { type: 'string', enum: ['workspace-write', 'danger-full-access'] },
      justification: { type: 'string' },
    },
    required: ['command', 'description'],
  }
  const original = structuredClone(parameters)
  const tool = { name: 'bash', description: 'Run a command', parameters }
  const request = options([tool])
  const bodies = [
    ['codex', codexRequestBody(request, resolved, false)],
    ['copilot', copilotResponsesRequestBody(request, resolved)],
    ['grok', grokRequestBody(request, resolved)],
  ] as const
  for (const [provider, body] of bodies) {
    const [mapped] = body.tools as Record<string, unknown>[]
    assert.deepEqual(mapped.parameters, original, `${provider}: preserve optional, non-nullable fields`)
    assert.deepEqual(mapped, {
      type: 'function', name: 'bash', description: 'Run a command', parameters: original,
      ...provider === 'grok' ? {} : { strict: false },
    }, `${provider}: strict policy belongs to the provider`)
  }
  assert.deepEqual(parameters, original, 'request assembly must not mutate the harness schema')
})

test('grok: tool-less request carries no tool_choice / parallel_tool_calls', () => {
  const body = grokRequestBody(options(), resolved)
  assert.equal(body.tool_choice, undefined)
  assert.equal(body.parallel_tool_calls, undefined)
  assert.equal(body.tools, undefined)
})

test('grok: request with tools keeps the whole trio', () => {
  const body = grokRequestBody(options([TOOL]), resolved)
  assert.equal(body.tool_choice, 'auto')
  assert.equal(body.parallel_tool_calls, true)
  assert.equal((body.tools as unknown[]).length, 1)
})

test('grok: empty tools array counts as tool-less', () => {
  const body = grokRequestBody(options([]), resolved)
  assert.equal(body.tool_choice, undefined)
  assert.equal(body.parallel_tool_calls, undefined)
  assert.equal(body.tools, undefined)
})

test('codex: tool-less request carries no tool_choice / parallel_tool_calls', () => {
  const body = codexRequestBody(options(), resolved, false)
  assert.equal(body.tool_choice, undefined)
  assert.equal(body.parallel_tool_calls, undefined)
  assert.equal(body.tools, undefined)
})

test('codex: request with tools keeps the whole trio', () => {
  const body = codexRequestBody(options([TOOL]), resolved, false)
  assert.equal(body.tool_choice, 'auto')
  assert.equal(body.parallel_tool_calls, true)
  assert.equal((body.tools as unknown[]).length, 1)
})

test('codex: tool controls and orphan-call repair coexist for every tools shape', () => {
  for (const tools of [undefined, [], [TOOL]]) {
    const input = [{ type: 'function_call', call_id: 'call_missing', name: 'echo', arguments: '{}' }]
    const body = codexRequestBody(options(tools), { input }, false)
    const repaired = body.input as Record<string, unknown>[]
    assert.equal(repaired.length, 2)
    assert.equal(repaired[1].call_id, 'call_missing')
    assert.match(String(repaired[1].output), /outcome is unknown/)
    assert.equal(input.length, 1, 'request repair must not mutate history')
    assert.equal(body.tool_choice, tools?.length ? 'auto' : undefined)
    assert.equal(body.parallel_tool_calls, tools?.length ? true : undefined)
    assert.equal(body.tools === undefined, !tools?.length)
  }
})

const zstdAvailable = typeof zlib.zstdCompress === 'function' && typeof zlib.zstdDecompressSync === 'function'
const largePrompt = '压缩验证 '.repeat(4096)

function codexFixture(requestZstd?: boolean, metrics = new CodexMetrics()) {
  const session = { accessToken: 'synthetic', refreshToken: 'fixture', expiresAt: Date.now() + 3_600_000, accountId: 'test' }
  const tokens = new AccountTokenManager({
    provider: 'codex', displayName: 'Test',
    makeOptions: () => ({ preemptMs: 0, refresh: async () => ({ ...session, accessToken: 'new' }), isPermanent: () => false }),
    io: {
      list: async () => [{ key: 'acct', session }], get: async () => session,
      save: async () => {}, remove: async () => {},
    },
  })
  const adapter = new CodexAdapter({
    models: [{ id: 'test-model' }], tokens, discovery: false, streamIdleTimeoutMs: 5000, metrics,
    ...(requestZstd === undefined ? {} : { requestZstd }),
  })
  return async (system = largePrompt, signal?: AbortSignal) => {
    const req = { ...options([TOOL]), model: 'test-model', provider: 'codex', system, ...(signal ? { signal } : {}) }
    let finish: string | undefined
    for await (const chunk of adapter.stream(req)) if (chunk.type === 'finish') finish = chunk.reason.kind
    assert.equal(finish, 'stop')
  }
}

const codexDone = () => new Response('data: {"type":"response.output_text.delta","delta":"ok"}\n\n'
  + 'data: {"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\ndata: [DONE]\n\n')

test('Codex sends plain JSON by default and for small requests', async t => {
  await isolatedProxyHome(t)
  const bodies: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(new Headers(init?.headers).has('content-encoding'), false)
    assert.equal(typeof init?.body, 'string')
    bodies.push(JSON.parse(String(init?.body)).instructions)
    return codexDone()
  })
  await codexFixture()()
  await codexFixture(true)('short')
  if (!zstdAvailable) await codexFixture(true)()
  assert.deepEqual(bodies, zstdAvailable ? [largePrompt, 'short'] : [largePrompt, 'short', largePrompt])
})

test('Codex Zstd preserves JSON, SSE and request identity across a single 415 fallback', { skip: !zstdAvailable }, async t => {
  await isolatedProxyHome(t)
  const calls: RequestInit[] = []
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init: RequestInit) => {
    assert.equal(url, CODEX_API_URL)
    calls.push(init)
    return calls.length === 1 ? new Response('unsupported encoding', { status: 415 }) : codexDone()
  })
  const metrics = new CodexMetrics()
  await codexFixture(true, metrics)()
  assert.equal(calls.length, 2)
  const [compressed, plain] = calls
  const headers = new Headers(compressed.headers)
  assert.equal(headers.get('accept'), 'text/event-stream')
  assert.equal(headers.get('content-encoding'), 'zstd')
  const plainHeaders = new Headers(plain.headers)
  assert.equal(plainHeaders.has('content-encoding'), false)
  headers.delete('content-encoding')
  headers.forEach((value, key) => assert.equal(plainHeaders.get(key), value))
  assert.equal(compressed.signal, plain.signal)
  assert.ok(compressed.body instanceof Uint8Array)
  const totals = metrics.snapshot()
  assert.equal(totals.baselineBytes, 2 * Buffer.byteLength(String(plain.body)))
  assert.equal(totals.sentBytes, compressed.body.byteLength + Buffer.byteLength(String(plain.body)))
  assert.deepEqual([totals.requests, totals.failed, totals.usageReports], [2, 1, 1])
  assert.ok(typeof plain.body === 'string')
  assert.ok(compressed.body.byteLength < Buffer.byteLength(plain.body))
  assert.equal(zlib.zstdDecompressSync(compressed.body).toString(), plain.body)
  assert.equal(JSON.parse(plain.body).instructions, largePrompt)
})

test('Codex Zstd never loops on 415 or blindly retries other failures', { skip: !zstdAvailable }, async t => {
  await isolatedProxyHome(t)
  let encodings: (string | null)[] = []
  let mode = ''
  const controller = new AbortController()
  t.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, init?: RequestInit) => {
    encodings.push(new Headers(init?.headers).get('content-encoding'))
    if (mode === 'disconnect') throw new Error('connection lost')
    if (mode === 'truncated') return new Response('data: {"type":"response.output_text.delta","delta":"partial"}\n\n')
    if (mode === 'cancel') controller.abort()
    return new Response('{}', { status: mode === '400' ? 400 : 415 })
  })
  for (mode of ['400', 'disconnect', 'truncated', '415', 'cancel']) {
    encodings = []
    const expected = mode === 'disconnect' ? 'TRANSPORT' : mode === 'cancel' ? 'ABORTED'
      : mode === 'truncated' ? 'STREAM_CLOSED' : `HTTP_${mode}`
    await assert.rejects(codexFixture(true)(largePrompt, controller.signal), { code: expected })
    assert.deepEqual(encodings, mode === '415' ? ['zstd', null] : ['zstd'])
  }
})

test('Codex Zstd falls back only once even when authorization is refreshed', { skip: !zstdAvailable }, async t => {
  await isolatedProxyHome(t)
  const calls: [string | null, string | null][] = []
  t.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    calls.push([headers.get('authorization'), headers.get('content-encoding')])
    return calls.length < 3 ? new Response(null, { status: calls.length === 1 ? 415 : 401 }) : codexDone()
  })
  await codexFixture(true)()
  assert.deepEqual(calls, [['Bearer synthetic', 'zstd'], ['Bearer synthetic', null], ['Bearer new', null]])
})

for (const provider of ['codex', 'grok'] as const) {
  test(`${provider}: stream dispatches all three tool shapes and preserves non-tool fields`, async (t) => {
    await isolatedProxyHome(t)
    const session = {
      accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh',
      expiresAt: Date.now() + 3_600_000, accountId: 'synthetic-account',
      tokenEndpoint: 'https://example.invalid/token',
    }
    const tokens = new AccountTokenManager({
      provider, displayName: 'Test',
      makeOptions: () => ({ preemptMs: 0, refresh: async () => session, isPermanent: () => false }),
      io: {
        list: async () => [{ key: 'acct', session }], get: async () => session,
        save: async () => {}, remove: async () => {},
      },
    })
    const settings = { models: [{ id: 'test-model', name: 'Test' }], tokens, discovery: false, streamIdleTimeoutMs: 1000 }
    const adapter = provider === 'codex' ? new CodexAdapter(settings) : new GrokAdapter(settings)
    const requests: { url: string; body: Record<string, unknown> }[] = []
    t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> })
      return new Response('data: {"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\ndata: [DONE]\n\n')
    })
    for (const tools of [undefined, [], [TOOL]]) {
      const request: GenerateOptions = {
        ...options(tools), provider, model: 'test-model', maxTokens: 32,
        sessionId: 'test-session' as NonNullable<GenerateOptions['sessionId']>,
        messages: [{ id: MessageId('user'), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }],
      }
      for await (const chunk of adapter.stream(request)) void chunk
    }
    assert.equal(requests.length, 3)
    for (const [index, { url, body }] of requests.entries()) {
      assert.equal(url, provider === 'codex' ? CODEX_API_URL : GROK_API_URL)
      assert.equal(body.model, 'test-model')
      assert.equal(body.instructions, 'judge')
      assert.equal(body.prompt_cache_key, 'test-session')
      assert.equal(body.store, false)
      assert.equal(body.stream, true)
      assert.deepEqual(body.input, [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }])
      if (provider === 'grok') assert.equal(body.max_output_tokens, 32)
      if (index < 2) {
        for (const key of ['tools', 'tool_choice', 'parallel_tool_calls']) assert.equal(Object.hasOwn(body, key), false)
      } else {
        assert.equal(body.tool_choice, 'auto')
        assert.equal(body.parallel_tool_calls, true)
        assert.equal((body.tools as unknown[]).length, 1)
      }
    }
  })
}
