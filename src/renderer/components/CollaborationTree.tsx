import { useMemo, useState, type ReactNode } from 'react'
import type { CollaborationMember, CollaborationThread } from '@shared/session-messaging-ipc'
import { SIDEBAR_SESSION_COPY } from '../constants/sidebar-copy'
import { COLLABORATION_COPY as COPY } from '../constants/session-messaging-copy'
import type { CollaborationControls, CollaborationStopRequest } from '../hooks/useSessionCollaboration'
import {
  collaborationActiveCount,
  collaborationCollaboratorCount,
  collaborationCounts,
  collaborationMemberName,
  collaborationMemberView,
  collaborationRootTask,
  collaborationStatusLabel,
  collaborationThreadRootIds,
  collaborationThreadStopTarget,
  collaborationThreadActive,
  collaborationThreadCounts,
  collaborationThreadCurrentRound,
  collaborationThreadStatus,
  collaborationThreadTask,
  collaborationThreadTitle,
  collaborationThreads,
  collaborationTitle,
  memberRowKey
} from '../collaboration-model'
import { hideFilesystemPaths, taskIdentitySuffix, visibleTitle } from '../task-title'
import { Button } from './primitives/Button'
import { Icon } from './primitives/Icon'
import { Segmented } from './primitives/Segmented'
import { ProviderGlyph } from './ProviderGlyph'
import { ModalFrame, requestModalClose } from './Modals'
import './collaboration-tree.css'

type Filter = 'all' | 'active' | 'ended'

interface StopConfirmationItem {
  threadId: string
  title: string
  roundNumber: number
  target: CollaborationStopRequest
  mode: 'thread' | 'tree'
}

function stopConfirmationItem(thread: CollaborationThread, rootId?: string, mode: 'thread' | 'tree' = 'thread'): StopConfirmationItem | undefined {
  const target = collaborationThreadStopTarget(thread, rootId)
  if (!target) return undefined
  const index = thread.rounds.findIndex(round => round.runId === target.runId)
  return {
    threadId: thread.threadId,
    title: collaborationThreadTitle(thread),
    roundNumber: index >= 0 ? index + 1 : thread.rounds.length || 1,
    target,
    mode
  }
}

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

function roundTime(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
}

function RoundBrief({ task }: { task: string | null }) {
  const title = visibleTitle(task)
  if (!title) return null
  return <p className="collab-round-brief">{hideFilesystemPaths(title)}</p>
}

