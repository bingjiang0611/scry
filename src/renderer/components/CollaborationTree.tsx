import type { CollaborationMember } from '@shared/session-messaging-ipc'
import { SIDEBAR_SESSION_COPY } from '../constants/sidebar-copy'
import { COLLABORATION_COPY as COPY } from '../constants/session-messaging-copy'
import type { CollaborationControls } from '../hooks/useSessionCollaboration'
import {
  collaborationActiveCount,
  collaborationCollaboratorCount,
  collaborationCounts,
  collaborationDelegation,
  collaborationMemberName,
  collaborationMemberView,
  collaborationRootTask,
  collaborationStatus,
  collaborationStatusLabel,
  collaborationTask,
  collaborationTitle,
  memberRowKey
} from '../collaboration-model'
import { taskIdentitySuffix } from '../task-title'
import { Button } from './primitives/Button'
import { Icon } from './primitives/Icon'
import { ProviderGlyph } from './ProviderGlyph'
import './collaboration-tree.css'

export function CollaborationEntry({ controls }: { controls: CollaborationControls }) {
  const { tree, current, open, showAgents } = controls
  const root = tree?.members[0]
  if (!root || !tree) return null
  const count = collaborationCollaboratorCount(tree)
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
  const [rootRaw, ...othersRaw] = tree.members
  if (!rootRaw) return null
  const root = collaborationMemberView(rootRaw)
  const others = othersRaw.map(collaborationMemberView)
  const rowKey = (member: CollaborationMember) => memberRowKey(member)
  const children = new Map<string, typeof others>()
  for (const member of others) {
    const parentKey = member.parentRowId ?? member.parentKey ?? root.sessionKey
    // Hosts may reference the parent by row id or session key; resolve it to
    // the parent row's row key so cycles cannot attach a row to itself again.
    const parent = [root, ...others].find(candidate =>
      candidate !== member && (rowKey(candidate) === parentKey || candidate.sessionKey === parentKey))
    const key = parent ? rowKey(parent) : parentKey
    const rows = children.get(key) ?? []
    rows.push(member)
    children.set(key, rows)
  }
  const collaborators = collaborationCollaboratorCount(tree)
  const counts = collaborationCounts(tree)
  const active = collaborationActiveCount(tree)
  const otherActiveRoots = tree.roots.filter(candidate => candidate.active && candidate.rootId !== tree.rootId)
  const otherFinishedRoots = tree.roots.filter(candidate => !candidate.active && candidate.rootId !== tree.rootId)
  const branch = (member: CollaborationMember): React.JSX.Element => {
    const { sessionKey, provider, target } = member
    const status = collaborationStatus(member)
    const selected = sessionKey === current
    const name = provider === 'legacy_unknown' ? SIDEBAR_SESSION_COPY.legacy : collaborationMemberName(member)
    const rowTitle = collaborationTitle(member)
    const task = collaborationTask(member)
    const delegation = collaborationDelegation(member)
    const taskSuffix = taskIdentitySuffix(delegation.taskId)
    const rows = children.get(rowKey(member))
    return <li key={rowKey(member)}>
      <Button className="collab-member" variant="quiet" aria-current={selected ? 'page' : undefined}
        disabled={selected || !target} title={target ? rowTitle : COPY.unavailable} onClick={() => void open(member)}
        data-status={status} data-task-id={delegation.taskId} data-parent-run-id={delegation.parentRunId}
        data-grant-id={delegation.grantId}>
        {provider === 'legacy_unknown' ? <Icon name="agents" /> : <ProviderGlyph provider={provider} />}
        <span className="collab-info">
          <strong>{rowTitle}</strong>
          <span>{name}{member === root && ` · ${COPY.root}`}{selected && <b> · {COPY.current}</b>}</span>
          {task && <span title={task}>{task}</span>}
          {delegation.taskId && taskSuffix && <span className="collab-delegation" title={delegation.taskId}>
            派发任务 <code>{taskSuffix}</code>{delegation.parentRunId && <em> · 父运行 {taskIdentitySuffix(delegation.parentRunId)}</em>}
          </span>}
          {!target && !selected && <span>{COPY.unavailable}</span>}
        </span>
        <span className="collab-state" data-state={status}>{collaborationStatusLabel(status)}</span>
        {!selected && target && <Icon name="chevronRight" />}
      </Button>
      {rows && <ul>{rows.map(branch)}</ul>}
    </li>
  }
  return <section className="collab-tree" aria-label={COPY.title}>
    <header><strong>{COPY.title}</strong>
      {active > 0 && <span className="collab-active" role="status">{COPY.activeTasks(active)}</span>}
      {active > 0 && <Button size="sm" disabled={stopping || selecting} onClick={() => void stop()}>
        <Icon name="square" />{stopping ? COPY.stopping : COPY.stop}
      </Button>}
    </header>
    <div className="collab-counts">{COPY.total(collaborators)}{counts.map(({ status, label, count }) =>
      <span key={status} data-state={status}>{count} {label}</span>)}</div>
    {error && <p role="alert">{error}</p>}
    {otherActiveRoots.length > 0 && <div className="collab-roots"><strong>{COPY.otherRoots}</strong>
      {otherActiveRoots.map(candidate => <Button key={candidate.rootId} variant="quiet" size="sm"
        onClick={() => selectRoot(candidate.rootId)}>
        <span>{collaborationRootTask(candidate)}</span>
        <span className="collab-state" data-state={candidate.status}>
          {candidate.pending > 0 ? COPY.activeTasks(candidate.pending) : collaborationStatusLabel(candidate.status)}
        </span>
      </Button>)}
    </div>}
    {otherFinishedRoots.length > 0 && <div className="collab-roots collab-history"><strong>{COPY.finishedRoots}</strong>
      {otherFinishedRoots.map(candidate => <Button key={candidate.rootId} variant="quiet" size="sm"
        onClick={() => selectRoot(candidate.rootId)}>
        <span>{collaborationRootTask(candidate)}</span>
        <span className="collab-state" data-state={candidate.status}>{collaborationStatusLabel(candidate.status)}</span>
      </Button>)}
    </div>}
    <ul>{branch(root)}</ul>
    <div className="collab-activity"><strong>{COPY.recent}</strong>
      {[...others].sort((a, b) => b.at - a.at).slice(0, 3).map(row => <Button variant="quiet" size="sm" key={rowKey(row)}
        disabled={row.sessionKey === current || !row.target} onClick={() => void open(row)}>
        <time title={new Date(row.at).toLocaleString()}>{new Date(row.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}</time>
        <span>{collaborationTitle(row)}</span>{collaborationStatusLabel(collaborationStatus(row))}
      </Button>)}
    </div>
  </section>
}
