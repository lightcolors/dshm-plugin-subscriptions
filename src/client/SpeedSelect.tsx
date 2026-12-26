/**
 * Codex uses the model menu, Claude keeps its composer toggle.
 * The host advertises Fast and Ultrafast
 * independently. Claude supports Fast only. Hide when neither is available.
 *
 * Every color resolves through a `--dsw-alias-*` design token and every
 * user-visible string goes through the locale `t` of the
 * 'settings.subscriptions' namespace, same as the settings section.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { CSSProperties } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'
import { callSubscriptionsAuth } from './SubscriptionsSection.js'
import { subscriptionChromeCss } from './provider-settings-styles.js'
import { en } from './locales.js'
import type { SubscriptionsKey } from './locales.js'

export type SpeedTier = 'standard' | 'fast' | 'ultrafast'

/** `speed` endpoint value, mirrored from the node half. */
export interface SpeedState {
  tier: SpeedTier
  fastModels: string[]
  ultrafastModels?: string[]
}

/** Providers whose models can run in fast mode. */
export const SPEED_PROVIDERS: readonly string[] = ['codex', 'claude']

/** Whether a provider has a Speed toggle at all. */
function hasSpeed(provider: string | undefined): boolean {
  return provider !== undefined && SPEED_PROVIDERS.includes(provider)
}

/** What {@link SpeedSelect} renders from: visibility plus the current tier. */
export interface SpeedSelectState {
  visible: boolean
  model?: string
  /** Provider of the visible model; picks the fast tier's description. */
  provider?: string
  tier: SpeedTier
  tiers?: readonly SpeedTier[]
}

/**
 * Minimal structural face of ui-model-selection's `ctx.modelDirectories`
 * service (the sanctioned cross-plugin channel: cordis services, not value
 * imports — same mirroring discipline as ToolCallOwnerProps). Both dsh lines
 * ship it with this shape; it replaces rc.2's `connection.api.sessions.models`
 * read, which the 0.1.2-alpha removed along with the whole `.api` face.
 */
export interface ModelDirectoriesLike {
  /** Resolve one session's shared model directory (throws for unknown sessions). */
  directoryFor(sessionId: string): {
    store?: {
      subscribe(fn: () => void): () => void
      getSnapshot(): { current: { provider: string; model: string } | null }
    }
    /** Load the directory; `current` is the session's effective model selection. */
    load(): Promise<{ current: { provider: string; model: string } | null }>
  }
}

/** Injected dependencies of {@link SpeedSelect} (slot `inject`, session-bound). */
export interface SpeedSelectInjected {
  /** Load the session's speed state; `visible` false keeps the control hidden. */
  loadSpeed: () => Promise<SpeedSelectState>
  /** Set the session's speed tier; resolves false when the write failed. */
  setSpeed: (tier: SpeedTier, displayedModel?: string, displayedProvider?: string) => Promise<boolean>
}

/**
 * Props delivered by the slot outlet: the framework session kit and InputZone
 * owner share (unused — everything arrives session-bound through the inject
 * face), the injected callbacks, and the locale seat.
 */
export type SpeedSelectProps = PropsRuntime<'conversation.input.right'>
  & { speed: SpeedSession }
  & Partial<PropsLocale<'settings.subscriptions'>>

/**
 * The `loadSpeed` half of the inject face: the plugin's own speed state plus
 * the host's current model selection (the visibility gate). A model-RPC
 * failure throws rather than answering "hidden" — the caller keeps its last
 * known state, so a transient failure never locks the toggle away.
 *
 * `sessionId` is a plain string: slot and command contexts brand it through
 * different dsh-session copies, and only the service boundary needs one.
 *
 * `models` resolves lazily per call: the ui-model-selection service may
 * register after this plugin applies, and a shell without it (no model seat
 * at all) simply keeps the toggle hidden.
 */
