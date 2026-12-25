import type { AccountDiagnostics } from '../auth/rpc.js'
import type { SubscriptionsKey } from './locales.js'

/** A dated snapshot, not a liveness check. No timers or RPCs from account rows. */
export function accountDiagnosticsText(
  snapshot: AccountDiagnostics,
  t: (key: SubscriptionsKey, params?: Record<string, unknown>) => string,
): string {
  const date = (at: number) => new Date(at).toLocaleString()
  const parts = [t('healthSnapshot', { date: date(snapshot.observedAt) })]
  for (const row of snapshot.cooldowns ?? []) {
    const scope = row.scope === 'account' ? t('healthAccount') : t('healthModels', { count: row.count })
    const cause = t(row.cause === 'auth' ? 'healthAuth' : row.cause === 'limit' ? 'healthLimit' : 'healthCooldown')
    parts.push(t(row.count > 1 ? 'healthLatestUntil' : 'healthUntil', { scope, cause, date: date(row.until) }))
    if (row.retryUntil !== undefined) parts.push(t('healthRetry', { date: date(row.retryUntil) }))
  }
  if (snapshot.allowanceUntil !== undefined && !snapshot.cooldowns?.some(row => row.scope === 'account'
    && row.cause === 'limit' && (row.retryUntil ?? row.until) === snapshot.allowanceUntil)) {
    parts.push(t('healthAllowance', { date: date(snapshot.allowanceUntil) }))
  }
  if (snapshot.refresh) {
    const { state, at } = snapshot.refresh
    parts.push(t(state === 'refreshing' ? 'healthRefreshing' : state === 'failed' ? 'healthRefreshFailed' : 'healthRefreshed',
      { date: date(at) }))
  }
  return parts.join(' · ')
}
