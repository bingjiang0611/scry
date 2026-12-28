import type { EventSink } from '../host-runtime/orchestration/event-sink'
import { isTerminalRunLifecycle, TERMINAL_LIFECYCLE_SQL } from '../host-runtime/orchestration/run-transitions'
import type { RunProjectionRow, SessionProjectionRow } from '../host-runtime/orchestration/types'
import { isSessionProviderId } from '../main/app-store'
import {
  COLLABORATION_STATUS_PRIORITY,
  isCollaborationRootActive,
  type CollaborationMember,
  type CollaborationRoot,
  type CollaborationRound,
  type CollaborationStatus,
  type CollaborationThread,
  type SessionCollaboration
} from '../shared/session-messaging-ipc'
import { projectAppSession } from './orchestration-catalog-access'

interface Send {
  target: string
  delivery: string | null
  at: number
  seq: number
  transparent: number
}

interface InternalRound extends CollaborationRound {
  seq: number
}

interface RoundLineage {
  runId: string
  parentRunId: string | null
  grantId: string | null
}

interface Tree {
  collaboration: SessionCollaboration
  owned: string[]
  stopTargets: string[]
  threads: CollaborationThread[]
  threadRounds: Map<string, InternalRound[]>
  threadLatestSeq: Map<string, number>
  finishedAt: number
  live: boolean
}

const TERMINAL_COLLABORATION_STATUS: ReadonlySet<CollaborationStatus> = new Set(['completed', 'failed', 'stopped'])

function rootStatus(members: CollaborationMember[]): CollaborationStatus {
  const statuses = new Set(members.map((member) => member.status))
  if (statuses.has('stopping')) return 'stopping'
  if (statuses.has('running')) return 'running'
  if (statuses.has('queued')) return 'queued'
  if (statuses.has('pending')) return 'pending'
  if (statuses.has('failed')) return 'failed'
  if (statuses.has('stopped')) return 'stopped'
  if (statuses.has('unknown')) return 'unknown'
  return 'completed'
}

function isSessionMessageRun(run: RunProjectionRow): boolean {
  return (run.intentCommandId ?? '').startsWith('session-message:')
}

function status(run: RunProjectionRow): CollaborationStatus {
  if (run.lifecycle === 'failed' || run.outcome?.value === 'failed') return 'failed'
  if (run.lifecycle === 'cancelled' || run.outcome?.value === 'cancelled') return 'stopped'
  if (run.lifecycle === 'interrupted' || run.lifecycle === 'rolled_back') return 'unknown'
  if (run.lifecycle === 'settled') return run.outcome?.value === 'interrupted' ? 'unknown' : 'completed'
  if (run.stopState === 'requested') return 'stopping'
  if (run.lifecycle === 'queued') return 'queued'
  return run.lifecycle === 'dispatched' ? 'running' : 'pending'
}

function destination(session: SessionProjectionRow, run: RunProjectionRow): CollaborationMember['target'] {
  if (session.archivedAt !== null) return null
  if (session.conversationId) return { kind: 'conversation', conversationId: session.conversationId }
  const native = projectAppSession(session, run.appRunId ?? run.runId)
  if (!native || !session.cwd || native.providerId === 'legacy_unknown' || native.providerId !== run.provider) return null
  return { kind: 'native', cwd: session.cwd, sessionId: native.sessionId, externalSessionId: native.externalSessionId,
    profile: native.agentProfileId, runId: native.runId }
}

function roundWithoutSeq(round: InternalRound): CollaborationRound {
  return {
    runId: round.runId,
    status: round.status,
    at: round.at,
    task: round.task,
    ...(round.rootId ? { rootId: round.rootId } : {}),
    ...(round.canStop !== undefined ? { canStop: round.canStop } : {})
  }
}

function mergeRounds(target: Map<string, InternalRound>, rounds: readonly InternalRound[]): void {
  for (const round of rounds) {
    const current = target.get(round.runId)
    if (!current || round.seq >= current.seq) target.set(round.runId, round)
  }
}

