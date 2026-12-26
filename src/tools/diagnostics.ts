import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { AccountDiagnostics } from '../auth/rpc.js'
import { PROVIDER_IDS, type ProviderId } from '../auth/store.js'
import type { CodexMetrics, CodexMetricsSnapshot } from '../providers/codex-metrics.js'
import type { TimingSnapshot, TimingSummary } from '../providers/codex-timing.js'
import { speedReasons, type CodexSpeedTable } from '../providers/codex-speed.js'

interface Sources {
  accounts(provider: ProviderId): readonly (AccountDiagnostics | null)[] | undefined
  codex(): CodexMetricsSnapshot | undefined
  recovery(): ReturnType<CodexMetrics['recoveryCounts']>
  speed?(model: string): ReturnType<CodexSpeedTable['describe']> | undefined
}

// The same fixed keys specify both the output schema and the numeric projection.
const integer = { type: 'integer', required: true } as const
function counters<const K extends string>(...keys: K[]) {
  const properties = Object.fromEntries(keys.map(key => [key, integer])) as Record<K, typeof integer>
  return {
    optionalSchema: { type: 'object', properties, additionalProperties: false } as const,
    schema: { type: 'object', properties, additionalProperties: false, required: true } as const,
    read(source: Partial<Record<K, number>>) {
      const result = {} as Record<K, number>
      for (const key of keys) {
        const value = source[key]
        if (value === undefined || !Number.isSafeInteger(value)) throw new Error('Invalid diagnostic counter')
        result[key] = value
      }
      return result
    },
  }
}

const attempts = counters('requests', 'failed', 'websocket', 'incremental', 'sse', 'compact', 'compactAccepted',
  'compactFallbacks', 'baselineBytes', 'sentBytes')
const transport = counters('pending', 'incrementalPending', 'incrementalSuccess', 'reused', 'incrementalSavedBytes',
  'zstdRequests', 'zstdRejected', 'zstdBaselineBytes', 'zstdSentBytes', 'openSockets', 'bypassRoutes', 'protectedRoutes')
const flows = counters('started', 'pending', 'nativeFinished', 'fallbackFinished', 'unfinished', 'fullBytes', 'compactedBytes')
const recovery = counters('closed', 'handshake', 'stale', 'busy', 'bypass', 'protected', 'protect', 'restored')
const incidents = counters('cancelled', 'accountSwitch', 'idleTimeout', 'gateway', 'limit', 'transport', 'interrupted', 'other')
const misses = counters('cold', 'disabled', 'notLonger', 'noPrefix', 'mismatch', 'changed', 'unknown')
const groups = ['fresh', 'reused', 'sse', 'compact'] as const
const milestones = ['firstEventMs', 'firstOutputMs', 'firstTextMs', 'durationMs'] as const
const latencySchema = { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
  group: { type: 'string', enum: [...groups, 'handshake', 'failedHandshake'], required: true },
  metric: { type: 'string', enum: milestones, required: true }, count: integer, p50Ms: integer, p95Ms: { type: 'integer' },
} } } as const

// Project only bounded aggregate samples. Neither event history nor the identity
// or timing of the last active session belongs in tool output.
function latency(timing: TimingSnapshot) {
  type Group = typeof groups[number] | 'handshake' | 'failedHandshake'
  type Metric = typeof milestones[number]
  const rows: { group: Group; metric: Metric; count: number; p50Ms: number; p95Ms?: number }[] = []
  function add(group: Group, metric: Metric, sample?: TimingSummary) {
    if (!sample) return
    const { count, p50, p95 } = sample
    if (!Number.isSafeInteger(count) || count < 1 || count > 64 || !Number.isSafeInteger(p50) || p50 < 0
      || (p95 !== undefined && (!Number.isSafeInteger(p95) || p95 < p50 || count < 20))) throw new Error('Invalid latency sample')
    rows.push({ group, metric, count, p50Ms: p50, ...p95 === undefined ? {} : { p95Ms: p95 } })
  }
  add('handshake', 'durationMs', timing.handshake)
  add('failedHandshake', 'durationMs', timing.failedHandshake)
  for (const group of groups) for (const metric of milestones) add(group, metric, timing.groups[group]?.[metric])
  return rows
}
const sseReasons = counters('configured', 'noSession', 'auxiliary', 'summary', 'protected', 'bypass', 'busy', 'handshake', 'stale', 'leaseLost', 'unknown')
const percent = { oneOf: [{ type: 'number' }, { type: 'null' }], required: true } as const
const speedCounts = counters('advertised', 'negative', 'unknown')
// The route may contain an account key. Only return whitelisted observations, never its id.
function readSpeed(source: Sources, model: string) {
  const row = source.speed?.(model) ?? { reason: 'unobserved' as const, fast: false, advertised: 0,
    negative: 0, unknown: 0, oldestCatalogAgeMs: null }
  const { reason, fast, oldestCatalogAgeMs } = row
  if (!speedReasons.includes(reason) || typeof fast !== 'boolean' || (oldestCatalogAgeMs !== null
    && (!Number.isSafeInteger(oldestCatalogAgeMs) || oldestCatalogAgeMs < 0))) throw new Error('Invalid speed observation')
  return { reason, fast, oldestCatalogAgeMs, ...speedCounts.read(row) }
}
const pct = (part: number, total: number) => total > 0 ? Math.round(part / total * 10000) / 100 : null

