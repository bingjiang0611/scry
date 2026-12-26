import { correctHandoffSynced, recordHandoffSynced, resolveBoundNativeSession } from '../host-runtime/orchestration/provider-session-records'
import type { EventSink } from '../host-runtime/orchestration/event-sink'

/**
 * G6: after a rewind or a file rollback, the turns it discarded must stop counting as handed over to
 * the Provider. The cursor is derived from the projection, never adjusted by one: `discardFromOrdinal`
 * names the first discarded turn, and `rolled_back` names the ones a rollback took back.
 *
 * Nothing here throws. A cursor that could not be corrected costs a larger handoff next time; it must
 * never fail a rollback that already rewrote the user's worktree.
 */
export function correctSessionHandoffCursor(
  sink: EventSink,
  sessionKey: string,
  options: { discardFromOrdinal?: number; at?: number; provider?: string; nativeSessionId?: string } = {}
): void {
  try {
    const session = sink.getSession(sessionKey)
    // The conversation's own binding names the Provider session; the catalog mirror is only a fallback,
    // because the App's row for a conversation carries no native id of its own. A conversation that was
    // rewound before still has its old id in the ledger, so `is_current = 1` comes first: the cursor belongs
    // to the thread the host resumes, and correcting the retired one would hand the same turns over twice.
    const bound = resolveBoundNativeSession(sink.handle.db, sessionKey)
    const nativeSessionId = options.nativeSessionId ?? bound?.nativeSessionId ?? session?.catalog?.nativeSessionId
    const identity = bound && (!options.nativeSessionId || bound.nativeSessionId === options.nativeSessionId) &&
      (!options.provider || bound.provider === options.provider) ? bound : undefined
    const provider = options.provider ?? identity?.provider ?? session?.provider
    const profile = identity?.profile ?? session?.profile ?? ''
    const cwd = identity?.cwd ?? session?.cwd ?? ''
    if (!nativeSessionId || !provider) return
    const boundary = options.discardFromOrdinal
    const row = sink.handle.db
      .prepare(
        `SELECT MAX(turn.ordinal) AS ordinal
         FROM orch_p_turn AS turn
         LEFT JOIN orch_p_run AS run ON run.run_id = turn.run_id
         WHERE turn.session_key = ?
           AND (? IS NULL OR turn.ordinal < ?)
           AND (run.run_id IS NULL OR run.lifecycle <> 'rolled_back')`
      )
      .get(sessionKey, boundary ?? null, boundary ?? null) as { ordinal: number | null } | undefined
    const synced = typeof row?.ordinal === 'number' ? row.ordinal : 0
    correctHandoffSynced(sink.handle.db, {
      provider,
      profile,
      cwd,
      nativeSessionId,
      sessionKey,
      ...(options.at === undefined ? {} : { at: options.at }),
      syncedThroughOrdinal: synced
    })
  } catch (error) {
    console.warn('[scry] handoff cursor correction failed:', error)
  }
}

/** F: a kept turn is still handed over on the ordinary terminal path. Re-exported for one import site. */
export { recordHandoffSynced }