import type { EventSink } from '../host-runtime/orchestration/event-sink'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { gitCommand } from '../shared/turn-capture/git-command'
import { createCheckpointGit } from './checkpoint-git'
import { isManagedWorktreePath } from '../main/app-store'
import type { SourceControlService } from '../main/source-control/service'
import { applyRunRollback, recordRunCheckpoint, type CheckpointRecordResult, type CheckpointRestoreResult } from './checkpoint-recorder'
import { correctSessionHandoffCursor } from './handoff-cursor'
import { rewindRefusalOf } from '../host-runtime/orchestration/orchestrator-rewind'
import { checkpointSafetyRef, type CheckpointGit } from './checkpoint-refs'

/**
 * R9: how many refs one worktree keeps. A checkpoint is a convenience, not a backup service, and an
 * unbounded namespace both grows without limit and hides which state the user can still return to.
 */
const MAX_CHECKPOINTS_PER_WORKTREE = 20

export interface CheckpointService {
  /** D5: capture the finished run's worktree. Never throws: a settlement must not fail on git. */
  capture(input: { runId: string; cwd: string }): Promise<CheckpointRecordResult | undefined>
  /**
   * D5: restore a captured tree. The run's cwd comes from the projection, and Scry only rewrites a
   * worktree it manages — the user's own checkout is not ours to reset.
   */
  rollback(input: { runId: string; reason?: string }): Promise<CheckpointRestoreResult>
  /**
   * G6: 倒回对话 discards this turn and every later one without touching the worktree. It is not a
   * restore, so it needs no checkpoint and takes no worktree guard — only the conversation moves.
   */
  rewind(input: { runId: string }): Promise<CheckpointRewindResult>
  /**
   * D5: whether this run can still be rolled back, so the App can say why instead of offering a dead
   * button. The answer is the projection's, and the rollback op re-checks it before rewriting anything.
   */
  hasCheckpoint(input: { runId: string }): CheckpointAvailability
}

export type CheckpointRewindResult =
  | { status: 'rewound'; discardedFrom: number }
  | { status: 'unavailable'; reason: string }

export type CheckpointAvailability =
  | { available: true }
  /** `reason` is a host reason code; the App decides how to word it. */
  | { available: false; reason: string }

/**
 * D5 lives behind one seam because capture happens on every settled run and rollback happens once
 * on demand: both need the same sink and the same git adapter, and neither may take the host down.
 */
