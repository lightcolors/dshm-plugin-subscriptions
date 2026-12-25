/**
 * Offline host-boundary probe. Run in a separate Node process with DSH_INSTALL_DIR
 * pointing to the installed CLI. No profile, account or session is loaded.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'

assert.ok(process.env.DSH_INSTALL_DIR, 'Set DSH_INSTALL_DIR to the installed DSH CLI directory')
const host = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
const { Context } = host('@deepseek-ai/cordis')
const { LlmRuntime, markAgentLoopRequest } = host('@deepseek-ai/dsh-llm')
const { deriveEventMessage } = host('@deepseek-ai/dsh-session')
const { BasicCompactionEngine } = host('@deepseek-ai/dsh-compaction-basic')
const { DeepSeekAdapter } = host('@deepseek-ai/dsh-llm-deepseek')
const model = 'deepseek-flash', provider = 'deepseek-account'
const ctx = new Context()
const runtime = new LlmRuntime(ctx)
const adapter = new DeepSeekAdapter({
  options: () => ({ models: [{ id: model, contextWindow: 128000 }, { id: 'small', contextWindow: 32768 }], baseURL: 'https://fixture.invalid',
    maxTokens: 1024, defaults: {}, filePolicy: { uploadConcurrency: 1 }, streamIdleTimeoutMs: 3000 }),
  prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
  resolveAuth: async () => ({ headers: {} }), resolveUserId: () => 'fixture',
})
const dispose = runtime.registerAdapter([provider], adapter)
const originalFetch = globalThis.fetch
const captured = []
globalThis.fetch = async (url, init) => {
  assert.equal(new URL(url).hostname, 'fixture.invalid')
  captured.push(JSON.parse(init.body))
  return new Response(null, { status: 400 }) // Stop after serialization; never dispatch.
}
const text = text => ({ type: 'text', text })
const user = id => ({ id, role: 'user', source: { kind: 'user' }, content: [text(id)] })
const call = id => ({ type: 'tool-call', id, name: 'read', arguments: '{}' })
const result = id => ({ id: `result-${id}`, role: 'tool', source: { kind: 'tool', callId: id }, toolCallId: id, content: [text('tool-marker')] })
const answer = (content, from = provider, origin = model) => ({ id: 'answer', role: 'assistant',
  source: { kind: 'model', provider: from, model: origin }, content })
function freeze(value) {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) freeze(v)
    Object.freeze(value)
  }
  return value
}
async function send(history, expectedError) {
  const before = structuredClone(history)
  const messages = history.map((message, seq) => deriveEventMessage({ seq,
    type: message.role === 'tool' ? 'tool/result' : `${message.role}/message`,
    data: message.role === 'user' ? message : { message },
  })).filter(Boolean)
  const prepared = await runtime.prepareCall({ provider, model })
  const request = markAgentLoopRequest(freeze({ ...prepared.config, messages }))
  let reason
  for await (const chunk of prepared.stream(request)) if (chunk.type === 'finish') reason = chunk.reason
  assert.deepEqual(history, before)
  if (expectedError) {
    assert.equal(captured.length, 0)
    assert.equal(reason?.failure?.code, expectedError)
    return
  }
  assert.equal(captured.length, 1, reason?.failure?.message)
  return captured.pop().messages
}

// Exercise the actual pre-step hook without loading a profile or generating a summary.
// A synthetic measurement with no eligible history isolates the pressure threshold.
async function pressureChecks() {
  let totalTokens, priced
  ctx.provide('sessionProjections', { register: async () => ({}) })
  ctx.provide('tokenMeter', { measure: (_, header) => { priced = header; return { totalTokens, nodes: [] } } })
  const engine = new BasicCompactionEngine(ctx, { auto: true })
  const previous = freeze({ config: { provider: 'codex', model: 'source', reasoningEffort: 'xhigh', maxTokens: 65536 },
    adapterDefaults: { maxTokens: true } })
  const check = async (target, tokens, old = previous) => {
    totalTokens = tokens
    const session = { requestHeader: () => old, events: [], surface: { nodes: [] } }
    const decision = await ctx.waterfall('agent/pre-step', {
      agent: { session }, messages: [], signal: new AbortController().signal, modelSelection: { provider, model: target },
    }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(decision.kind, 'enter')
    assert.equal(priced.config.model, target)
    assert.equal(priced.config.reasoningEffort, undefined)
    assert.equal(priced.config.maxTokens, undefined)
  }
  const threshold = Math.floor(Math.min(128000 * engine.config.thresholdRatio, 128000 - 1024 - engine.config.headroomTokens))
  await check(model, threshold - 1)
  const blocked = (pending, reason) => assert.rejects(pending, error =>
    error.code === 'MODEL_SWITCH_COMPACTION_FAILED' && reason.test(error.message))
  await blocked(check(model, threshold), /no safe compaction range/)
  await blocked(check('small', 1), /no pressure budget/)
  await blocked(check('small', 1, { config: previous.config }), /no message budget/)
  console.log(`Auto preflight: below ${threshold} admitted; no safe range, no headroom or explicit oversize cap blocked`)
  const small = new Context()
  small.provide('sessionProjections', { register: async () => ({}) })
  small.provide('tokenMeter', { measure: () => ({ totalTokens: 1, nodes: [] }) })
  small.provide('llm', { resolveModelInfo: (...args) => runtime.resolveModelInfo(...args) })
  new BasicCompactionEngine(small, { auto: true, modelPolicies: [{ provider, model: 'small', headroomTokens: 4096 }] })
  const session = { requestHeader: () => previous, events: [], surface: { nodes: [] } }
  const decision = await small.waterfall('agent/pre-step', {
    agent: { session }, messages: [], signal: new AbortController().signal, modelSelection: { provider, model: 'small' },
  }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(decision.kind, 'enter')
  console.log('32K fixture: model-specific 4096 headroom permits the small request')
}

let exposed = 0
try {
  for (const from of ['codex', 'google-ai-ultra', 'kimi', provider]) {
    const history = [user('checkpoint'), {
      role: 'assistant', id: 'answer', source: { kind: 'model', provider: from, model: 'fixture',
        replayState: { response: { kind: from, version: 1 }, blocks: [{ thoughtSignature: 'opaque-marker' }, {}, {}] } },
      content: [{ type: 'reasoning', text: 'foreign-marker' }, text('public-marker'),
        { type: 'tool-call', id: 'one', name: 'read', arguments: '{}' }],
    }, { id: 'result', role: 'tool', source: { kind: 'tool', callId: 'one' }, toolCallId: 'one', content: [text('tool-marker')] }, user('continue')]
    const wire = JSON.stringify(await send(history))
    for (const token of ['public-marker', 'tool-marker', 'checkpoint', 'continue']) assert.ok(wire.includes(token))
    assert.ok(!wire.includes('opaque-marker'))
    if (wire.includes('foreign-marker')) exposed++
    console.log(`${from}/fixture -> ${provider}/${model}: text/tool preserved; foreign reasoning present: ${wire.includes('foreign-marker')}`)
  }
  const own = answer([{ type: 'reasoning', text: 'own-marker' }, text('own-text')])
  own.source.replayState = { response: { kind: 'deepseek-messages', version: 1, model },
    blocks: [{ type: 'reasoning', signature: 'valid-marker' }, { type: 'text' }] }
  const ownWire = JSON.stringify(await send([user('start'), own, user('continue')]))
  assert.ok(ownWire.includes('own-marker') && ownWire.includes('valid-marker'))
  const batch = answer([call('one'), call('two')], 'codex', 'other')
  await send([user('start'), batch, result('two'), result('one'), user('continue')])
  for (const broken of [[batch, result('one')], [result('orphan')], [answer([call('x'), call('x')])],
    [answer([call('one')]), result('one'), result('one')], [batch]]) {
    await send([user('start'), ...broken, user('continue')], 'INVALID_REQUEST')
  }
  console.log('Tool validation: reversed parallel results accepted; five malformed histories rejected locally')
  const defaults = await runtime.prepareCall({ provider, model })
  assert.equal(defaults.adapterDefaults.reasoningEffort, true)
  assert.equal((await runtime.prepareCall({ provider, model, reasoningEffort: 'off' })).config.reasoningEffort, 'off')
  await assert.rejects(runtime.prepareCall({ provider, model, reasoningEffort: 'xhigh' }), { code: 'UNSUPPORTED_REASONING_EFFORT' })
  console.log(`Effort: destination default ${defaults.config.reasoningEffort}; off accepted; xhigh rejected`)
  await pressureChecks()
  assert.equal(captured.length, 0)
  console.log(`Foreign reasoning observed: ${exposed}/4; no live traffic`)
  if (process.argv.includes('--require-isolation')) assert.equal(exposed, 0, 'Host isolation is incomplete')
} finally {
  globalThis.fetch = originalFetch
  dispose()
}