export function createSpeedLoader(
  connection: ConnectionHandle,
  models: () => ModelDirectoriesLike | undefined,
  sessionId: string,
): SpeedSelectInjected['loadSpeed'] {
  return async () => {
    const directories = models()
    const directory = directories?.directoryFor(sessionId)
    const current = (await directory?.load())?.current ?? null
    const state = await callSubscriptionsAuth<SpeedState>(connection.rpc, 'speed', {
      sessionId, ...(hasSpeed(current?.provider) ? { model: current!.model } : {}),
    })
    const tiers: SpeedTier[] = ['standard']
    if (current && hasSpeed(current.provider) && state.fastModels.includes(current.model)) tiers.push('fast')
    if (current?.provider === 'codex' && state.ultrafastModels?.includes(current.model)) tiers.push('ultrafast')
    // Selection may change while the speed RPC is pending.
    const latest = (await directory?.load())?.current ?? null
    if (latest?.provider !== current?.provider || latest?.model !== current?.model) {
      throw new Error('Model changed while loading speed')
    }
    if (!current || tiers.length === 1) return { visible: false, tier: 'standard' }
    return { visible: true, tier: tiers.includes(state.tier) ? state.tier : 'standard',
      tiers, model: current.model, provider: current.provider }
  }
}

/** The `setSpeed` half of the inject face: boolean outcome for the component's busy state. */
export function createSpeedSetter(
  connection: ConnectionHandle,
  sessionId: string,
  models?: () => ModelDirectoriesLike | undefined,
): SpeedSelectInjected['setSpeed'] {
  return async (tier, displayedModel, displayedProvider) => {
    try {
      const directories = models?.()
      const current = directories === undefined ? null : (await directories.directoryFor(sessionId).load()).current
      if (models !== undefined && !hasSpeed(current?.provider)) return false
      if (displayedModel !== undefined && current?.model !== displayedModel) return false
      if (displayedProvider !== undefined && current?.provider !== displayedProvider) return false
      if (tier === 'ultrafast' && current?.provider !== 'codex') return false
      await callSubscriptionsAuth(connection.rpc, 'setSpeed', {
        sessionId, tier, ...(hasSpeed(current?.provider) ? { model: current!.model } : {}),
      })
      return true
    } catch {
      return false // The control keeps its last confirmed value on load or save failure.
    }
  }
}

/** English-dictionary fallback for a missing inject `t` (standalone renders). */
function fallbackTranslate(key: SubscriptionsKey): string {
  return en[key]
}

export const speedNameKey = { standard: 'speedStandard', fast: 'speedFast', ultrafast: 'speedUltrafast' } as const

/** Locale key describing one tier; Claude fast mode bills usage credits, so it says so. */
export function fastDescriptionKey(tier: SpeedTier, provider: string | undefined): SubscriptionsKey {
  if (tier === 'ultrafast') return 'speedUltrafastDescription'
  if (tier !== 'fast') return 'speedStandardDescription'
  return provider === 'claude' ? 'speedFastDescriptionClaude' : 'speedFastDescription'
}

/** The trigger and menu share the same decorative, theme-aware glyph. */
export function SpeedIcon({ tier }: { tier: SpeedTier }) {
  return (
    <svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 20 20"
      style={{ color: 'var(--dsw-alias-state-business-primary, currentColor)' }}
      stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round"
      fill={tier === 'standard' ? 'none' : 'currentColor'}>
      {tier === 'ultrafast' && <path fill="none" d="M12 3.2 13.25 2 12 7.6h6.3l-7.4 9.1" />}
      <path transform={tier === 'ultrafast' ? 'translate(-2 0)' : undefined}
        d="M11.6 2.2 3.6 12.4h5.9l-1.2 5.4 8.1-10.2h-6L11.6 2.2Z" />
    </svg>
  )
}

export function SpeedLabel({ tier, tierName }: { tier: SpeedTier; tierName: string }) {
  return <>
    <SpeedIcon tier={tier} />
    {/* HarmonyOS centers the Han ink slightly above the line box. Move only
        the glyphs, keeping the SVG, line height and button hit area fixed. */}
    <span style={/\p{Script=Han}/u.test(tierName) ? { position: 'relative', top: 1 } : undefined}>{tierName}</span>
  </>
}

