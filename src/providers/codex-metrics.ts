import type { StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { CodexTiming, type AttemptTiming, type TimingSnapshot } from './codex-timing.js'
import type { CodexTransport } from './codex-websocket.js'

export interface CodexSocketState {
  openSockets: number
  protectedRoutes: number
  bypassRoutes: number
  protectUntil?: number
}

type AttemptKind = 'sse' | 'websocket' | 'compact'
export type SocketFallback = 'protected' | 'bypass' | 'busy' | 'handshake' | 'stale' | 'leaseLost'
export type SseReason = SocketFallback | 'configured' | 'noSession' | 'auxiliary' | 'summary' | 'unknown'
export type PlainReason = 'disabled' | 'small' | 'unavailable' | 'noGain' | 'compressionError' | 'rejected' | 'refresh' | 'unknown'
interface AttemptDetails {
  handshakeMs?: number
  reused?: boolean
  miss?: 'cold' | 'changed' | 'disabled' | 'notLonger' | 'noPrefix' | 'mismatch' | 'unknown'
  zstd?: boolean
  sseReason?: SseReason
  plainReason?: PlainReason
}

export type CodexEventKind = 'handshake' | 'busy' | 'stale' | 'bypass' | 'protected' | 'protect' | 'restored' | 'closed'
  | 'zstdRejected' | 'compactFallback' | 'refresh' | 'failure' | 'cancelled' | 'accountSwitch'
export interface CodexEvent {
  kind: CodexEventKind
  at: number
  frames?: number
  closeCode?: number
  partial?: boolean
  incremental?: boolean
  reused?: boolean
  protectionSeconds?: number
  status?: number
  code?: string
}

export type CompactReason = 'invalid' | 'preflightHttp' | 'send' | 'read' | 'summaryHttp' | 'unknown'
export interface CompactStats {
  started: number
  pending: number
  nativeFinished: number
  fallbackFinished: number
  unfinished: number
  fullBytes: number
  compactedBytes: number
  reasons: Record<CompactReason, number>
}

export interface CompactFlow {
  fallback(reason: CompactReason, status?: number): void
  end(success: boolean, summaryBytes?: number): void
}

export interface CodexDiagnostics extends CodexSocketState {
  configured: CodexTransport
  zstdEnabled: boolean
  compactEnabled: boolean
  last?: AttemptDetails & AttemptTiming & { at: number; kind: AttemptKind; incremental: boolean; outcome: 'pending' | 'success' | 'failed' }
  timing?: TimingSnapshot
  incidents?: Record<'cancelled' | 'accountSwitch' | 'idleTimeout' | 'gateway' | 'limit' | 'transport' | 'interrupted' | 'other', number>
  misses?: Record<NonNullable<AttemptDetails['miss']>, number>
  compaction?: CompactStats
  reused: number
  incrementalSuccess: number
  pending?: number
  incrementalPending?: number
  sseReasons?: Record<SseReason, number>
  plainReasons?: Record<PlainReason, number>
  incrementalSavedBytes: number
  zstdRequests: number
  zstdRejected: number
  zstdBaselineBytes: number
  zstdSentBytes: number
  recent: CodexEvent[]
}

/** Adapter lifetime only. No session keys, account identifiers, prompts or headers. */
export interface CodexMetricsSnapshot {
  requests: number
  sse: number
  websocket: number
  incremental: number
  compact: number
  compactAccepted: number
  compactFallbacks: number
  failed: number
  baselineBytes: number
  sentBytes: number
  inputTokens: number
  cachedTokens: number
  outputTokens: number
  reasoningTokens: number
  usageReports: number
  diagnostics?: CodexDiagnostics
}

export interface CodexAttempt {
  firstEvent(): void
  observe(chunk: StreamChunk): void
  usage(value: TokenUsage): void
  end(success: boolean): void
}

const count = (n: number) => Number.isSafeInteger(n) && n >= 0
const safeCodes = new Set(['AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL', 'RATE_LIMIT', 'QUOTA', 'SERVER',
  'TIMEOUT', 'TRANSPORT', 'STREAM_CLOSED', 'MALFORMED_RESPONSE', 'EMPTY_RESPONSE', 'CONTEXT_WINDOW_EXCEEDED'])
const MAX_EVENTS = 12

// Only count fixed labels. In particular, never store a caller's purpose or an error string.
function recordReason<T extends string>(counts: Record<T | 'unknown', number>, value?: T | 'unknown'): T | 'unknown' {
  const key = typeof value === 'string' && Object.hasOwn(counts, value) ? value : 'unknown'
  counts[key]++
  return key
}

export function validCodexUsage(usage: TokenUsage): boolean {
  const { inputTokens, cacheReadTokens = 0, outputTokens, reasoningTokens = 0 } = usage
  return [inputTokens, cacheReadTokens, inputTokens + cacheReadTokens, outputTokens, reasoningTokens].every(count)
    && reasoningTokens <= outputTokens
}

/** Counts application payloads handed to the transport, not TLS or HTTP framing. */
export class CodexMetrics {
  private readonly timing: CodexTiming

  constructor(now?: () => number) {
    this.timing = new CodexTiming(now)
  }

  startHandshake() { return this.timing.startHandshake() }

  private readonly events: CodexEvent[] = []
  private readonly incidents = { cancelled: 0, accountSwitch: 0, idleTimeout: 0, gateway: 0, limit: 0, transport: 0, interrupted: 0, other: 0 }
  private readonly misses = { cold: 0, changed: 0, disabled: 0, notLonger: 0, noPrefix: 0, mismatch: 0, unknown: 0 }
  // Lifetime event counts are independent of the short UI history and retry counts.
  private readonly recovery = {
    closed: 0, handshake: 0, stale: 0, busy: 0, bypass: 0, protected: 0, protect: 0, restored: 0,
  }

  recoveryCounts() { return { ...this.recovery } }
  private readonly compaction: CompactStats = {
    started: 0, pending: 0, nativeFinished: 0, fallbackFinished: 0, unfinished: 0,
    fullBytes: 0, compactedBytes: 0,
    reasons: { invalid: 0, preflightHttp: 0, send: 0, read: 0, summaryHttp: 0, unknown: 0 },
  }
  private last: CodexDiagnostics['last']
  private readonly sseReasons: Record<SseReason, number> = {
    configured: 0, noSession: 0, auxiliary: 0, summary: 0, protected: 0, bypass: 0, busy: 0, handshake: 0, stale: 0, leaseLost: 0, unknown: 0,
  }
  private readonly plainReasons: Record<PlainReason, number> = {
    disabled: 0, small: 0, unavailable: 0, noGain: 0, compressionError: 0, rejected: 0, refresh: 0, unknown: 0,
  }
  private readonly wire = {
    pending: 0, incrementalPending: 0,
    reused: 0, incrementalSuccess: 0, incrementalSavedBytes: 0,
    zstdRequests: 0, zstdRejected: 0, zstdBaselineBytes: 0, zstdSentBytes: 0,
  }
  private readonly totals: CodexMetricsSnapshot = {
    requests: 0, sse: 0, websocket: 0, incremental: 0, compact: 0, failed: 0,
    compactAccepted: 0, compactFallbacks: 0,
    baselineBytes: 0, sentBytes: 0, inputTokens: 0, cachedTokens: 0,
    outputTokens: 0, reasoningTokens: 0, usageReports: 0,
  }

  snapshot(diagnostics?: CodexDiagnostics): CodexMetricsSnapshot {
    return diagnostics ? { ...this.totals, diagnostics } : { ...this.totals }
  }

  diagnostics(configured: CodexTransport, zstdEnabled: boolean, compactEnabled: boolean, sockets: CodexSocketState): CodexDiagnostics {
    return {
      configured, zstdEnabled, compactEnabled, ...sockets, ...this.wire,
      timing: this.timing.snapshot(),
      incidents: { ...this.incidents }, misses: { ...this.misses },
      compaction: { ...this.compaction, reasons: { ...this.compaction.reasons } },
      sseReasons: { ...this.sseReasons }, plainReasons: { ...this.plainReasons },
      ...this.last ? { last: { ...this.last } } : {},
      recent: this.events.map(event => ({ ...event })),
    }
  }

  /** Copy only allowlisted scalar fields. Never retain error objects, text, headers or IDs. */
  event(kind: CodexEventKind, details: Partial<Omit<CodexEvent, 'kind' | 'at'>> = {}): void {
    const record: CodexEvent = { at: Date.now(), kind }
    const { frames, closeCode, partial, status, code } = details
    if (frames !== undefined && count(frames)) record.frames = frames
    if (closeCode !== undefined && count(closeCode) && closeCode >= 1000 && closeCode <= 4999) record.closeCode = closeCode
    if (typeof partial === 'boolean') record.partial = partial
    if (kind === 'closed') {
      if (typeof details.incremental === 'boolean') record.incremental = details.incremental
      if (typeof details.reused === 'boolean') record.reused = details.reused
    }
    if (kind === 'protect' && details.protectionSeconds !== undefined && count(details.protectionSeconds)) {
      record.protectionSeconds = details.protectionSeconds
    }
    if (status !== undefined && count(status) && status >= 400 && status < 600) record.status = status
    if (typeof code === 'string') record.code = safeCodes.has(code) ? code : 'OTHER'
    if (kind === 'cancelled' || kind === 'accountSwitch') this.incidents[kind]++
    if (kind === 'failure') {
      const category = record.code === 'RATE_LIMIT' || record.code === 'QUOTA' ? 'limit'
        : record.code === 'SERVER' || (record.status !== undefined && record.code === 'TIMEOUT') ? 'gateway'
        : record.code === 'TIMEOUT' ? 'idleTimeout' : record.code === 'TRANSPORT' ? 'transport'
        : record.code === 'STREAM_CLOSED' ? 'interrupted' : 'other'
      this.incidents[category]++
    }
    if (kind === 'zstdRejected') this.wire.zstdRejected++
    if (Object.hasOwn(this.recovery, kind)) this.recovery[kind as keyof typeof this.recovery]++
    this.events.unshift(record)
    if (this.events.length > MAX_EVENTS) this.events.pop()
  }

  /** One logical checkpoint may contain several HTTP attempts. Never retain request objects. */
  beginCompaction(fullBytes: number): CompactFlow {
    const stats = this.compaction
    stats.started++
    stats.pending++
    let ended = false
    let fallback = false
    return {
      fallback: (reason, status) => {
        if (ended || fallback) return
        fallback = true
        recordReason(stats.reasons, reason)
        this.totals.compactFallbacks++
        this.event('compactFallback', status === undefined ? {} : { status })
      },
      end(success, summaryBytes) {
        if (ended) return
        ended = true
        stats.pending--
        if (!success) stats.unfinished++
        else if (fallback) stats.fallbackFinished++
        else if (summaryBytes !== undefined && count(summaryBytes) && count(fullBytes)) {
          stats.nativeFinished++
          stats.fullBytes += fullBytes
          stats.compactedBytes += summaryBytes
        } else stats.unfinished++
      },
    }
  }

  begin(kind: AttemptKind, sent: number, baseline = sent, incremental = false, details?: AttemptDetails): CodexAttempt {
    const timing = this.timing
    const elapsed = timing.start()
    const totals = this.totals
    // A late finish on an older parallel call must not replace the latest start.
    const last: NonNullable<CodexDiagnostics['last']> = { at: Date.now(), kind, incremental, outcome: 'pending' }
    this.last = last
    const wire = this.wire
    if (kind === 'websocket') {
      last.reused = details?.reused === true
      if (!last.reused && details?.handshakeMs !== undefined && count(details.handshakeMs)) last.handshakeMs = details.handshakeMs
      if (last.reused) wire.reused++
      if (incremental) wire.incrementalSavedBytes += baseline - sent
      else last.miss = recordReason(this.misses, details?.miss)
    } else if (kind === 'sse') {
      last.sseReason = recordReason(this.sseReasons, details?.sseReason)
      if (details?.zstd) {
        last.zstd = true
        wire.zstdRequests++
        wire.zstdBaselineBytes += baseline
        wire.zstdSentBytes += sent
      } else last.plainReason = recordReason(this.plainReasons, details?.plainReason)
    }
    wire.pending++
    if (incremental) wire.incrementalPending++
    totals.requests++
    totals[kind]++
    if (incremental) totals.incremental++
    totals.sentBytes += sent
    totals.baselineBytes += baseline
    let ended = false
    let reported = false
    return {
      firstEvent() {
        if (!ended && kind !== 'compact') last.firstEventMs ??= elapsed()
      },
      observe(chunk) {
        if (ended || last.firstTextMs !== undefined || kind === 'compact') return
        if (chunk.type === 'text-delta' && chunk.text) {
          last.firstTextMs = elapsed()
          last.firstOutputMs ??= last.firstTextMs
        } else if (last.firstOutputMs === undefined && (
          (chunk.type === 'reasoning-delta' && chunk.text) ||
          (chunk.type === 'tool-call-delta' && (chunk.name || chunk.argumentsDelta))
        )) last.firstOutputMs = elapsed()
      },
      usage(value) {
        if (ended || reported || !validCodexUsage(value)) return
        reported = true
        totals.usageReports++
        totals.cachedTokens += value.cacheReadTokens ?? 0
        totals.inputTokens += value.inputTokens + (value.cacheReadTokens ?? 0)
        totals.outputTokens += value.outputTokens
        totals.reasoningTokens += value.reasoningTokens ?? 0
      },
      end(success) {
        if (ended) return
        ended = true
        last.durationMs = elapsed()
        if (success) timing.success(kind === 'websocket' ? last.reused ? 'reused' : 'fresh' : kind, last)
        wire.pending--
        if (incremental) wire.incrementalPending--
        last.outcome = success ? 'success' : 'failed'
        if (success && kind === 'compact') totals.compactAccepted++
        if (success && incremental) wire.incrementalSuccess++
        if (!success) totals.failed++
      },
    }
  }
}
