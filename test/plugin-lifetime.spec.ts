import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from '../src/index.js'
import { OAuthFlowManager } from '../src/auth/oauth-flow.js'
import { createFakeConnection } from './fake-connection.js'
import { isolatedProxyHome } from './isolated-proxy-home.js'

const spec = { listen: { host: '127.0.0.1', ports: [0] }, callbackPath: '/test', buildAuthorizeUrl: () => 'https://example.invalid/' }

test('legacy autoFamilies opt-out survives configuration parsing; explicit autoAccounts wins', () => {
  const legacy = plugin.Config({ pool: { autoFamilies: false } }).pool!
  assert.equal(legacy.autoAccounts, undefined)
  assert.equal(legacy.autoFamilies, false)
  for (const value of [false, true]) {
    const pool = plugin.Config({ pool: { autoFamilies: !value, autoAccounts: value } }).pool!
    assert.equal(pool.autoAccounts, value)
  }
})

test('loopback reservations survive duplicate starts and release the port on cancellation or URL builder failure', async () => {
  const flows = new OAuthFlowManager()
  const starting = flows.start('codex', spec)
  const duplicate = flows.start('codex', spec)
  flows.cancel('codex')
  await assert.rejects(duplicate, /already in progress/)
  await assert.rejects(starting, /cancelled/)
  assert.equal(flows.isBusy('codex'), false)
  let port = 0
  await assert.rejects(flows.start('codex', { ...spec, buildAuthorizeUrl: input => {
    port = Number(new URL(input.redirectUri).port)
    throw new Error('fixture builder')
  } }), /fixture builder/)
  assert.ok(port > 0)
  const retry = await flows.start('codex', { ...spec, listen: { ...spec.listen, ports: [port] } })
  flows.cancel('codex')
  await assert.rejects(retry.waitCode(), /cancelled/)
})

test('repeated Cordis plugin unloads release active callbacks and all registered RPC routes', async t => {
  await isolatedProxyHome(t)
  const ctx = new Context()
  const fake = createFakeConnection()
  ctx.provide('llm', { registerAdapter: () => Object.assign(() => {}, { replace: () => {} }) })
  ctx.provide('connection', fake.connection)
  const start = OAuthFlowManager.prototype.start
  let port = 0
  let cancelled = 0
  t.mock.method(OAuthFlowManager.prototype, 'start', async function (this: OAuthFlowManager, provider: string) {
    const attempt = await start.call(this, provider, { ...spec, listen: { ...spec.listen, ports: [port] } })
    port = Number(new URL(attempt.redirectUri).port)
    void attempt.waitCode().catch(() => { cancelled++ })
    return attempt
  })
  for (let i = 0; i < 8; i++) {
    const runtime = ctx.plugin(plugin, { providers: ['codex'] })
    try {
      const deadline = Date.now() + 3000
      while (!fake.registered() && Date.now() < deadline) await new Promise(resolve => setImmediate(resolve))
      assert.ok(fake.registered())
      const result = await fake.handler('login', { provider: 'codex' }, new AbortController().signal)
      assert.ok(result.ok, JSON.stringify(result))
      assert.ok(port > 0)
    } finally { await runtime.dispose() }
    assert.equal(cancelled, i + 1)
    assert.equal(fake.registered(), false)
  }
})
