/** Model DSH's one summary request and replacement user checkpoint without a live host. */
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { BlockAssembler, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '../src/compat.js'
import { ChatSubscriptionAdapter } from '../src/providers/chat-subscription.js'
import { CodexAdapter } from '../src/providers/codex.js'
import { GoogleAiUltraAdapter } from '../src/providers/google-ai-ultra.js'
import { streamAccountWithReplay } from '../src/providers/replay.js'
import type { TranslatableMessage } from '../src/translate/resolved.js'
import { isolatedProxyHome } from './isolated-proxy-home.js'

const text = (text: string) => ({ type: 'text' as const, text })
const user = (value: string): TranslatableMessage => ({ role: 'user', content: [text(value)] })
const sse = (...frames: unknown[]) => new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''))
const models = { codex: 'gpt-test', 'google-ai-ultra': 'gemini-test', kimi: 'kimi-test' }
type Route = keyof typeof models

function turn(provider: Route, n: number): TranslatableMessage[] {
  return [user(`prompt-${n}`), {
    role: 'assistant', source: { kind: 'model', provider, model: models[provider] },
    content: [text(`public-${n}`), { type: 'tool-call', name: 'read', id: ToolCallId('shared'), arguments: '{}' }],
  }, { role: 'tool', toolCallId: 'shared', content: [text(`value-${n}`)] }]
}

async function fixture(t: TestContext, reject: (round: number) => boolean = () => false) {
  await isolatedProxyHome(t)
  const tokens = { resolveAccount: async (key: string) => key, session: async () => ({ accountId: 'fixture', accessToken: 'fixture' }) } as never
  const shared = { tokens, streamIdleTimeoutMs: 5000, resolveAttachments: () => undefined }
  const requests: string[] = []
  let round = 0
  t.mock.method(globalThis, 'fetch', async (_: unknown, init: RequestInit) => {
    requests.push(String(init.body))
    if (new Headers(init.headers).get('x-codex-beta-features') === 'remote_compaction_v2') {
      round++
      if (reject(round)) return new Response(null, { status: 404 })
      return sse({ type: 'response.completed', response: { output: [{ type: 'compaction', encrypted_content: `opaque-${round}` }] } })
    }
    return sse({ type: 'response.output_text.delta', delta: `摘要-${round}` }, { type: 'response.completed', response: {} })
  })
  const adapters = {
    codex: new CodexAdapter({ ...shared, discovery: false, models: [{ id: models.codex }], nativeCompact: true }),
    'google-ai-ultra': new GoogleAiUltraAdapter({ ...shared, models: [{ id: models['google-ai-ultra'] }], fetchFn: async (_, init) => {
      requests.push(String(init?.body))
      return sse({ event_type: 'step.start', index: 0, step: { type: 'model_output', content: [text('ok')] } },
        { event_type: 'step.stop', index: 0 }, { event_type: 'interaction.completed', interaction: { status: 'completed' } })
    } }),
    kimi: new ChatSubscriptionAdapter({ ...shared, discovery: false, models: [{ id: models.kimi }],
      definition: { id: 'kimi', name: 'kimi', label: 'Kimi', endpoint: 'https://fixture.invalid' }, fetchFn: async (_, init) => {
        requests.push(String(init?.body))
        return sse({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })
      } }),
  }
  t.after(() => adapters.codex.dispose())
  async function send(provider: Route, history: TranslatableMessage[], compact = false) {
    const before = structuredClone(history)
    const options: GenerateOptions = { provider, model: models[provider], messages: history as GenerateOptions['messages'],
      sessionId: 'same-session' as NonNullable<GenerateOptions['sessionId']>,
      ...compact ? { purpose: 'compaction' as NonNullable<GenerateOptions['purpose']> } : {} }
    const assembler = new BlockAssembler()
    const start = requests.length
    for await (const chunk of streamAccountWithReplay(adapters[provider], options, 'fixture')) assembler.push(chunk)
    assert.equal(assembler.finish.kind, 'stop')
    assert.deepEqual(history, before)
    assert.equal(requests.length - start, compact ? 2 : 1)
    return assembler.blocks()
  }
  async function summarize(prefix: TranslatableMessage[]) {
    const blocks = await send('codex', [...prefix, user('summary-directive')], true)
    assert.deepEqual(blocks, [text(`摘要-${round}`)])
    // Replace only the selected prefix, as the host would on durable commit.
    return JSON.parse(JSON.stringify({ role: 'user', source: { kind: 'compact-checkpoint', compactionId: `id-${round}` },
      content: [text('<compacted-summary>'), ...blocks, text('</compacted-summary>')] })) as TranslatableMessage
  }
  return { requests, summarize, send }
}

