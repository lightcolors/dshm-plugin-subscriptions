import { useEffect, useState } from 'react'
import type { CodexDiagnostics, CodexEvent, CodexEventKind, CodexMetricsSnapshot, CompactReason, CompactStats, PlainReason, SseReason } from '../providers/codex-metrics.js'
import type { TimingGroup, TimingSnapshot, TimingSummary } from '../providers/codex-timing.js'
import type { SubscriptionsKey } from './locales.js'
import { ProviderRefreshButton } from './ProviderRefreshButton.js'
import type { SubscriptionsSectionInjected } from './SubscriptionsSection.js'
import { callSubscriptionsAuth, SubscriptionsAuthError } from './subscriptions-rpc.js'
import { formatInstant, formatPercent } from './usage-format.js'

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
      {t(snapshot ? 'codexStatsStale' : status === 'unavailable' ? 'codexStatsUnavailable' : 'codexStatsFailed')}
    </div>}
    {snapshot && <CodexStatsValues snapshot={snapshot.value} t={t} />}
  </details>
}

type Rows = [SubscriptionsKey, number | string][]
const secondary = { color: 'var(--dsw-alias-label-secondary)' }
const heading = { margin: '12px 0 4px', fontWeight: 600, fontSize: 13 }

function StatsGroup({ title, rows, t }: { title: SubscriptionsKey; rows: Rows; t: Props['t'] }) {
  return <section>
    <h4 style={heading}>{t(title)}</h4>
    <dl style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 210px), 1fr))',
      gap: '4px 16px', margin: 0 }}>
      {rows.map(([key, value]) => <div key={key} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '0 8px' }}>
        <dt style={{ flex: '1 1 90px', ...secondary }}>{t(key)}</dt>
        <dd style={{ margin: '0 0 0 auto', fontVariantNumeric: 'tabular-nums', textAlign: 'right' }}>{value?.toLocaleString() ?? '—'}</dd>
      </div>)}
    </dl>
  </section>
}

const eventNames: Record<CodexEventKind, SubscriptionsKey> = {
  handshake: 'codexStatsHandshake', busy: 'codexStatsBusy', stale: 'codexStatsStaleId', bypass: 'codexStatsOnce',
  protected: 'codexStatsDuring', protect: 'codexStatsProtect', restored: 'codexStatsRestored', closed: 'codexStatsClosed',
  zstdRejected: 'codexStatsZstdRejected', compactFallback: 'codexStatsCompactFallback', refresh: 'codexStatsRefreshing',
  failure: 'codexStatsRequestFailed', cancelled: 'codexStatsCancelled', accountSwitch: 'codexStatsAccountSwitch',
}

const missLabels: Record<keyof NonNullable<CodexDiagnostics['misses']>, SubscriptionsKey> = {
  cold: 'codexStatsCold', disabled: 'codexStatsDisabled', changed: 'codexStatsChanged', unknown: 'codexStatsOther',
  notLonger: 'codexStatsNotLonger', noPrefix: 'codexStatsNoPrefix', mismatch: 'codexStatsMismatch',
}

const sseLabels: Record<SseReason, SubscriptionsKey> = {
  configured: 'codexStatsDirect', auxiliary: 'codexStatsAuxiliary', summary: 'codexStatsSummary', noSession: 'codexStatsNoSession',
  protected: eventNames.protected, bypass: eventNames.bypass, busy: eventNames.busy, handshake: eventNames.handshake,
  stale: eventNames.stale, leaseLost: 'codexStatsLeaseLost', unknown: 'codexStatsOther',
}
const plainLabels: Record<PlainReason, SubscriptionsKey> = {
  disabled: 'codexStatsZstdOff', small: 'codexStatsSmall', unavailable: 'codexStatsNoEncoder', noGain: 'codexStatsNoGain',
  compressionError: 'codexStatsEncodeError', rejected: 'codexStatsPlainRetry', refresh: 'codexStatsAfterRefresh', unknown: 'codexStatsOther',
}

function reasonRows<T extends string>(labels: Record<T, SubscriptionsKey>, counts?: Record<T, number>): Rows {
  const rows: Rows = []
  if (counts) for (const key of Object.keys(labels) as T[]) {
    if (counts[key] > 0) rows.push([labels[key], counts[key]])
  }
  return rows
}

