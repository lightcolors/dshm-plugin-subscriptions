import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CodexMetrics } from '../src/providers/codex-metrics.js'

const read = (m: CodexMetrics) => m.diagnostics('websocket-cached', true, true,
  { openSockets: 1, protectedRoutes: 0, bypassRoutes: 0 })

test('latest attempt follows send order, not completion order; writes and reads are isolated', () => {
  const m = new CodexMetrics()
  assert.equal(read(m).last, undefined)
  const first = m.begin('websocket', 120, 400, true, { reused: true })
  const second = m.begin('sse', 60, 110, false, { zstd: true })
  const pending = read(m)
  assert.equal(pending.last?.outcome, 'pending')
  second.end(false)
  first.end(true)
  second.end(true)
  first.end(false)
  const next = read(m)
  assert.equal(pending.last?.outcome, 'pending')
  assert.equal(next.last?.outcome, 'failed')
  assert.equal(next.last?.kind, 'sse')
  assert.equal(next.last?.zstd, true)
  assert.deepEqual([next.reused, next.incrementalSuccess, next.incrementalSavedBytes], [1, 1, 280])
  assert.deepEqual([next.zstdRequests, next.zstdSentBytes, next.zstdBaselineBytes], [1, 60, 110])
  assert.equal(m.snapshot().failed, 1)
  next.last!.outcome = 'pending'
  assert.equal(read(m).last?.outcome, 'failed')
})

test('diagnostics stay bounded under failure storms and never copy untrusted payload fields', () => {
  const m = new CodexMetrics()
  const details = { code: 'Bearer synthetic', status: 650, message: 'private-prompt', closeCode: 7000,
    account: 'account-private', headers: { authorization: 'secret' }, frames: -1 }
  for (let i = 0; i < 10_000; i++) m.event('closed', { frames: i, closeCode: 1006, partial: true })
  m.event('failure', details)
  const snap = m.snapshot(read(m))
  const { recent } = snap.diagnostics!
  assert.equal(recent.length, 12)
  assert.deepEqual(recent[0], { at: recent[0].at, kind: 'failure', code: 'OTHER' })
  assert.equal(recent[1].frames, 9999)
  assert.equal(recent.at(-1)?.frames, 9989)
  assert.doesNotMatch(JSON.stringify(snap), /synthetic|private|Bearer|secret|authorization/)
  assert.ok(Buffer.byteLength(JSON.stringify(snap)) < 4096)
  recent[1].frames = 9
  recent.pop()
  assert.equal(read(m).recent[1].frames, 9999)
  assert.equal(read(m).recent.length, 12)
  assert.deepEqual(read(new CodexMetrics()).recent, [])
})
