import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { authFilePath, deleteAccountSession, getAccountSession, saveAccountSession, type CodexSession } from '../src/auth/store.js'
import { AccountTokenManager } from '../src/providers/accounts.js'
import { CODEX_API_URL, CodexAdapter } from '../src/providers/codex.js'
import { isolatedProxyHome } from './isolated-proxy-home.js'

const session = (token: string): CodexSession => ({ accountId: 'fixture', accessToken: token,
  refreshToken: `rt-${token}`, expiresAt: Date.now() + 3600_000 })

async function fixture(t: TestContext) {
  await isolatedProxyHome(t)
  assert.equal(authFilePath(), join(process.env.DSH_HOME!, 'plugins', 'subscriptions', 'auth.json'))
  await saveAccountSession('codex', 'fixture', session('original'))
  const started = Promise.withResolvers<void>()
  const grant = Promise.withResolvers<CodexSession>()
  const counts = { refresh: 0, removed: 0 }
  const revoked = new Error('invalid_grant')
  const tokens = new AccountTokenManager<CodexSession>({ provider: 'codex', displayName: 'Fixture',
    makeOptions: () => ({ preemptMs: 300_000, isPermanent: error => error === revoked,
      refresh: async () => { counts.refresh++; started.resolve(); return grant.promise } }),
    onAccountRemoved: () => { counts.removed++ },
  })
  const adapter = new CodexAdapter({ tokens, models: [], streamIdleTimeoutMs: 5000, discovery: false })
  t.after(() => adapter.dispose())
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, CODEX_API_URL)
    const authorization = new Headers(init.headers).get('authorization')!
    calls.push(authorization)
    if (authorization === 'Bearer original') return new Response(null, { status: 401 })
    return new Response('data: {"type":"response.output_text.delta","delta":"ok"}\n\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n')
  })
  async function run() {
    const opts = { provider: 'codex', model: 'fixture', messages: [] }
    for await (const _ of adapter.streamAccount(opts, 'fixture')) { /* drain */ }
  }
  return { run, tokens, calls, started: started.promise, grant, counts, revoked }
}

test('Codex 401 keeps the original user when the default changes within one shared workspace', async t => {
  await isolatedProxyHome(t)
  let selected = 'a'
  const sent: string[] = []
  const tokens = new AccountTokenManager<CodexSession>({ provider: 'codex', displayName: 'Fixture',
    makeOptions: key => ({ preemptMs: 0, refresh: async () => session(`new-${key}`), isPermanent: () => false }),
    io: { list: async () => [{ key: selected, session: session(selected) }], get: async key => session(key!),
      save: async () => {}, remove: async () => assert.fail() },
  })
  const adapter = new CodexAdapter({ tokens, models: [], streamIdleTimeoutMs: 5000, discovery: false })
  t.after(() => adapter.dispose())
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    sent.push(new Headers(init.headers).get('authorization')!)
    selected = 'b'
    if (sent.length === 1) return new Response(null, { status: 401 })
    return new Response('data: {"type":"response.output_text.delta","delta":"ok"}\n\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n')
  })
  for await (const _ of adapter.stream({ provider: 'codex', model: 'fixture', messages: [] })) { /* drain */ }
  assert.deepEqual(sent, ['Bearer a', 'Bearer new-a'])
})

for (const change of ['logout', 'login'] as const) {
  test(`Codex 401: a late successful refresh after ${change} cannot overwrite credentials or replay`, async t => {
    const { run, calls, started, grant } = await fixture(t)
    const pending = run()
    await started
    const current = change === 'login' ? session('replacement') : undefined
    if (current) await saveAccountSession('codex', 'fixture', current)
    else await deleteAccountSession('codex', 'fixture')
    grant.resolve(session('late'))
    const [outcome] = await Promise.allSettled([pending])
    assert.deepEqual(await getAccountSession('codex', 'fixture'), current)
    assert.deepEqual(calls, ['Bearer original'])
    assert.equal(outcome.status, 'rejected')
    assert.equal(outcome.reason.code, 'MISSING_CREDENTIAL')
  })
}

test('Codex 401: concurrent permanent failures share one removal notification', async () => {
  const counts = { refresh: 0, removed: 0 }
  const revoked = new Error('invalid_grant')
  let stored: CodexSession | undefined = session('original')
  const tokens = new AccountTokenManager<CodexSession>({ provider: 'codex', displayName: 'Fixture',
    makeOptions: () => ({ preemptMs: 0, isPermanent: error => error === revoked,
      refresh: async () => { counts.refresh++; throw revoked } }),
    io: { list: async () => [], get: async () => stored, remove: async () => { stored = undefined }, save: async () => {} },
    onAccountRemoved: () => { counts.removed++ },
  })
  const outcomes = await Promise.allSettled([tokens.session('fixture', true), tokens.session('fixture', true)])
  assert.deepEqual(outcomes.map(o => o.status === 'rejected' && o.reason.code), ['INVALID_CREDENTIAL', 'INVALID_CREDENTIAL'])
  assert.deepEqual(counts, { refresh: 1, removed: 1 })
  assert.equal(stored, undefined)
})

test('Codex 401: normal rotation retries with the new token exactly once', async t => {
  const { run, calls, grant, started, counts } = await fixture(t)
  const pending = run()
  await started
  const rotated = session('rotated')
  grant.resolve(rotated)
  await pending
  assert.deepEqual(await getAccountSession('codex', 'fixture'), rotated)
  assert.deepEqual(calls, ['Bearer original', 'Bearer rotated'])
  assert.deepEqual(counts, { refresh: 1, removed: 0 })
})

test('Codex 401: a revoked refresh racing re-login does not resend with replacement credentials', async t => {
  const { run, calls, grant, started, counts, revoked } = await fixture(t)
  const pending = run()
  await started
  const replacement = { ...session('replacement'), refreshToken: 'rt-original' }
  await saveAccountSession('codex', 'fixture', replacement)
  grant.reject(revoked)
  const [outcome] = await Promise.allSettled([pending])
  assert.deepEqual(await getAccountSession('codex', 'fixture'), replacement)
  assert.deepEqual(calls, ['Bearer original'])
  assert.equal(outcome.status, 'rejected')
  assert.equal(outcome.reason.code, 'MISSING_CREDENTIAL')
  assert.equal(counts.removed, 0)
})

test('a transient refresh failure cannot fall back to a token after logout', async t => {
  const { tokens, grant, started } = await fixture(t)
  await saveAccountSession('codex', 'fixture', { ...session('original'), expiresAt: Date.now() + 120_000 })
  const pending = tokens.session('fixture')
  await started
  await deleteAccountSession('codex', 'fixture')
  grant.reject(new Error('temporary failure'))
  await assert.rejects(pending, { code: 'MISSING_CREDENTIAL' })
})
