import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { registerAuthRpc } from '../src/auth/rpc.js'
import { CodexStats, CodexStatsValues } from '../src/client/CodexStats.js'
import { en, zh } from '../src/client/locales.js'
import { callSubscriptionsAuth, SubscriptionsAuthError } from '../src/client/subscriptions-rpc.js'
import type { CodexDiagnostics, CodexMetricsSnapshot } from '../src/providers/codex-metrics.js'
import { createFakeConnection } from './fake-connection.js'

const sample: CodexMetricsSnapshot = {
  requests: 9, sse: 4, websocket: 3, incremental: 2, compact: 2, failed: 1,
  compactAccepted: 1, compactFallbacks: 1,
  baselineBytes: 15721, sentBytes: 8621,
  usageReports: 7, inputTokens: 200, cachedTokens: 125, outputTokens: 30, reasoningTokens: 20,
}

test('Codex settings have a localized disclosure and do not need account data to render', () => {
  for (const labels of [en, zh]) {
    const markup = renderToStaticMarkup(createElement(CodexStats, {
      rpc: { call: async () => { throw new Error('unexpected request') } }, t: key => labels[key],
    }))
    assert.match(markup, /^<details><summary/)
    assert.ok(markup.includes(labels.codexStats))
    assert.ok(markup.includes(labels.codexStatsScope))
    assert.doesNotMatch(markup, /<dl/)
  }
})

test('Codex statistics count input and output once and distinguish payload bytes from attempts', () => {
  for (const labels of [en, zh]) {
    const markup = renderToStaticMarkup(createElement(CodexStatsValues, { snapshot: sample, t: key => labels[key] }))
    const text = markup.replace(/<[^>]+>/g, ' ').replace(/ +/g, ' ')
    const check = (label: string, value: number | string) => assert.ok(text.includes(`${label} ${value.toLocaleString()} `), text)
    check(labels.codexStatsRequests, 9)
    check(labels.codexStatsSse, 4)
    check(labels.codexStatsWebSocket, 3)
    check(labels.codexStatsIncremental, 2)
    check(labels.codexStatsCompact, 2)
    check(labels.codexStatsCompactAccepted, 1)
    check(labels.codexStatsFallbacks, 1)
    check(labels.codexStatsFailedRequests, 1)
    check(labels.codexStatsBaseline, 15721)
    check(labels.codexStatsSent, 8621)
    check(labels.codexStatsReports, 7)
    check(labels.usageKpiTotal, 230)
    check(labels.codexStatsInput, 200)
    check(labels.codexStatsCached, 125)
    check(labels.codexStatsOutput, 30)
    check(labels.codexStatsReasoning, 20)
    check(labels.codexStatsCacheShare, '62.5%')
    assert.ok(!text.includes(labels.codexStatsSnapshot), 'older snapshots have no transport diagnosis')
    assert.ok(!text.includes(labels.codexStatsEvents))
  }
})

const at = 1_800_000_000_000
const diagnostics: CodexDiagnostics = {
  configured: 'websocket-cached', zstdEnabled: true, compactEnabled: false,
  openSockets: 2, protectedRoutes: 3, bypassRoutes: 1, protectUntil: at + 200_000,
  last: { at, kind: 'sse', zstd: true, incremental: false, outcome: 'pending' },
  incrementalSuccess: 1, reused: 2, incrementalSavedBytes: -13,
  zstdRequests: 2, zstdRejected: 1, zstdBaselineBytes: 500, zstdSentBytes: 300,
  recent: [
    { at, kind: 'protected' }, { at: at - 10, kind: 'protect', protectionSeconds: 120 },
    { at: at - 20, kind: 'closed', closeCode: 1006, frames: 0, partial: false, incremental: false, reused: true },
    { at: at - 30, kind: 'failure', code: 'TIMEOUT', status: 504 },
  ],
}

function renderStats(labels: typeof en | typeof zh, data: CodexDiagnostics, snapshot = sample) {
  const markup = renderToStaticMarkup(createElement(CodexStatsValues, {
    snapshot: { ...snapshot, diagnostics: data },
    t: (key, params) => labels[key].replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name])),
  }))
  return markup.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
}

test('Codex panel separates configuration, last actual attempt, scoped recovery and event details', () => {
  for (const l of [en, zh]) {
    const markup = renderToStaticMarkup(createElement(CodexStatsValues, {
      snapshot: { ...sample, diagnostics }, t: key => l[key],
    }))
    assert.ok(markup.includes(`aria-label="${l.codexStatsEvents}"`))
    assert.match(markup, /<ol [^>]*tabindex="0"/i)
    const text = renderStats(l, diagnostics)
    const check = (label: string, value: string) => assert.ok(text.includes(`${label} ${value} `), text)
    check(l.codexStatsConfigured, 'websocket-cached')
    check(l.codexStatsLast, 'SSE · Zstd')
    check(l.codexStatsOutcome, l.codexStatsPending)
    check(l.codexStatsCompactSetting, l.codexStatsOff)
    check(l.codexStatsProtected, '3')
    check(l.codexStatsBypass, '1')
    check(l.codexStatsProtectUntil, new Date(at + 200_000).toLocaleString().replace(/\s+/g, ' '))
    check(l.codexStatsReuseShare, '66.7%')
    check(l.codexStatsDeltaShare, '66.7%')
    check(l.codexStatsDeltaRate, '50.0%')
    check(l.codexStatsDeltaSaved, '-13')
    check(l.codexStatsZstdSaved, '200')
    check(l.codexStatsZstdShare, '40.0%')
    assert.ok(text.includes(l.codexStatsDuring) && text.indexOf(l.codexStatsDuring) < text.indexOf(l.codexStatsClosed))
    assert.ok(text.includes(l.codexStatsFrames.replace('{count}', '0')))
    assert.ok(text.includes(l.codexStatsCloseCode.replace('{code}', '1006')))
    assert.ok(text.includes(l.codexStatsProtectionDuration.replace('{seconds}', '120')))
    assert.ok(text.includes(`${l.codexStatsFull} · ${l.codexStatsReused}`))
    assert.ok(text.includes(l.codexStatsNoOutput) && text.includes('HTTP 504 · TIMEOUT'))
    assert.doesNotMatch(text, /undefined|NaN|Infinity|\{\w+\}/)
  }
})

