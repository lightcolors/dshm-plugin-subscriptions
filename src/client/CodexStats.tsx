import { useEffect, useState } from 'react'
import type { CodexMetricsSnapshot } from '../providers/codex-metrics.js'
import type { SubscriptionsKey } from './locales.js'
import { ProviderRefreshButton } from './ProviderRefreshButton.js'
import type { SubscriptionsSectionInjected } from './SubscriptionsSection.js'
import { callSubscriptionsAuth, SubscriptionsAuthError } from './subscriptions-rpc.js'
import { formatPercent } from './usage-format.js'

type Props = Pick<SubscriptionsSectionInjected, 'rpc' | 't'>

/** Read only on disclosure or explicit refresh, never during account status polling. */
export function CodexStats({ rpc, t }: Props) {
  const [open, setOpen] = useState(false)
  const [revision, setRevision] = useState(0)
  const [last, setLast] = useState<{ value: CodexMetricsSnapshot; time: string; rpc: Props['rpc'] }>()
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed' | 'unavailable'>('loading')
  const snapshot = last?.rpc === rpc ? last : undefined

  useEffect(() => {
    if (!open) return
    let active = true
    setStatus('loading')
    void callSubscriptionsAuth<CodexMetricsSnapshot>(rpc, 'codexMetrics', {}).then(value => {
      if (!active) return
      setLast({ value, time: new Date().toLocaleString(), rpc })
      setStatus('ready')
    }).catch((error: unknown) => {
      if (active) setStatus(error instanceof SubscriptionsAuthError && error.code === 'unavailable' ? 'unavailable' : 'failed')
    })
    return () => { active = false }
  }, [rpc, open, revision])

  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary style={{ cursor: 'pointer', fontWeight: 500 }}>{t('codexStats')}</summary>
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, marginTop: 6 }}>
      <span style={{ flex: '1 1 200px', fontSize: 12, color: 'var(--dsw-alias-label-secondary)' }}>{t('codexStatsScope')}</span>
      <ProviderRefreshButton label={t(status === 'loading' ? 'usageBadgeRefreshing' : 'codexStatsRefresh')}
        disabled={status === 'loading'} onClick={() => setRevision(n => n + 1)} />
    </div>
    <div role="status" style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary)' }}>
      {status === 'loading' && open && <div>{t('usageBadgeRefreshing')}</div>}
      {snapshot && t('codexStatsReadAt', { time: snapshot.time })}
    </div>
    {(status === 'unavailable' || status === 'failed') && <div role="alert" style={{ color: 'var(--dsw-alias-state-error-primary)' }}>
      {t(status === 'unavailable' ? 'codexStatsUnavailable' : snapshot ? 'codexStatsStale' : 'codexStatsFailed')}
    </div>}
    {snapshot && <CodexStatsValues snapshot={snapshot.value} t={t} />}
  </details>
}

export function CodexStatsValues({ snapshot: s, t }: { snapshot: CodexMetricsSnapshot; t: Props['t'] }) {
  // Cached and reasoning tokens are already included in input and output, respectively.
  const rows: [SubscriptionsKey, number | string][] = [
    ['codexStatsRequests', s.requests], ['codexStatsFailedRequests', s.failed],
    ['codexStatsSse', s.sse], ['codexStatsWebSocket', s.websocket],
    ['codexStatsIncremental', s.incremental], ['codexStatsReports', s.usageReports],
    ['codexStatsCompact', s.compact],
    ['codexStatsCompactAccepted', s.compactAccepted ?? '—'], ['codexStatsFallbacks', s.compactFallbacks ?? '—'],
    ['codexStatsBaseline', s.baselineBytes], ['codexStatsSent', s.sentBytes],
    ['usageKpiTotal', s.inputTokens + s.outputTokens],
    ['codexStatsInput', s.inputTokens], ['codexStatsCached', s.cachedTokens],
    ['codexStatsOutput', s.outputTokens], ['codexStatsReasoning', s.reasoningTokens],
    ['codexStatsCacheShare', s.inputTokens > 0 ? formatPercent(s.cachedTokens / s.inputTokens) : '—'],
  ]
  return <>
    {s.requests > 0 && s.usageReports === 0 && <div role="status">{t('codexStatsNoUsage')}</div>}
    <dl style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 210px), 1fr))',
      gap: '4px 16px', margin: '8px 0 0', fontSize: 12, lineHeight: '18px', overflowWrap: 'anywhere' }}>
      {rows.map(([key, value]) => <div key={key} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '0 8px' }}>
        <dt style={{ flex: '1 1 90px', color: 'var(--dsw-alias-label-secondary)' }}>{t(key)}</dt>
        <dd style={{ margin: '0 0 0 auto', fontVariantNumeric: 'tabular-nums', textAlign: 'right' }}>{value.toLocaleString()}</dd>
      </div>)}
    </dl>
  </>
}