function eventText(event: CodexEvent, t: Props['t']) {
  // Only display the structured fields, never render a raw payload or an error message.
  let label = eventNames[event.kind]
  if (event.kind === 'failure') {
    if (event.code === 'RATE_LIMIT' || event.code === 'QUOTA') label = 'codexStatsLimit'
    else if (event.code === 'TIMEOUT' && event.status === undefined) label = 'codexStatsIdleTimeout'
    else if (event.code === 'TIMEOUT' || event.code === 'SERVER') label = 'codexStatsGateway'
    else if (event.code === 'TRANSPORT') label = 'codexStatsTransportError'
    else if (event.code === 'STREAM_CLOSED') label = 'codexStatsInterrupted'
  }
  const parts = [t(label)]
  if (event.status !== undefined) parts.push(`HTTP ${event.status}`)
  if (event.code) parts.push(event.code)
  if (event.closeCode !== undefined) parts.push(t('codexStatsCloseCode', { code: event.closeCode }))
  if (event.frames !== undefined) parts.push(t('codexStatsFrames', { count: event.frames }))
  if (event.incremental !== undefined) parts.push(t(event.incremental ? 'codexStatsDelta' : 'codexStatsFull'))
  if (event.reused !== undefined) parts.push(t(event.reused ? 'codexStatsReused' : 'codexStatsFresh'))
  if (event.partial !== undefined) parts.push(t(event.partial ? 'codexStatsPartial' : 'codexStatsNoOutput'))
  if (event.kind === 'failure' && event.partial !== undefined) parts.push(t('codexStatsCheckActions'))
  if (event.protectionSeconds !== undefined) parts.push(t('codexStatsProtectionDuration', { seconds: event.protectionSeconds }))
  return parts.join(' · ')
}

const timingGroups: Record<TimingGroup, SubscriptionsKey> = {
  fresh: 'codexTimingFresh', reused: 'codexTimingReused', sse: 'codexStatsSse', compact: 'codexStatsPreflight',
}

function milliseconds(n: number) { return `${n.toLocaleString()} ms` }

function timingRow(rows: Rows, label: SubscriptionsKey, summary?: TimingSummary) {
  if (!summary?.count) return
  const tail = summary.p95 === undefined ? '' : ` · P95 ${milliseconds(summary.p95)}`
  rows.push([label, `P50 ${milliseconds(summary.p50)}${tail} · n=${summary.count}`])
}

function TimingBreakdown({ timing, t }: { timing: TimingSnapshot; t: Props['t'] }) {
  const handshakes: Rows = []
  timingRow(handshakes, 'codexStatsSuccess', timing.handshake)
  timingRow(handshakes, 'codexStatsFailure', timing.failedHandshake)
  const groups = (Object.keys(timingGroups) as TimingGroup[]).map(group => {
    const rows: Rows = []
    const data = timing.groups[group]
    timingRow(rows, 'codexTimingEvent', data?.firstEventMs)
    timingRow(rows, 'codexTimingOutput', data?.firstOutputMs)
    timingRow(rows, 'codexTimingText', data?.firstTextMs)
    timingRow(rows, 'codexTimingDuration', data?.durationMs)
    return { group, rows }
  }).filter(({ rows }) => rows.length)
  return <details style={{ marginTop: 12 }}>
    <summary style={{ cursor: 'pointer', fontWeight: 600 }}>{t('codexTimingTitle')}</summary>
    <div style={secondary}>{t('codexTimingWindow')}</div>
    {handshakes.length > 0 && <StatsGroup title="codexTimingHandshake" rows={handshakes} t={t} />}
    {!groups.length && <div style={secondary}>{t('codexTimingEmpty')}</div>}
    {groups.map(({ group, rows }) => <StatsGroup key={group} title={timingGroups[group]} rows={rows} t={t} />)}
  </details>
}

