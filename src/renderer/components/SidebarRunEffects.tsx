import type { ActivityGroup } from '../sidebar-activity'
import { Icon } from './primitives/Icon'

export type SidebarRowMarkerKind = ActivityGroup | 'attention' | 'none'

/**
 * The single left-gutter state marker shared by every sidebar row. It is decorative;
 * the row keeps the accessible status text in `.sb-run-state` / `.sb-run-outcome`.
 */
export function SidebarRunEffects({ kind, done = false }: {
  kind: SidebarRowMarkerKind
  done?: boolean
}) {
  return <span className="sb-row-marker" aria-hidden="true">
    {kind === 'attention' && <span className="sb-marker-dot" />}
    {kind === 'updates' && <span className="sb-marker-dot update" />}
    {kind === 'working' && <span className="sb-run-orb" />}
    {kind === 'completed' && <span className={done ? 'sb-run-done settling' : 'sb-run-done'}><Icon name="check" /></span>}
  </span>
}
