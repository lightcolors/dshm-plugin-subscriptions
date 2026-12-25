/** Real subscription stream adapters with local, single-buffer SSE fixtures. */
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '../src/compat.js'
import { ChatSubscriptionAdapter } from '../src/providers/chat-subscription.js'
import { CodexAdapter } from '../src/providers/codex.js'
import { GoogleAiUltraAdapter } from '../src/providers/google-ai-ultra.js'
import { streamAccountWithReplay } from '../src/providers/replay.js'
import { UNKNOWN_TOOL_OUTCOME } from '../src/translate/history.js'
import type { TranslatableMessage } from '../src/translate/resolved.js'
import { isolatedProxyHome } from './isolated-proxy-home.js'

const models = { codex: 'gpt-6.3-astra', kimi: 'kimi-test', 'google-ai-ultra': 'gemini-4-hydrogen' }
type Route = keyof typeof models
const routes = ['codex', 'kimi', 'google-ai-ultra'] as const
const text = (text: string) => ({ type: 'text' as const, text })
const user = (value: string): TranslatableMessage => ({ role: 'user', content: [text(value)] })
const prefix = '{"path":"unfinished'
const suffix = '"}'
const tool = { type: 'function_call', id: 'item', call_id: 'new-call', name: 'read' }
const argument = (delta: string) => ({ type: 'response.function_call_arguments.delta', item_id: 'item', delta })
const chat = (delta: object, finish_reason: string | null = null) => ({ choices: [{ delta, finish_reason }] })
const google = (args: string) => ({ event_type: 'step.delta', index: 0, delta: { type: 'arguments_delta', arguments: args } })
const frames = {
  codex: {
    start: [{ type: 'response.output_item.added', item: tool }, argument(prefix)],
    end: [argument(suffix), { type: 'response.completed', response: { output: [tool] } }],
    text: { type: 'response.output_text.delta', delta: 'partial-text' },
  },
  kimi: {
    start: [chat({ tool_calls: [{ index: 0, id: 'new-call', type: 'function', function: { name: 'read', arguments: prefix } }] })],
    end: [chat({ tool_calls: [{ index: 0, function: { arguments: suffix } }] }, 'tool_calls')],
    text: chat({ content: 'partial-text' }),
  },
  'google-ai-ultra': {
    start: [{ event_type: 'step.start', index: 0, step: { type: 'function_call', id: 'new-call', name: 'read' } }, google(prefix)],
    end: [google(suffix), { event_type: 'step.stop', index: 0 }, { event_type: 'interaction.completed', interaction: { status: 'requires_action' } }],
    text: { event_type: 'step.start', index: 0, step: { type: 'model_output', content: [text('partial-text')] } },
  },
}

async function fixture(t: TestContext) {
  await isolatedProxyHome(t)
  const tokens = { resolveAccount: async (key: string) => key, session: async () => ({ accessToken: 'fixture', accountId: 'fixture' }) } as never
  const shared = { tokens, streamIdleTimeoutMs: 5000, resolveAttachments: () => undefined }
  const bodies: string[] = []
  let pending: unknown[] = []
  const respond = async (_url: unknown, init?: RequestInit) => {
    bodies.push(String(init?.body))
    return new Response(pending.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''))
  }
  t.mock.method(globalThis, 'fetch', respond)
  const adapters = {
    codex: new CodexAdapter({ ...shared, models: [{ id: models.codex }], discovery: false }),
    kimi: new ChatSubscriptionAdapter({ ...shared, models: [{ id: models.kimi }], discovery: false, fetchFn: respond,
      definition: { id: 'kimi', name: 'kimi', label: 'Kimi', endpoint: 'https://fixture.invalid', replayReasoning: true } }),
    'google-ai-ultra': new GoogleAiUltraAdapter({ ...shared, models: [{ id: models['google-ai-ultra'] }], fetchFn: respond, delay: async () => {} }),
  }
  t.after(() => adapters.codex.dispose())
  return async (provider: Route, events: unknown[], history = [user('start')], cancel = false) => {
    pending = events
    const controller = new AbortController()
    const options = { provider, model: models[provider], messages: history as GenerateOptions['messages'], signal: controller.signal }
    const before = structuredClone(history)
    const start = bodies.length
    const chunks: StreamChunk[] = []
    let failure: unknown
    try {
      for await (const chunk of streamAccountWithReplay(adapters[provider], options, 'fixture')) {
        chunks.push(chunk)
        if (cancel && chunk.type === 'tool-call-delta' && chunk.argumentsDelta === prefix) controller.abort()
      }
    } catch (error) { failure = error }
    assert.deepEqual(history, before)
    assert.equal(bodies.length - start, 1, 'an interrupted response must not be replayed')
    return { failure, chunks, body: bodies[start]! }
  }
}

