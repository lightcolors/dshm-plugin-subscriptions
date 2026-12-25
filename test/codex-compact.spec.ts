import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { BlockAssembler, LlmError, MessageId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { Config } from '../src/index.js'
import { ToolCallId } from '../src/compat.js'
import { AccountTokenManager } from '../src/providers/accounts.js'
import { CODEX_API_URL, CodexAdapter } from '../src/providers/codex.js'
import { CodexMetrics } from '../src/providers/codex-metrics.js'
import { classifyPoolFailure } from '../src/providers/pool-health.js'
import { resolveImages } from '../src/translate/resolved.js'
import { isolatedProxyHome } from './isolated-proxy-home.js'
import './keep-alive.js'

const events = (...frames: unknown[]) => new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''))
const completed = (response: object) => events({ type: 'response.completed', response })
const opaque = { type: 'compaction', id: 'cmp_test', encrypted_content: 'opaque-fixture' }
const done = { type: 'response.output_item.done', item: opaque }
const native = () => events(done, { type: 'response.completed', response: { status: 'completed', output: [opaque], usage: {
  input_tokens: 90, output_tokens: 9, input_tokens_details: { cached_tokens: 60 }, output_tokens_details: { reasoning_tokens: 2 },
} } })
const sse = (withUsage = true) => new Response('data: {"type":"response.output_text.delta","delta":"checkpoint"}\n\n'
  + `data: ${JSON.stringify({ type: 'response.completed', response: withUsage ? {
    usage: { input_tokens: 10, output_tokens: 4, input_tokens_details: { cached_tokens: 3 } },
  } : {} })}\n\n`)
const text = (value: string) => ({ type: 'text' as const, text: value })
const user = (value: string) => ({ role: 'user' as const, content: [text(value)] })
const imageRef = { attachmentId: `sha256:${'a1bc2def'.repeat(8)}`, mediaType: 'image/png', bytes: 2, width: 1, height: 1 }
const request: GenerateOptions = {
  provider: 'codex', model: 'test', system: 'system', purpose: 'compaction' as NonNullable<GenerateOptions['purpose']>,
  sessionId: 'sessionA' as NonNullable<GenerateOptions['sessionId']>,
  tools: [{ name: 'read', description: 'read', parameters: { type: 'object' } }],
  messages: [user('开始'), {
    id: MessageId('answer'), role: 'assistant', source: { kind: 'model', provider: 'codex', model: 'test' },
    content: [{ type: 'reasoning', text: 'never-forward' }, { type: 'tool-call', id: ToolCallId('t'), name: 'read', arguments: '{}' }],
  }, {
    id: MessageId('result'), role: 'tool', toolCallId: ToolCallId('t'), source: { kind: 'tool', callId: ToolCallId('t') },
    content: [text('tool result')],
  }, user('provide a summary')],
}

async function fixture(t: TestContext, enabled = true, revoked = false) {
  await isolatedProxyHome(t)
  const session = { accessToken: 'fake', refreshToken: 'fixture', accountId: 'a', emailAddress: 'a@example.invalid', expiresAt: Date.now() + 3600000 }
  const refresh = { ...session, accessToken: 'refreshed' }
  const tokens = new AccountTokenManager({
    provider: 'codex', displayName: 'Fixture',
    makeOptions: () => ({ preemptMs: 0, refresh: async () => {
      if (revoked) throw new Error('fixture revoked')
      return refresh
    }, isPermanent: () => revoked }),
    onAccountRemoved: account => adapter.clearConnections(account, 'expired'),
    io: { list: async () => [{ key: 'a', session }], get: async () => session, save: async () => {}, remove: async () => {} },
  })
  const metrics = new CodexMetrics()
  const warnings: string[] = []
  const reads: unknown[] = []
  const adapter = new CodexAdapter({ tokens, models: [{ id: 'text-only', inputModalities: ['text'] }], discovery: false, streamIdleTimeoutMs: 5000,
    nativeCompact: enabled, metrics, transport: 'websocket-cached', onWarn: value => warnings.push(value),
    resolveAttachments: () => ({ readImage: async (ref: unknown) => {
      reads.push(ref)
      return { ref: imageRef, data: Uint8Array.of(0, 104, 105, 0).subarray(1, 3) }
    } }) as never,
    openSocket() { throw new Error('unexpected socket') } })
  t.after(() => adapter.dispose())
  const calls: { url: string; headers: Headers; json: string; signal: AbortSignal }[] = []
  const replies: (() => Response | Promise<Response>)[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.method, 'POST')
    assert.equal(typeof init.body, 'string')
    calls.push({ url, headers: new Headers(init.headers), json: String(init.body), signal: init.signal! })
    const reply = replies.shift()
    assert.ok(reply, 'unexpected request')
    return await reply()
  })
  const run = async (options = request) => {
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.streamAccount(options, 'a')) chunks.push(chunk)
    return chunks
  }
  return { adapter, run, calls, replies, metrics, warnings, refresh, reads }
}

