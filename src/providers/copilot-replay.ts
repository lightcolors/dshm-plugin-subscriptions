import type { ReasoningReplayItem } from '../translate/responses.js'

interface Bundle {
  scope: string
  items: ReasoningReplayItem[]
  bytes: number
  at: number
  refs: number
}

const IDLE_MS = 30 * 60_000

/** Per-adapter ephemeral replay. Budget serialized items once per response, not per parallel call. */
export class CopilotReplay {
  private readonly scopes = new Map<string, Map<string, Bundle>>()
  private readonly bundles = new Set<Bundle>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private bytes = 0
  constructor(private readonly limit = 16 * 1024 * 1024) {}

  get retainedBytes(): number { return this.bytes }

  clear(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    this.scopes.clear()
    this.bundles.clear()
    this.bytes = 0
  }

  private release(entry: Bundle): void {
    if (--entry.refs > 0) return
    this.bundles.delete(entry)
    this.bytes -= entry.bytes
  }

  private prune(now: number): void {
    for (const entry of this.bundles) {
      if (now - entry.at < IDLE_MS && this.bytes <= this.limit) break
      const calls = this.scopes.get(entry.scope)!
      for (const [id, value] of calls) {
        if (value !== entry) continue
        calls.delete(id)
        this.release(entry)
      }
      if (!calls.size) this.scopes.delete(entry.scope)
    }
  }

  private schedule(): void {
    const first = this.bundles.values().next().value
    if (this.timer || !first) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.prune(Date.now())
      this.schedule()
    }, Math.max(1, Math.min(IDLE_MS, first.at + IDLE_MS - Date.now())))
    this.timer.unref()
  }

  capture(scope: string, ids: readonly string[], items: readonly ReasoningReplayItem[]): boolean {
    if (!ids.length || !items.length) return false
    const now = Date.now()
    this.prune(now)
    const calls = this.scopes.get(scope) ?? new Map<string, Bundle>()
    // Reused IDs must never resolve to older items, even for an oversized response.
    for (const id of ids) {
      const old = calls.get(id)
      if (old) { calls.delete(id); this.release(old) }
    }
    this.scopes.delete(scope)
    if (calls.size) this.scopes.set(scope, calls)
    let bytes = 0
    try {
      if (items.some(item => item.encrypted_content.length > this.limit)) return false
      bytes = Buffer.byteLength(JSON.stringify(items))
    } catch { return false } // unrepresentable replay must not break a completed tool turn
    if (bytes > this.limit) return false
    const entry: Bundle = { scope, items: [...items], bytes, at: now, refs: 0 }
    this.scopes.set(scope, calls)
    this.bundles.add(entry)
    this.bytes += bytes
    for (const id of ids.slice(-64)) {
      if (calls.has(id)) continue
      calls.set(id, entry)
      entry.refs++
    }
    while (calls.size > 64) {
      const [id, old] = calls.entries().next().value!
      calls.delete(id)
      this.release(old)
    }
    if (this.scopes.size > 32) {
      const [key, evicted] = this.scopes.entries().next().value!
      this.scopes.delete(key)
      for (const old of evicted.values()) this.release(old)
    }
    this.prune(now)
    this.schedule()
    return true
  }

  get(scope: string, id: string): readonly ReasoningReplayItem[] | undefined {
    const now = Date.now()
    this.prune(now)
    const calls = this.scopes.get(scope)
    const entry = calls?.get(id)
    if (!calls || !entry) return
    entry.at = now
    this.bundles.delete(entry)
    this.bundles.add(entry)
    calls.delete(id)
    calls.set(id, entry)
    this.scopes.delete(scope)
    this.scopes.set(scope, calls)
    return entry.items
  }
}
