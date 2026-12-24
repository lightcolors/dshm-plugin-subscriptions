import type { TokenUsage } from '@deepseek-ai/dsh-llm'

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
}

export interface CodexAttempt {
  usage(value: TokenUsage): void
  end(success: boolean): void
}

const count = (n: number) => Number.isSafeInteger(n) && n >= 0

export function validCodexUsage(usage: TokenUsage): boolean {
  const { inputTokens, cacheReadTokens = 0, outputTokens, reasoningTokens = 0 } = usage
  return [inputTokens, cacheReadTokens, inputTokens + cacheReadTokens, outputTokens, reasoningTokens].every(count)
    && reasoningTokens <= outputTokens
}

/** Counts application payloads handed to the transport, not TLS or HTTP framing. */
export class CodexMetrics {
  private readonly totals: CodexMetricsSnapshot = {
    requests: 0, sse: 0, websocket: 0, incremental: 0, compact: 0, failed: 0,
    compactAccepted: 0, compactFallbacks: 0,
    baselineBytes: 0, sentBytes: 0, inputTokens: 0, cachedTokens: 0,
    outputTokens: 0, reasoningTokens: 0, usageReports: 0,
  }

  snapshot(): CodexMetricsSnapshot { return { ...this.totals } }

  compactFallback(): void { this.totals.compactFallbacks++ }

  begin(kind: 'sse' | 'websocket' | 'compact', sent: number, baseline = sent, incremental = false): CodexAttempt {
    const totals = this.totals
    totals.requests++
    totals[kind]++
    if (incremental) totals.incremental++
    totals.sentBytes += sent
    totals.baselineBytes += baseline
    let ended = false
    let reported = false
    return {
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
        if (!ended && success && kind === 'compact') totals.compactAccepted++
        if (!ended && !success) totals.failed++
        ended = true
      },
    }
  }
}