test('Repeated attachments resolve once per Codex request, including a large tool result and native fallback', async t => {
  const { run, calls, replies, reads } = await fixture(t)
  const image = () => ({ type: 'image', attachment: { ...imageRef } }) as never
  const value = 'BEGIN\n' + 'x'.repeat(1024 * 1024) + '\n尾部✅'
  const messages = [
    { ...user('photo'), content: [text('photo'), image()] }, request.messages[1],
    { ...request.messages[2], content: [text(value), ...Array.from({ length: 15 }, image)] }, request.messages[3],
  ]
  const before = structuredClone(messages)
  replies.push(() => new Response(null, { status: 404 }), sse, native, sse)
  for (let i = 1; i <= 2; i++) {
    await run({ ...request, messages })
    assert.equal(reads.length, i)
    assert.deepEqual(messages, before)
  }
  for (const { json } of calls.slice(0, 3)) {
    const input: { type: string; output?: string }[] = JSON.parse(json).input
    const outputs = input.filter(item => item.type === 'function_call_output')
    assert.equal(outputs.length, 1)
    assert.ok(outputs[0].output?.startsWith(value))
    assert.equal(json.match(/data:image\/png;base64,aGk=/g)?.length, 16)
    assert.equal(json.match(/Image reference \(for image_generate/g)?.length, 16)
  }
  assert.doesNotMatch(calls[3].json, /input_image|BEGIN|尾部/)
})

test('Image projections share exact refs only, keep role-specific hints and retry a failed read in a new request', async () => {
  const image = (width = 8) => ({ type: 'image', attachment: { ...imageRef, width } }) as never
  const messages: GenerateOptions['messages'] = [
    { role: 'user', content: [image(), image(4)] },
    { ...request.messages[1], content: [image(), text('keep this index')] },
  ]
  let projections = 0, reads = 0
  const store = {
    readImageRequest: async (ref: typeof imageRef) => {
      projections++
      return { attachment: ref, mediaType: 'image/jpeg', data: Uint8Array.of(ref.width) }
    },
    readImage: async (ref: typeof imageRef) => {
      if (++reads === 1) throw new Error('temporary failure')
      return { ref, data: Uint8Array.of(ref.width) }
    },
  } as never
  const [userResult, assistant] = await resolveImages(messages, store, undefined, { maxEdge: 2, maxBytes: 100 })
  assert.equal(projections, 2)
  assert.equal(reads, 0)
  assert.equal(userResult.content.length, 4)
  assert.deepEqual(assistant.content, [{ type: 'image', mediaType: 'image/jpeg', dataBase64: 'CA==' }, text('keep this index')])
  assert.notDeepEqual(userResult.content[0], userResult.content[2])
  const repeated = [{ role: 'user' as const, content: [image(), image()] }]
  await assert.rejects(resolveImages(repeated, store), /temporary failure/)
  assert.equal(reads, 1)
  await resolveImages(repeated, store)
  assert.equal(reads, 2)
})

test('Codex native compact defaults off and preserves the existing SSE summary request', async t => {
  assert.equal(Config({}).codexNativeCompact, false)
  assert.equal(Config({ codexNativeCompact: true }).codexNativeCompact, true)
  const { run, calls, replies } = await fixture(t, false)
  replies.push(sse)
  await run()
  assert.equal(calls[0].url, CODEX_API_URL)
  assert.equal(JSON.parse(calls[0].json).input.length, 4)
})

test('Codex Compact only handles an explicit compaction with history and a final user text directive', async t => {
  const { run, calls, replies } = await fixture(t)
  replies.push(sse, sse, sse, sse)
  await run({ ...request, purpose: 'session-title' as NonNullable<GenerateOptions['purpose']> })
  await run({ ...request, messages: [user('directive')] })
  await run({ ...request, messages: request.messages.slice(0, -1) })
  const importedTool = { ...user('tool output'), tool_call_id: 't' }
  await run({ ...request, messages: [...request.messages.slice(0, 2), importedTool] })
  assert.deepEqual(calls.map(call => call.url), Array(4).fill(CODEX_API_URL))
  assert.equal(JSON.parse(calls.at(-1)!.json).input.at(-1).type, 'function_call_output')
})

test('Compact separates a final tool image from the text directive and never treats a user echo as new instructions', async t => {
  const { run, calls, replies } = await fixture(t)
  const image = { type: 'image', attachment: imageRef } as never
  const messages = [...request.messages.slice(0, 2), { ...request.messages[2], content: [text('photo'), image] }, user('summarize now')]
  replies.push(() => {
    const history = JSON.parse(calls[0].json).input
    const echo = history.at(-2)
    return completed({ output: [opaque, { ...echo, metadata: 'untrusted', content: echo.content.map((part: object) => ({ ...part, extra: 'untrusted' })) }] })
  }, sse)
  await run({ ...request, messages })
  const prefix = JSON.parse(calls[0].json).input
  assert.doesNotMatch(calls[0].json, /summarize now/)
  assert.equal(prefix.at(-2).content[1].image_url, 'data:image/png;base64,aGk=')
  assert.deepEqual(JSON.parse(calls[1].json).input, [opaque, prefix.at(-2),
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'summarize now' }] }])
})

