import { useEffect, useState } from 'react'
import type { FleetCopy } from '../constants/fleet-copy'
import { useFleetSessions } from '../hooks/useFleet'
import { ensureFleetSessions } from '../fleet-store'
import { Icon } from './primitives/Icon'

const SIDEBAR_SESSION_LIMIT = 5

/**
 * Scheduled sessions stay in their own sidebar group: they never enter the project
 * session list, and the group stays hidden until the host reports at least one.
 */
export function SidebarFleetSessions({
  copy,
  onOpenSession,
  onOpenAll
}: {
  copy: FleetCopy
  onOpenSession: (sessionKey: string, machineId: string | null) => void
  onOpenAll: () => void
}): JSX.Element | null {
  const sessions = useFleetSessions()
  const [collapsed, setCollapsed] = useState(false)
  useEffect(() => { ensureFleetSessions() }, [])
  if (sessions.items.length === 0) return null
  const visible = collapsed ? [] : sessions.items.slice(0, SIDEBAR_SESSION_LIMIT)
  return (
    <section className="sb-fleet-sessions" aria-label={copy.sessions.groupLabel}>
      <div className="sb-fleet-sessions-head">
        <button
          type="button"
          className="sb-fleet-group-toggle"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((current) => !current)}
        >
          <Icon name={collapsed ? 'chevronRight' : 'chevronDown'} />
          <span>{copy.sessions.title}</span>
          <span className="sb-count">{sessions.total}</span>
        </button>
        <button type="button" className="sb-fleet-group-all" onClick={onOpenAll}>
          {copy.sessions.viewAll}
        </button>
      </div>
      {!collapsed && (
        <ul className="sb-fleet-sessions-list">
          {visible.map((row) => {
            const title = row.title && row.title.trim().length > 0 ? row.title : copy.sessions.untitled
            const meta = [
              row.machineId ? copy.sessions.machine(row.machineId) : '',
              row.activeRunId ? copy.sessions.activeRun(row.activeRunId) : '',
              row.pendingQuestions > 0 ? copy.sessions.pendingQuestions(row.pendingQuestions) : ''
            ].filter(Boolean).join(' · ')
            return (
              <li key={row.sessionKey}>
                <button
                  type="button"
                  className="sb-fleet-session-row"
                  title={title}
                  onClick={() => onOpenSession(row.sessionKey, row.machineId)}
                >
                  <span className="sb-fleet-session-title">{title}</span>
                  {meta.length > 0 && <span className="sb-fleet-session-meta">{meta}</span>}
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