test('Codex panel shows negative Zstd savings, full-input reason, reuse and native HTTP attempts', () => {
  for (const l of [en, zh]) {
    const full = renderStats(l, { ...diagnostics, zstdSentBytes: 1100,
      last: { at, kind: 'websocket', incremental: false, reused: true, miss: 'changed', outcome: 'failed' } })
    assert.ok(full.includes(`${l.codexStatsLast} WebSocket · ${l.codexStatsFull} · ${l.codexStatsReused}`))
    assert.ok(full.includes(`${l.codexStatsMiss} ${l.codexStatsChanged}`))
    assert.ok(full.includes(`${l.codexStatsZstdShare} -120.0%`))
    const compact = renderStats(l, { ...diagnostics, last: { at, kind: 'compact', incremental: false, outcome: 'success' } })
    assert.ok(compact.includes(`${l.codexStatsLast} ${l.codexStatsPreflight}`))
    assert.ok(!compact.includes(l.codexStatsMiss))
  }
})

test('Codex panel distinguishes no transport history from zero rates', () => {
  for (const l of [en, zh]) {
    const text = renderStats(l, {
      configured: 'sse', zstdEnabled: false, compactEnabled: false, openSockets: 0, protectedRoutes: 0,
      bypassRoutes: 0, reused: 0, incrementalSuccess: 0, incrementalSavedBytes: 0, zstdRequests: 0,
      zstdRejected: 0, zstdBaselineBytes: 0, zstdSentBytes: 0, recent: [],
    }, { ...sample, websocket: 0, incremental: 0 })
    for (const label of [l.codexStatsZstdShare, l.codexStatsDeltaRate, l.codexStatsReuseShare, l.codexStatsDeltaShare]) {
      assert.ok(text.includes(`${label} —`))
    }
    assert.ok(text.includes(l.codexStatsEmpty) && text.includes(l.codexStatsNone))
    assert.ok(!text.includes(l.codexStatsProtectUntil))
  }
})

test('no input does not imply a zero hit rate', () => {
  const render = (inputTokens: number) => renderToStaticMarkup(createElement(CodexStatsValues, {
    snapshot: { ...sample, inputTokens, cachedTokens: 0 }, t: key => en[key],
  }))
  assert.match(render(0), />—</)
  assert.match(render(30), />0%</)
})

test('Codex stats distinguish missing telemetry and unsupported readers from a zero usage report', async () => {
  for (const labels of [zh, en]) {
    const markup = renderToStaticMarkup(createElement(CodexStatsValues, {
      snapshot: { ...sample, usageReports: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, reasoningTokens: 0 },
      t: key => labels[key],
    }))
    assert.ok(markup.includes(labels.codexStatsNoUsage))
    assert.match(markup, /role="status"/)
  }
  await assert.rejects(callSubscriptionsAuth({ call: async () => ({ ok: false as const,
    error: { code: 'unavailable', message: 'unsupported', details: {} } }) }, 'codexMetrics', {}),
  error => error instanceof SubscriptionsAuthError && error.code === 'unavailable')
})

async function mount(t: TestContext, metrics?: () => CodexMetricsSnapshot) {
  const ctx = new Context()
  const fake = createFakeConnection()
  ctx.provide('connection', fake.connection)
  const unused = async (): Promise<never> => { throw new Error('unexpected account operation') }
  const runtime = ctx.plugin(child => registerAuthRpc(child, {
    status: async () => ({ busy: false, accounts: [] }),
    login: unused, saveKey: unused, manual: unused, cancel: unused, logout: unused,
    setDefault: unused, usage: unused, readImage: unused, readVideo: unused,
  }, { speed: unused, setSpeed: unused }, undefined, undefined, undefined, undefined, undefined, metrics))
  t.after(() => runtime.dispose())
  for (let i = 0; i < 100 && !fake.registered(); i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(fake.registered())
  return (method: string) => fake.handler(method, {}, new AbortController().signal)
}

test('the separate metrics RPC reads a fresh snapshot without changing status', async t => {
  let reads = 0
  const call = await mount(t, () => ({ ...sample, requests: sample.requests + reads++ }))
  const status = await call('status')
  assert.ok(status.ok)
  assert.deepEqual(Object.keys(status.value as object), ['providers'])
  assert.equal(reads, 0)
  assert.deepEqual(await call('codexMetrics'), { ok: true, value: sample })
  assert.deepEqual(await call('codexMetrics'), { ok: true, value: { ...sample, requests: 10 } })
  assert.deepEqual(await call('status'), status)
  assert.equal(reads, 2)
})

test('hosts without a metrics reader keep their account status endpoint', async t => {
  const call = await mount(t)
  const result = await call('codexMetrics')
  assert.ok(!result.ok)
  assert.equal(result.error.code, 'unavailable')
  assert.ok((await call('status')).ok)
})
