/** Offline only. Compile the plugin with tsc first; pass its output directory. */
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

assert.ok(process.env.DSH_INSTALL_DIR && process.argv[2], 'Set DSH_INSTALL_DIR and pass the compiled plugin directory')
const host = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
const { Context } = host('@deepseek-ai/cordis')
const { BasicCompactionEngine } = host('@deepseek-ai/dsh-compaction-basic')
const entry = pathToFileURL(join(process.argv[2], 'index.js')).href
const offline = () => { throw Error('Unexpected network or token access') }
globalThis.fetch = offline

// Expose only the private catalog resolver in memory. Never call plugin apply().
async function catalog() {
  const hook = registerHooks({ load(url, context, next) {
    const loaded = next(url, context)
    if (url !== entry) return loaded
    return { ...loaded, source: `${loaded.source}\nexport { resolveCatalog };` }
  } })
  try { return (await import(entry)).resolveCatalog() } finally { hook.deregister() }
}
const models = await catalog()
const classes = { codex: 'Codex', claude: 'Claude', copilot: 'Copilot', grok: 'Grok', 'google-ai-ultra': 'GoogleAiUltra' }
async function adapter(provider, overrides = {}) {
  const file = classes[provider] ? provider : 'chat-subscription'
  const mod = await import(new URL(`providers/${file}.js`, entry))
  const Adapter = mod[`${classes[provider] ?? 'ChatSubscription'}Adapter`]
  return new Adapter({ models: models[provider], discovery: false, definition: { id: provider, name: provider },
    tokens: { list: offline, session: offline }, fetchFn: offline, streamIdleTimeoutMs: 1000, ...overrides })
}

// Probe the host switch hook with no safe summary range. This deliberately makes
// the pressure boundary observable without invoking a summarizer or live meter.
function engine(config = {}) {
  const ctx = new Context()
  let info, totalTokens
  ctx.provide('sessionProjections', { register: async () => ({}) })
  ctx.provide('tokenMeter', { measure: () => ({ totalTokens, nodes: [] }) })
  ctx.provide('llm', { resolveModelInfo: async (provider, id) => {
    assert.equal(provider, info.provider)
    assert.equal(id, info.id)
    return info
  } })
  const { config: policy } = new BasicCompactionEngine(ctx, config)
  assert.equal(policy.auto, true)
  async function check(target, tokens, explicitCap) {
    info = target
    totalTokens = tokens
    const previous = { config: { provider: 'fixture', model: 'previous', maxTokens: explicitCap ?? 131072 },
      adapterDefaults: { maxTokens: explicitCap === undefined } }
    const session = { requestHeader: () => previous, events: [], surface: { nodes: [] } }
    const decision = await ctx.waterfall('agent/pre-step', {
      agent: { session }, messages: [], signal: new AbortController().signal,
      modelSelection: { provider: target.provider, model: target.id },
    }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(decision.kind, 'enter')
  }
  return { check, policy }
}
const { policy, check } = engine()
const blocked = (pending, cause) => assert.rejects(pending, error =>
  error.code === 'MODEL_SWITCH_COMPACTION_FAILED' && cause.test(error.message))
const rows = []
for (const [provider, entries] of Object.entries(models)) {
  const instance = await adapter(provider)
  for (const { id } of entries) {
    const info = await instance.resolveOwnModel(provider, id)
    const window = info.context.contextWindow
    const remaining = window - (info.defaultMaxTokens ?? 0)
    const threshold = Math.floor(Math.min(window * policy.thresholdRatio, remaining - policy.headroomTokens))
    const retain = policy.retainTokens ?? Math.floor(remaining * policy.retainRatio)
    assert.ok(retain < threshold, `${provider}/${id}: invalid budget`)
    await check(info, threshold - 1)
    await blocked(check(info, threshold), /no safe compaction range/)
    rows.push({ provider, id, window, reserve: info.defaultMaxTokens ?? null, threshold, retain })
  }
}

const codex = async window => (await adapter('codex', { defaultContextWindow: () => window }))
  .resolveOwnModel('codex', models.codex[0].id)
const small = await codex(65536)
await blocked(check(small, 1), /no pressure budget/)
await blocked(check(await codex(81920), 1), /retainTokens/)
await blocked(check(await codex(128000), 1, 131072), /no message budget/)
const adjusted = engine({ modelPolicies: [{ provider: small.provider, model: small.id, headroomTokens: 4096 }] })
await adjusted.check(small, 52427)
await blocked(adjusted.check(small, 52428), /no safe compaction range/)
console.log(JSON.stringify({ policy, rows, staticModels: rows.length, syntheticChecks: 5 }, null, 2))