export function CollaborationTree({ controls, initialFilter = 'all', initialRoundsOpen = [], initialConfirmThreadIds = [] }: {
  controls: CollaborationControls
  initialFilter?: Filter
  initialRoundsOpen?: readonly string[]
  initialConfirmThreadIds?: readonly string[]
}) {
  const { tree, current, open, selectRoot, selecting, error, stop, stopping } = controls
  const threads = useMemo(() => tree ? collaborationThreads(tree) : [], [tree])
  const [filter, setFilter] = useState<Filter>(initialFilter)
  const [openRounds, setOpenRounds] = useState<Set<string>>(() => new Set(initialRoundsOpen))
  const [confirming, setConfirming] = useState<{ items: StopConfirmationItem[] } | null>(() => {
    if (initialConfirmThreadIds.length === 0) return null
    const items = threads
      .filter(thread => initialConfirmThreadIds.includes(thread.threadId))
      .flatMap(thread => {
        const item = stopConfirmationItem(thread, undefined, 'thread')
        return item ? [item] : []
      })
    return items.length > 0 ? { items } : null
  })
  if (!tree) return error ? <p role="status">{error}</p> : null
  const [rootRaw] = tree.members
  if (!rootRaw) return null
  const root = collaborationMemberView(rootRaw)
  const rowKey = (member: CollaborationMember) => memberRowKey(member)
  const rootKey = rowKey(root)
  const rootThread: CollaborationThread = {
    threadId: rootKey, rootId: tree.rootId, parentThreadId: null, sessionKey: root.sessionKey, parentKey: null,
    title: root.title, provider: root.provider, status: root.status, at: root.at, task: root.task,
    target: root.target, rounds: [], canStop: false
  }
  const collaborators = collaborationCollaboratorCount(tree)
  const counts = collaborationCounts(tree)
  const threadCounts = collaborationThreadCounts(threads)
  const selectedThreads = threads.filter(thread => collaborationThreadRootIds(thread).includes(tree.rootId))
  const active = collaborationActiveCount(tree)
  const otherActiveRoots = tree.roots.filter(candidate => candidate.active && candidate.rootId !== tree.rootId)
  const otherFinishedRoots = tree.roots.filter(candidate => !candidate.active && candidate.rootId !== tree.rootId)
  const threadIds = new Set(threads.map(thread => thread.threadId))
  const children = new Map<string, CollaborationThread[]>()
  for (const thread of threads) {
    const parent = thread.parentThreadId && thread.parentThreadId !== thread.threadId && threadIds.has(thread.parentThreadId)
      ? thread.parentThreadId
      : null
    if (parent) {
      const rows = children.get(parent) ?? []
      rows.push(thread)
      children.set(parent, rows)
    }
  }
  const visibleThreads = filter === 'all'
    ? threads
    : filter === 'active'
      ? threads.filter(collaborationThreadActive)
      : threads.filter(thread => !collaborationThreadActive(thread))
  const visibleIds = new Set(visibleThreads.map(thread => thread.threadId))
  const visibleTopLevel = visibleThreads.filter(thread => {
    const parent = thread.parentThreadId && thread.parentThreadId !== thread.threadId ? thread.parentThreadId : null
    return !parent || !visibleIds.has(parent)
  })
  const recent = visibleThreads
    .map(thread => ({ thread, round: collaborationThreadCurrentRound(thread) }))
    .sort((left, right) => right.round.at - left.round.at)
    .slice(0, 3)
  const stopTargets = selectedThreads.filter(thread => collaborationThreadStopTarget(thread, tree.rootId))
  const confirmationValid = confirming
    ? confirming.items.length > 0 && confirming.items.every(item => {
      const thread = threads.find(candidate => candidate.threadId === item.threadId)
      if (!thread) return false
      const target = item.mode === 'thread'
        ? collaborationThreadStopTarget(thread)
        : collaborationThreadStopTarget(thread, item.target.rootId)
      return target?.rootId === item.target.rootId && target.runId === item.target.runId
    })
    : false
  const openStopAll = () => {
    if (stopping || selecting) return
    const list = stopTargets.length > 0 ? stopTargets : selectedThreads.filter(collaborationThreadActive)
    const items = list.flatMap(thread => {
      const item = stopConfirmationItem(thread, tree.rootId, 'tree')
      return item ? [item] : []
    })
    if (items.length > 0) setConfirming({ items })
  }
  const openStopThread = (thread: CollaborationThread) => {
    if (stopping || selecting) return
    const item = stopConfirmationItem(thread, undefined, 'thread')
    if (item) setConfirming({ items: [item] })
  }
  const toggleRounds = (threadId: string) => {
    setOpenRounds(previous => {
      const next = new Set(previous)
      if (next.has(threadId)) next.delete(threadId)
      else next.add(threadId)
      return next
    })
  }
  const branch = (thread: CollaborationThread, ancestors: Set<string>): ReactNode => {
    if (ancestors.has(thread.threadId)) return null
    const { sessionKey, provider, target } = thread
    const status = collaborationThreadStatus(thread)
    const selected = sessionKey === current
    const name = provider === 'legacy_unknown' ? SIDEBAR_SESSION_COPY.legacy : collaborationMemberName(thread)
    const rowTitle = collaborationThreadTitle(thread)
    const task = collaborationThreadTask(thread) ?? (() => {
      const latest = collaborationThreadCurrentRound(thread)
      const visible = visibleTitle(latest.task)
      const hidden = visible ? hideFilesystemPaths(visible) : undefined
      return hidden && hidden !== rowTitle ? hidden : undefined
    })()
    const delegation = { taskId: thread.taskId ?? undefined, parentRunId: thread.parentRunId ?? undefined, grantId: thread.grantId ?? undefined }
    const taskSuffix = taskIdentitySuffix(delegation.taskId)
    const rows = (children.get(thread.threadId) ?? []).filter(child => visibleIds.has(child.threadId))
    const roundsOpen = openRounds.has(thread.threadId)
    const canStopCurrent = collaborationThreadStopTarget(thread) !== undefined
    const nextAncestors = new Set(ancestors)
    nextAncestors.add(thread.threadId)
    return <li key={thread.threadId}>
      <Button className="collab-member" variant="quiet" aria-current={selected ? 'page' : undefined}
        disabled={selected || !target} title={target ? rowTitle : COPY.unavailable} onClick={() => void open(thread)}
        data-status={status} data-task-id={delegation.taskId} data-parent-run-id={delegation.parentRunId}
        data-grant-id={delegation.grantId}>
        {provider === 'legacy_unknown' ? <Icon name="agents" /> : <ProviderGlyph provider={provider} />}
        <span className="collab-info">
          <strong>{rowTitle}</strong>
          <span>{name}{selected && <b> · {COPY.current}</b>}</span>
          {task && <span title={task}>{task}</span>}
          {delegation.taskId && taskSuffix && <span className="collab-delegation" title={delegation.taskId}>
            派发任务 <code>{taskSuffix}</code>{delegation.parentRunId && <em> · 父运行 {taskIdentitySuffix(delegation.parentRunId)}</em>}
          </span>}
          {thread.rounds.length > 1 && <span className="collab-rounds-hint">{COPY.roundsHint(thread.rounds.length)}</span>}
          {!target && !selected && <span>{COPY.unavailable}</span>}
        </span>
        <span className="collab-state" data-state={status}>{collaborationStatusLabel(status)}</span>
        {!selected && target && <Icon name="chevronRight" />}
      </Button>
      {(canStopCurrent || thread.rounds.length > 1) && <div className="collab-row-actions">
        {canStopCurrent && <Button size="sm" variant="quiet" className="collab-stop-round" disabled={stopping || selecting}
          onClick={() => openStopThread(thread)}>
          <Icon name="square" />{COPY.stopCurrent}
        </Button>}
        {thread.rounds.length > 1 && <Button size="sm" variant="quiet" className="collab-rounds-toggle"
          aria-expanded={roundsOpen} onClick={() => toggleRounds(thread.threadId)}>
          <Icon name={roundsOpen ? 'chevronDown' : 'chevronRight'} />
          {roundsOpen ? COPY.historyHide : COPY.historyToggle(thread.rounds.length)}
        </Button>}
      </div>}
      {thread.rounds.length > 1 && roundsOpen && <ol className="collab-rounds" aria-label={COPY.historyToggle(thread.rounds.length)}>
        {[...thread.rounds].map((round, index) => {
          const currentRound = index === thread.rounds.length - 1
          return <li key={round.runId} data-state={round.status}>
            <div className="collab-round-head">
              <strong>{currentRound ? COPY.roundCurrent(index + 1) : COPY.roundHistory(index + 1)}</strong>
              <span className="collab-state" data-state={round.status}>{collaborationStatusLabel(round.status)}</span>
              <time title={new Date(round.at).toLocaleString()}>{roundTime(round.at)}</time>
            </div>
            <RoundBrief task={round.task} />
          </li>
        })}
      </ol>}
      {rows.length > 0 && <ul>{rows.map(child => branch(child, nextAncestors))}</ul>}
    </li>
  }
  const emptyCopy = filter === 'active' ? COPY.emptyActive : filter === 'ended' ? COPY.emptyEnded : COPY.emptyDefault
  return <section className="collab-tree" aria-label={COPY.title}>
    <header><strong>{COPY.title}</strong>
      {active > 0 && <span className="collab-active" role="status">{COPY.activeTasks(active)}</span>}
      {active > 0 && <Button size="sm" disabled={stopping || selecting} onClick={openStopAll}>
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
    <ul>
      <li>
    <div className="collab-root-card">
      <div className="collab-root-head"><span>{COPY.root}</span>
        <span className="collab-state" data-state={collaborationThreadStatus(rootThread)}>{collaborationStatusLabel(collaborationThreadStatus(rootThread))}</span>
      </div>
      <Button className="collab-member" variant="quiet" aria-current={root.sessionKey === current ? 'page' : undefined}
        disabled={root.sessionKey === current || !root.target} title={root.target ? collaborationTitle(root) : COPY.unavailable}
        onClick={() => void open(root)}>
        {root.provider === 'legacy_unknown' ? <Icon name="agents" /> : <ProviderGlyph provider={root.provider} />}
        <span className="collab-info">
          <strong>{collaborationTitle(root)}</strong>
          <span>{root.provider === 'legacy_unknown' ? SIDEBAR_SESSION_COPY.legacy : collaborationMemberName(root)}
            {root.sessionKey === current && <b> · {COPY.current}</b>}</span>
          {collaborationThreadTask(rootThread) && <span>{collaborationThreadTask(rootThread)}</span>}
          {!root.target && root.sessionKey !== current && <span>{COPY.unavailable}</span>}
        </span>
        {root.sessionKey !== current && root.target && <Icon name="chevronRight" />}
      </Button>
    </div>
    <Segmented label={COPY.filterLabel} value={filter} onChange={value => setFilter(value)} options={[
      { value: 'all', label: <>{COPY.filters.all}<span className="collab-filter-count">{threadCounts.all}</span></> },
      { value: 'active', label: <>{COPY.filters.active}<span className="collab-filter-count">{threadCounts.active}</span></> },
      { value: 'ended', label: <>{COPY.filters.ended}<span className="collab-filter-count">{threadCounts.ended}</span></> }
    ]} />
    {visibleThreads.length === 0
      ? <div className="collab-empty" role="status">
        <p>{emptyCopy}</p>
        {filter === 'active' && threadCounts.ended > 0 && <Button size="sm" onClick={() => setFilter('ended')}>{COPY.showEnded}</Button>}
      </div>
      : <ul>
        {visibleTopLevel.map(thread => branch(thread, new Set()))}
      </ul>}
      </li>
    </ul>
    <div className="collab-activity"><strong>{COPY.recent}</strong>
      {recent.map(({ thread, round }) => <Button variant="quiet" size="sm" key={thread.threadId}
        disabled={thread.sessionKey === current || !thread.target} onClick={() => void open(thread)}>
        <time title={new Date(round.at).toLocaleString()}>{roundTime(round.at)}</time>
        <span>{collaborationThreadTitle(thread)}</span>{collaborationStatusLabel(round.status)}
      </Button>)}
    </div>
    {confirming && <ModalFrame labelledBy="collab-stop-title" closeDisabled={stopping} onClose={() => setConfirming(null)}>
      <h2 id="collab-stop-title">{confirming.items.length === 1 ? COPY.confirmSingle : COPY.confirmTitle(confirming.items.length)}</h2>
      <ul className="collab-stop-targets">
        {confirming.items.map(item => <li key={item.threadId}>
          {item.title} · {COPY.roundLabel(item.roundNumber)}
        </li>)}
      </ul>
      <p>{COPY.confirmScope}</p>
      <footer className="unified-actions">
        <Button disabled={stopping} onClick={() => requestModalClose()}>{COPY.cancel}</Button>
        <Button variant="danger" disabled={stopping || !confirmationValid} onClick={() => {
          if (!confirmationValid) return
          const requests = confirming.items.map(item => item.target)
          void Promise.resolve(stop(requests)).then(() => setConfirming(null))
        }}>{COPY.confirmAction(confirming.items.length || active)}</Button>
      </footer>
    </ModalFrame>}
  </section>
}
