import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { AccountDiagnostics } from '../auth/rpc.js'
import { PROVIDER_IDS, type ProviderId } from '../auth/store.js'
import type { CodexMetrics, CodexMetricsSnapshot } from '../providers/codex-metrics.js'

interface Sources {
  accounts(provider: ProviderId): readonly (AccountDiagnostics | null)[] | undefined
  codex(): CodexMetricsSnapshot | undefined
  recovery(): ReturnType<CodexMetrics['recoveryCounts']>
}

// The same fixed keys specify both the output schema and the numeric projection.
const integer = { type: 'integer', required: true } as const
function counters<const K extends string>(...keys: K[]) {
  const properties = Object.fromEntries(keys.map(key => [key, integer])) as Record<K, typeof integer>
  return {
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
const sseReasons = counters('configured', 'noSession', 'auxiliary', 'summary', 'protected', 'bypass', 'busy', 'handshake', 'stale', 'unknown')
const percent = { oneOf: [{ type: 'number' }, { type: 'null' }], required: true } as const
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
    description: 'Read plugin-wide Codex transport, compression and recovery counts since load, plus anonymous in-memory provider health (not a login check).',
    parameters: {}, host: 'independent', isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object', additionalProperties: false, properties: {
          observedAtMs: integer,
          codex: { type: 'object', additionalProperties: false, properties: {
            attempts: attempts.schema, transport: transport.schema, compaction: flows.schema, recoveryEvents: recovery.schema,
            sseReasons: sseReasons.schema,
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
    async execute(args) {
      if (Object.keys(args).length) throw new Error('This tool takes no arguments')
      try {
        const codex = readCodex(source)
        const providerHealth = PROVIDER_IDS.flatMap(provider => {
          const rows = source.accounts(provider)
          return rows ? [{ provider, ...health(rows) }] : []
        })
        return { observedAtMs: Date.now(), ...codex && { codex }, providerHealth }
      } catch {
        // Never surface a thrown provider message, account identifier or stack as data.
        throw new Error('Subscription diagnostics unavailable')
      }
    },
  })
}