test('Codex Compact isolates the selected prefix, emits a portable checkpoint and counts both calls once', async t => {
  const { run, calls, replies, metrics, warnings } = await fixture(t)
  const original = structuredClone(request)
  replies.push(native, sse)
  const chunks = await run()
  const [first, last] = calls
  assert.deepEqual(calls.map(c => c.url), [CODEX_API_URL, CODEX_API_URL])
  assert.equal(first.headers.get('accept'), 'text/event-stream')
  assert.equal(first.headers.get('x-codex-beta-features'), 'remote_compaction_v2')
  assert.equal(last.headers.has('x-codex-beta-features'), false)
  assert.equal(first.headers.has('content-encoding'), false)
  assert.equal(last.headers.get('accept'), 'text/event-stream')
  for (const key of ['session-id', 'chatgpt-account-id', 'authorization']) assert.equal(first.headers.get(key), last.headers.get(key))
  assert.equal(first.signal, last.signal)
  const compact = JSON.parse(first.json)
  assert.equal(compact.stream, true)
  assert.equal(compact.store, false)
  assert.equal(compact.instructions, 'system')
  assert.deepEqual(compact.input.slice(1), [{ type: 'function_call', name: 'read', call_id: 't', arguments: '{}' },
    { type: 'function_call_output', call_id: 't', output: 'tool result' }, { type: 'compaction_trigger' }])
  assert.doesNotMatch(first.json, /provide a summary|never-forward/)
  const summary = JSON.parse(last.json)
  assert.deepEqual(summary.input, [opaque, { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'provide a summary' }] }])
  assert.equal(summary.store, false)
  assert.deepEqual(request, original)
  const assembler = new BlockAssembler()
  for (const chunk of chunks) assembler.push(chunk)
  assert.deepEqual(assembler.blocks(), [text('checkpoint')])
  assert.equal(chunks.filter(c => c.type === 'usage').length, 1)
  assert.deepEqual(assembler.usage, { inputTokens: 37, cacheReadTokens: 63, outputTokens: 13, reasoningTokens: 2 })
  const bytes = Buffer.byteLength(first.json) + Buffer.byteLength(last.json)
  assert.deepEqual(metrics.snapshot(), { requests: 2, sse: 1, websocket: 0, compact: 1, failed: 0, incremental: 0,
    compactAccepted: 1, compactFallbacks: 0,
    inputTokens: 100, outputTokens: 13, cachedTokens: 63, reasoningTokens: 2, usageReports: 2, sentBytes: bytes, baselineBytes: bytes })
  assert.doesNotMatch(JSON.stringify([chunks, warnings, metrics.snapshot()]), /opaque-fixture|never-forward|sessionA|fake/)
})