for (const route of routes) {
  test(`${route}: cancellation between buffered argument fragments prevents tool completion`, async t => {
    const send = await fixture(t)
    const { start, end } = frames[route]
    const { chunks, failure } = await send(route, [...start, ...end], undefined, true)
    assert.ok(chunks.some(c => c.type === 'tool-call-delta' && c.argumentsDelta === prefix))
    assert.deepEqual(chunks.filter(c => c.type === 'finish' || c.type === 'block-end'), [])
    assert.equal(chunks.at(-1)?.type, 'tool-call-delta')
    assert.ok(!chunks.some(c => c.type === 'tool-call-delta' && c.argumentsDelta === suffix))
    assert.ok(failure instanceof Error && 'code' in failure && failure.code === 'ABORTED')
  })

  test(`${route}: EOF during text or tool arguments never yields a finished response or replays`, async t => {
    const send = await fixture(t)
    const { start, text, end } = frames[route]
    for (const events of [[text], start]) {
      const { failure, chunks } = await send(route, events)
      assert.ok(failure instanceof Error && 'code' in failure)
      assert.equal(failure.code, route === 'google-ai-ultra' ? 'TRANSPORT' : 'STREAM_CLOSED')
      assert.ok(chunks.some(c => events === start ? c.type === 'tool-call-delta' && c.argumentsDelta === prefix
        : c.type === 'text-delta' && c.text === 'partial-text'))
      assert.deepEqual(chunks.filter(c => c.type === 'finish' || c.type === 'block-end'), [])
    }
    // A fresh, explicit retry with the same prefix and a complete suffix
    // yields one valid tool call, not stale fragments from a failed stream.
    const recovered = await send(route, [...start, ...end])
    assert.equal(recovered.failure, undefined)
    assert.deepEqual(recovered.chunks.flatMap(c => c.type === 'finish' ? [c.reason.kind] : []), ['tool-calls'])
    assert.deepEqual(recovered.chunks.flatMap(c => c.type === 'block-end' ? [c.block] : []),
      [{ type: 'tool-call', id: 'new-call', arguments: prefix + suffix, name: 'read' }])
  })
}

test('Codex -> Google -> Kimi -> Codex: interrupted turns never contaminate the next serialized request', async t => {
  const send = await fixture(t)
  const history: TranslatableMessage[] = [user('checkpoint'), {
    role: 'assistant', source: { kind: 'model', provider: 'codex', model: models.codex },
    content: ['known', 'unknown'].map(id => ({ type: 'tool-call', id: ToolCallId(id), name: 'read', arguments: '{}' })),
  }, { role: 'tool', toolCallId: 'known', content: [text('verified-result')] }, user('check state')]
  const trials: [Route, unknown[]][] = [
    ['codex', frames.codex.start],
    ['google-ai-ultra', [...frames['google-ai-ultra'].start, { event_type: 'error', error: { code: 503, status: 'UNAVAILABLE' } }]],
    ['kimi', [frames.kimi.text]],
  ]
  let original: string | undefined
  for (const [route, events] of trials) {
    const { failure, chunks, body } = await send(route, events, JSON.parse(JSON.stringify(history)))
    if (route === 'codex') original = body
    assert.ok(failure instanceof Error && 'code' in failure)
    assert.equal(failure.code, route === 'google-ai-ultra' ? 'SERVER' : 'STREAM_CLOSED')
    assert.ok(chunks.some(chunk => chunk.type === 'tool-call-delta' || chunk.type === 'text-delta'))
    assert.ok(chunks.every(chunk => chunk.type !== 'finish'))
    assert.doesNotMatch(body, /unfinished|partial-text|new-call/)
    assert.equal(body.split('verified-result').length, 2)
    assert.equal(body.split(UNKNOWN_TOOL_OUTCOME).length, 2)
    assert.ok(body.indexOf(UNKNOWN_TOOL_OUTCOME) < body.indexOf('check state'))
  }
  const { chunks, failure, body } = await send('codex', [...frames.codex.start, ...frames.codex.end], history)
  assert.equal(failure, undefined)
  assert.equal(body, original)
  assert.deepEqual(chunks.flatMap(c => c.type === 'finish' ? [c.reason.kind] : []), ['tool-calls'])
  assert.deepEqual(chunks.flatMap(c => c.type === 'block-end' ? [c.block] : []),
    [{ type: 'tool-call', id: 'new-call', arguments: prefix + suffix, name: 'read' }])
})
