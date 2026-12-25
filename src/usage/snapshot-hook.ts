/**
 * The single snapshot hook of the usage window tracker.
 *
 * Settings, the usage badge and pool routing use the same fetcher table.
 * Observe each completed fetch once, regardless of how many callers joined it.
 */
import type { ProviderId } from '../auth/store.js'
import { errorMessage } from '../http.js'
import { withAbortSignal, type ProviderUsage } from '../providers/common.js'

export type UsageFetcher = (account: string, signal: AbortSignal) => Promise<ProviderUsage>
/** Per-provider per-account usage lookup; providers without a usage endpoint (copilot) are absent. */
export type UsageFetchers = Partial<Record<ProviderId, UsageFetcher>>
export type SnapshotObserver = (provider: ProviderId, account: string, snapshot: ProviderUsage, completedAt: number) => void

/** Own only active polls. A detached account must not publish late history, even if fetch ignores abort. */
export class UsagePolls {
  private readonly active = new Set<{ provider: ProviderId; account: string; controller: AbortController }>()
  private closed = false

  async run(provider: ProviderId, account: string, signal: AbortSignal, fetcher: UsageFetcher): Promise<ProviderUsage> {
    if (this.closed) throw new DOMException('Usage tracker disposed', 'AbortError')
    const poll = { provider, account, controller: new AbortController() }
    this.active.add(poll)
    try {
      const combined = AbortSignal.any([signal, poll.controller.signal])
      // Detach the waiter even if a provider ignores AbortSignal indefinitely.
      return await withAbortSignal(() => fetcher(account, combined), combined)
    } finally {
      this.active.delete(poll)
    }
  }

  invalidate(provider: ProviderId, account?: string): void {
    for (const poll of this.active) {
      if (poll.provider === provider && (account === undefined || poll.account === account)) poll.controller.abort()
    }
  }

  dispose(): void {
    this.closed = true
    for (const poll of this.active) poll.controller.abort()
    this.active.clear()
  }
}

/**
 * Wrap every present fetcher of `fetchers` in place so each successful fetch
 * is reported to `observe` after it completes. A failed fetch is not
 * reported. An observer exception goes to `onWarn` and never reaches the
 * fetch caller, which always receives the fetcher's own snapshot.
 * Call it once per table: a second call wraps the wrappers, and every fetch
 * would then be observed twice.
 * @returns the same `fetchers` object.
 */
export function observeUsageFetchers(
  fetchers: UsageFetchers,
  observe: SnapshotObserver,
  onWarn: (message: string) => void = () => undefined,
  now: () => number = Date.now,
): UsageFetchers {
  for (const provider of Object.keys(fetchers) as ProviderId[]) {
    const fetcher = fetchers[provider]
    if (fetcher === undefined) continue
    fetchers[provider] = async (account, signal) => {
      const snapshot = await fetcher(account, signal)
      // A late response from a non-cooperative endpoint must not overwrite a
      // newer observation after its shared poll has already timed out.
      signal.throwIfAborted()
      try {
        observe(provider, account, snapshot, now())
      } catch (error) {
        onWarn(`usage window tracking failed for ${provider}: ${errorMessage(error)}`)
      }
      return snapshot
    }
  }
  return fetchers
}
