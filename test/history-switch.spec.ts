/** Cross-route replay is a request projection, never a rewrite of stored turns. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MessageId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '../src/compat.js'
import { ChatSubscriptionAdapter } from '../src/providers/chat-subscription.js'
import { ClaudeAdapter } from '../src/providers/claude.js'
import { COPILOT_MODELS_URL, CopilotAdapter, copilotChatRequestBody, copilotResponsesRequestBody } from '../src/providers/copilot.js'
import { codexRequestBody } from '../src/providers/codex.js'
import { grokRequestBody } from '../src/providers/grok.js'
import { streamAccountWithReplay } from '../src/providers/replay.js'
import { toAnthropicMessages } from '../src/translate/anthropic.js'
import { toChatMessages } from '../src/translate/chat-completions.js'
import { googleInteractionsRequest } from '../src/translate/google-ai-ultra.js'
import { projectToolHistory, reconcileResponsesToolCalls, UNKNOWN_TOOL_OUTCOME } from '../src/translate/history.js'
import { resolveImages, type TranslatableMessage } from '../src/translate/resolved.js'
import { toResponsesInput } from '../src/translate/responses.js'
import { isolatedProxyHome } from './isolated-proxy-home.js'

const text = (text: string) => ({ type: 'text' as const, text })
const thought = (text: string) => ({ type: 'reasoning' as const, text })
const call = (id: string) => ({ type: 'tool-call' as const, id: ToolCallId(id), name: 'read', arguments: '{}' })
const user = (value: string) => ({ role: 'user' as const, content: [text(value)] })
const model = (provider: string, model: string) => ({ kind: 'model' as const, provider, model })
const result = (toolCallId: string, value: string) => ({ role: 'tool' as const, toolCallId, content: [text(value)] })
const google = { provider: 'google-ai-ultra', model: 'gemini-helium', messages: [] }
const sse = (...events: unknown[]) => new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''))
const drain = async (stream: AsyncIterable<StreamChunk>) => {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

// Imported histories can predate first-class tool messages and message ids.
const request = (provider: string, model: string, messages: TranslatableMessage[]): GenerateOptions => ({
  provider, model, messages: messages as GenerateOptions['messages'],
})

function chat(provider: 'kimi' | 'glm' | 'qwen', responses: Response[]) {
  const requests: Record<string, unknown>[][] = []
  const adapter = new ChatSubscriptionAdapter({
    definition: { id: provider, name: provider, label: provider, endpoint: 'https://fixture.invalid', replayReasoning: provider !== 'qwen' },
    tokens: { session: async () => ({ accessToken: 'test' }) } as never,
    models: [{ id: 'selected' }], discovery: false, resolveAttachments: () => undefined, streamIdleTimeoutMs: 5000,
    fetchFn: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)).messages)
      return responses.shift()!
    },
  })
  return { adapter, requests }
}

function chatAnswer() {
  return sse({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })
}

for (const route of ['kimi', 'glm', 'qwen'] as const) {
  test(`${route}: omit foreign, unsigned-source and silent-turn thinking without shifting the next tool round`, async () => {
    const { requests, adapter } = chat(route, [chatAnswer()])
    const history: TranslatableMessage[] = [
      user('go'),
      { role: 'assistant', source: model(route === 'kimi' ? 'glm' : 'kimi', 'selected'), content: [thought('secret: foreign'), text('first')] },
      { role: 'assistant', source: model(route, 'other'), content: [thought('secret: wrong model'), text('second')] },
      { role: 'assistant', content: [thought('secret: unknown'), text('third')] },
      { role: 'assistant', source: model(route, 'selected'), content: [thought('secret: silent'), text('')] },
      { role: 'assistant', source: model(route, 'selected'), content: [thought('keep'), thought(' this'), call('one'), call('two')] },
      result('one', 'first result'), user('spliced'), result('two', 'second result'),
    ]
    const before = structuredClone(history)
    const chunks = await drain(adapter.streamAccount(request(route, 'selected', history), 'test'))
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
    const wire = requests[0]!
    assert.deepEqual(wire.map(item => item.content), ['go', 'first', 'second', 'third', '', 'first result', 'second result', 'spliced'])
    assert.doesNotMatch(JSON.stringify(wire), /secret/)
    assert.deepEqual(wire.filter(item => 'reasoning_content' in item), route === 'qwen' ? [] : [wire[4]])
    assert.equal(wire[4].reasoning_content, route === 'qwen' ? undefined : 'keep this')
    assert.deepEqual(history, before)
  })
}

test('ordinary tool calls without thinking do not introduce replay state', async () => {
  const { adapter } = chat('glm', [sse({ choices: [{ delta: { tool_calls: [
    { index: 0, id: 'one', function: { name: 'read', arguments: '{}' } },
  ] }, finish_reason: 'tool_calls' }] })])
  const chunks = await drain(adapter.streamAccount(request('glm', 'selected', [user('read')]), 'test'))
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
})

test('vision to text-only: user, current and nested tool images become references without any attachment store', async () => {
  const { adapter, requests } = chat('qwen', [chatAnswer()])
  const image = { type: 'image', attachment: { attachmentId: 'sha256:abcd1234', mediaType: 'image/png', width: 1, height: 1, bytes: 2 } } as never
  const history: TranslatableMessage[] = [
    { role: 'user', content: [text('caption'), image] },
    { role: 'assistant', source: model('claude', 'opus'), content: [call('a'), call('b')] },
    { role: 'tool', toolCallId: 'a', content: [image] },
    { role: 'user', content: [{ type: 'tool-result', toolCallId: ToolCallId('b'), content: [image] }] },
  ]
  const before = structuredClone(history)
  await drain(adapter.streamAccount(request('qwen', 'selected', history), 'test'))
  assert.deepEqual(requests[0].map(item => item.role), ['user', 'assistant', 'tool', 'tool'])
  const json = JSON.stringify(requests[0])
  assert.equal(json.match(/sha256:abcd1234/g)?.length, 3)
  assert.match(json, /caption/)
  assert.doesNotMatch(json, /image_url|base64/)
  assert.deepEqual(history, before)
})

test('Claude and Copilot project only known text-only models, preserving images on unknown routes', async t => {
  await isolatedProxyHome(t)
  const ref = { attachmentId: 'sha256:abcd1234', mediaType: 'image/png', width: 1, height: 1, bytes: 2 }
  const history: TranslatableMessage[] = [user('read'), { role: 'assistant', source: model('grok', 'grok-4'), content: [call('a')] },
    { role: 'user', content: [{ type: 'tool-result', toolCallId: ToolCallId('a'), content: [{ type: 'image', attachment: ref } as never] }] }]
  const bodies: string[] = []
  let reads = 0
  const shared = {
    streamIdleTimeoutMs: 5000,
    tokens: { session: async () => ({ accessToken: 'test', refreshToken: 'test' }), defaultAccount: async () => 'a', list: async () => [{ key: 'a' }] } as never,
    resolveAttachments: () => ({ readImage: async () => { reads++; return { ref, data: Uint8Array.of(104, 105) } } }) as never,
  }
  const claude = new ClaudeAdapter({ ...shared, discovery: false, resolveCliVersion: async () => '2.1.999',
    models: [{ id: 'text', inputModalities: ['text'] }, { id: 'unknown' }] })
  const copilot = new CopilotAdapter({ ...shared, discovery: true,
    models: [{ id: 'text', wire: 'chat-completions', inputModalities: ['text'] }, { id: 'pinned', wire: 'chat-completions' }],
    fetchFn: async url => String(url) === COPILOT_MODELS_URL ? Response.json({ data: [
      { id: 'discovered', model_picker_enabled: true, capabilities: { supports: { vision: false } } },
      { id: 'pinned', model_picker_enabled: true, capabilities: { supports: { vision: false } } },
      { id: 'unknown', model_picker_enabled: true },
    ] }) : Response.json(['1.2.3']),
  })
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    bodies.push(String(init.body))
    return url.includes('anthropic.com') ? sse(
      { type: 'message_start', message: { usage: { input_tokens: 2 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'ok' } },
      { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: 'end_turn' } }, { type: 'message_stop' },
    ) : chatAnswer()
  })
  await drain(claude.streamAccount(request('claude', 'text', history), 'a'))
  for (const id of ['text', 'discovered', 'pinned']) await drain(copilot.streamAccount(request('copilot', id, history), 'a'))
  assert.equal(reads, 0)
  assert.equal(bodies.length, 4)
  for (const body of bodies) {
    assert.match(body, /sha256:abcd1234/)
    assert.doesNotMatch(body, /aGk=/)
  }
  await drain(claude.streamAccount(request('claude', 'unknown', history), 'a'))
  await drain(copilot.streamAccount(request('copilot', 'unknown', history), 'a'))
  assert.equal(reads, 2)
  for (const body of bodies.slice(4)) assert.match(body, /aGk=/)
})

test('account alias retains the same Kimi tool round, without persisting another copy of its reasoning', async () => {
  const tool = sse({ choices: [{ delta: { reasoning_content: 'private', tool_calls: [
    { index: 0, id: 'one', function: { name: 'read', arguments: '{}' } },
  ] }, finish_reason: 'tool_calls' }] })
  const { requests, adapter } = chat('kimi', [tool, chatAnswer(), chatAnswer()])
  const options = request('kimi', '~account:fixture:selected', [user('read')])
  const first = (await drain(streamAccountWithReplay(adapter, options, 'fixture', 'selected'))).at(-1)
  assert.ok(first?.type === 'finish' && first.replayState)
  assert.doesNotMatch(JSON.stringify(first.replayState), /private/)
  const next = request('kimi', options.model, [user('read'), {
    role: 'assistant', source: { ...model('kimi', options.model), replayState: first.replayState },
    content: [thought('private'), call('one')],
  }, result('one', 'ok')])
  for (const account of ['fixture', 'other']) await drain(streamAccountWithReplay(adapter, next, account, 'selected'))
  assert.equal(requests[1][1].reasoning_content, 'private')
  assert.equal(requests[2][1].reasoning_content, undefined)
  assert.equal(requests[2][2].content, 'ok')
})

test('Google: replay v1 only on the original route; retain calls and their results when switching', () => {
  for (const [provider, id, version, signed] of [
    [google.provider, google.model, 1, true], [google.provider, 'gemini-4-hydrogen', 1, false],
    ['copilot', google.model, 1, false], [google.provider, google.model, 2, false],
  ] as const) {
    const replayState = { response: { kind: google.provider, version, interactionId: 'session-private' }, blocks: [{ thoughtSignature: 'opaque' }, {}, {}] }
    const history: TranslatableMessage[] = [
      { role: 'assistant', source: { ...model(provider, id), replayState }, content: [thought('summary'), text('answer'), call('id')] },
      { role: 'tool', source: { kind: 'tool', callId: ToolCallId('id') }, isError: true, content: [text('failed')] },
    ]
    const wire = googleInteractionsRequest(google, history).input
    assert.doesNotMatch(JSON.stringify(wire), /session-private/)
    assert.deepEqual(wire.filter(step => step.type === 'thought'), signed
      ? [{ type: 'thought', signature: 'opaque', summary: [text('summary')] }]
      : [{ type: 'thought', signature: 'skip_thought_signature_validator' }])
    assert.deepEqual(wire.at(-1), { type: 'function_result', name: 'read', call_id: 'id', result: 'failed', is_error: true })
    assert.ok(JSON.stringify(wire).includes('answer'))
  }
})

test('mixed tool batches: keep the first result and its images; never borrow another turn’s reused id', async () => {
  const ref = { attachmentId: 'image-1', mediaType: 'image/png', bytes: 2, width: 1, height: 1 }
  const image = { type: 'image', attachment: ref } as never
  const history: TranslatableMessage[] = [
    user('start'), result('orphan', 'orphan'),
    { role: 'assistant', source: model('codex', 'gpt-5.6-sol'), content: [thought('do not send'), call('a|fc'), call('b'), call('c'), call('missing')] },
    { role: 'tool', source: { kind: 'tool', callId: ToolCallId('a|fc') }, content: [text('one'), image] },
    user('spliced'), result('a|fc', 'duplicate'),
    { role: 'tool', tool_call_id: 'b', content: [text('two'), image] },
    { role: 'user', content: [text('notice'), { type: 'tool-result', toolCallId: ToolCallId('c'), content: [text('three'), image] }] },
    { role: 'assistant', source: model('grok', 'grok-4'), content: [call('missing')] }, result('missing', 'later'),
  ]
  const before = structuredClone(history)
  const resolved = await resolveImages(history as GenerateOptions['messages'], {
    readImage: async () => ({ ref, data: Uint8Array.of(104, 105) }),
  } as never)
  const projected = projectToolHistory(resolved)
  assert.deepEqual(projectToolHistory(projected), projected)
  const chatWire = toChatMessages(projected)
  assert.deepEqual(chatWire.map(item => item.role), ['user', 'assistant', 'tool', 'tool', 'tool', 'tool', 'user', 'user', 'user', 'assistant', 'tool'])
  assert.deepEqual(chatWire.slice(2, 6).map(item => item.tool_call_id), ['a|fc', 'b', 'c', 'missing'])
  assert.equal(chatWire[5].content, UNKNOWN_TOOL_OUTCOME)
  assert.equal(chatWire.at(-1)?.content, 'later')
  const responses = toResponsesInput(projected)
  const googleInput = googleInteractionsRequest(google, projected).input
  const claude = toAnthropicMessages(projected)
  const options = request('copilot', 'gemini-4-hydrogen', [])
  const copilot = copilotChatRequestBody(options, chatWire)
  const grok = grokRequestBody(request('grok', 'grok-4', []), responses)
  for (const wire of [chatWire, responses, googleInput, claude, copilot, grok]) {
    const json = JSON.stringify(wire)
    assert.doesNotMatch(json, /do not send|orphan|duplicate|undefined/)
    assert.equal(json.match(/aGk=/g)?.length, 3)
    for (const value of ['one', 'two', 'three', 'notice', 'spliced', 'later', UNKNOWN_TOOL_OUTCOME]) assert.ok(json.includes(value))
  }
  for (const id of ['a|fc', 'b', 'c']) {
    for (const wire of [chatWire, responses]) assert.ok(JSON.stringify(wire).includes(`Images from tool result ${id}:`))
  }
  assert.equal(claude[1].content[0].id, claude[2].content[0].tool_use_id)
  assert.match(String(claude[1].content[0].id), /^[a-zA-Z0-9_-]+$/)
  assert.deepEqual(history, before)
})

test('Codex, Copilot Responses and Grok preserve separate rounds that reuse the same foreign call id', () => {
  const history: TranslatableMessage[] = [
    { role: 'assistant', source: model('claude', 'opus'), content: [call('same|id')] }, result('same|id', 'A'),
    { role: 'assistant', source: model('glm', 'glm-5'), content: [call('same|id')] }, result('same|id', 'B'),
    { role: 'assistant', source: model('grok', 'grok-4'), content: [call('call_imported_1')] }, result('call_imported_1', 'C'),
  ]
  const responses = toResponsesInput(projectToolHistory(history))
  const before = structuredClone(responses)
  const builds = [
    codexRequestBody(request('codex', 'gpt-5.6-sol', []), responses, false),
    copilotResponsesRequestBody(request('copilot', 'gpt-5.6-sol', []), responses),
    grokRequestBody(request('grok', 'grok-4', []), responses),
  ]
  for (const body of builds) {
    const input = body.input as Record<string, unknown>[]
    const calls = input.filter(item => item.type === 'function_call').map(item => item.call_id)
    const outputs = input.filter(item => item.type === 'function_call_output')
    assert.equal(new Set(calls).size, 3)
    assert.deepEqual(outputs.map(item => item.call_id), calls)
    assert.deepEqual(outputs.map(item => item.output), ['A', 'B', 'C'])
    assert.equal(reconcileResponsesToolCalls(input), input)
  }
  assert.deepEqual(responses, before)
})

test('a user notice quoting a stopped subagent call never opens a new function call', () => {
  const messages: TranslatableMessage[] = [{ role: 'user', content: [text('stopped'), thought('private'), call('unfinished')] }]
  const responses = toResponsesInput(messages, undefined, () => assert.fail('must not look up private replay'))
  const codex = codexRequestBody(request('codex', 'gpt-5.6-sol', []), responses, false)
  for (const wire of [codex.input, toAnthropicMessages(messages), toChatMessages(messages), googleInteractionsRequest(google, messages).input]) {
    const json = JSON.stringify(wire)
    assert.match(json, /\[tool call read: \{\}\]/)
    assert.doesNotMatch(json, /unfinished|function_call|private|tool_use|tool_calls/)
  }
})

test('Copilot Responses: cache hits require both original provider and model even if the call id matches', async t => {
  await isolatedProxyHome(t)
  const adapter = new CopilotAdapter({
    models: [{ id: 'gpt-5.6-sol', wire: 'responses' }], discovery: false, streamIdleTimeoutMs: 5000,
    tokens: { defaultAccount: async () => 'test', session: async () => ({ accessToken: 'fixture', refreshToken: 'fixture' }) } as never,
    fetchFn: async () => new Response('["1.2.3"]'),
  })
  const inputs: Record<string, unknown>[][] = []
  const done = { type: 'response.completed', response: { usage: { input_tokens: 5, output_tokens: 5 } } }
  const item = { type: 'function_call', id: 'fc', name: 'read', call_id: 'reused', arguments: '{}' }
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    inputs.push(JSON.parse(String(init.body)).input)
    return inputs.length === 1 ? sse(
      { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'r' } },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'r', encrypted_content: 'opaque' } },
      { type: 'response.output_item.added', output_index: 1, item },
      { type: 'response.output_item.done', output_index: 1, item }, done,
    ) : sse(
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'm' } },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'm', content: [{ type: 'output_text', text: 'ok' }] } }, done,
    )
  })
  const first = { ...user('start'), id: MessageId('anchor') }
  const send = (messages: TranslatableMessage[]) => drain(adapter.stream(request('copilot', 'gpt-5.6-sol', [first, ...messages])))
  const finish = (await send([])).at(-1)
  assert.ok(finish?.type === 'finish' && finish.replayState)
  assert.doesNotMatch(JSON.stringify(finish.replayState), /opaque/)
  for (const source of [model('codex', 'gpt-5.6-sol'), model('copilot', 'gpt-other'), model('copilot', 'gpt-5.6-sol')]) {
    await send([{ role: 'assistant', source, content: [call('reused')] }, result('reused', 'ok')])
  }
  assert.deepEqual(inputs.slice(1).map(input => input.filter(i => i.type === 'reasoning').map(i => i.encrypted_content)), [[], [], ['opaque']])
})
