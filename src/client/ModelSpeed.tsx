import { useEffect, useRef } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { LlmModelBadge } from '@deepseek-ai/dsh-llm/types'
import { SpeedIcon, SpeedLabel, SpeedMenuItem, fastDescriptionKey, speedNameKey, useSpeed } from './SpeedSelect.js'
import type { SpeedSession, SpeedTier } from './SpeedSelect.js'
import { subscriptionChromeCss } from './provider-settings-styles.js'

export const SPEED_PANE = 'subscriptions-codex-speed'

// Mirror the optional ui-model-selection contract without a runtime dependency.
export interface LabelOwner {
  provider: { id: string }
  model: { id: string; name: string; badge?: LlmModelBadge }
  placement: 'trigger' | 'menu' | 'option'
  selected: boolean
}
export interface PaneOwner {
  locked: boolean
  dismiss(): void
  reportFailure(message: string): void
}
export interface RowOwner extends PaneOwner {
  openPane(pane: { key: string; title: string }): void
}
type SpeedProps = { speed: SpeedSession } & PropsLocale<'settings.subscriptions'>
type LabelProps = LabelOwner & SpeedProps & { resolveBadge(text: LlmModelBadge['text']): string }

// A single label slot replaces the catalog fallback everywhere, including
// unrelated providers. Keep their localized badges in their original position.
function CatalogBadge({ badge, resolveBadge }: Pick<LabelProps, 'resolveBadge'> & { badge: LlmModelBadge }) {
  const color = {
    neutral: 'var(--dsw-alias-label-secondary)', info: 'var(--dsw-alias-state-business-primary)',
    success: 'var(--dsw-alias-state-success-primary)', warning: 'var(--dsw-alias-state-warn-primary)',
  }[badge.tone]
  return <span style={{ flex: 'none', borderRadius: 999, fontSize: 11, lineHeight: '17px', padding: '1px 8px',
    fontWeight: 500, color, background: badge.tone === 'neutral' ? 'var(--dsw-alias-bg-module-platform)'
      : `color-mix(in srgb, currentColor ${badge.tone === 'warning' ? 12 : 10}%, transparent)` }}>
    {resolveBadge(badge.text)}
  </span>
}

function TriggerBolt({ speed, model, t }: Pick<LabelProps, 'speed' | 'model' | 't'>) {
  const { state, menu } = useSpeed(speed)
  if (!menu || !state?.visible || state.provider !== 'codex' || state.model !== model.id) return null
  const title = `${t('speed')} · ${t(speedNameKey[state.tier])}`
  return <span title={title} aria-label={title} role="img"
    style={{ display: 'inline-flex', verticalAlign: 'middle', marginRight: 4, transform: 'translateY(-1.5px)' }}>
    <SpeedIcon tier={state.tier} />
  </span>
}

export function ModelSpeedLabel({ placement, selected, model, provider, speed, t, resolveBadge }: LabelProps) {
  const trigger = placement === 'trigger'
  const icon = trigger && selected && provider.id === 'codex'
    ? <TriggerBolt speed={speed} model={model} t={t} /> : null
  if (!model.badge) return <>{icon}{model.name}</>
  const badge = <CatalogBadge badge={model.badge} resolveBadge={resolveBadge} />
  return <span style={{ display: 'inline-flex', alignItems: 'center', maxWidth: '100%', gap: 4, whiteSpace: 'nowrap' }}>
    {trigger && badge}
    <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{icon}{model.name}</span>
    {!trigger && badge}
  </span>
}

export function ModelSpeedRow({ speed, locked, openPane, t }: RowOwner & SpeedProps) {
  const { state, busy } = useSpeed(speed)
  if (!state?.visible || state.provider !== 'codex') return null
  return <div className="dsh-subscription-speed">
    <style>{subscriptionChromeCss}</style>
    <button type="button" role="menuitem" data-model-menu-pane={SPEED_PANE} disabled={locked || busy}
      onClick={() => openPane({ key: SPEED_PANE, title: t('speed') })}
      style={{ boxSizing: 'border-box', display: 'flex', alignItems: 'center', gap: 6, minWidth: '100%', height: 34,
        border: 'none', padding: '0 8px', borderRadius: 'var(--dsw-radius-md)', font: 'inherit', fontSize: 13,
        lineHeight: '20px', cursor: 'pointer', whiteSpace: 'nowrap', color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsh-subscription-speed-hover, transparent)' }}>
      {t('speed')}
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, marginLeft: 'auto', color: 'var(--dsw-alias-label-tertiary)' }}>
        <SpeedLabel tier={state.tier} tierName={t(speedNameKey[state.tier])} />
      </span>
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
        <path d="m4.5 3 3 3-3 3" stroke="var(--dsw-alias-label-tertiary)" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  </div>
}

export function ModelSpeedPane({ speed, locked, dismiss, reportFailure, t }: PaneOwner & SpeedProps) {
  const { state, busy } = useSpeed(speed)
  const model = useRef(state?.model)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  if (!state?.visible || state.provider !== 'codex' || model.current !== state.model) {
    return <div role="status">{t('commandFastUnavailable')}</div>
  }
  const choose = async (tier: SpeedTier) => {
    if (locked || busy) return
    const ok = await speed.choose(tier, state)
    if (!mounted.current) return
    if (ok) dismiss()
    else reportFailure(t('speedSaveFailed'))
  }
  return <div className="dsh-subscription-speed" role="menu" aria-label={t('speed')} aria-busy={busy}>
    <style>{subscriptionChromeCss}</style>
    {state.tiers?.map(tier => <SpeedMenuItem key={tier} tier={tier} name={t(speedNameKey[tier])}
      description={t(fastDescriptionKey(tier, state.provider))} checked={tier === state.tier}
      autoFocus={tier === state.tier} busy={locked} saving={busy} onChoose={choose} />)}
  </div>
}
