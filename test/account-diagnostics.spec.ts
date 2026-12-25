import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SubscriptionsAuthController } from '../src/index.js'
import { OAuthFlowManager } from '../src/auth/oauth-flow.js'
import { DeviceFlowManager } from '../src/auth/device-flow.js'
import { saveAccountSession } from '../src/auth/store.js'
import { AccountTokenManager } from '../src/providers/accounts.js'
import { accountKey, memberKey, PoolHealthRegistry } from '../src/providers/pool-health.js'
import { allowanceDecision, GoogleAllowanceCooldowns } from '../src/providers/google-ai-ultra-errors.js'
import { accountDiagnosticsText } from '../src/client/account-diagnostics.js'
import { en, zh } from '../src/client/locales.js'
import { isolatedProxyHome } from './isolated-proxy-home.js'

const now = 1_800_000_000_000
const account = 'account-private'
const credentials = { accountId: account, accessToken: 'secret-access', refreshToken: 'secret-refresh', expiresAt: now + 600_000 }

test('account diagnostic scopes are bounded, redacted, independent and do not prune routing state', () => {
  const health = new PoolHealthRegistry()
  const keys = [account, `${account}/another`, 'unused']
  health.markUnavailable(accountKey('codex', account), 1000, 'RATE_LIMIT', now, { retryAfterMs: 7000 })
  for (let i = 1; i <= 10; i++) {
    health.markUnavailable(memberKey('codex', account, `private-model/${i}`), 1000 * i, 'raw secret', now)
  }
  health.markUnavailable(accountKey('codex', keys[1]), 1000, 'AUTH', now)
  health.markUnavailable(memberKey('claude', account, 'model'), 1000, 'RATE_LIMIT', now)
  const result = health.cooldownsFor('codex', keys, now)
  assert.equal(result.size, 2)
  assert.deepEqual(result.get(account), [
    { scope: 'account', count: 1, cause: 'limit', until: now + 1000, retryUntil: now + 7000 },
    { scope: 'model', count: 10, cause: 'other', until: now + 10_000 },
  ])
  assert.deepEqual(result.get(keys[1]), [{ scope: 'account', count: 1, cause: 'auth', until: now + 1000 }])
  assert.equal(health.cooldownsFor('codex', keys, now + 10_000).size, 0)
  assert.deepEqual(health.cooldownsFor('codex', keys, now), result)
  health.setEnabled(false)
  assert.equal(health.cooldownsFor('codex', keys, now).size, 0)
})

test('aggregated model deadlines retain only a provider reset beyond the latest local cooldown', () => {
  const pool = new PoolHealthRegistry()
  const rows = () => pool.cooldownsFor('codex', [account], now).get(account)
  for (const delay of [2000, 5000, 3000]) {
    pool.markUnavailable(memberKey('codex', account, String(delay)), 1000, 'RATE_LIMIT', now, { retryAfterMs: delay })
  }
  assert.deepEqual(rows(), [{ scope: 'model', cause: 'limit', count: 3, until: now + 1000, retryUntil: now + 5000 }])
  pool.markUnavailable(memberKey('codex', account, 'last'), 5000, 'RATE_LIMIT', now)
  assert.deepEqual(rows(), [{ scope: 'model', cause: 'limit', count: 4, until: now + 5000 }])
})