function aggregateThreads(records: { tree: Tree }[]): CollaborationThread[] {
  const aggregated = new Map<string, { thread: CollaborationThread; rounds: Map<string, InternalRound>; latestSeq: number }>()
  for (const { tree } of records) {
    for (const thread of tree.threads) {
      const rawRounds = tree.threadRounds.get(thread.threadId) ?? []
      const latestSeq = tree.threadLatestSeq.get(thread.threadId) ?? 0
      const existing = aggregated.get(thread.threadId)
      if (!existing) {
        const rounds = new Map<string, InternalRound>()
        mergeRounds(rounds, rawRounds)
        aggregated.set(thread.threadId, { thread, rounds, latestSeq })
        continue
      }
      mergeRounds(existing.rounds, rawRounds)
      if (latestSeq >= existing.latestSeq) {
        existing.thread = { ...thread, rounds: [] }
        existing.latestSeq = latestSeq
      }
    }
  }
  return [...aggregated.values()].map(({ thread, rounds }) => {
    const ordered = [...rounds.values()].sort((left, right) => left.seq - right.seq)
    const latestRound = ordered.at(-1)
    const rootIds = [...new Set([
      ...(thread.rootIds ?? [thread.rootId]),
      ...ordered.flatMap(round => round.rootId ? [round.rootId] : [])
    ])]
    return {
      ...thread,
      rootId: latestRound?.rootId ?? thread.rootId,
      rootIds,
      rounds: ordered.map(roundWithoutSeq),
      canStop: latestRound?.canStop === true,
      stopRunId: latestRound?.canStop === true ? latestRound.runId : null
    }
  })
}

