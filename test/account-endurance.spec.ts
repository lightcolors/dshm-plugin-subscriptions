import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LlmAdapter, LlmError, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { AccountTokenManager } from '../src/providers/accounts.js'
import type { ProviderUsage } from '../src/providers/common.js'
import { PoolAdapter, type PoolAdapterOptions } from '../src/providers/pool.js'
import { poolKey, type PoolDefinition } from '../src/providers/pool-family.js'
import { PoolHealthRegistry } from '../src/providers/pool-health.js'
import { PoolUsageTracker } from '../src/providers/pool-usage.js'

const usage = (usedPercent: number): ProviderUsage => ({ supported: true, windows: [{ kind: 'session', usedPercent }] })
const grant = (accessToken: string) => ({ accessToken, refreshToken: `${accessToken}-refresh`, expiresAt: Date.now() + 600_000 })

test('account churn: 64 accounts × 32 concurrent aliases share just one token grant and poll per account', async () => {
  const keys = Array.from({ length: 64 }, (_, i) => `user-${i}`)
  const stored = new Map(keys.map(key => [key, grant(key)]))
  const grants: string[] = [], polls: string[] = []
  const tokens = new AccountTokenManager<ReturnType<typeof grant>>({
    provider: 'codex', displayName: 'Test',
    makeOptions: key => ({ preemptMs: 0, isPermanent: () => false, refresh: async () => {
      grants.push(key)
      return grant(`new-${key}`)
    } }),
    io: {
      list: async () => [], get: async key => stored.get(key!),
      resolve: async key => key.replace(/^legacy:/, ''),
      save: async (key, value) => { stored.set(key, value) }, remove: async () => assert.fail(),
    },
  })
  const tracker = new PoolUsageTracker((_, key) => async () => {
    polls.push(key)
    return usage(keys.indexOf(key))
  })
  await Promise.all(keys.flatMap((key, i) => Array.from({ length: 32 }, async (_, n) => {
    const session = await tokens.session(n % 2 ? `legacy:${key}` : key, true)
    assert.equal(session.accessToken, `new-${key}`)
    assert.deepEqual(await tracker.snapshotFor('codex', key, true), usage(i))
  })))
  assert.deepEqual(grants.sort(), [...keys].sort())
  assert.deepEqual(polls.sort(), [...keys].sort())
})

for (const outcome of ['success', 'revoked'] as const) test(`late ${outcome} from a prior token grant cannot save, revoke, or disturb a replacement`, async () => {
  const started = Promise.withResolvers<void>(), old = Promise.withResolvers<ReturnType<typeof grant>>()
  let stored = grant('first'), saves = 0, removals = 0, notifications = 0
  const tokens = new AccountTokenManager<typeof stored>({
    provider: 'codex', displayName: 'Test',
    makeOptions: () => ({ preemptMs: 0, isPermanent: () => true, refresh: async current => {
      if (current.accessToken === 'first') { started.resolve(); return old.promise }
      return grant('replacement-grant')
    } }),
    onAccountRemoved: () => { notifications++ },
    io: {
      list: async () => [], get: async () => stored,
      save: async (_, value) => { saves++; stored = value }, remove: async () => { removals++ },
    },
  })
  const previous = tokens.tokensFor('a'), sibling = tokens.tokensFor('b')
  const pending = tokens.session('a', true)
  await started.promise
  stored = grant('replacement')
  tokens.invalidate('a')
  assert.notEqual(tokens.tokensFor('a'), previous)
  assert.equal(tokens.tokensFor('b'), sibling)
  assert.equal((await tokens.session('a', true)).accessToken, 'replacement-grant')
  if (outcome === 'success') old.resolve(grant('late'))
  else old.reject(new Error('revoked'))
  await assert.rejects(pending, { code: 'MISSING_CREDENTIAL' })
  assert.equal(stored.accessToken, 'replacement-grant')
  assert.equal(saves, 1)
  assert.equal(removals + notifications, 0)
  assert.equal(tokens.refreshSnapshot('a')?.state, 'succeeded')
  assert.equal(previous.refreshSnapshot(), undefined)
  tokens.invalidate()
  assert.notEqual(tokens.tokensFor('b'), sibling)
  assert.equal(tokens.refreshSnapshot('a'), undefined)
})