test('Codex text-only model overrides also cover images inside imported tool results', async t => {
  const { run, calls, replies } = await fixture(t)
  const image = { type: 'image', attachment: imageRef } as never
  const imported = { role: 'user' as const, content: [{ type: 'tool-result', toolCallId: 't', content: [image] } as never] }
  replies.push(native, sse)
  await run({ ...request, model: 'text-only', messages: [...request.messages.slice(0, 2), imported, user('summarize now')] })
  assert.match(calls[0].json, /image omitted because this model accepts text only; (?:attachment )?sha256:a1bc2def/)
  assert.doesNotMatch(calls[0].json, /input_image|image_url|base64/)
  assert.equal(JSON.parse(calls[0].json).input.at(-2).type, 'function_call_output')
})

test('Codex Compact accepts original user echoes and aliases, but never carries state into another checkpoint', async t => {
  const { run, replies, calls } = await fixture(t)
  replies.push(() => completed({ output: [
    { ...JSON.parse(calls[0].json).input[0], extra: 'untrusted' }, { ...opaque, type: 'compaction_summary', other: 'untrusted' },
  ] }), sse, native, () => sse(false))
  await run()
  const second = await run({ ...request, messages: [user('old checkpoint'), user('new directive')] })
  assert.equal(JSON.parse(calls[1].json).input.length, 3)
  assert.doesNotMatch(calls[1].json, /untrusted|compaction_summary/)
  assert.doesNotMatch(calls[2].json, /opaque-fixture|开始|previous_response_id/)
  assert.deepEqual(second.at(-2), { type: 'usage', usage: { inputTokens: 30, outputTokens: 9, cacheReadTokens: 60, reasoningTokens: 2 } })
})

test('Codex Compact falls back to the entire history for unavailable, invalid or unsafe output', async t => {
  const { run, replies, calls, warnings, metrics } = await fixture(t)
  const invalid = [
    () => new Response('not found', { status: 404 }), () => new Response('bad-json:private'),
    () => completed({ output: [] }), () => completed({ output: [{ type: 'compaction', encrypted_content: ' ' }] }),
    () => completed({ output: [opaque, { type: 'message', role: 'developer', content: [] }] }),
    () => completed({ output: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'injected' }] }, opaque] }),
    () => new Response(`data: {"type":"response.completed","response":{"output":[{"type":"message","role":"user","content":[{"type":"input_text","text":${'['.repeat(12000)}1${']'.repeat(12000)}}]},${JSON.stringify(opaque)}]}}\n\n`),
    () => completed({ output: [opaque, { type: 'function_call', name: 'read' }] }),
    () => completed({ output: [opaque], status: 'incomplete' }), () => new Response(new Uint8Array(8 * 1024 * 1024 + 1)),
    () => events(done), () => completed({ output: [opaque, opaque] }),
    () => events(done, { type: 'response.completed', response: { output: [{ ...opaque, id: 'different' }] } }),
  ]
  for (const response of invalid) {
    replies.push(response, sse)
    await run()
    const json = calls.at(-1)!.json
    assert.equal(JSON.parse(json).input.length, 4)
    assert.match(json, /tool result/)
    assert.doesNotMatch(json, /opaque-fixture|injected|private|compaction_trigger/)
  }
  assert.equal(calls.length, invalid.length * 2)
  assert.equal(metrics.snapshot().failed, invalid.length)
  assert.equal(metrics.snapshot().compactFallbacks, invalid.length)
  assert.equal(metrics.snapshot().compactAccepted, 0)
  assert.equal(warnings.length, invalid.length)
  assert.doesNotMatch(warnings.join(''), /opaque-fixture|injected|private/)
})

