import type { DiscoveredModel } from './common.js'

export const speedReasons = ['unobserved', 'noMatch', 'unknown', 'notAdvertised', 'mixed', 'poolAlias', 'available'] as const
export type SpeedReason = typeof speedReasons[number]

interface Row {
  oldest: number
  advertised: number
  unknown: number
  negative: number
  fast: boolean
  poolAlias: boolean
}

/** One menu evaluation, replaced as a unit. No session history or raw catalog payloads. */
export class CodexSpeedTable {
  private readonly rows = new Map<string, Row>()
  private readonly fast = new Set<string>()
  private readonly ultra = new Set<string>()
  private readonly fastAliases: string[] = []
  private readonly ultraAliases: string[] = []

  add(route: string, model: DiscoveredModel, at: number, independent = false) {
    const row = this.rows.get(route) ?? { oldest: at, advertised: 0, unknown: 0, negative: 0, fast: false, poolAlias: false }
    row.oldest = Math.min(row.oldest, at)
    if (model.fastTier) {
      row.fast = true
      if (independent) this.fastAliases.push(route)
      else this.fast.add(route)
    }
    if (model.ultrafastTier === true) {
      row.advertised++
      if (independent) this.ultraAliases.push(route)
      else if (!row.unknown && !row.negative) this.ultra.add(route)
    } else {
      if (model.ultrafastTier === false) row.negative++
      else row.unknown++
      this.ultra.delete(route)
    }
    this.rows.set(route, row)
  }

  get hasSharedUltra() { return this.ultra.size > 0 }
  excludePoolAlias(id: string) {
    if (this.ultra.delete(id)) this.rows.get(id)!.poolAlias = true
  }
  menu() {
    return { fastModels: [...this.fast, ...this.fastAliases], ultrafastModels: [...this.ultra, ...this.ultraAliases] }
  }

  describe(route: string, now = Date.now()) {
    const row = this.rows.get(route)
    const reason: SpeedReason = !row ? 'noMatch' : row.poolAlias ? 'poolAlias'
      : row.advertised && (row.negative || row.unknown) ? 'mixed'
      : row.advertised ? 'available' : row.unknown ? 'unknown' : 'notAdvertised'
    return { reason, fast: row?.fast ?? false, advertised: row?.advertised ?? 0,
      unknown: row?.unknown ?? 0, negative: row?.negative ?? 0,
      oldestCatalogAgeMs: row ? Math.max(0, Math.trunc(now - row.oldest)) : null }
  }
}