export function SpeedMenuItem({ tier, name, description, checked, busy, onChoose, autoFocus, saving }: {
  tier: SpeedTier
  name: string
  description: string
  checked: boolean
  busy: boolean
  autoFocus?: boolean
  saving?: boolean
  onChoose: (tier: SpeedTier) => void
}) {
  return (
    <button type="button" role="menuitemradio" aria-checked={checked} style={styles.item}
      autoFocus={autoFocus} disabled={busy} aria-disabled={saving || undefined} onClick={() => { if (!saving) onChoose(tier) }}>
      <span style={styles.itemIcon}><SpeedIcon tier={tier} /></span>
      <span style={styles.itemText}>
        <span style={styles.itemName}>{name}</span>
        <span style={styles.itemDescription}>{description}</span>
      </span>
      <span aria-hidden="true" style={styles.itemCheck}>{checked ? '✓' : ''}</span>
    </button>
  )
}

/** Share one confirmed snapshot and one poll across the trigger, row and pane. */
export function createSpeedSessions(connection: ConnectionHandle, models: () => ModelDirectoriesLike | undefined) {
  const sessions = new Map<string, ReturnType<typeof create>>()
  let menu = false
  function create(id: string) {
    const load = createSpeedLoader(connection, models, id)
    const save = createSpeedSetter(connection, id, models)
    const listeners = new Set<() => void>()
    let snapshot = { state: null as SpeedSelectState | null, busy: false, menu }
    let timer: ReturnType<typeof setInterval> | undefined
    let unsubscribe: (() => void) | undefined
    let generation = 0
    let reading = false
    function publish(next: typeof snapshot) {
      snapshot = next
      listeners.forEach(fn => fn())
    }
    async function refresh() {
      if (!listeners.size || snapshot.busy) return
      const request = ++generation
      reading = true
      try {
        const state = await load()
        if (request === generation) publish({ state, busy: false, menu })
      } catch { /* Keep the last confirmed value until the next poll. */ }
      finally { if (request === generation) reading = false }
    }
    function subscribe(fn: () => void) {
      listeners.add(fn)
      if (listeners.size === 1) {
        try {
          const store = models()?.directoryFor(id).store
          let current = store?.getSnapshot().current
          unsubscribe = store?.subscribe(() => {
            const next = store.getSnapshot().current
            if (current?.provider === next?.provider && current?.model === next?.model) return
            current = next
            publish({ ...snapshot, state: null })
            void refresh()
          })
        } catch { /* Older shells can still read the selection by polling. */ }
        void refresh()
        timer = setInterval(() => { if (!reading) void refresh() }, 3000)
      }
      return () => {
        listeners.delete(fn)
        if (listeners.size) return
        clearInterval(timer)
        unsubscribe?.()
        ++generation
        // A React strict-mode remount can subscribe again in the same turn.
        queueMicrotask(() => { if (!listeners.size && sessions.get(id) === session) sessions.delete(id) })
      }
    }
    async function choose(tier: SpeedTier, displayed: SpeedSelectState) {
      const { state, busy } = snapshot
      if (busy || !state?.visible || state.model !== displayed.model || state.provider !== displayed.provider
        || !state.tiers?.includes(tier)) return false
      if (tier === state.tier) return true
      ++generation
      publish({ ...snapshot, busy: true })
      const ok = await save(tier, state.model, state.provider)
      publish({ ...snapshot, busy: false, state: ok && snapshot.state === state ? { ...state, tier } : snapshot.state })
      void refresh()
      return ok
    }
    const session = { subscribe, getSnapshot: () => snapshot, choose, refresh,
      menuChanged: () => publish({ ...snapshot, menu }) }
    return session
  }
  return {
    forSession(id: string) {
      let speed = sessions.get(id)
      if (!speed) sessions.set(id, speed = create(id))
      return speed
    },
    refresh(id: string) { void sessions.get(id)?.refresh() },
    setMenu(enabled: boolean) {
      menu = enabled
      sessions.forEach(session => session.menuChanged())
    },
  }
}

export type SpeedSession = ReturnType<ReturnType<typeof createSpeedSessions>['forSession']>
export function useSpeed(speed: SpeedSession) {
  return useSyncExternalStore(speed.subscribe, speed.getSnapshot, speed.getSnapshot)
}