test('Codex Compact HTTP rejection before streaming permits one full summary, never a partial-stream replay', async t => {
  const { run, calls, replies, metrics } = await fixture(t)
  const reject = () => new Response('private', { status: 400 })
  replies.push(native, reject, sse, native, reject, reject, native,
    () => new Response('data: {"type":"response.output_text.delta","delta":"partial"}\n\n'))
  await run()
  assert.match(calls[1].json, /opaque-fixture/)
  assert.doesNotMatch(calls[2].json, /opaque-fixture/)
  await assert.rejects(run(), { code: 'HTTP_400' })
  await assert.rejects(run(), { code: 'STREAM_CLOSED' })
  assert.equal(calls.length, 8)
  assert.equal(metrics.snapshot().failed, 4)
})

test('Codex Compact never hides throttling, server failures or authorization errors behind fallback', async t => {
  const { run, calls, replies, warnings, metrics } = await fixture(t)
  for (const [status, code] of [[429, 'RATE_LIMIT'], [503, 'SERVER'], [403, 'AUTH']] as const) {
    replies.push(() => new Response('opaque-fixture', { status, headers: { 'retry-after': '30' } }))
    await assert.rejects(run(), error => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, code)
      assert.equal(error.failure.status, status)
      assert.ok(error.failure.providerRetryAfterMs)
      assert.doesNotMatch(error.message, /opaque-fixture/)
      return true
    })
  }
  replies.push(() => events({ type: 'error', error: { code: 'server_error', message: 'opaque-fixture' } }))
  await assert.rejects(run(), { code: 'SERVER' })
  assert.equal(calls.length, 4)
  assert.equal(metrics.snapshot().failed, 4)
  assert.deepEqual(warnings, [])
})

test('Compact transport failures permit only one ordinary summary; summary disconnects are not replayed', async t => {
  const { run, calls, replies, warnings, metrics, adapter } = await fixture(t)
  const disconnect = () => { throw new TypeError('private data') }
  const broken = () => new Response(new ReadableStream({ start(c) { c.error(new Error('private data')) } }))
  replies.push(disconnect, sse, broken, sse, native, disconnect, disconnect, disconnect)
  await run(); await run()
  for (const idx of [1, 3]) {
    assert.match(calls[idx].json, /provide a summary/)
    assert.doesNotMatch(calls[idx].json, /compaction_trigger|opaque-fixture/)
  }
  await assert.rejects(run(), { code: 'TRANSPORT', message: /compacted summary/ })
  await assert.rejects(run(), { code: 'TRANSPORT', message: /TRANSPORT, summary/ })
  assert.equal(calls.length, 8)
  assert.equal(metrics.snapshot().compactFallbacks, 3)
  assert.equal(metrics.snapshot().failed, 5)
  const diag = adapter.diagnostics()!
  assert.equal(diag.compactEnabled, true)
  assert.equal(diag.last?.kind, 'sse')
  assert.equal(diag.recent.filter(e => e.kind === 'compactFallback').length, 3)
  assert.equal(diag.recent.filter(e => e.code === 'TRANSPORT').length, 2)
  assert.doesNotMatch(JSON.stringify(diag), /private data|opaque-fixture|a@example.invalid|fake/)
  assert.match(warnings[0], /TRANSPORT: send/)
  assert.match(warnings[1], /TRANSPORT: read/)
  assert.doesNotMatch(warnings.join(''), /private data|opaque-fixture/)
})

test('Compact accepts item.done with a terminal frame without repeated output', async t => {
  const { run, calls, replies } = await fixture(t)
  replies.push(() => events(done, { type: 'response.completed', response: { status: 'completed' } }), sse)
  await run()
  assert.deepEqual(JSON.parse(calls[1].json).input[0], opaque)
})