function TransportSnapshot({ data, t }: { data: CodexDiagnostics; t: Props['t'] }) {
  const { last, recent = [] } = data
  const rows: Rows = [
    ['codexStatsConfigured', data.configured],
    ['codexStatsZstdSetting', t(data.zstdEnabled ? 'codexStatsOn' : 'codexStatsOff')],
    ['codexStatsCompactSetting', t(data.compactEnabled ? 'codexStatsOn' : 'codexStatsOff')],
  ]
  if (last) {
    const actual = last.kind === 'compact' ? t('codexStatsPreflight')
      : last.kind === 'sse' ? last.zstd ? 'SSE · Zstd' : 'SSE'
      : ['WebSocket', t(last.incremental ? 'codexStatsDelta' : 'codexStatsFull'),
        last.reused === undefined ? '' : t(last.reused ? 'codexStatsReused' : 'codexStatsFresh')].filter(Boolean).join(' · ')
    rows.push(['codexStatsLast', actual], ['codexStatsStarted', formatInstant(last.at)],
      ['codexStatsOutcome', t(last.outcome === 'pending' ? 'codexStatsPending' : last.outcome === 'success' ? 'codexStatsSuccess' : 'codexStatsFailure')])
    if (last.miss) rows.push(['codexStatsMiss', t(Object.hasOwn(missLabels, last.miss) ? missLabels[last.miss] : 'codexStatsOther')])
    if (last.kind === 'sse') {
      if (last.sseReason) rows.push(['codexStatsWhySse', t(Object.hasOwn(sseLabels, last.sseReason) ? sseLabels[last.sseReason] : 'codexStatsOther')])
      if (!last.zstd && last.plainReason) rows.push(['codexStatsWhyPlain', t(Object.hasOwn(plainLabels, last.plainReason) ? plainLabels[last.plainReason] : 'codexStatsOther')])
    }
    if (last.handshakeMs !== undefined) rows.push(['codexTimingHandshake', milliseconds(last.handshakeMs)])
    if (last.firstEventMs !== undefined) rows.push(['codexTimingEvent', milliseconds(last.firstEventMs)])
    if (last.firstOutputMs !== undefined) rows.push(['codexTimingOutput', milliseconds(last.firstOutputMs)])
    if (last.firstTextMs !== undefined) rows.push(['codexTimingText', milliseconds(last.firstTextMs)])
    if (last.durationMs !== undefined) rows.push(['codexTimingDuration', milliseconds(last.durationMs)])
  } else rows.push(['codexStatsLast', t('codexStatsNone')])
  rows.push(['codexStatsSockets', data.openSockets], ['codexStatsBypass', data.bypassRoutes], ['codexStatsProtected', data.protectedRoutes])
  if (data.protectUntil !== undefined) rows.push(['codexStatsProtectUntil', formatInstant(data.protectUntil)])
  return <>
    <StatsGroup t={t} title="codexStatsSnapshot" rows={rows} />
    {data.timing && last && <div style={secondary}>{t('codexTimingHint')}</div>}
    <div style={secondary}>{t('codexStatsRoutes')}</div>
    <section>
      <h4 style={heading}>{t('codexStatsEvents')}</h4>
      {recent.length === 0 ? <div style={secondary}>{t('codexStatsEmpty')}</div>
        : <ol tabIndex={0} aria-label={t('codexStatsEvents')} style={{ margin: 0, padding: 0, listStyle: 'none', maxHeight: 144, overflowY: 'auto' }}>
          {recent.map((event, i) => <li key={i} style={{ display: 'flex', gap: '0 8px', flexWrap: 'wrap', marginBottom: 4 }}>
            <time style={secondary}>{formatInstant(event.at)}</time>
            <span>{eventText(event, t)}</span>
          </li>)}
        </ol>}
    </section>
  </>
}

function share(part: number, total: number) {
  if (!(total > 0) || !Number.isFinite(part)) return '—'
  if (part < 0) return -part / total < 0.001 ? '>−0.1%' : `${(part / total * 100).toFixed(1)}%`
  return formatPercent(part / total)
}

const fallbackLabels: Record<CompactReason, SubscriptionsKey> = {
  invalid: 'codexCompactInvalid', preflightHttp: 'codexCompactPreflightHttp', send: 'codexCompactSend',
  read: 'codexCompactRead', summaryHttp: 'codexCompactSummaryHttp', unknown: 'codexStatsOther',
}

function CompactBreakdown({ data, enabled, t }: { data: CompactStats; enabled: boolean; t: Props['t'] }) {
  const reasons = reasonRows(fallbackLabels, data.reasons)
  const saved = data.fullBytes - data.compactedBytes
  return <details style={{ marginTop: 12 }}>
    <summary style={{ cursor: 'pointer', fontWeight: 600 }}>{t('codexCompactTitle')}</summary>
    {!data.started ? <div style={secondary}>{t(enabled ? 'codexCompactEmpty' : 'codexCompactOff')}</div> : <>
      <StatsGroup title="codexCompactFlows" t={t} rows={[
        ['codexCompactStarted', data.started], ['codexCompactPending', data.pending],
        ['codexCompactNative', data.nativeFinished], ['codexCompactFallback', data.fallbackFinished],
        ['codexCompactUnfinished', data.unfinished],
      ]} />
      <div style={secondary}>{t('codexCompactHint')}</div>
      {reasons.length > 0 && <StatsGroup title="codexCompactReasons" t={t} rows={reasons} />}
      {data.nativeFinished > 0 && <>
        <StatsGroup title="codexCompactComparison" t={t} rows={[
          ['codexCompactOriginal', data.fullBytes], ['codexCompactActual', data.compactedBytes],
          ['codexCompactReduction', share(saved, data.fullBytes)],
        ]} />
        <div style={secondary}>{t('codexCompactBytesHint')}</div>
      </>}
    </>}
  </details>
}

