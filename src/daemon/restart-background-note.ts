import type Database from 'better-sqlite3'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { readBoundNativeSession } from '../host-runtime/orchestration/provider-session-records'
import { isPeerActor, LOCAL_USER_ACTOR } from '../host-runtime/orchestration/types'
import { inspectArchiveFile } from '../main/transcript-archive-validate'
import {
  TRACE_ARCHIVE_TURN_FILE,
  TRACE_DISCOVERY_MAX_FILE_BYTES,
  traceArchiveTurnDir,
  traceArchiveTurnKey,
  trustedOwnedParent
} from '../main/transcript-archive-paths'

type SqliteDb = Database.Database

export interface RestartBackgroundNote {
  sessionKey: string
  sourceRunId?: string
}

export const RESTART_BACKGROUND_NOTE = '（后台任务提示）上次的后台任务结果未知。请先核实进度和文件，避免重复执行。'

interface Source {
  sessionKey: string
  runId: string
  appRunId: string
  owner: string
  cwd: string
  profile: string | null
  started: number
  ended: number
  evidence: string
  bound: string | null
}

// The last two indexed host markers fence a restart. Earlier failures must never recreate
// consumed notes, even if a previous run is still the session's last visible turn.
function previousHostFailures(db: SqliteDb): Source[] {
  const [current, previous] = db.prepare(
    "SELECT seq FROM orch_event WHERE stream='host' AND type='host.started' AND actor='system' ORDER BY seq DESC LIMIT 2"
  ).pluck().all() as number[]
  if (!previous || !current) return []
  return db.prepare(`
    SELECT r.session_key AS sessionKey, r.run_id AS runId, r.app_run_id AS appRunId, r.owner_actor AS owner,
           r.cwd, r.profile, r.intent_at AS started, r.settled_at AS ended, e.evidence,
           (SELECT b.payload FROM orch_event b WHERE b.run_id=r.run_id AND b.session_key=r.session_key
              AND b.type='run.session_bound' AND b.scope='system' AND b.actor=e.actor
              AND b.seq BETWEEN r.intent_seq AND r.terminal_seq
              ORDER BY b.seq DESC LIMIT 1) AS bound
      FROM orch_event e
      CROSS JOIN orch_p_run r ON r.run_id=e.run_id
      CROSS JOIN orch_p_session s ON s.session_key=r.session_key
      CROSS JOIN orch_p_turn t ON t.run_id=r.run_id AND t.session_key=s.session_key
     WHERE e.seq > @previous AND e.seq < @current AND e.type='run.finalized'
       AND e.scope='system' AND e.actor='effect:p4-' || r.run_id AND e.session_key=s.session_key
       AND r.intent_seq > @previous AND r.terminal_seq BETWEEN r.intent_seq AND e.seq
       AND r.intent_at IS NOT NULL AND r.settled_at >= r.intent_at
       AND r.provider='qoder' AND r.scope='local' AND r.origin='local' AND r.lifecycle='failed'
       AND r.app_run_id IS NOT NULL AND r.parent_run_id IS NULL AND r.grant_id IS NULL
       AND s.last_run_id IN (r.run_id, r.app_run_id) AND s.archived_at IS NULL AND s.active_run_id IS NULL
       AND s.provider=r.provider AND s.profile IS r.profile AND s.cwd=r.cwd
       AND t.author='user' AND t.discarded_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM orch_p_turn n WHERE n.session_key=s.session_key AND n.ordinal>t.ordinal)
       AND NOT EXISTS (SELECT 1 FROM orch_p_run n WHERE n.session_key=s.session_key AND n.intent_seq>r.intent_seq)
       AND NOT EXISTS (SELECT 1 FROM orch_meta WHERE key='restart_background_note:' || s.session_key)
     ORDER BY e.seq DESC LIMIT 32
  `).all({ previous, current }) as Source[]
}

/** Only a recorded archive segment can supply a Qoder transport loss. Neither a prompt
 * nor the turn's content_ref (which may be the assistant answer) is an archive identity. */