test('a delayed alias upgrade preserves an existing canonical lock and rejects a replaced grant', async () => {
  for (const replaced of [false, true]) {
    const saved = Promise.withResolvers<void>(), upgrade = Promise.withResolvers<string>()
    let stored = grant('first')
    const tokens = new AccountTokenManager<typeof stored>({
      provider: 'codex', displayName: 'Test',
      makeOptions: () => ({ preemptMs: 0, isPermanent: () => false, refresh: async () => grant('upgraded') }),
      io: { list: async () => [], get: async () => stored, remove: async () => assert.fail(),
        save: async (_, value) => { stored = value; saved.resolve() }, resolve: async () => upgrade.promise },
    })
    const pending = tokens.tokensFor('alias').session(true)
    await saved.promise
    if (replaced) stored = grant('replacement')
    const canonical = tokens.tokensFor('canonical')
    upgrade.resolve('canonical')
    if (replaced) await assert.rejects(pending, { code: 'MISSING_CREDENTIAL' })
    else assert.equal((await pending).accessToken, 'upgraded')
    assert.equal(tokens.tokensFor('canonical'), canonical)
    assert.equal(tokens['managers'].size, 1)
  }
})

test('absent accounts do not accumulate token managers', async () => {
  const tokens = new AccountTokenManager<ReturnType<typeof grant>>({
    provider: 'codex', displayName: 'Test',
    makeOptions: () => ({ preemptMs: 0, isPermanent: () => false, refresh: async () => assert.fail() }),
    io: { list: async () => [], get: async () => undefined, save: async () => assert.fail(), remove: async () => assert.fail() },
  })
  await Promise.all(Array.from({ length: 512 }, (_, i) => assert.rejects(tokens.session(`missing-${i}`), { code: 'MISSING_CREDENTIAL' })))
  assert.equal(tokens['managers'].size, 0)
})

test('logout detaches pending polls: old success cannot terminate or satisfy a new sign-in lookup', async () => {
  const old = Promise.withResolvers<ProviderUsage>(), fresh = Promise.withResolvers<ProviderUsage>()
  let calls = 0
  const tracker = new PoolUsageTracker(() => () => ++calls === 1 ? old.promise : fresh.promise)
  const first = tracker.displaySnapshotFor('codex', 'a')
  tracker.invalidate('codex', 'a')
  const second = tracker.snapshotFor('codex', 'a')
  assert.equal(calls, 2)
  old.resolve(usage(95))
  await assert.rejects(first, /invalidated/i)
  const third = tracker.snapshotFor('codex', 'a')
  assert.equal(calls, 2, 'the old finally must not delete a replacement lock')
  fresh.resolve(usage(1))
  assert.deepEqual(await Promise.all([second, third]), [usage(1), usage(1)])
  assert.deepEqual(await tracker.snapshotFor('codex', 'a'), usage(1))
  assert.equal(calls, 2)
})

test('provider invalidation detaches all of its cold polls without discarding another provider’s lock', async () => {
  const stale = Promise.withResolvers<ProviderUsage>(), sibling = Promise.withResolvers<ProviderUsage>()
  let generation = 0, others = 0, calls = 0
  const tracker = new PoolUsageTracker(provider => async () => {
    if (provider === 'claude') { others++; return sibling.promise }
    calls++
    return generation ? usage(3) : stale.promise
  })
  const keys = Array.from({ length: 32 }, (_, i) => `user-${i}`)
  const start = () => keys.map(key => tracker.snapshotFor('codex', key))
  const prior = Promise.allSettled(start())
  const one = tracker.snapshotFor('claude', keys[0])
  generation++
  tracker.invalidate('codex')
  const next = start()
  assert.equal(calls, 64)
  await Promise.all(next)
  stale.reject(new Error('previous login timeout'))
  assert.ok((await prior).every(row => row.status === 'rejected'))
  assert.deepEqual(await Promise.all(start()), keys.map(() => usage(3)))
  assert.equal(calls, 64, 'no re-fetch and no stale cooldown')
  const two = tracker.snapshotFor('claude', keys[0])
  sibling.resolve(usage(4))
  assert.deepEqual(await Promise.all([one, two]), [usage(4), usage(4)])
  assert.equal(others, 1)
})