// A grant alone is not collaboration. A steer connects two sessions but never transfers ownership of the live run.
export function sessionCollaboration(sink: EventSink, sessionKey: string, rootId?: string) {
  const db = sink.handle.db
  const children = db.prepare(`
    SELECT r.run_id AS target, NULL AS delivery, e.at, r.intent_seq AS seq, 0 AS transparent
      FROM orch_p_run r JOIN orch_event e ON e.seq=r.intent_seq
      WHERE r.parent_run_id=? AND r.origin='agent' AND r.grant_id IS NOT NULL
    UNION ALL
    SELECT r.run_id, NULL, e.at, r.intent_seq, 1
      FROM orch_p_run r JOIN orch_event e ON e.seq=r.intent_seq
      WHERE r.parent_run_id=? AND r.origin='agent' AND r.grant_id IS NULL AND r.session_key=?
    UNION ALL
    SELECT run_id, json_extract(payload, '$.delivery'), at, seq, 0 FROM orch_event
      WHERE stream=? AND type='session_message.sent' AND json_extract(payload, '$.callerRunId')=?
      AND json_extract(payload, '$.delivery') IS NOT NULL
    ORDER BY seq`)
  const resolveRoot = (runId: string): RunProjectionRow | undefined => {
    let root = sink.getRun(runId)
    const ancestors = new Set<string>()
    while (root?.origin === 'agent' && root.parentRunId && !ancestors.has(root.runId)) {
      ancestors.add(root.runId)
      root = sink.getRun(root.parentRunId)
    }
    return root
  }
  const buildTree = (root: RunProjectionRow, fallbackAt: number): Tree | undefined => {
    if (!root.sessionKey) return undefined
    const members = new Map<string, CollaborationMember>()
    const ranks = new Map<string, number>()
    const sequences = new Map<string, number>()
    const continuations = new Map<string, { status: CollaborationStatus; seq: number; target: CollaborationMember['target']; at: number }>()
    const roundsByRow = new Map<string, InternalRound[]>()
    const lineageByRun = new Map<string, RoundLineage>()
    const owned: string[] = []
    const visited = new Set<string>()
    let finishedAt = 0
    let live = false
    const walk = (run: RunProjectionRow, parentKey: string | null, parentRowId: string | null, at: number, delivery: string | null, seq: number, transparent = false, viaWake = false) => {
      if (!run.sessionKey || (!delivery && visited.has(run.runId))) return
      if (!delivery) visited.add(run.runId)
      const session = sink.getSession(run.sessionKey)
      if (!session) return
      if (!isTerminalRunLifecycle(run.lifecycle)) live = true
      if (isTerminalRunLifecycle(run.lifecycle)) {
        finishedAt = Math.max(finishedAt, run.settledAt ?? run.recoveredAt ?? at)
      }
      const rowId = parentRowId ? `${parentRowId}\0${session.sessionKey}` : session.sessionKey
      if (!transparent) {
        const memberStatus: CollaborationStatus = delivery === 'unknown' ? 'unknown' : status(run)
        const previous = members.get(rowId)
        const member: CollaborationMember = {
          rowId, parentRowId, sessionKey: session.sessionKey, parentKey,
          title: session.title || session.catalog?.preview || null,
          provider: isSessionProviderId(run.provider) ? run.provider : 'legacy_unknown',
          status: memberStatus, task: delivery ? null : run.promptPreview,
          at: run.settledAt ?? run.recoveredAt ?? at, target: destination(session, run)
        }
        const rank = COLLABORATION_STATUS_PRIORITY[memberStatus]
        const previousRank = ranks.get(rowId) ?? -1
        const previousSeq = sequences.get(rowId) ?? -1
        if (!previous || (previous.parentKey !== null && (rank > previousRank || (rank === previousRank && seq >= previousSeq)))) {
          members.set(rowId, member)
          ranks.set(rowId, rank)
          sequences.set(rowId, seq)
        }
        if (!delivery) {
          const round: InternalRound = { runId: run.runId, status: memberStatus, at: member.at, task: member.task, seq }
          const rounds = roundsByRow.get(rowId) ?? []
          const index = rounds.findIndex(candidate => candidate.runId === run.runId)
          if (index >= 0) rounds[index] = round
          else rounds.push(round)
          roundsByRow.set(rowId, rounds)
          lineageByRun.set(run.runId, { runId: run.runId, parentRunId: run.parentRunId, grantId: run.grantId ?? null })
        }
      } else {
        const continuationStatus: CollaborationStatus = delivery === 'unknown' ? 'unknown' : status(run)
        const continuationRowId = parentRowId ?? rowId
        const previous = continuations.get(continuationRowId)
        const rank = COLLABORATION_STATUS_PRIORITY[continuationStatus]
        const previousRank = previous ? COLLABORATION_STATUS_PRIORITY[previous.status] : -1
        if (!previous || rank > previousRank || (rank === previousRank && seq >= previous.seq)) {
          continuations.set(continuationRowId, {
            status: continuationStatus,
            seq,
            target: destination(session, run),
            at: run.settledAt ?? run.recoveredAt ?? at
          })
        }
      }
      if (delivery) return
      if (!transparent && parentKey && !(viaWake && isSessionMessageRun(run)) &&
          !isTerminalRunLifecycle(run.lifecycle) && run.stopState !== 'requested') {
        owned.push(run.runId)
      }
      const childParentKey = transparent ? parentKey : session.sessionKey
      const childParentRowId = transparent ? parentRowId : rowId
      for (const edge of children.all(run.runId, run.runId, run.sessionKey ?? '', `session_message:${run.sessionKey}`, run.runId) as Send[]) {
        const child = sink.getRun(edge.target)
        if (!child) continue
        walk(child, childParentKey, childParentRowId, edge.at, edge.delivery, edge.seq,
          edge.transparent === 1, viaWake || edge.transparent === 1)
      }
    }
    const intent = db.prepare('SELECT at FROM orch_event WHERE seq=?').get(root.intentSeq) as { at: number } | undefined
    walk(root, null, null, intent?.at ?? fallbackAt ?? root.settledAt ?? 0, null, root.intentSeq)
    for (const [rowId, continuation] of continuations) {
      const member = members.get(rowId)
      if (!member) continue
      const memberRank = COLLABORATION_STATUS_PRIORITY[member.status]
      const continuationRank = COLLABORATION_STATUS_PRIORITY[continuation.status]
      if (continuationRank > memberRank ||
          (continuationRank === memberRank && continuation.seq >= (sequences.get(rowId) ?? -1))) {
        members.set(rowId, { ...member, status: continuation.status, target: continuation.target, at: continuation.at })
      }
    }
    if (members.size < 2 || ![...members.values()].some(member => member.sessionKey === sessionKey)) return undefined
    const memberList = [...members.values()]
    const rootMember = memberList.find(member => member.parentKey === null) ?? memberList[0]!
    const rootRowId = rootMember.rowId ?? rootMember.sessionKey
    const ownedSet = new Set(owned)
    const threads: CollaborationThread[] = []
    const threadRounds = new Map<string, InternalRound[]>()
    const threadLatestSeq = new Map<string, number>()
    for (const member of memberList) {
      const threadId = member.rowId ?? member.sessionKey
      if (threadId === rootRowId) continue
      const rawRounds = (roundsByRow.get(threadId) ?? []).slice().sort((left, right) => left.seq - right.seq)
      for (const round of rawRounds) {
        round.rootId = root.runId
        round.canStop = ownedSet.has(round.runId) && !TERMINAL_COLLABORATION_STATUS.has(round.status) && round.status !== 'stopping'
      }
      const latest = rawRounds.at(-1)
      const latestSeq = latest?.seq ?? sequences.get(threadId) ?? 0
      const latestStatus = latest?.status ?? member.status
      const latestAt = latest?.at ?? member.at
      const latestTask = latest ? latest.task : member.task
      const lineage = rawRounds[0] ? lineageByRun.get(rawRounds[0].runId) : undefined
      const active = rawRounds.length > 0
        ? rawRounds.some(round => !TERMINAL_COLLABORATION_STATUS.has(round.status))
        : !TERMINAL_COLLABORATION_STATUS.has(latestStatus)
      const stopRunId = latest && ownedSet.has(latest.runId) && active && latestStatus !== 'stopping'
        ? roundWithoutSeq(latest).canStop ? latest.runId : undefined
        : undefined
      const thread: CollaborationThread = {
        threadId,
        rootId: root.runId,
        rootIds: [root.runId],
        parentThreadId: member.parentRowId && member.parentRowId !== rootRowId ? member.parentRowId : null,
        sessionKey: member.sessionKey,
        parentKey: member.parentKey,
        title: member.title,
        provider: member.provider,
        status: latestStatus,
        at: latestAt,
        task: latestTask,
        target: member.target,
        rounds: rawRounds.map(roundWithoutSeq),
        canStop: Boolean(stopRunId),
        stopRunId: stopRunId ?? null,
        taskId: lineage?.runId ?? latest?.runId ?? null,
        parentRunId: lineage?.parentRunId ?? null,
        grantId: lineage?.grantId ?? null
      }
      threads.push(thread)
      threadRounds.set(threadId, rawRounds)
      threadLatestSeq.set(threadId, latestSeq)
      if (rawRounds.length > 0) {
        members.set(threadId, { ...member, rounds: rawRounds.map(roundWithoutSeq) })
      }
    }
    const stopTargets: string[] = []
    for (const thread of threads) {
      if (!thread.canStop || !thread.stopRunId) continue
      if (!stopTargets.includes(thread.stopRunId)) stopTargets.push(thread.stopRunId)
    }
    const collaboration: SessionCollaboration = {
      rootId: root.runId,
      members: [...members.values()],
      pending: stopTargets.length,
      roots: [],
      threads
    }
    return {
      collaboration,
      owned,
      stopTargets,
      threads,
      threadRounds,
      threadLatestSeq,
      finishedAt: finishedAt || root.settledAt || fallbackAt || 0,
      live
    }
  }
  const candidates = db.prepare(`
    SELECT caller AS runId, MAX(seq) AS seq, MAX(at) AS at FROM (
      SELECT json_extract(payload, '$.callerRunId') AS caller, at, seq FROM orch_event
        WHERE stream=? AND type='session_message.sent' AND json_extract(payload, '$.callerRunId') IS NOT NULL
      UNION ALL
      SELECT json_extract(payload, '$.callerRunId'), at, seq FROM orch_event
        WHERE session_key=? AND type='session_message.sent' AND json_extract(payload, '$.callerRunId') IS NOT NULL
      UNION ALL
      SELECT child.parent_run_id, e.at, e.seq FROM orch_p_run parent JOIN orch_p_run child ON child.parent_run_id=parent.run_id
        JOIN orch_event e ON e.run_id=child.run_id AND e.seq=child.intent_seq
        WHERE parent.session_key=? AND child.origin='agent' AND child.grant_id IS NOT NULL
      UNION ALL
      SELECT child.parent_run_id, e.at, e.seq FROM orch_p_run child JOIN orch_event e ON e.seq=child.intent_seq
        WHERE child.session_key=? AND child.origin='agent' AND child.grant_id IS NOT NULL
    ) GROUP BY caller ORDER BY seq DESC`).all(`session_message:${sessionKey}`, sessionKey, sessionKey, sessionKey) as
    { runId: string; at: number }[]
  const activeRootIds = new Set<string>()
  const activeRuns = db.prepare(`
    SELECT run_id FROM orch_p_run
      WHERE origin='agent'
        AND lifecycle NOT IN ${TERMINAL_LIFECYCLE_SQL}`).all() as { run_id: string }[]
  for (const row of activeRuns) {
    const root = resolveRoot(row.run_id)
    if (root) activeRootIds.add(root.runId)
  }
  const activeSteered = db.prepare(`
    SELECT json_extract(e.payload, '$.callerRunId') AS caller_id
      FROM orch_event e JOIN orch_p_run r ON r.run_id = e.run_id
      WHERE e.type='session_message.sent'
        AND json_extract(e.payload, '$.delivery') IS NOT NULL
        AND json_extract(e.payload, '$.callerRunId') IS NOT NULL
        AND r.lifecycle NOT IN ${TERMINAL_LIFECYCLE_SQL}`).all() as { caller_id: string }[]
  for (const row of activeSteered) {
    const root = resolveRoot(row.caller_id)
    if (root) activeRootIds.add(root.runId)
  }
  const entries: { root: RunProjectionRow; fallbackAt: number }[] = []
  const seen = new Set<string>()
  if (rootId) {
    const root = resolveRoot(rootId)
    if (!root || root.runId !== rootId) return undefined
    entries.push({ root, fallbackAt: root.settledAt ?? 0 })
    seen.add(root.runId)
  }
  for (const row of candidates) {
    const root = resolveRoot(row.runId)
    if (!root || seen.has(root.runId)) continue
    seen.add(root.runId)
    entries.push({ root, fallbackAt: row.at })
  }
  const trees = new Map<string, Tree>()
  const treeFor = (entry: { root: RunProjectionRow; fallbackAt: number }): Tree | undefined => {
    if (trees.has(entry.root.runId)) return trees.get(entry.root.runId)
    const tree = buildTree(entry.root, entry.fallbackAt)
    if (tree) trees.set(entry.root.runId, tree)
    return tree
  }
  const records: { entry: { root: RunProjectionRow; fallbackAt: number }; tree: Tree; summary: CollaborationRoot; active: boolean; pinned: boolean }[] = []
  for (const entry of entries) {
    const tree = treeFor(entry)
    if (!tree) continue
    const pending = tree.collaboration.pending
    const status = rootStatus(tree.collaboration.members)
    const active = isCollaborationRootActive({ pending, status }) ||
      activeRootIds.has(tree.collaboration.rootId) ||
      tree.live
    const summary: CollaborationRoot = {
      rootId: tree.collaboration.rootId,
      pending,
      task: tree.collaboration.members[0]?.task ?? null,
      sessionKeys: [...new Set(tree.collaboration.members.map(member => member.sessionKey))],
      status,
      active
    }
    records.push({ entry, tree, summary, active, pinned: entry.root.runId === rootId })
  }
  const allThreads = aggregateThreads(records)
  const activeRecords = records.filter(record => record.active)
  const finishedRecords = records.filter(record => !record.active).sort((left, right) =>
    right.tree.finishedAt - left.tree.finishedAt || right.entry.root.intentSeq - left.entry.root.intentSeq)
  const pinnedRecord = rootId ? records.find(record => record.pinned) : undefined
  const selectedPending = activeRecords.find(record => !record.pinned && record.summary.pending > 0)
  const selectedActive = activeRecords.find(record => !record.pinned && record.summary.pending === 0)
  const selectedFinished = finishedRecords.find(record => !record.pinned)
  const selectedRecord = pinnedRecord ?? selectedPending ?? selectedActive ?? selectedFinished
  const roots: CollaborationRoot[] = [
    ...activeRecords.map(record => record.summary),
    ...finishedRecords.map(record => record.summary)
  ]
  const withRoots = (tree: Tree): Tree => ({
    ...tree,
    collaboration: { ...tree.collaboration, roots, threads: allThreads }
  })
  if (rootId) return pinnedRecord ? withRoots(pinnedRecord.tree) : undefined
  return selectedRecord ? withRoots(selectedRecord.tree) : undefined
}