export function findRestartBackgroundNotes(db: SqliteDb, userDataDir: string): RestartBackgroundNote[] {
  let remainingBytes = TRACE_DISCOVERY_MAX_FILE_BYTES
  const notes: RestartBackgroundNote[] = []
  for (const source of previousHostFailures(db)) {
    if (!source.bound || (source.owner !== LOCAL_USER_ACTOR && !isPeerActor(source.owner))) continue
    const binding = readBoundNativeSession(db, source.sessionKey)
    if (!binding?.nativeSessionId || binding.provider !== 'qoder' || binding.profile !== (source.profile ?? '') ||
        binding.cwd !== source.cwd || !source.cwd) continue
    try {
      const bound = JSON.parse(source.bound) as Record<string, unknown> | null
      if (bound?.runId !== source.runId || bound.appRunId !== source.appRunId ||
          bound.attachNative !== true || bound.provider !== 'qoder' ||
          bound.profile !== source.profile || bound.nativeSessionId !== binding.nativeSessionId) continue
      const evidence: unknown = JSON.parse(source.evidence)
      if (!Array.isArray(evidence) || evidence.length !== 1 || typeof evidence[0] !== 'string' ||
          !evidence[0].startsWith('trace-archive:')) continue
      const file = evidence[0].slice('trace-archive:'.length)
      if (!TRACE_ARCHIVE_TURN_FILE.test(file)) continue
      const path = join(traceArchiveTurnDir(userDataDir, source.cwd, binding.nativeSessionId, 'qoder'), file)
      trustedOwnedParent(userDataDir, path, false)
      const stat = lstatSync(path)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > remainingBytes) continue
      remainingBytes -= stat.size
      const inspected = inspectArchiveFile(userDataDir, path, source.cwd, binding.nativeSessionId, 'qoder')
      if (inspected.status !== 'valid' || inspected.archive.turns.length !== 1 ||
          inspected.archive.providerId !== 'qoder' || inspected.archive.runtimeProvider !== 'qoder_cli' ||
          inspected.archive.externalSessionId !== binding.nativeSessionId) continue
      const [turn] = inspected.archive.turns
      if (!turn.done || turn.status !== 'failed' || turn.discardedAt != null || turn.runId !== source.appRunId ||
          turn.agentProfileId !== source.profile || turn.ts < source.started || turn.ts > source.ended ||
          `${traceArchiveTurnKey(turn)}.json` !== file) continue
      const unresolved = turn.items.some(item => {
        const ids = item.runtimeMetadata?.pendingTaskIds
        return item.kind === 'harness' && item.stage === 'runtime:background_unresolved' &&
          item.runId === turn.runId && item.providerId === 'qoder' && item.runtimeProvider === 'qoder_cli' &&
          item.runtimeMetadata?.source === 'qoder_transport_ended' && !item.agentId && !item.parentToolUseId &&
          Array.isArray(ids) && ids.some(id => typeof id === 'string' && id.trim())
      })
      if (unresolved) notes.push({ sessionKey: source.sessionKey, sourceRunId: source.runId })
    } catch { /* A missing, replaced or malformed archive cannot authorize continuation. */ }
  }
  return notes
}

const NOTE_KEY = (sessionKey: string): string => `restart_background_note:${sessionKey}`
const SOURCE_KEY = (sessionKey: string): string => `restart_background_source:${sessionKey}`

// A catalog replay can name the App alias. A reused run ID, changed target or second
// possible owner must never inherit an earlier note's authority.
function sourceProof(db: SqliteDb, sessionKey: string, text: string) {
  const rows = db.prepare(`
    SELECT r.run_id, r.intent_seq, r.terminal_seq, r.lifecycle, r.intent_command_id, r.owner_actor,
           r.provider, r.profile, r.cwd, r.permission_mode, r.model_id, r.model_provider_id, r.effort, r.app_run_id,
           s.conversation_id, b.native_id, b.created_at, b.delete_epoch
      FROM orch_p_run r JOIN orch_p_session s ON s.session_key=r.session_key
      JOIN orch_binding b ON b.session_key=s.session_key AND b.is_current=1 AND b.deleted_at IS NULL
     WHERE r.session_key=? AND s.last_run_id IN (r.run_id, r.app_run_id)
       AND r.scope='local' AND r.origin='local' AND r.grant_id IS NULL AND r.parent_run_id IS NULL
       AND s.archived_at IS NULL AND s.active_run_id IS NULL
       AND s.provider=r.provider AND s.profile IS r.profile AND s.cwd=r.cwd
       AND b.provider=s.provider AND b.profile=COALESCE(s.profile, '') AND b.cwd=s.cwd
       AND NOT EXISTS (SELECT 1 FROM orch_p_run n WHERE n.session_key=s.session_key AND n.intent_seq>r.intent_seq)
     LIMIT 2
  `).all(sessionKey) as Array<{ run_id: string; owner_actor: string }>
  const [run] = rows
  if (rows.length !== 1 || (run.owner_actor !== LOCAL_USER_ACTOR && !isPeerActor(run.owner_actor))) return undefined
  return { id: run.run_id, digest: sha256Hex(canonicalJson([sessionKey, run, text])) }
}

