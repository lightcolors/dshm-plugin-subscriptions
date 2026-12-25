/** Offline regression test: pass the path of the upstream serialize.ts under test. */
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

assert.ok(process.argv[2], 'Expected the path to the DeepSeek Messages serializer')
const { serialize } = await import(pathToFileURL(resolve(process.argv[2])).href)
const provider = 'deepseek-account', model = 'deepseek-flash'
const connection = { models: [{ id: model }], maxTokens: 1024, defaults: {} }
const text = text => ({ type: 'text', text })
const user = id => ({ role: 'user', id, source: { kind: 'user' }, content: [text(id)] })
function assistant(from, origin, id, onlyReasoning = false) {
  const content = [{ type: 'reasoning', text: `${id}-marker` }]
  if (!onlyReasoning) content.push(text(`${id}-public`), { type: 'tool-call', name: 'read', id, arguments: '{}' })
  return { role: 'assistant', id, source: { kind: 'model', provider: from, model: origin, replayState: {
    response: { kind: 'deepseek-messages', version: 1, model: origin },
    blocks: content.map(({ type }) => type === 'reasoning' ? { type, signature: `${id}-signature` } : { type }),
  } }, content }
}
function result(id) {
  return { role: 'tool', id: `result-${id}`, source: { kind: 'tool', callId: id }, toolCallId: id, content: [text(`${id}-result`)] }
}
function send(history) {
  const before = structuredClone(history)
  const options = { provider, model, messages: history }
  const wire = serialize(options, connection, history, new Map(), () => undefined)
  assert.deepEqual(history, before)
  return wire.messages.flatMap(message => message.content)
}
for (const [from, origin] of [['codex', 'gpt'], ['kimi', 'other'], ['google-ai-ultra', 'gemini'],
  [provider, 'another-model'], ['other-provider', model]]) {
  // Even a structurally valid foreign envelope with the same model id is not trusted.
  const foreign = assistant(from, origin, 'foreign')
  const history = [user('start'), foreign, result('foreign'), user('switch'),
    assistant(provider, model, 'local'), result('local'), user('continue')]
  const baseline = send(history)
  assert.deepEqual(baseline.filter(block => block.type === 'thinking'), [
    { type: 'thinking', thinking: 'local-marker', signature: 'local-signature' },
  ])
  assert.deepEqual(baseline.filter(b => b.type === 'tool_use').map(b => b.id), ['foreign', 'local'])
  assert.deepEqual(baseline.filter(b => b.type === 'tool_result').map(b => b.tool_use_id), ['foreign', 'local'])
  for (const value of ['foreign-public', 'foreign-result', 'local-public', 'local-result', 'continue']) {
    assert.ok(JSON.stringify(baseline).includes(value))
  }
  delete foreign.source.replayState
  assert.deepEqual(send(history), baseline)
  const silent = send([user('start'), assistant(from, origin, 'silent', true), user('next')])
  assert.deepEqual(silent, [text('start'), text('next')])
}
console.log('PASS: five route mismatches, with/without replay and reasoning-only turns; own signed history preserved')
