import type { EventSink } from '../host-runtime/orchestration/event-sink'
import { isTerminalRunLifecycle, TERMINAL_LIFECYCLE_SQL } from '../host-runtime/orchestration/run-transitions'
import type { RunProjectionRow, SessionProjectionRow } from '../host-runtime/orchestration/types'
import { isSessionProviderId } from '../main/app-store'
import { COLLABORATION_STATUS_PRIORITY, type CollaborationMember, type CollaborationRoot, type CollaborationStatus, type SessionCollaboration } from '../shared/session-messaging-ipc'
import { projectAppSession } from './orchestration-catalog-access'

interface Send {
  target: string
  delivery: string | null
  at: number
  seq: number
}

interface Tree {
  collaboration: SessionCollaboration
  owned: string[]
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

// A grant alone is not collaboration. A steer connects two sessions but never transfers ownership of the live run.
export function sessionCollaboration(sink: EventSink, sessionKey: string, rootId?: string) {
  const db = sink.handle.db
  const children = db.prepare(`
    SELECT r.run_id AS target, NULL AS delivery, e.at, r.intent_seq AS seq
      FROM orch_p_run r JOIN orch_event e ON e.seq=r.intent_seq
      WHERE r.parent_run_id=? AND r.origin='agent' AND r.grant_id IS NOT NULL
    UNION ALL
    SELECT run_id, json_extract(payload, '$.delivery'), at, seq FROM orch_event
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
    const owned: string[] = []
    const visited = new Set<string>()
    const walk = (run: RunProjectionRow, parentKey: string | null, parentRowId: string | null, at: number, delivery: string | null, seq: number) => {
      if (!run.sessionKey || (!delivery && visited.has(run.runId))) return
      if (!delivery) visited.add(run.runId)
      const session = sink.getSession(run.sessionKey)
      if (!session) return
      const memberStatus: CollaborationStatus = delivery === 'unknown' ? 'unknown' : status(run)
      const rowId = parentRowId ? `${parentRowId}\0${session.sessionKey}` : session.sessionKey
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
      if (delivery) return
      if (parentKey && !isTerminalRunLifecycle(run.lifecycle) && run.stopState !== 'requested') owned.push(run.runId)
      for (const edge of children.all(run.runId, `session_message:${run.sessionKey}`, run.runId) as Send[]) {
        const child = sink.getRun(edge.target)
        if (!child) continue
        walk(child, session.sessionKey, rowId, edge.at, edge.delivery, edge.seq)
      }
    }
    const intent = db.prepare('SELECT at FROM orch_event WHERE seq=?').get(root.intentSeq) as { at: number } | undefined
    walk(root, null, null, intent?.at ?? fallbackAt ?? root.settledAt ?? 0, null, root.intentSeq)
    if (members.size < 2 || ![...members.values()].some(member => member.sessionKey === sessionKey)) return undefined
    const collaboration: SessionCollaboration = { rootId: root.runId, members: [...members.values()], pending: owned.length, activeRoots: [] }
    return { collaboration, owned }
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
      WHERE origin='agent' AND grant_id IS NOT NULL
        AND lifecycle NOT IN ${TERMINAL_LIFECYCLE_SQL}
        AND COALESCE(stop_state, '') <> 'requested'`).all() as { run_id: string }[]
  for (const row of activeRuns) {
    const root = resolveRoot(row.run_id)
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
  if (!rootId || activeRootIds.size > 0) {
    for (const row of candidates) {
      const root = resolveRoot(row.runId)
      if (!root || seen.has(root.runId)) continue
      seen.add(root.runId)
      entries.push({ root, fallbackAt: row.at })
    }
  }
  const trees = new Map<string, Tree>()
  const treeFor = (entry: { root: RunProjectionRow; fallbackAt: number }): Tree | undefined => {
    if (trees.has(entry.root.runId)) return trees.get(entry.root.runId)
    const tree = buildTree(entry.root, entry.fallbackAt)
    if (tree) trees.set(entry.root.runId, tree)
    return tree
  }
  const activeRoots: CollaborationRoot[] = []
  let selectedActive: Tree | undefined
  for (const entry of entries) {
    if (!activeRootIds.has(entry.root.runId)) continue
    const tree = treeFor(entry)
    if (!tree?.owned.length) continue
    activeRoots.push({
      rootId: tree.collaboration.rootId,
      pending: tree.owned.length,
      task: tree.collaboration.members[0]?.task ?? null,
      sessionKeys: [...new Set(tree.collaboration.members.map(member => member.sessionKey))]
    })
    if (!rootId && !selectedActive) selectedActive = tree
  }
  const withActiveRoots = (tree: Tree): Tree => ({
    ...tree,
    collaboration: { ...tree.collaboration, activeRoots }
  })
  if (rootId) {
    const entry = entries.find(candidate => candidate.root.runId === rootId)
    const tree = entry ? treeFor(entry) : undefined
    return tree ? withActiveRoots(tree) : undefined
  }
  if (selectedActive) return withActiveRoots(selectedActive)
  for (const entry of entries) {
    const tree = treeFor(entry)
    if (tree) return withActiveRoots(tree)
  }
  return undefined
}