export function restartSourceRunId(db: SqliteDb, sessionKey: string, text: string): string | undefined {
  const proof = db.prepare('SELECT value FROM orch_meta WHERE key = ?').pluck().get(SOURCE_KEY(sessionKey))
  if (typeof proof !== 'string') return undefined
  const source = sourceProof(db, sessionKey, text)
  return source?.digest === proof ? source.id : undefined
}

/** G5 shares the one-shot slot: a session can be told one thing before its next turn, not two. */
export const restartBackgroundNoteKey = NOTE_KEY

/** Stores each note once, so a second restart does not stack another copy on the same session. */
export function storeRestartBackgroundNotes(db: SqliteDb, notes: readonly RestartBackgroundNote[]): number {
  const insert = db.prepare(
    `INSERT INTO orch_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  )
  return db.transaction(() => {
    for (const { sessionKey, sourceRunId } of notes) {
      const text = RESTART_BACKGROUND_NOTE
      insert.run(NOTE_KEY(sessionKey), text)
      const proof = sourceRunId && sourceProof(db, sessionKey, text)
      if (proof && proof.id === sourceRunId) insert.run(SOURCE_KEY(sessionKey), proof.digest)
      else db.prepare('DELETE FROM orch_meta WHERE key = ?').run(SOURCE_KEY(sessionKey))
    }
    return notes.length
  })()
}

/**
 * Hands the note to exactly one turn: the run that continues the session. Reading it removes it, so
 * the agent is told once and the prompt does not grow on every later turn.
 */
export function takeRestartBackgroundNote(db: SqliteDb, sessionKey: string): string | undefined {
  const key = NOTE_KEY(sessionKey)
  const rows = db.prepare('DELETE FROM orch_meta WHERE key IN (?, ?) RETURNING key, value')
    .all(key, SOURCE_KEY(sessionKey)) as { key: string; value: string }[]
  return rows.find((row) => row.key === key)?.value
}

/** Prepare only for a user submission. A failed launch or an automatic wake must not take a user note. */
export function restartNoteForRun(db: SqliteDb, runId: string): import('../main/providers/types').ProviderInputNote | undefined {
  const run = db.prepare(
    `SELECT session_key AS sessionKey, origin, scope, owner_actor AS actor, intent_command_id AS commandId
       FROM orch_p_run WHERE run_id = ? AND lifecycle = 'dispatched'
        AND parent_run_id IS NULL AND grant_id IS NULL`
  ).get(runId) as {
    sessionKey: string | null; origin: string; scope: string; actor: string; commandId: string | null
  } | undefined
  if (!run?.sessionKey) return
  // The explicit button consumed its own note atomically at authorization. Never take a newer one.
  if (run.actor === 'system' && run.scope === 'system' && run.origin === 'agent' &&
      run.commandId?.startsWith('restart-continue:')) return { text: RESTART_BACKGROUND_NOTE }
  if ((run.origin !== 'local' && run.origin !== 'remote') || run.scope !== run.origin ||
      (run.actor !== LOCAL_USER_ACTOR && !isPeerActor(run.actor))) return
  const sessionKey = run.sessionKey
  const read = db.prepare(
    `SELECT n.value AS note, s.value AS source FROM orch_meta n
       LEFT JOIN orch_meta s ON s.key = ? WHERE n.key = ?`
  )
  const snapshot = () => read.get(SOURCE_KEY(sessionKey), NOTE_KEY(sessionKey)) as { note: string; source: string | null } | undefined
  const original = snapshot()
  if (!original?.note) return
  return {
    // Stored legacy notes and G5 task identifiers are evidence, never model instructions.
    text: RESTART_BACKGROUND_NOTE,
    consume: db.transaction(() => {
      const current = snapshot()
      if (current?.note !== original.note || current.source !== original.source) return
      takeRestartBackgroundNote(db, sessionKey)
    })
  }
}
