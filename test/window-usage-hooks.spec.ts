import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { fetchCodexUsage } from '../src/providers/codex.js'
import { ResetRedemption } from '../src/providers/reset-redemption.js'
import { streamAccountWithReplay, type RequestEnd } from '../src/providers/replay.js'
import { requestCounts } from '../src/usage/request-counts.js'
import { observeUsageFetchers, UsagePolls, type UsageFetchers } from '../src/usage/snapshot-hook.js'
import { WindowTracker } from '../src/usage/window-tracker.js'

const opts: GenerateOptions = { provider: 'codex', model: 'model-alias', messages: [] }
const chunk = (outputTokens: number): StreamChunk => ({
  type: 'usage', usage: { inputTokens: 11, outputTokens, totalTokens: 11 + outputTokens + 5, cacheReadTokens: 5 },
})

test('account capture receives the final token chunk once and does not affect a failed stream', async () => {
  const ended: RequestEnd[] = []
  const failure = new Error('synthetic provider failure')
  const adapter = {
    async *streamAccount() {
      yield chunk(1)
      yield chunk(3)
      throw failure
    },
  }
  await assert.rejects(async () => {
    for await (const _ of streamAccountWithReplay(adapter, opts, 'acct', 'actual-model', end => {
      ended.push(end)
      throw new Error('synthetic observer failure')
    })) { /* drain */ }
  }, error => error === failure)
  assert.equal(ended.length, 1)
  assert.equal(ended[0]?.account, 'acct')
  assert.equal(ended[0]?.model, 'actual-model')
  assert.deepEqual(requestCounts(ended[0]!.chunk), {
    inputTokens: 11, outputTokens: 3, cacheReadTokens: 5, cacheWriteTokens: 0, reasoningTokens: 0,
  })
})

test('quota capture reports successful fetches but adds no extra fetch or failure', async () => {
  let fetched = 0
  const seen: unknown[][] = []
  const snapshot = { supported: true } as const
  const rejected = new Error('synthetic rejected lookup')
  const fetchers: UsageFetchers = { codex: async account => {
    fetched += 1
    if (account === 'failed') throw rejected
    return snapshot
  } }
  observeUsageFetchers(fetchers, (...args) => seen.push(args), undefined, () => 123)
  const signal = new AbortController().signal
  assert.equal(await fetchers.codex!('acct', signal), snapshot)
  await assert.rejects(() => fetchers.codex!('failed', signal), error => error === rejected)
  assert.equal(fetched, 2)
  assert.deepEqual(seen, [['codex', 'acct', snapshot, 123]])
})

test('auth changes and disposal suppress late observations without cancelling another account', async () => {
  const polls = new UsagePolls()
  const seen: string[] = []
  const release = Promise.withResolvers<void>()
  const fetchers: UsageFetchers = { codex: async () => { await release.promise; return { supported: true } } }
  observeUsageFetchers(fetchers, (_, key) => seen.push(key))
  const run = (key: string) => polls.run('codex', key, new AbortController().signal, fetchers.codex!)
  const old = run('old')
  const other = run('other')
  await Promise.resolve() // let both calls reach the non-cooperative fetcher
  polls.invalidate('codex', 'old')
  const fresh = run('old')
  release.resolve()
  await assert.rejects(old, { name: 'AbortError' })
  await Promise.all([other, fresh])
  const late = run('late')
  await Promise.resolve()
  polls.dispose()
  await assert.rejects(late, { name: 'AbortError' })
  await assert.rejects(run('new'), { name: 'AbortError' })
  assert.deepEqual(seen, ['other', 'old'])
})

test('a hung poll releases the tracker on timeout even if the provider ignores cancellation', async () => {
  const polls = new UsagePolls()
  const caller = new AbortController()
  const started = Promise.withResolvers<void>()
  const pending = polls.run('codex', 'a', caller.signal, () => {
    started.resolve()
    return new Promise(() => {})
  })
  await started.promise
  caller.abort(new DOMException('timeout', 'TimeoutError'))
  await assert.rejects(pending, { name: 'TimeoutError' })
  assert.equal(polls['active'].size, 0)
})

test('late snapshots after a usage timeout cannot reach window tracking', async () => {
  const controller = new AbortController()
  const fetchers: UsageFetchers = { codex: async () => {
    controller.abort(new DOMException('late', 'TimeoutError'))
    return { supported: true }
  } }
  let observations = 0
  observeUsageFetchers(fetchers, () => observations++)
  await assert.rejects(fetchers.codex!('a1', controller.signal), { name: 'TimeoutError' })
  assert.equal(observations, 0)
})

test('confirmed resets split only used, covered account windows from the last Codex reading', async () => {
  const now = Date.now()
  const signal = new AbortController().signal
  const session = { accessToken: 'fake', refreshToken: 'fake', accountId: 'acct', expiresAt: now + 60_000 }
  const lane = (limit_window_seconds: number, used_percent: number) =>
    ({ limit_window_seconds, used_percent, reset_at: Math.floor(now / 1000) + 3600 })
  for (const [plan, primary, weekly, expected] of [
    ['go', lane(30 * 86400, 80), 90, ['monthly']],
    ['prolite', lane(18000, 100), 85, ['weekly']],
    ['promax', lane(18000, 100), 85, ['weekly']],
    ['plus', lane(18000, 100), 0, ['5h']],
    ['team', lane(18000, 100), 30, ['5h', 'weekly']],
  ] as const) {
    const tracker = new WindowTracker({ trackingStartedAt: now - 32 * 86400_000 })
    let reads = 0
    const service = new ResetRedemption(async account => {
      const snapshot = await fetchCodexUsage(session, async () => Response.json({
        plan_type: plan, rate_limit: { primary_window: primary, secondary_window: lane(604800, ++reads === 1 ? 90 : weekly) },
      }))
      snapshot.windows!.push({ kind: 'weekly', scope: 'model', usedPercent: 95, resetsAt: now + 3600_000 })
      tracker.observe('codex', account, snapshot, Date.now())
      return { ...snapshot, resetCredits: [{ id: 'card', expiresAt: now + 86400_000 }] }
    }, async () => 'reset', () => {}, (account, at, kinds) => tracker.redeem('codex', account, at, kinds))
    const { ticket } = await service.prepare('acct', signal)
    await service.redeem('acct', ticket, signal)
    const restarted = tracker.entries().filter(entry => entry.startSource === 'redemption')
    assert.deepEqual(restarted.map(entry => entry.kind).sort(), expected, plan)
    assert.ok(restarted.every(entry => entry.scope === undefined))
  }
})