export function CodexStatsValues({ snapshot: s, t }: { snapshot: CodexMetricsSnapshot; t: Props['t'] }) {
  const d = s.diagnostics
  const sseRows = reasonRows(sseLabels, d?.sseReasons)
  const plainRows = reasonRows(plainLabels, d?.plainReasons)
  const attempts: Rows = [
    ['codexStatsRequests', s.requests], ['codexStatsFailedRequests', s.failed],
    ['codexStatsSse', s.sse], ['codexStatsWebSocket', s.websocket], ['codexStatsIncremental', s.incremental],
  ]
  const bytes: Rows = [['codexStatsBaseline', s.baselineBytes], ['codexStatsSent', s.sentBytes]]
  if (d) {
    if (d.pending !== undefined) attempts.push(['codexStatsInFlight', d.pending])
    if (d.incrementalPending !== undefined) attempts.push(['codexStatsDeltaPending', d.incrementalPending])
    attempts.push(['codexStatsDeltaShare', share(s.incremental, s.websocket)],
      ['codexStatsDeltaSuccess', d.incrementalSuccess],
      [d.incrementalPending === undefined ? 'codexStatsDeltaRate' : 'codexStatsSettledRate', share(d.incrementalSuccess, s.incremental - (d.incrementalPending ?? 0))],
      ['codexStatsReuseCount', d.reused], ['codexStatsReuseShare', share(d.reused, s.websocket)])
    const saved = d.zstdBaselineBytes - d.zstdSentBytes
    bytes.push(['codexStatsDeltaSaved', d.incrementalSavedBytes], ['codexStatsZstdCount', d.zstdRequests],
      ['codexStatsRejected', d.zstdRejected], ['codexStatsZstdSaved', saved], ['codexStatsZstdShare', share(saved, d.zstdBaselineBytes)])
  }
  attempts.push(['codexStatsCompact', s.compact], ['codexStatsCompactAccepted', s.compactAccepted ?? '—'],
    ['codexStatsFallbacks', s.compactFallbacks ?? '—'])
  // Cached and reasoning tokens are already included in input and output, respectively.
  return <div style={{ fontSize: 12, lineHeight: '18px', overflowWrap: 'anywhere' }}>
    {d && <TransportSnapshot data={d} t={t} />}
    {d?.timing && <TimingBreakdown timing={d.timing} t={t} />}
    {d?.compaction && <CompactBreakdown data={d.compaction} enabled={d.compactEnabled} t={t} />}
    <StatsGroup title="codexStatsAttempts" rows={attempts} t={t} />
    {s.compact > 0 && !d?.compaction && <div style={secondary}>{t('codexCompactMissing')}</div>}
    {sseRows.length > 0 && <>
      <StatsGroup title="codexStatsSseReasons" rows={sseRows} t={t} />
      <div style={secondary}>{t('codexStatsSseHint')}</div>
    </>}
    {s.sse > 0 && !d?.sseReasons && <div style={secondary}>{t('codexStatsNoReasons')}</div>}
    {plainRows.length > 0 && <StatsGroup title="codexStatsPlainReasons" rows={plainRows} t={t} />}
    <StatsGroup title="codexStatsBytes" rows={bytes} t={t} />
    {d && <div style={secondary}>{t('codexStatsBytesHint')}</div>}
    <StatsGroup title="codexStatsTokens" t={t} rows={[
      ['codexStatsReports', s.usageReports], ['usageKpiTotal', s.inputTokens + s.outputTokens],
      ['codexStatsInput', s.inputTokens], ['codexStatsCached', s.cachedTokens],
      ['codexStatsOutput', s.outputTokens], ['codexStatsReasoning', s.reasoningTokens],
      ['codexStatsCacheShare', share(s.cachedTokens, s.inputTokens)],
    ]} />
    {s.requests > 0 && s.usageReports === 0 && <div role="status">{t('codexStatsNoUsage')}</div>}
  </div>
}
