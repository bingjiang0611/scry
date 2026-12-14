import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventSink } from './event-sink'
import { canonicalJson, sha256Hex } from './canonical-json'
import { correctHandoffSynced, readHandoffSynced } from './provider-session-records'
import { createCheckpointService } from '../../daemon/checkpoint-service'
import { applyRewindDiscard } from '../../daemon/checkpoint-recorder'

let dirs: string[] = []
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs = []
})

function sink(): EventSink {
  const userData = mkdtempSync(join(tmpdir(), 'scry-g6-'))
  dirs.push(userData)
  return EventSink.open({ userDataDir: userData })
}

function command(type: string, commandId: string, payload: Record<string, unknown>, at = 10) {
  return { type, commandId, actor: 'system', scope: 'system', at, payload, payloadSha256: sha256Hex(canonicalJson(payload)) } as never
}

function turn(handle: EventSink, runId: string): void {
  handle.execute(command('run.submit', `submit-${runId}`, {
    runId, sessionKey: 'native-1', provider: 'pi', profile: null, cwd: '/w', promptPreview: runId
  }))
  handle.execute(command('run.effect_result', `admit-${runId}`, { runId, step: 'admitted' }))
  handle.execute(command('run.effect_result', `dispatch-${runId}`, { runId, step: 'dispatched' }))
  handle.execute(command('run.effect_result', `settle-${runId}`, { runId, step: 'settled' }))
}

/**
 * G6: 倒回对话 discards the chosen turn and every later one. The decision is pure, so the test asserts
 * the events it would write: a finished run becomes `rolled_back`, a queued one is cancelled instead of
 * dispatching a message the user just discarded, and a live one refuses the whole rewind.
 */