function readCodex(source: Sources) {
  const snapshot = source.codex()
  const d = snapshot?.diagnostics
  if (!snapshot) return undefined
  if (!d?.compaction || !d.sseReasons) throw new Error('Incomplete Codex diagnostics')
  const a = attempts.read(snapshot)
  const t = transport.read(d)
  const zstdSavedBytes = t.zstdBaselineBytes - t.zstdSentBytes
  return {
    attempts: a, transport: t, compaction: flows.read(d.compaction), recoveryEvents: recovery.read(source.recovery()),
    sseReasons: sseReasons.read(d.sseReasons),
    ...d.incidents && { incidents: incidents.read(d.incidents) },
    ...d.misses && { misses: misses.read(d.misses) },
    ...d.timing && { latency: latency(d.timing) },
    incrementalSuccessPct: pct(t.incrementalSuccess, a.incremental - t.incrementalPending),
    incrementalPct: pct(a.incremental, a.websocket), reusePct: pct(t.reused, a.websocket),
    zstdSavedBytes, zstdReductionPct: pct(zstdSavedBytes, t.zstdBaselineBytes),
    savedBytes: a.baselineBytes - a.sentBytes,
  }
}

function health(rows: readonly (AccountDiagnostics | null)[]) {
  const result = { managed: rows.length, noSignal: 0, cooling: 0, limited: 0, authBlocked: 0,
    refreshing: 0, lastRefreshSucceeded: 0, lastRefreshFailed: 0 }
  for (const row of rows) {
    if (!row) { result.noSignal++; continue }
    if (row.cooldowns?.length || row.allowanceUntil !== undefined) result.cooling++
    if (row.allowanceUntil !== undefined || row.cooldowns?.some(item => item.cause === 'limit')) result.limited++
    if (row.cooldowns?.some(item => item.cause === 'auth')) result.authBlocked++
    if (row.refresh?.state === 'refreshing') result.refreshing++
    if (row.refresh?.state === 'succeeded') result.lastRefreshSucceeded++
    if (row.refresh?.state === 'failed') result.lastRefreshFailed++
  }
  return result
}

export function createDiagnosticsTool(source: Sources): ToolDefinition {
  return defineTool({
    name: 'subscriptions_diagnostics',
    description: 'Read plugin-wide Codex transport, compression, recovery, failures and incremental misses, latency by transport (last 64 successes per group; handshakes separate), anonymous provider health and calling Codex route Ultrafast menu evidence. No network or entitlement check. Unknown means missing tier metadata.',
    parameters: {}, host: 'independent', isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object', additionalProperties: false, properties: {
          observedAtMs: integer,
          codexSpeed: { type: 'object', additionalProperties: false, properties: {
            reason: { type: 'string', enum: speedReasons, required: true },
            fast: { type: 'boolean', required: true },
            oldestCatalogAgeMs: { oneOf: [{ type: 'integer' }, { type: 'null' }], required: true },
            ...speedCounts.schema.properties,
          } },
          codex: { type: 'object', additionalProperties: false, properties: {
            attempts: attempts.schema, transport: transport.schema, compaction: flows.schema, recoveryEvents: recovery.schema,
            sseReasons: sseReasons.schema,
            incidents: incidents.optionalSchema, misses: misses.optionalSchema, latency: latencySchema,
            incrementalSuccessPct: percent, incrementalPct: percent, reusePct: percent,
            zstdSavedBytes: integer, zstdReductionPct: percent, savedBytes: integer,
          } },
          providerHealth: { type: 'array', required: true, items: {
            type: 'object', additionalProperties: false, properties: {
              provider: { type: 'string', enum: PROVIDER_IDS, required: true },
              managed: integer, noSignal: integer, cooling: integer, limited: integer, authBlocked: integer,
              refreshing: integer, lastRefreshSucceeded: integer, lastRefreshFailed: integer,
            },
          } },
        },
      },
      render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      if (Object.keys(args).length) throw new Error('This tool takes no arguments')
      try {
        const codex = readCodex(source)
        const route = exec.agent?.session?.requestHeader?.()?.config
        const provider = route?.provider ?? exec.agent?.options.provider
        const model = route?.model ?? exec.agent?.options.model
        const codexSpeed = codex && provider === 'codex' && model ? readSpeed(source, model) : undefined
        const providerHealth = PROVIDER_IDS.flatMap(provider => {
          const rows = source.accounts(provider)
          return rows ? [{ provider, ...health(rows) }] : []
        })
        return { observedAtMs: Date.now(), ...codex && { codex }, ...codexSpeed && { codexSpeed }, providerHealth }
      } catch {
        // Never surface a thrown provider message, account identifier or stack as data.
        throw new Error('Subscription diagnostics unavailable')
      }
    },
  })
}