function checkTail(body: string, route: Route) {
  // Codex can request reasoning.encrypted_content in `include`; only a payload is forbidden.
  assert.doesNotMatch(body, /opaque-|"encrypted_content":|summary-directive|prompt-1|value-1|previous_response_id/)
  assert.equal(body.match(/摘要-1/g)?.length, 1)
  const { input, messages } = JSON.parse(body)
  const calls: string[] = [], results: string[] = [], values: string[] = []
  for (const item of input ?? messages) {
    if (item.type === 'function_call') calls.push(route === 'codex' ? item.call_id : item.id)
    for (const call of item.tool_calls ?? []) calls.push(call.id)
    if (item.role === 'tool' || item.type === 'function_call_output' || item.type === 'function_result') {
      results.push(item.call_id ?? item.tool_call_id)
      values.push(item.output ?? item.result ?? item.content)
    }
  }
  assert.ok(calls.every(Boolean))
  assert.equal(new Set(calls).size, 2)
  assert.deepEqual(results, calls)
  assert.deepEqual(values, ['value-2', 'value-3'])
}

for (const target of ['google-ai-ultra', 'kimi'] as const) {
  test(`Native compact -> ${target} -> Codex: checkpoint survives, opaque state does not; second compact is explicit`, async t => {
    const { requests, summarize, send } = await fixture(t)
    const checkpoint = await summarize(turn('codex', 1))
    assert.match(requests[0], /value-1/)
    assert.match(requests[0], /compaction_trigger/)
    assert.match(requests[1], /opaque-1/)
    assert.doesNotMatch(requests[1], /prompt-1|value-1|compaction_trigger/)
    const history = [checkpoint, ...turn('codex', 2), ...turn(target, 3), user('continue')]
    await send(target, history)
    await send('codex', history)
    assert.doesNotMatch(requests[2] + requests[3], /compaction_trigger/)
    checkTail(requests[2], target)
    checkTail(requests[3], 'codex')
    const next = await summarize(history)
    checkTail(requests[4], 'codex')
    assert.match(requests[4], /compaction_trigger/)
    assert.match(requests[5], /opaque-2/)
    assert.doesNotMatch(requests[5], /opaque-1|摘要-1|value-3/)
    await send(target, [next, user('continue-again')])
    assert.match(requests[6], /摘要-2/)
    assert.doesNotMatch(requests[6], /opaque-|摘要-1|value-|compaction_trigger/)
  })
}

test('Native compact unavailable: only the ordinary summary retries the prefix, not the next provider', async t => {
  const { requests, summarize, send } = await fixture(t, round => round === 1)
  const checkpoint = await summarize(turn('codex', 1))
  assert.match(requests[0], /compaction_trigger/)
  assert.match(requests[1], /summary-directive/)
  assert.match(requests[1], /value-1/)
  assert.doesNotMatch(requests[1], /compaction_trigger|opaque-/)
  await send('kimi', [checkpoint, ...turn('codex', 2), ...turn('kimi', 3), user('continue')])
  checkTail(requests[2], 'kimi')
})

test('Twelve mixed compact cycles keep the latest checkpoint and each uncompressed tail exactly once', async t => {
  const unavailable = (round: number) => round % 4 === 0
  const { requests, summarize, send } = await fixture(t, unavailable)
  let checkpoint: TranslatableMessage | undefined
  for (let i = 1; i <= 12; i++) {
    const target = i % 2 === 0 ? 'kimi' : 'google-ai-ultra'
    const prefix = [...checkpoint ? [checkpoint] : [], ...turn('codex', i * 2 - 1), ...turn(target, i * 2)]
    checkpoint = await summarize(prefix)
    const [preflight, summary] = requests
    assert.deepEqual(preflight.match(/摘要-\d+/g) ?? [], i === 1 ? [] : [`摘要-${i - 1}`])
    assert.deepEqual(preflight.match(/value-\d+/g), [`value-${i * 2 - 1}`, `value-${i * 2}`])
    assert.doesNotMatch(preflight, /opaque-|summary-directive/)
    assert.equal(preflight.match(/compaction_trigger/g)?.length, 1)
    assert.equal(summary.match(/summary-directive/g)?.length, 1)
    if (unavailable(i)) {
      assert.deepEqual(JSON.parse(summary).input.slice(0, -1), JSON.parse(preflight).input.slice(0, -1))
      assert.doesNotMatch(summary, /opaque-/)
    } else {
      assert.deepEqual(summary.match(/opaque-\d+/g), [`opaque-${i}`])
      assert.doesNotMatch(summary, /摘要-|value-/)
    }
    await send(target, [checkpoint, ...turn('codex', i * 2 + 1), user('continue')])
    assert.deepEqual(requests[2].match(/摘要-\d+/g), [`摘要-${i}`])
    assert.deepEqual(requests[2].match(/value-\d+/g), [`value-${i * 2 + 1}`])
    assert.doesNotMatch(requests[2], /opaque-|summary-directive|compaction_trigger|previous_response_id/)
    requests.length = 0
  }
})
