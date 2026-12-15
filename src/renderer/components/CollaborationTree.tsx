import type { CollaborationMember } from '@shared/session-messaging-ipc'
import { SIDEBAR_SESSION_COPY } from '../constants/sidebar-copy'
import { COLLABORATION_COPY as COPY } from '../constants/session-messaging-copy'
import type { CollaborationControls } from '../hooks/useSessionCollaboration'
import { Button } from './primitives/Button'
import { Icon } from './primitives/Icon'
import { ProviderGlyph } from './ProviderGlyph'
import './collaboration-tree.css'

export function CollaborationEntry({ controls }: { controls: CollaborationControls }) {
  const { tree, current, open, showAgents } = controls
  const root = tree?.members[0]
  if (!root || !tree) return null
  const count = tree.members.length - 1
  return <>
    {root.sessionKey !== current && <Button size="sm" variant="quiet" disabled={!root.target} onClick={() => void open(root)}>
      <Icon name="undo" />{COPY.back}
    </Button>}
    <Button size="sm" variant="quiet" aria-label={COPY.open(count)} onClick={showAgents}><Icon name="agents" />Agents {count}</Button>
  </>
}

export function CollaborationTree({ controls }: { controls: CollaborationControls }) {
  const { tree, current, open, error, stop, stopping } = controls
  if (!tree) return error ? <p role="status">{error}</p> : null
  const [root, ...others] = tree.members
  const counts = new Map<string, number>()
  const children = new Map<string, CollaborationMember[]>()
  for (const member of others) {
    const label = COPY.status[member.status]
    counts.set(label, (counts.get(label) ?? 0) + 1)
    const key = member.parentKey ?? root.sessionKey
    const rows = children.get(key) ?? []
    rows.push(member)
    children.set(key, rows)
  }
  const title = (row: CollaborationMember) => row.title || row.task || COPY.untitled
  const branch = (member: CollaborationMember): React.JSX.Element => {
    const { sessionKey, provider, status, task } = member
    const selected = sessionKey === current
    const name = provider === 'legacy_unknown' ? SIDEBAR_SESSION_COPY.legacy : SIDEBAR_SESSION_COPY.providers[provider]
    const rows = children.get(sessionKey)
    return <li key={sessionKey}>
      <Button className="collab-member" variant="quiet" aria-current={selected ? 'page' : undefined}
        disabled={selected || !member.target} title={member.target ? title(member) : COPY.unavailable} onClick={() => void open(member)}>
        {provider === 'legacy_unknown' ? <Icon name="agents" /> : <ProviderGlyph provider={provider} />}
        <span className="collab-info">
          <strong>{title(member)}</strong>
          <span>{name}{member === root && ` · ${COPY.root}`}{selected && <b> · {COPY.current}</b>}</span>
          {task && task !== title(member) && <span title={task}>{task}</span>}
          {!member.target && !selected && <span>{COPY.unavailable}</span>}
        </span>
        <span className="collab-state" data-state={status}>{COPY.status[status]}</span>
        {!selected && member.target && <Icon name="chevronRight" />}
      </Button>
      {rows && <ul>{rows.map(branch)}</ul>}
    </li>
  }
  return <section className="collab-tree" aria-label={COPY.title}>
    <header><strong>{COPY.title}</strong>
      {tree.pending > 0 && <Button size="sm" disabled={stopping} onClick={() => void stop()}>
        <Icon name="square" />{stopping ? COPY.stopping : COPY.stop}
      </Button>}
    </header>
    <div className="collab-counts">{COPY.total(others.length)}{[...counts].map(([label, count]) => <span key={label}>{count} {label}</span>)}</div>
    {error && <p role="alert">{error}</p>}
    <ul>{branch(root)}</ul>
    <div className="collab-activity"><strong>{COPY.recent}</strong>
      {others.sort((a, b) => b.at - a.at).slice(0, 3).map(row => <Button variant="quiet" size="sm" key={row.sessionKey}
        disabled={row.sessionKey === current || !row.target} onClick={() => void open(row)}>
        <time title={new Date(row.at).toLocaleString()}>{new Date(row.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}</time>
        <span>{title(row)}</span>{COPY.status[row.status]}
      </Button>)}
    </div>
  </section>
}
