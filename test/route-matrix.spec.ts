/** Synthetic histories; capture actual adapter request bodies, never call a service. */
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { AttachmentId, type AttachmentStore, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '../src/compat.js'
import { ChatSubscriptionAdapter } from '../src/providers/chat-subscription.js'
import { CodexAdapter } from '../src/providers/codex.js'
import { GoogleAiUltraAdapter } from '../src/providers/google-ai-ultra.js'
import { streamAccountWithReplay } from '../src/providers/replay.js'
import { projectToolHistory, UNKNOWN_TOOL_OUTCOME } from '../src/translate/history.js'
import type { TranslatableMessage } from '../src/translate/resolved.js'
import { isolatedProxyHome } from './isolated-proxy-home.js'

const models = { codex: 'gpt-6.3-astra', 'google-ai-ultra': 'gemini-4-hydrogen', kimi: 'kimi-test', 'deepseek-account': 'deepseek-flash' }
type Route = keyof typeof models
const targets = ['codex', 'google-ai-ultra', 'kimi'] as const
const text = (text: string) => ({ type: 'text' as const, text })
const call = (id: string, name = 'read') => ({ type: 'tool-call' as const, id: ToolCallId(id), name, arguments: '{}' })
const user = (value: string): TranslatableMessage => ({ role: 'user', content: [text(value)] })
const result = (id: string, value: string): TranslatableMessage => ({ role: 'tool', toolCallId: id, content: [text(value)] })
const sse = (...frames: unknown[]) => new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''))
const ref: ImageAttachmentRef = { attachmentId: AttachmentId(`sha256:${'abc12345'.repeat(8)}`), mediaType: 'image/png', width: 1, height: 1, bytes: 2 }

function turn(provider: Route, n: number, model: string = models[provider]): TranslatableMessage[] {
  const replayState = { response: { kind: provider, version: 1, interactionId: `opaque-${n}` }, blocks: [{ thoughtSignature: `sig-${n}` }, {}, {}] }
  return [{
    role: 'assistant', source: { kind: 'model', provider, model, replayState },
    content: [{ type: 'reasoning', text: `private-${n}` }, text(`answer-${n}`), call('shared')],
  }, result('shared', `result-${n}`), user(`next-${n}`)]
}

async function fixture(t: TestContext, store?: AttachmentStore, interceptGoogle?: (body: string) => Response | undefined) {
  await isolatedProxyHome(t)
  const tokens = {
    resolveAccount: async (key: string) => key, session: async () => ({ accessToken: 'fixture', accountId: 'fixture' }),
  } as never
  const shared = { tokens, streamIdleTimeoutMs: 5000, resolveAttachments: () => store }
  let body = ''
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    body = String(init.body)
    return sse({ type: 'response.output_text.delta', delta: 'ok' }, { type: 'response.completed', response: {} })
  })
  const adapters = {
    codex: new CodexAdapter({ ...shared, models: [{ id: models.codex }], discovery: false }),
    'google-ai-ultra': new GoogleAiUltraAdapter({ ...shared, models: [{ id: models['google-ai-ultra'] }], delay: async () => {}, fetchFn: async (_, init) => {
      body = String(init?.body)
      const intercepted = interceptGoogle?.(body)
      if (intercepted) return intercepted
      return sse({ event_type: 'step.start', index: 0, step: { type: 'model_output', content: [text('ok')] } },
        { event_type: 'step.stop', index: 0 }, { event_type: 'interaction.completed', interaction: { status: 'completed' } })
    } }),
    kimi: new ChatSubscriptionAdapter({ ...shared, models: [{ id: models.kimi, inputModalities: ['text'] }], discovery: false,
      definition: { id: 'kimi', name: 'kimi', label: 'Kimi', endpoint: 'https://fixture.invalid', replayReasoning: true },
      fetchFn: async (_, init) => {
        body = String(init?.body)
        return sse({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })
      } }),
  }
  t.after(() => adapters.codex.dispose())
  return async (provider: typeof targets[number], history: TranslatableMessage[]) => {
    const before = structuredClone(history)
    const options = { provider, model: models[provider], messages: history as GenerateOptions['messages'] }
    body = ''
    let finish
    for await (const chunk of streamAccountWithReplay(adapters[provider], options, 'fixture')) {
      if (chunk.type === 'finish') finish = chunk.reason.kind
    }
    assert.equal(finish, 'stop')
    assert.deepEqual(history, before)
    assert.ok(body)
    return body
  }
}