const route: GenerateOptions = { provider: 'claude', model: 'm', messages: [] }
const family = (): Map<string, PoolDefinition> => new Map([[poolKey('claude', 'm'), {
  members: [{ provider: 'claude', account: 'a', model: 'm' }],
}]])

function fixture(beforeOutput: () => Promise<unknown>, families: PoolAdapterOptions['families'] = async () => family()) {
  class Member extends LlmAdapter {
    async resolveOwnModel(provider: string, id: string) { return { provider, id, name: id } }
    async listOwnModels() { return [] }
    clearAccountCatalog() {}
    async *stream(): AsyncIterable<StreamChunk> {
      await beforeOutput()
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
    streamAccount() { return this.stream() }
  }
  let polls = 0
  const health = new PoolHealthRegistry()
  const tracker = new PoolUsageTracker(() => async () => usage(++polls))
  const pool = new PoolAdapter({ adapters: { claude: new Member() }, health, usage: tracker, families,
    strategy: 'priority', switchMargin: 2, defaultAccount: async () => 'a', tiers: {}, onWarn: () => {} })
  const run = async () => { for await (const _ of pool.stream(route)) { /* drain */ } }
  return { pool, run, tracker, health }
}

test('a stale pooled refresh does not park the replacement login for 24 hours', async () => {
  const started = Promise.withResolvers<void>(), old = Promise.withResolvers<ReturnType<typeof grant>>()
  let stored = { ...grant('first'), expiresAt: 0 }
  const tokens = new AccountTokenManager<typeof stored>({
    provider: 'claude', displayName: 'Test',
    makeOptions: () => ({ preemptMs: 0, isPermanent: () => false, refresh: async () => { started.resolve(); return old.promise } }),
    io: { list: async () => [], get: async () => stored, save: async () => assert.fail(), remove: async () => assert.fail() },
  })
  const { pool, run, tracker, health } = fixture(() => tokens.session('a'))
  const prior = run()
  await started.promise
  stored = grant('replacement')
  tokens.invalidate('a')
  health.clear('claude', 'a')
  tracker.invalidate('claude', 'a')
  pool.invalidate()
  old.resolve(grant('late'))
  await assert.rejects(prior, { code: 'MISSING_CREDENTIAL' })
  assert.equal(health.isMemberAvailable('claude', 'a', 'm'), true)
  await run()
  assert.equal(health['attempts'].size, 0)
})

test('provider reset isolates stale quota failures but unrelated account changes preserve cooldowns', async () => {
  for (const stale of [true, false]) {
    const started = Promise.withResolvers<void>(), failure = Promise.withResolvers<void>()
    const { run, tracker, health } = fixture(async () => { started.resolve(); await failure.promise })
    const prior = run()
    await started.promise
    health.clear('claude', stale ? undefined : 'other')
    const fresh = await tracker.snapshotFor('claude', 'a', true)
    failure.reject(new LlmError('limited', 'RATE_LIMIT'))
    await assert.rejects(prior, { code: 'RATE_LIMIT' })
    assert.equal(health.isMemberAvailable('claude', 'a', 'm'), stale)
    assert.equal((await tracker.snapshotFor('claude', 'a')) === fresh, stale)
    assert.equal(health['attempts'].size, 0)
  }
})

test('a previous pool catalog cannot release the replacement login’s pending catalog', async () => {
  const old = Promise.withResolvers<Map<string, PoolDefinition>>(), fresh = Promise.withResolvers<Map<string, PoolDefinition>>()
  let queries = 0
  const { pool } = fixture(async () => {}, () => ++queries === 1 ? old.promise : fresh.promise)
  const prior = pool.owns('claude', 'm')
  pool.invalidate()
  const second = pool.owns('claude', 'm')
  old.resolve(new Map())
  assert.equal(await prior, false)
  const third = pool.owns('claude', 'm')
  fresh.resolve(family())
  assert.deepEqual(await Promise.all([second, third]), [true, true])
  assert.equal(queries, 2)
})