test('account diagnostics observe shared refresh without credential reads; cleared results cannot return after logout', async t => {
  t.mock.method(Date, 'now', () => now)
  let calls = 0, reads = 0
  let started = Promise.withResolvers<void>(), grant = Promise.withResolvers<typeof credentials>()
  const tokens = new AccountTokenManager<typeof credentials>({
    provider: 'codex', displayName: 'synthetic',
    makeOptions: () => ({ preemptMs: 0, isPermanent: () => false, refresh: async () => {
      calls++; started.resolve(); return grant.promise
    } }),
    io: { get: async () => { reads++; return credentials }, list: async () => assert.fail('no list'),
      save: async () => {}, remove: async () => {} },
  })
  assert.equal(tokens.refreshSnapshot(account), undefined)
  assert.equal(reads, 0)
  await tokens.session(account)
  assert.equal(tokens.refreshSnapshot(account), undefined)
  const requested = Promise.all([tokens.session(account, true), tokens.session(account, true)])
  await started.promise
  const before = reads
  assert.deepEqual(tokens.refreshSnapshot(account), { state: 'refreshing', at: now })
  assert.equal(tokens.refreshSnapshot('sibling'), undefined)
  assert.equal(reads, before)
  grant.resolve(credentials)
  await requested
  assert.equal(calls, 1)
  assert.deepEqual(tokens.refreshSnapshot(account), { state: 'succeeded', at: now })
  started = Promise.withResolvers<void>(); grant = Promise.withResolvers<typeof credentials>()
  const failed = tokens.session(account, true)
  await started.promise
  grant.reject(new Error('raw secret'))
  await assert.rejects(failed, { code: 'AUTH' })
  assert.deepEqual(tokens.refreshSnapshot(account), { state: 'failed', at: now })
  started = Promise.withResolvers<void>(); grant = Promise.withResolvers<typeof credentials>()
  const late = tokens.session(account, true)
  await started.promise
  tokens.clearRefreshSnapshot(account)
  grant.resolve(credentials)
  await late
  assert.equal(tokens.refreshSnapshot(account), undefined)
})

test('existing account status omits empty diagnostics and renders a dated snapshot without raw registry data', async t => {
  await isolatedProxyHome(t)
  t.mock.method(Date, 'now', () => now)
  await saveAccountSession('codex', account, credentials)
  const pool = new PoolHealthRegistry()
  let failed = false
  const controller = new SubscriptionsAuthController(new OAuthFlowManager(), new DeviceFlowManager(), () => {},
    () => undefined, {}, undefined, undefined, undefined, {}, undefined, undefined, undefined, undefined,
    { pool, refresh: () => failed ? { state: 'failed', at: now - 1000 } : undefined })
  const first = (await controller.status('codex')).accounts[0]
  assert.ok(first && !('diagnostics' in first))
  pool.markUnavailable(memberKey('codex', account, 'private-model'), 5000, 'RATE_LIMIT', now)
  failed = true
  const { diagnostics, ...rest } = (await controller.status('codex')).accounts[0]
  assert.deepEqual(rest, first)
  assert.deepEqual(diagnostics, { observedAt: now, refresh: { state: 'failed', at: now - 1000 },
    cooldowns: [{ scope: 'model', count: 1, cause: 'limit', until: now + 5000 }] })
  assert.doesNotMatch(JSON.stringify(diagnostics), /private|secret|RATE_LIMIT/)
  assert.deepEqual(controller.accountDiagnostics('codex', [account]), [diagnostics])
  pool.clear('codex', account)
  failed = false
  assert.deepEqual(controller.accountDiagnostics('codex', [account]), [null])
  for (const locale of [en, zh]) {
    const text = accountDiagnosticsText(diagnostics, (key, params) => locale[key].replace(/\{(\w+)\}/g,
      (_, name: string) => String(params?.[name])))
    assert.match(text, locale === en ? /Models \(1\) rate limit.*Credential refresh failed/ : /1 个模型限流.*凭据刷新失败/)
    assert.ok(text.includes(new Date(now).toLocaleString()))
    assert.doesNotMatch(text, /undefined|private|secret/)
  }
})

test('Google account allowance reads preserve the exact deadline even in its final minute', () => {
  const tracker = new GoogleAllowanceCooldowns()
  tracker.record(account, allowanceDecision(360), now)
  assert.equal(tracker.blockedUntil(account, now + 360_000), undefined)
  assert.equal(tracker.blockedUntil(account, now + 359_999), now + 360_000)
  assert.equal(tracker.blockedUntil('other', now), undefined)
  tracker.clear(account)
  assert.equal(tracker.blockedUntil(account, now), undefined)
})