function pairs(target: typeof targets[number], body: string) {
  const { input, messages } = JSON.parse(body)
  const calls: string[] = [], outputs: string[] = [], values: string[] = []
  for (const item of input ?? messages) {
    if (item.type === 'function_call') calls.push(target === 'codex' ? item.call_id : item.id)
    for (const call of item.tool_calls ?? []) calls.push(call.id)
    if (item.role === 'tool' || item.type === 'function_call_output' || item.type === 'function_result') {
      outputs.push(item.call_id ?? item.tool_call_id)
      values.push(item.output ?? item.result ?? item.content)
    }
  }
  assert.ok(calls.every(id => typeof id === 'string' && id.length > 0))
  assert.equal(new Set(calls).size, calls.length)
  assert.deepEqual(outputs, calls)
  return values
}

for (const target of targets) {
  for (const from of [...targets, 'deepseek-account'] as const) {
    test(`switch ${from} -> ${target}: preserve public turns and scope private metadata`, async t => {
      const send = await fixture(t)
      const history = [user('checkpoint-α'), ...turn(from, 1, from === target ? 'different-model' : models[from])]
      const body = await send(target, history)
      for (const value of ['checkpoint-α', 'answer-1', 'next-1']) assert.ok(body.includes(value))
      assert.doesNotMatch(body, /private-|sig-|opaque-/)
      assert.deepEqual(pairs(target, body), ['result-1'])
      if (from !== 'deepseek-account' && from !== target) {
        const back = await send(from, JSON.parse(JSON.stringify([...history, ...turn(target, 2)])))
        assert.doesNotMatch(back, /private-2|sig-2|opaque-/)
        assert.deepEqual(pairs(from, back), ['result-1', 'result-2'])
      }
    })
  }

  test(`${target}: long mixed history keeps result ownership and reserves existing aliases`, async t => {
    const send = await fixture(t)
    const history = [user('checkpoint-β' + '前文'.repeat(12000)), ...turn('deepseek-account', 1), ...turn('codex', 2),
      ...turn('google-ai-ultra', 3), ...turn('kimi', 4), { role: 'assistant' as const, content: [call('call_imported_1')] }, user('end-marker')]
    const body = await send(target, history)
    assert.ok(body.includes('checkpoint-β') && body.includes('end-marker'))
    assert.doesNotMatch(body, /opaque-|private-1|private-2|sig-1|sig-2/)
    assert.equal(body.includes('private-3'), target === 'google-ai-ultra')
    assert.equal(body.includes('sig-3'), target === 'google-ai-ultra')
    assert.equal(body.includes('private-4'), target === 'kimi')
    assert.deepEqual(pairs(target, body), ['result-1', 'result-2', 'result-3', 'result-4', UNKNOWN_TOOL_OUTCOME])
    assert.deepEqual(projectToolHistory(projectToolHistory(history)), projectToolHistory(history))
  })

  test(`${target}: a parallel batch with ambiguous IDs cannot attribute one result to another operation`, async t => {
    const send = await fixture(t)
    const history: TranslatableMessage[] = [user('before'), { role: 'assistant', content: [call('x'), call('x', 'write'), call('y')] },
      result('x', 'ambiguous'), result('y', 'known'), user('after')]
    const body = await send(target, history)
    assert.doesNotMatch(body, /ambiguous/)
    assert.deepEqual(pairs(target, body), [UNKNOWN_TOOL_OUTCOME, UNKNOWN_TOOL_OUTCOME, 'known'])
  })

  test(`${target}: stale images on rejected tool results must not require an attachment store`, async t => {
    const send = await fixture(t)
    const stale = { type: 'image' as const, attachment: { ...ref, attachmentId: AttachmentId('stale-image') } }
    const history: TranslatableMessage[] = [user('before'), { role: 'tool', toolCallId: 'orphan', content: [stale] },
      { role: 'assistant', content: [call('one')] }, result('one', 'kept'),
      { role: 'user', content: [{ type: 'tool-result', toolCallId: ToolCallId('one'), content: [stale] }, text('after')] }]
    const body = await send(target, history)
    assert.doesNotMatch(body, /stale-image/)
    assert.ok(body.includes('after'))
    assert.deepEqual(pairs(target, body), ['kept'])
  })
}

