import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { activityGroups, type ActivityEntry, type ActivityGroup } from '../sidebar-activity'
import { SIDEBAR_ACTIVITY_COPY as copy } from '../constants/copy'
import { useFlipList } from '../hooks/useFlipList'
import { Icon, type IconName } from './primitives/Icon'
import { EmptyState } from './primitives/EmptyState'
import { SIDEBAR_PROJECT_COPY } from '../constants/sidebar-copy'
import './sidebar-activity.css'

const GROUP_LIMIT = 40
const GROUP_ICONS: Record<Exclude<ActivityGroup, 'working'>, IconName> = {
  attention: 'alert',
  updates: 'message',
  completed: 'check'
}

export function SidebarActivity({ entries, renderEntry, query = '', onClearSearch, canShowEmpty = true }: {
  entries: ActivityEntry[]
  query?: string
  onClearSearch?: () => void
  canShowEmpty?: boolean
  renderEntry: (entry: ActivityEntry, group: ActivityGroup) => ReactNode
}) {
  const root = useRef<HTMLDivElement>(null)
  const [collapsedGroups, setCollapsedGroups] = useState<Set<ActivityGroup>>(new Set())
  const [heldEntries, setHeldEntries] = useState<ActivityEntry[] | null>(null)
  const [arrivals, setArrivals] = useState({ source: entries, query, keys: [] as string[] })
  const searching = query.trim().length > 0
  // Promote observed state changes, not guessed timestamps or conversation revisions.
  // Adjust derived state before commit so the list moves once, without an intermediate layout.
  if (arrivals.source !== entries || arrivals.query !== query) {
    const sameQuery = arrivals.query === query
    const previous = new Map(arrivals.source.map(entry => [entry.key, entry.group]))
    const changed = entries.filter(entry => !previous.has(entry.key) || previous.get(entry.key) !== entry.group)
    const moved = changed.filter(entry => previous.has(entry.key)).map(entry => entry.key)
    const live = new Set(entries.map(entry => entry.key))
    const movedKeys = new Set(moved)
    setArrivals({ source: entries, query, keys: [...moved, ...arrivals.keys.filter(key => live.has(key) && !movedKeys.has(key))].slice(0, GROUP_LIMIT * activityGroups.length) })
    if (changed.length && sameQuery && !searching) {
      const arrivedGroups = new Set(changed.map(entry => entry.group))
      setCollapsedGroups(previous => {
        const next = new Set(previous)
        for (const group of arrivedGroups) next.delete(group)
        return next.size === previous.size ? previous : next
      })
    }
  }
  const ordered = useMemo(() => {
    const rank = new Map(arrivals.keys.map((key, index) => [key, index]))
    const promoted = entries.filter(entry => rank.has(entry.key)).sort((a, b) => rank.get(a.key)! - rank.get(b.key)!)
    return [...promoted, ...entries.filter(entry => !rank.has(entry.key))]
  }, [entries, arrivals.keys])
  const displayed = heldEntries ?? ordered

  useEffect(() => {
    if (!heldEntries) return
    let releaseTimer: ReturnType<typeof setTimeout>
    // Keep the target under the pointer from pointerdown through click, including updates
    // arriving between those events. Release outside the list and cancellation work too.
    const release = (): void => { releaseTimer = setTimeout(() => setHeldEntries(null), 0) }
    window.addEventListener('pointerup', release, { once: true })
    window.addEventListener('pointercancel', release, { once: true })
    window.addEventListener('blur', release, { once: true })
    return () => {
      clearTimeout(releaseTimer)
      window.removeEventListener('pointerup', release)
      window.removeEventListener('pointercancel', release)
      window.removeEventListener('blur', release)
    }
  }, [heldEntries])

  useFlipList(root, displayed, GROUP_LIMIT * activityGroups.length + activityGroups.length)

  const toggleGroup = (groupId: ActivityGroup): void => {
    if (searching) return
    setCollapsedGroups(previous => {
      const next = new Set(previous)
      next.has(groupId) ? next.delete(groupId) : next.add(groupId)
      return next
    })
  }

  const children: ReactNode[] = []
  for (const group of activityGroups) {
    const items = displayed.filter((entry) => entry.group === group.id)
    if (!items.length) continue
    const headingId = `sidebar-activity-${group.id}`
    const collapsed = !searching && collapsedGroups.has(group.id)
    children.push(<h3 key={group.id} id={headingId} className="sb-activity-heading" data-motion-key={group.id} data-activity-group={group.id}>
      <button type="button" className="sb-activity-heading-btn" aria-expanded={!collapsed} disabled={searching} onClick={() => toggleGroup(group.id)}>
        <span className="sb-activity-heading-icon" aria-hidden="true">
          {group.id === 'working' ? <span className="sb-run-orb" /> : <Icon name={GROUP_ICONS[group.id]} />}
        </span>
        <span className="sb-activity-heading-label">{group.label}</span>
        <span className="sb-activity-heading-rule" aria-hidden="true" />
        <Icon name="chevronDown" className="sb-activity-heading-chev" />
      </button>
    </h3>)
    if (collapsed) continue
    // Flat keyed siblings preserve each row's DOM/focus as it migrates between groups.
    for (const entry of items.slice(0, GROUP_LIMIT)) {
      children.push(<div key={entry.key} className="sb-activity-item" data-motion-key={entry.key} data-activity-group={group.id} role="group" aria-labelledby={headingId}>
        {renderEntry(entry, group.id)}
      </div>)
    }
    if (items.length > GROUP_LIMIT) children.push(<p key={`${group.id}-limit`} className="sb-activity-limit">
      {copy.overflow(items.length - GROUP_LIMIT)}
    </p>)
  }
  return <div className="sb-activity" ref={root} onPointerDownCapture={() => setHeldEntries(displayed)}>
    {children.length ? children : canShowEmpty && <EmptyState size="card" className="sb-empty"
      title={query.trim() ? copy.noMatches(query) : copy.caughtUp} picture={query.trim() ? undefined : 'check'}
      announcement={query.trim() ? 'polite' : undefined}
      actions={query.trim() && onClearSearch ? [{ label: SIDEBAR_PROJECT_COPY.clearSearch, onClick: onClearSearch }] : undefined} />}
  </div>
}