test('Compact never retries caller cancellation, refresh failure or provider backoff as a full summary', async t => {
  const { run, calls, replies, metrics } = await fixture(t)
  const controller = new AbortController()
  replies.push(() => { controller.abort(); throw new TypeError('disconnected') },
    () => { throw new LlmError('private', 'TRANSPORT', { providerRetryAfterMs: 4000 }) },
    () => events({ type: 'response.failed', response: { error: { code: 'rate_limit_exceeded', message: 'rate limit exceeded' } } }))
  await assert.rejects(run({ ...request, signal: controller.signal }), { code: 'ABORTED' })
  await assert.rejects(run(), { code: 'TRANSPORT' })
  await assert.rejects(run(), { code: 'RATE_LIMIT' })
  assert.equal(calls.length, 3)
  assert.equal(metrics.snapshot().compactFallbacks, 0)
})

test('A failed credential refresh during precompaction does not fall back', async t => {
  const { run, calls, replies } = await fixture(t, true, true)
  replies.push(() => new Response(null, { status: 401 }))
  await assert.rejects(run(), { code: 'INVALID_CREDENTIAL' })
  assert.equal(calls.length, 1)
})

test('Codex Compact refreshes credentials once across both calls and never moves opaque input between accounts', async t => {
  const { run, replies, calls, refresh } = await fixture(t)
  const unauthorized = () => new Response(null, { status: 401 })
  replies.push(unauthorized, native, unauthorized)
  await assert.rejects(run(), { code: 'AUTH' })
  assert.deepEqual(calls.map(c => c.headers.get('authorization')), ['Bearer fake', 'Bearer refreshed', 'Bearer refreshed'])
  refresh.accountId = 'another'
  replies.push(native, unauthorized)
  await assert.rejects(run(), { code: 'ABORTED' })
  refresh.accountId = 'a'
  refresh.emailAddress = 'b@example.invalid'
  replies.push(native, unauthorized)
  await assert.rejects(run(), { code: 'ABORTED' })
  assert.equal(calls.length, 7)
})

test('Codex Compact stops before the second POST when the account signs out', async t => {
  const { run, adapter, calls, replies, metrics } = await fixture(t)
  replies.push(() => { adapter.clearConnections('a'); return native() })
  await assert.rejects(run(), { code: 'ABORTED' })
  assert.equal(calls.length, 1)
  assert.equal(metrics.snapshot().failed, 1)
})

test('Codex credential expiry permits account failover, unlike an explicit logout', async t => {
  const { run, calls, replies, metrics } = await fixture(t, true, true)
  replies.push(native, () => new Response(null, { status: 401 }))
  await assert.rejects(run(), error => {
    assert.ok(error instanceof LlmError)
    assert.equal(error.code, 'INVALID_CREDENTIAL')
    assert.equal(classifyPoolFailure(error, 'codex').action, 'switch')
    assert.doesNotMatch(error.message, /opaque-fixture|fixture revoked/)
    return true
  })
  assert.equal(calls.length, 2)
  assert.equal(metrics.snapshot().failed, 1)
})

test('Codex metrics ignore duplicate settlements and invalid token reports; snapshots cannot mutate counters', () => {
  const metrics = new CodexMetrics()
  const a = metrics.begin('sse', 10)
  const b = metrics.begin('websocket', 20)
  a.usage({ inputTokens: -2, outputTokens: 0 })
  a.usage({ inputTokens: 10, outputTokens: 3, reasoningTokens: 4 })
  a.usage({ inputTokens: 3, outputTokens: 2 })
  a.usage({ inputTokens: 300, outputTokens: 200 })
  b.end(false); b.end(false); a.end(true); a.end(false)
  b.usage({ inputTokens: 5, outputTokens: 8 })
  metrics.snapshot().inputTokens = 10000
  const s = metrics.snapshot()
  assert.deepEqual([s.failed, s.requests, s.usageReports, s.inputTokens, s.outputTokens], [1, 2, 1, 3, 2])
  assert.equal(new CodexMetrics().snapshot().requests, 0)
})
