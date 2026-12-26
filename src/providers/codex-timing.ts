/** Monotonic milliseconds. A missing milestone is not a zero-duration sample. */
export interface AttemptTiming {
  firstEventMs?: number
  firstOutputMs?: number
  firstTextMs?: number
  durationMs?: number
  handshakeMs?: number
}

export interface TimingSummary {
  count: number
  p50: number
  p95?: number
}

export type TimingGroup = 'fresh' | 'reused' | 'sse' | 'compact'
const milestones = ['firstEventMs', 'firstOutputMs', 'firstTextMs', 'durationMs'] as const
type Milestone = typeof milestones[number]
export interface TimingSnapshot {
  handshake?: TimingSummary
  failedHandshake?: TimingSummary
  groups: Partial<Record<TimingGroup, Partial<Record<Milestone, TimingSummary>>>>
}

const WINDOW = 64

function append<T>(values: T[], value: T) {
  if (values.length === WINDOW) values.shift()
  values.push(value)
}

// Sort copies only when the operator asks for a snapshot. Nearest rank, not interpolation.
function summarize(values: number[]): TimingSummary {
  const count = values.length
  values.sort((a, b) => a - b)
  return { count, p50: values[Math.ceil(count / 2) - 1],
    ...count < 20 ? {} : { p95: values[Math.ceil(count * 0.95) - 1] } }
}

export class CodexTiming {
  private readonly samples: Record<TimingGroup, AttemptTiming[]> = { fresh: [], reused: [], sse: [], compact: [] }
  private readonly handshake: number[] = []
  private readonly failedHandshake: number[] = []

  constructor(private readonly now: () => number = () => performance.now()) {}

  start() {
    const start = this.now()
    return () => Math.max(0, Math.round(this.now() - start))
  }

  startHandshake() {
    const elapsed = this.start()
    return (ready: boolean) => {
      const ms = elapsed()
      append(ready ? this.handshake : this.failedHandshake, ms)
      return ms
    }
  }

  success(group: TimingGroup, timing: AttemptTiming) {
    const sample: AttemptTiming = {}
    for (const key of milestones) {
      if (timing[key] !== undefined) sample[key] = timing[key]
    }
    append(this.samples[group], sample)
  }

  snapshot(): TimingSnapshot {
    const result: TimingSnapshot = { groups: {} }
    if (this.handshake.length) result.handshake = summarize(this.handshake.slice())
    if (this.failedHandshake.length) result.failedHandshake = summarize(this.failedHandshake.slice())
    for (const group of Object.keys(this.samples) as TimingGroup[]) {
      const samples = this.samples[group]
      if (!samples.length) continue
      const summary: Partial<Record<Milestone, TimingSummary>> = {}
      result.groups[group] = summary
      for (const key of milestones) {
        const values = samples.map(s => s[key]).filter(n => n !== undefined)
        if (values.length) summary[key] = summarize(values)
      }
    }
    return result
  }
}
