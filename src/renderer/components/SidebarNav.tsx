import { useRef } from 'react'
import { useTabIndicator } from '../hooks/useTabIndicator'
import { Icon } from './primitives/Icon'
import { QUOTA_COPY } from '../constants/quota-copy'

export interface NavBadge {
  text: string
  label: string
}

export interface SidebarNavProps {
  onAnalytics?: () => void
  analyticsActive?: boolean
  onQuota?: () => void
  quotaActive?: boolean
  onMachines?: () => void
  machinesActive?: boolean
  onSkills?: () => void
  onMcp?: () => void
  onMetaPrompts?: () => void
  metaPromptsActive?: boolean
  onFleet?: () => void
  fleetActive?: boolean
  fleetLabel?: string
  fleetBadge?: NavBadge
}

type NavEntry = {
  key: string
  label: string
  icon: Parameters<typeof Icon>[0]['name']
  active?: boolean
  onSelect: () => void
  badge?: NavBadge
  /** Skills and MCP open a dialog instead of switching the page. */
  dialog?: { title: string; label?: string }
}

export function SidebarNav({
  onAnalytics, analyticsActive = false, onQuota, quotaActive = false, onMachines, machinesActive = false,
  onSkills, onMcp, onMetaPrompts, metaPromptsActive = false,
  onFleet, fleetActive = false, fleetLabel = '定时任务', fleetBadge
}: SidebarNavProps): JSX.Element | null {
  const listRef = useRef<HTMLElement>(null)
  const itemRefs = useRef(new Map<string, HTMLElement | null>())
  const entries: NavEntry[] = []
  if (onAnalytics) entries.push({ key: 'analytics', label: '分析', icon: 'overview', active: analyticsActive, onSelect: onAnalytics })
  if (onQuota) entries.push({ key: 'quota', label: QUOTA_COPY.nav, icon: 'chart', active: quotaActive, onSelect: onQuota })
  if (onMachines) entries.push({ key: 'machines', label: '机器', icon: 'server', active: machinesActive, onSelect: onMachines })
  if (onSkills) entries.push({ key: 'skills', label: '技能', icon: 'box', onSelect: onSkills, dialog: { title: 'Skills' } })
  if (onMcp) entries.push({ key: 'mcp', label: 'MCP', icon: 'cube', onSelect: onMcp, dialog: { title: 'MCP', label: 'MCP' } })
  if (onMetaPrompts) entries.push({ key: 'meta-prompts', label: 'Meta Prompts', icon: 'terminal', active: metaPromptsActive, onSelect: onMetaPrompts })
  if (onFleet) entries.push({ key: 'fleet', label: fleetLabel, icon: 'clock', active: fleetActive, onSelect: onFleet, badge: fleetBadge })
  const keys = entries.map((entry) => entry.key)
  const selected = entries.find((entry) => entry.active)?.key ?? null
  // One pill travels between the rows, matching the selection the page switch already made.
  // Called before the empty return so the hook order does not depend on which nav items a
  // page passes in.
  const { indicatorRef } = useTabIndicator(listRef, selected, itemRefs.current, keys, 'y')
  if (entries.length === 0) return null
  return (
    <nav className="sb-nav" aria-label="主要视图" ref={listRef}>
      {entries.map((entry) => (
        <button
          type="button"
          key={entry.key}
          ref={(node) => { itemRefs.current.set(entry.key, node) }}
          className={`sb-navitem ${entry.active ? 'active' : ''}`}
          data-nav={entry.key}
          aria-current={entry.active ? 'page' : undefined}
          {...(entry.dialog ? { title: entry.dialog.title, 'aria-haspopup': 'dialog' as const } : {})}
          {...(entry.dialog?.label ? { 'aria-label': entry.dialog.label } : {})}
          onClick={entry.onSelect}
        >
          <Icon name={entry.icon} /> {entry.label}
          {entry.badge && <span className="sb-nav-badge" aria-label={entry.badge.label}>{entry.badge.text}</span>}
        </button>
      ))}
      <span ref={indicatorRef} className="motion-nav-pill" aria-hidden="true" />
    </nav>
  )
}