describe('G6: 倒回对话 discards this turn and every later one', () => {
  it('rolls back the target and cancels the messages queued behind it', () => {
    const handle = sink()
    try {
      turn(handle, 'run-1')
      turn(handle, 'run-2')
      handle.execute(command('run.submit', 'submit-3', {
        runId: 'run-3', sessionKey: 'native-1', provider: 'pi', profile: null, cwd: '/w', promptPreview: 'discarded'
      }))
      const result = handle.execute(command('run.rewind', 'rewind-1', { runId: 'run-2' }, 40))
      expect(result.kind).toBe('accepted')
      expect(handle.getRun('run-2')).toMatchObject({ lifecycle: 'rolled_back', rolledBackAt: 40 })
      expect(handle.getRun('run-3')).toMatchObject({ lifecycle: 'cancelled' })
      // The turn before the rewind is untouched: a rewind discards from the chosen turn on.
      expect(handle.getRun('run-1')?.lifecycle).toBe('settled')
      const cancelled = handle.listEvents().find((event) => event.type === 'run.cancelled' && event.runId === 'run-3')
      expect(cancelled?.payload).toMatchObject({ reason: 'rewound' })
    } finally { handle.close() }
  })

  it('refuses while a later run is still live, and changes nothing', () => {
    const handle = sink()
    try {
      turn(handle, 'run-1')
      handle.execute(command('run.submit', 'submit-2', {
        runId: 'run-2', sessionKey: 'native-1', provider: 'pi', profile: null, cwd: '/w', promptPreview: 'live'
      }))
      handle.execute(command('run.effect_result', 'admit-2', { runId: 'run-2', step: 'dispatched' }))
      const result = handle.execute(command('run.rewind', 'rewind-1', { runId: 'run-1' }, 40))
      expect(result).toMatchObject({ kind: 'rejected', reason: 'illegal_transition' })
      expect(handle.getRun('run-1')?.lifecycle).toBe('settled')
      expect(handle.getRun('run-2')?.lifecycle).toBe('dispatched')
    } finally { handle.close() }
  })

  it('refuses to rewind from a turn that is still running', () => {
    const handle = sink()
    try {
      handle.execute(command('run.submit', 'submit-1', {
        runId: 'run-1', sessionKey: 'native-1', provider: 'pi', profile: null, cwd: '/w', promptPreview: 'live'
      }))
      handle.execute(command('run.effect_result', 'admit-1', { runId: 'run-1', step: 'dispatched' }))
      expect(handle.execute(command('run.rewind', 'rewind-1', { runId: 'run-1' }, 40)))
        .toMatchObject({ kind: 'rejected', reason: 'illegal_transition' })
    } finally { handle.close() }
  })

  it('drops the handoff cursor back to the last kept turn', async () => {
    const handle = sink()
    try {
      turn(handle, 'run-1')
      turn(handle, 'run-2')
      turn(handle, 'run-3')
      // The cursor is keyed by the Provider's native id, which the catalog scan projects, not by the
      // App's session key.
      handle.handle.db.prepare('UPDATE orch_p_session SET catalog = ? WHERE session_key = ?')
        .run(JSON.stringify({ nativeSessionId: 'native-1' }), 'native-1')
      correctHandoffSynced(handle.handle.db, { provider: 'pi', profile: '', cwd: '/w', nativeSessionId: 'native-1', syncedThroughOrdinal: 3 })
      expect(readHandoffSynced(handle.handle.db, { provider: 'pi', profile: '', cwd: '/w', nativeSessionId: 'native-1' })).toBe(3)
      // The host op, as the App calls it: the rewind and the cursor correction are one answer.
      const rewound = await rewinding(handle).rewind({ runId: 'run-2' })
      expect(rewound).toEqual({ status: 'rewound', discardedFrom: 2 })
      // The discarded turns cannot stay "synced": the next handoff would skip them.
      expect(readHandoffSynced(handle.handle.db, { provider: 'pi', profile: '', cwd: '/w', nativeSessionId: 'native-1' })).toBe(1)
    } finally { handle.close() }
  })
  // A turn that failed on its own keeps its lifecycle, so the projection alone would still answer with
  // its ordinal. The discarded boundary is what makes the cursor honest.
  it('drops the cursor past a later turn that failed on its own', async () => {
    const handle = sink()
    try {
      turn(handle, 'run-1')
      turn(handle, 'run-2')
      handle.execute(command('run.submit', 'submit-3', {
        runId: 'run-3', sessionKey: 'native-1', provider: 'pi', profile: null, cwd: '/w', promptPreview: 'p'
      }))
      handle.execute(command('run.effect_result', 'admit-3', { runId: 'run-3', step: 'admitted' }))
      handle.execute(command('run.effect_result', 'failed-3', { runId: 'run-3', step: 'failed' }))
      handle.handle.db.prepare('UPDATE orch_p_session SET catalog = ? WHERE session_key = ?')
        .run(JSON.stringify({ nativeSessionId: 'native-1' }), 'native-1')
      correctHandoffSynced(handle.handle.db, { provider: 'pi', profile: '', cwd: '/w', nativeSessionId: 'native-1', syncedThroughOrdinal: 3 })
      await expect(rewinding(handle).rewind({ runId: 'run-2' })).resolves.toEqual({ status: 'rewound', discardedFrom: 2 })
      expect(handle.getRun('run-3')).toMatchObject({ lifecycle: 'failed', rolledBackAt: null })
      expect(readHandoffSynced(handle.handle.db, { provider: 'pi', profile: '', cwd: '/w', nativeSessionId: 'native-1' })).toBe(1)
    } finally { handle.close() }
  })

  // The other half of the requirement: a file rollback also discards the turn it restored past.
  it('corrects the cursor after a file rollback too', async () => {
    const handle = sink()
    try {
      turn(handle, 'run-1')
      turn(handle, 'run-2')
      handle.execute(command('run.checkpoint', 'checkpoint-2', { runId: 'run-2', ref: 'refs/scry/checkpoints/run-2', tree: 'tree' }))
      handle.handle.db.prepare('UPDATE orch_p_session SET catalog = ? WHERE session_key = ?')
        .run(JSON.stringify({ nativeSessionId: 'native-1' }), 'native-1')
      correctHandoffSynced(handle.handle.db, { provider: 'pi', profile: '', cwd: '/w', nativeSessionId: 'native-1', syncedThroughOrdinal: 2 })
      const service = createCheckpointService({
        sink: () => handle,
        git: {
          writeTree: async () => 'tree', updateRef: async () => {}, readRef: async () => 'tree',
          deleteRef: async () => {}, restoreTree: async () => {}
        },
        isManagedWorktree: () => true,
        withRollbackGuard: (_cwd, run) => run(),
        now: () => 50
      })
      await expect(service.rollback({ runId: 'run-2' })).resolves.toMatchObject({ status: 'restored' })
      expect(handle.getRun('run-2')?.lifecycle).toBe('rolled_back')
      expect(readHandoffSynced(handle.handle.db, { provider: 'pi', profile: '', cwd: '/w', nativeSessionId: 'native-1' })).toBe(1)
    } finally { handle.close() }
  })
})

/**
 * The same service the host wires, with no git: a conversation rewind never touches a worktree.
 */
function rewinding(handle: EventSink): ReturnType<typeof createCheckpointService> {
  return createCheckpointService({
    // G6: a rewind reaches the Provider first. This stand-in agrees and then records the discard, which
    // is exactly what the host runner does after `thread/revert` returns.
    rewindNative: async (runId) => {
      const decided = applyRewindDiscard(handle, { runId, at: 50 })
      return decided.status === 'rewound'
        ? { status: 'rewound' as const, discardedFrom: handle.getTurnByRunId(runId)?.ordinal ?? 0 }
        : { status: 'failed' as const, reason: decided.reason }
    },
    sink: () => handle,
    git: {
      writeTree: async () => 'tree', updateRef: async () => {}, readRef: async () => undefined,
      deleteRef: async () => {}, restoreTree: async () => {}
    },
    isManagedWorktree: () => true,
    now: () => 50
  })
}
