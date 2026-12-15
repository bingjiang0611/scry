import { COLLABORATION_STATUS_PRIORITY, type CollaborationMember } from '@shared/session-messaging-ipc'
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
  const count = new Set(tree.members.slice(1).map(member => member.sessionKey).filter(key => key !== root.sessionKey)).size
  return <>
    {root.sessionKey !== current && <Button size="sm" variant="quiet" disabled={!root.target} onClick={() => void open(root)}>
      <Icon name="undo" />{COPY.back}
    </Button>}
    <Button size="sm" variant="quiet" aria-label={COPY.open(count)} onClick={showAgents}><Icon name="agents" />Agents {count}</Button>
  </>
}

export function CollaborationTree({ controls }: { controls: CollaborationControls }) {
  const { tree, current, open, selectRoot, selecting, error, stop, stopping } = controls
  if (!tree) return error ? <p role="status">{error}</p> : null
  const [root, ...others] = tree.members
  const rowKey = (member: CollaborationMember) => member.rowId ?? member.sessionKey
  const children = new Map<string, CollaborationMember[]>()
  const collaborators = new Map<string, CollaborationMember>()
  for (const member of others) {
    const key = member.parentRowId ?? member.parentKey ?? root.sessionKey
    const rows = children.get(key) ?? []
    rows.push(member)
    children.set(key, rows)
    if (member.sessionKey !== root.sessionKey) {
      const currentMember = collaborators.get(member.sessionKey)
      const priority = COLLABORATION_STATUS_PRIORITY[member.status]
      const currentPriority = currentMember ? COLLABORATION_STATUS_PRIORITY[currentMember.status] : -1
      if (!currentMember || priority > currentPriority || (priority === currentPriority && member.at > currentMember.at)) {
        collaborators.set(member.sessionKey, member)
      }
    }
  }
  const counts = new Map<string, number>()
  for (const member of collaborators.values()) {
    const label = COPY.status[member.status]
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  const title = (row: CollaborationMember) => row.title || row.task || COPY.untitled
  const otherRoots = tree.activeRoots.filter(candidate => candidate.rootId !== tree.rootId)
  const branch = (member: CollaborationMember): React.JSX.Element => {
    const { sessionKey, provider, status, task } = member
    const selected = sessionKey === current
    const name = provider === 'legacy_unknown' ? SIDEBAR_SESSION_COPY.legacy : SIDEBAR_SESSION_COPY.providers[provider]
    const rows = children.get(rowKey(member))
    return <li key={rowKey(member)}>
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
      {tree.pending > 0 && <Button size="sm" disabled={stopping || selecting} onClick={() => void stop()}>
        <Icon name="square" />{stopping ? COPY.stopping : COPY.stop}
      </Button>}
    </header>
    <div className="collab-counts">{COPY.total(collaborators.size)}{[...counts].map(([label, count]) => <span key={label}>{count} {label}</span>)}</div>
    {error && <p role="alert">{error}</p>}
    {otherRoots.length > 0 && <div className="collab-roots"><strong>{COPY.otherRoots}</strong>
      {otherRoots.map(candidate => <Button key={candidate.rootId} variant="quiet" size="sm"
        onClick={() => selectRoot(candidate.rootId)}>
        <span>{candidate.task || COPY.untitled}</span>
        <span className="collab-state">{COPY.activeTasks(candidate.pending)}</span>
      </Button>)}
    </div>}
    <ul>{branch(root)}</ul>
    <div className="collab-activity"><strong>{COPY.recent}</strong>
      {others.sort((a, b) => b.at - a.at).slice(0, 3).map(row => <Button variant="quiet" size="sm" key={rowKey(row)}
        disabled={row.sessionKey === current || !row.target} onClick={() => void open(row)}>
        <time title={new Date(row.at).toLocaleString()}>{new Date(row.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}</time>
        <span>{title(row)}</span>{COPY.status[row.status]}
      </Button>)}
    </div>
  </section>
}
