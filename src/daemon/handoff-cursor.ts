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
    const boundary = options.discardFromOrdinal ?? null
    // A withdrawn wake, an unanswered handoff or a turn received by another
    // binding cannot establish the last message this native session received.
    const row = sink.handle.db
      .prepare(
        `SELECT MAX(turn.ordinal) AS ordinal
         FROM orch_p_turn AS turn
         JOIN orch_p_run AS run ON run.run_id = turn.run_id
         WHERE turn.session_key = @sessionKey
           AND (@boundary IS NULL OR turn.ordinal < @boundary)
           AND turn.delivery = 'accepted' AND turn.discarded_at IS NULL
           AND run.lifecycle <> 'rolled_back' AND run.provider = @provider AND run.cwd = @cwd
           AND COALESCE(run.profile, @implicitProfile) = @profile
           AND NOT EXISTS (
             SELECT 1 FROM orch_event AS binding
              WHERE binding.run_id = run.run_id AND binding.type = 'run.session_bound'
                AND json_extract(binding.payload, '$.nativeSessionId') <> @nativeSessionId
           )`
      )
      .get({
        sessionKey, boundary, provider, cwd, profile, nativeSessionId,
        implicitProfile: provider === 'rotom' && profile === 'rotom:default' ? profile : ''
      }) as { ordinal: number | null } | undefined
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