export function createCheckpointService(deps: {
  sink: () => EventSink | undefined
  git: CheckpointGit
  isManagedWorktree: (cwd: string) => boolean
  withRollbackGuard?: SourceControlService['withCheckpointRollback']
  /**
   * G6: the Provider keeps its own conversation, so 倒回对话 is not the App's to decide alone. The
   * runner names the native boundary, has the Provider revert it through the outbox, and only then
   * records the discard. Absent means this host cannot rewind natively and the op is refused.
   */
  rewindNative?: (runId: string) => Promise<{
    status: 'rewound' | 'unsupported' | 'failed'
    reason?: string
    discardedFrom?: number
  }>
  now?: () => number
  warn?: (message: string, error: unknown) => void
  maxCheckpoints?: number
}): CheckpointService {
  const now = deps.now ?? Date.now
  const maxCheckpoints = deps.maxCheckpoints ?? MAX_CHECKPOINTS_PER_WORKTREE
  /** Drops the refs of runs this worktree no longer keeps, and forgets them in the projection too. */
  const prune = async (sink: EventSink | undefined, cwd: string): Promise<void> => {
    if (!sink) return
    const rows = sink.handle.db
      .prepare(
        `SELECT run_id AS runId, checkpoint_ref AS ref FROM orch_p_run
         WHERE cwd = ? AND checkpoint_ref IS NOT NULL
         ORDER BY COALESCE(settled_at, 0) DESC, rev_seq DESC`
      )
      .all(cwd) as Array<{ runId: string; ref: string }>
    // Linked worktrees share their repository's ref namespace. Only prune refs owned by these rows.
    for (const { runId, ref } of rows.slice(maxCheckpoints)) {
      try {
        await deps.git.deleteRef(cwd, ref)
        await deps.git.deleteRef(cwd, checkpointSafetyRef(runId))
        const payload = { runId, ref }
        sink.execute({
          type: 'run.checkpoint_forgotten',
          commandId: `checkpoint-forgotten:${runId}`,
          actor: 'system',
          scope: 'system',
          at: now(),
          payload,
          payloadSha256: sha256Hex(canonicalJson(payload))
        })
      } catch (error) {
        deps.warn?.('checkpoint pruning failed', error)
      }
    }
  }
  return {
    async capture(input) {
      // R9: the user's own checkout is not ours to write trees into on every settled run.
      if (!deps.isManagedWorktree(input.cwd)) {
        return { status: 'unavailable', reason: 'checkpoint_unmanaged_worktree' }
      }
      try {
        const captured = await recordRunCheckpoint(deps.sink(), deps.git, input, now())
        if (captured.status === 'captured') await prune(deps.sink(), input.cwd)
        return captured
      } catch (error) {
        deps.warn?.('checkpoint capture failed', error)
        return undefined
      }
    },
    hasCheckpoint(input) {
      const sink = deps.sink()
      if (!sink) return { available: false, reason: 'orchestration_unavailable' }
      const run = sink.getRun(input.runId)
      if (!run) return { available: false, reason: 'checkpoint_run_unknown' }
      if (run.rolledBackAt !== null && run.rolledBackAt !== undefined) {
        return { available: false, reason: 'checkpoint_already_rolled_back' }
      }
      if (!run.checkpointRef) return { available: false, reason: 'checkpoint_missing' }
      if (!run.cwd) return { available: false, reason: 'checkpoint_run_cwd_unknown' }
      if (!deps.isManagedWorktree(run.cwd)) return { available: false, reason: 'checkpoint_unmanaged_worktree' }
      return { available: true }
    },
    async rollback(input) {
      const sink = deps.sink()
      if (!sink) return { status: 'unavailable', reason: 'orchestration_unavailable' }
      const run = sink.getRun(input.runId)
      if (!run?.cwd) return { status: 'unavailable', reason: 'checkpoint_run_cwd_unknown' }
      const cwd = run.cwd
      if (!deps.isManagedWorktree(cwd)) return { status: 'unavailable', reason: 'checkpoint_unmanaged_worktree' }
      if (!deps.withRollbackGuard) return { status: 'unavailable', reason: 'checkpoint_guard_unavailable' }
      try {
        const restored = await deps.withRollbackGuard(cwd, () => applyRunRollback(deps.sink(), deps.git, {
          ...input, cwd, managed: true
        }, now())) ?? { status: 'unavailable', reason: 'checkpoint_worktree_busy' }
        if (restored.status !== 'restored') return restored
        // G6: a rolled-back turn no longer exists in the conversation, so it must stop counting as
        // handed over. Done after the events land: the projection is what decides how far it reached.
        const corrected = deps.sink()
        if (corrected && run.sessionKey) correctSessionHandoffCursor(corrected, run.sessionKey, { at: now() })
        return restored
      } catch (error) {
        deps.warn?.('checkpoint rollback failed', error)
        return { status: 'unavailable', reason: 'checkpoint_restore_failed' }
      }
    },
    async rewind(input) {
      const sink = deps.sink()
      if (!sink) return { status: 'unavailable', reason: 'orchestration_unavailable' }
      const run = sink.getRun(input.runId)
      if (!run?.sessionKey) return { status: 'unavailable', reason: 'checkpoint_run_unknown' }
      // G6: decided before anything moves. A live run after this turn would produce turns no client
      // can account for, so the user stops it first and nothing is discarded meanwhile.
      const refusal = rewindRefusalOf(run, sink.listSessionRunsAfter(run.sessionKey, run.intentSeq))
      if (refusal) return { status: 'unavailable', reason: refusal }
      const discardFromOrdinal = sink.getTurnByRunId(run.runId)?.ordinal
      if (!deps.rewindNative) return { status: 'unavailable', reason: 'rewind_unsupported' }
      // G6: the Provider reverts first. Its refusal is the answer, and nothing has moved yet.
      const native = await deps.rewindNative(run.runId)
      if (native.status === 'unsupported') return { status: 'unavailable', reason: native.reason ?? 'rewind_unsupported' }
      if (native.status === 'failed') return { status: 'unavailable', reason: native.reason ?? 'rewind_failed' }
      // G6: the discarded turns stop counting as handed over. Without this, the next send would treat
      // turns the user just threw away as already delivered to the Provider.
      correctSessionHandoffCursor(sink, run.sessionKey, { ...(discardFromOrdinal === undefined ? {} : { discardFromOrdinal }), at: now() })
      return { status: 'rewound', discardedFrom: native.discardedFrom ?? discardFromOrdinal ?? run.intentSeq }
    }
  }
}

/**
 * The host's checkpoint service: the git adapter it uses writes trees through a private index, and
 * a git failure is logged rather than thrown out of a run's settlement.
 */
export function createHostCheckpointService(deps: {
  sink: () => EventSink | undefined
  userDataDir: string
  log: (line: string) => void
  sourceControl: SourceControlService
  rewindNative?: (runId: string) => ReturnType<NonNullable<Parameters<typeof createCheckpointService>[0]['rewindNative']>>
}): CheckpointService {
  return createCheckpointService({
    sink: deps.sink,
    withRollbackGuard: deps.sourceControl.withCheckpointRollback.bind(deps.sourceControl),
    isManagedWorktree: (cwd) => isManagedWorktreePath(deps.userDataDir, cwd),
    git: createCheckpointGit({
      git: (args, options) =>
        gitCommand(args, { cwd: options.cwd, ...(options.env ? { env: options.env } : {}), deadline: Date.now() + 20_000 })
    }),
    ...(deps.rewindNative ? { rewindNative: deps.rewindNative } : {}),
    warn: (message, error) => deps.log(`${message}: ${String(error)}`)
  })
}