/** Claude and hosts without model menu slots retain the standalone button. */
export function SpeedSelect({ speed, t }: SpeedSelectProps) {
  const translate = t ?? fallbackTranslate
  const { state, busy, menu } = useSpeed(speed)
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => { setOpen(false) }, [speed, state?.provider, state?.model, menu])

  useEffect(() => {
    if (!open) return
    const closeOutside = (event: MouseEvent): void => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', closeOutside)
    return () => { document.removeEventListener('mousedown', closeOutside) }
  }, [open])

  if (!state?.visible || (menu && state.provider === 'codex')) {
    return null
  }

  const choose = (tier: SpeedTier): void => {
    if (busy) return
    if (tier === state.tier) {
      setOpen(false)
      return
    }
    void speed.choose(tier, state).then(ok => { if (ok) setOpen(false) })
  }

  const show = (): void => {
    setOpen(true)
    void speed.refresh()
  }

  const tierName = (tier: SpeedTier): string => translate(speedNameKey[tier])
  const tierDescription = (tier: SpeedTier): string =>
    translate(fastDescriptionKey(tier, state.provider))
  const currentTier = tierName(state.tier)
  const triggerLabel = `${translate('speed')} · ${currentTier}`

  return (
    <div
      ref={rootRef}
      className="dsh-subscription-speed"
      style={styles.root}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.preventDefault()
          setOpen(false)
        }
      }}
    >
      <style>{subscriptionChromeCss}</style>
      {open && (
        <div style={styles.menu} role="menu" aria-label={translate('speed')}>
          {state.tiers?.map(tier => (
            <SpeedMenuItem key={tier} tier={tier} name={tierName(tier)} description={tierDescription(tier)}
              checked={tier === state.tier} busy={busy} onChoose={choose} />
          ))}
        </div>
      )}
      <button
        type="button"
        style={styles.trigger}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={triggerLabel}
        title={triggerLabel}
        disabled={busy}
        onClick={() => {
          if (open) setOpen(false)
          else show()
        }}
      >
        <SpeedLabel tier={state.tier} tierName={currentTier} />
      </button>
    </div>
  )
}

const styles: Record<string, CSSProperties> = {
  root: { position: 'relative', display: 'inline-flex' },
  trigger: {
    display: 'inline-flex', alignItems: 'center', gap: 4,
    border: '0.5px solid var(--dsw-alias-border-l3)', borderRadius: 'var(--dsw-radius-sm, 8px)',
    background: 'var(--dsh-subscription-speed-hover, transparent)', color: 'var(--dsw-alias-label-secondary)',
    font: 'inherit', fontSize: 12, lineHeight: '18px',
    padding: '2px 8px', cursor: 'pointer', whiteSpace: 'nowrap',
  },
  menu: {
    position: 'absolute', bottom: '100%', right: 0, marginBottom: 4,
    width: 'min(238px, 85vw)', padding: 4, zIndex: 20,
    background: 'var(--dsw-specific-menu, var(--dsw-alias-bg-layer-2))', border: 0,
    boxShadow: 'var(--dsw-elevation-prominent)', borderRadius: 'var(--dsw-radius-lg, 16px)', display: 'flex', flexDirection: 'column', gap: 2,
  },
  item: {
    display: 'grid', gridTemplateColumns: '16px minmax(0, 1fr) 14px', alignItems: 'center', gap: 6, width: '100%',
    border: 'none', borderRadius: 'var(--dsw-radius-sm, 8px)', background: 'var(--dsh-subscription-speed-hover, transparent)',
    padding: '6px 8px', cursor: 'pointer', font: 'inherit', textAlign: 'left',
  },
  // Anchor the bolt to the title line even when the description wraps.
  itemIcon: { display: 'flex', alignSelf: 'start', alignItems: 'center', height: 18 },
  itemCheck: {
    fontSize: 12, lineHeight: '18px',
    color: 'var(--dsw-alias-label-primary)',
  },
  itemText: { display: 'flex', flexDirection: 'column', overflowWrap: 'anywhere' },
  itemName: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-primary)' },
  itemDescription: { fontSize: 11, lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary)' },
}