test('vision -> text-only -> vision: the retained tool image stays attached to its own reused call', async t => {
  let reads = 0
  const send = await fixture(t, { readImage: async () => { reads++; return { ref, data: Uint8Array.of(104, 105) } } } as unknown as AttachmentStore)
  const history: TranslatableMessage[] = [user('start'), ...turn('deepseek-account', 1),
    { role: 'assistant', content: [call('shared')] },
    { role: 'tool', source: { kind: 'tool', callId: ToolCallId('shared') }, content: [text('caption'), { type: 'image', attachment: ref }] }, user('end')]
  const first = await send('codex', history)
  assert.match(first, /Images from tool result call_imported_1:/)
  assert.match(first, /aGk=/)
  assert.equal(reads, 1)
  const plain = await send('kimi', history)
  // DSH abbreviates the attachment digest in its text-only placeholder.
  assert.match(plain, /image omitted.*sha256:abc12345/)
  assert.doesNotMatch(plain, /aGk=|image_url/)
  assert.equal(reads, 1)
  const google = JSON.parse(await send('google-ai-ultra', history))
  const results = google.input.filter((item: { type: string }) => item.type === 'function_result')
  assert.equal(results[0].result, 'result-1')
  assert.equal(results[1].call_id, 'call_imported_1')
  assert.match(JSON.stringify(results[1].result), /aGk=/)
  assert.equal(reads, 2)
  assert.equal(await send('codex', history), first)
})

test('growing mixed history survives repeated switches, exhausted Google retries and a serialized resume', async t => {
  const attempts: string[] = []
  let failGoogle = false
  const store = { readImage: async () => ({ ref, data: Uint8Array.of(104, 105) }) } as unknown as AttachmentStore
  const send = await fixture(t, store, body => {
    if (!failGoogle) return
    attempts.push(body)
    return new Response(null, { status: 503 })
  })
  const sources = [...targets, 'deepseek-account'] as const
  const results: string[] = []
  let history = [user('start-γ')]
  for (let cycle = 1; cycle <= 4; cycle++) {
    history.push({ role: 'user', content: [text(`frame-${cycle}:` + '前文'.repeat(4000)), { type: 'image', attachment: ref }] })
    for (const target of targets) {
      // Every source reuses the same raw call ID, including after restoring the log.
      for (const source of sources) {
        const n = results.length + 1
        history.push(...turn(source, n))
        results.push(`result-${n}`)
      }
      const resume = target === 'google-ai-ultra' && cycle === 3
      if (resume) {
        const before = structuredClone(history)
        failGoogle = true
        await assert.rejects(send(target, history), { code: 'SERVER' })
        failGoogle = false
        assert.deepEqual(history, before)
        assert.equal(attempts.length, 3)
        history = JSON.parse(JSON.stringify(history))
      }
      const body = await send(target, history)
      if (resume) for (const attempted of attempts) assert.equal(attempted, body)
      assert.deepEqual(pairs(target, body), results)
      assert.ok(body.includes('start-γ') && body.includes(`next-${results.length}`))
      assert.deepEqual(body.match(/answer-\d+/g), results.map((_, i) => `answer-${i + 1}`))
      assert.doesNotMatch(body, /opaque-/)
      for (const [, n] of body.matchAll(/(?:private|sig)-(\d+)/g)) {
        assert.equal(sources[(Number(n) - 1) % sources.length], target)
      }
      assert.equal(body.match(/aGk=/g)?.length ?? 0, target === 'kimi' ? 0 : cycle)
      assert.equal(body.match(/image omitted/g)?.length ?? 0, target === 'kimi' ? cycle : 0)
    }
  }
})
