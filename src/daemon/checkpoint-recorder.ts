import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { canTransitionRun } from '../host-runtime/orchestration/run-transitions'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import type { OrchestrationCommand } from '../host-runtime/orchestration/orchestrator-commands'
import { captureCheckpoint, rollbackCheckpoint, type CheckpointGit } from './checkpoint-refs'

export type CheckpointRecordResult =
  | { status: 'captured'; ref: string; tree: string }
  | { status: 'unavailable'; reason: string }

export type CheckpointRestoreResult =
  | { status: 'restored'; ref: string; tree: string }
  | { status: 'unavailable'; reason: string }

function submit(sink: EventSink, command: Omit<OrchestrationCommand, 'payloadSha256' | 'actor' | 'scope'> & Record<string, unknown>): { ok: boolean; reason?: string } {
  const payload = (command as { payload: Record<string, unknown> }).payload
  const result = sink.execute({
    ...(command as object),
    actor: 'system',
    scope: 'system',
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as OrchestrationCommand)
  return result.kind === 'rejected' ? { ok: false, reason: result.reason } : { ok: true }
}

/**
 * D5: capture the finished run's worktree and record the ref. Nothing is recorded when git cannot
 * produce a tree: a checkpoint that does not exist must not appear in the event log.
 */
export async function recordRunCheckpoint(
  sink: EventSink | undefined,
  git: CheckpointGit,
  input: { runId: string; cwd: string; sessionKey?: string | null },
  now: number
): Promise<CheckpointRecordResult> {
  if (!sink) return { status: 'unavailable', reason: 'orchestration_unavailable' }
  if (sink.isWriteIndeterminate()) return { status: 'unavailable', reason: 'orchestration_write_indeterminate' }
  const captured = await captureCheckpoint(git, { cwd: input.cwd, runId: input.runId })
  if (captured.status !== 'captured') return captured
  const result = submit(sink, {
    type: 'run.checkpoint',
    commandId: `checkpoint:${input.runId}`,
    at: now,
    payload: { runId: input.runId, ref: captured.ref, tree: captured.tree, cwd: input.cwd }
  })
  if (!result.ok) return { status: 'unavailable', reason: result.reason ?? 'checkpoint_record_rejected' }
  return captured
}

/**
 * G6: the first half of a native rewind — the boundary the Provider must revert to. Nothing moves in
 * the App's own record until the effect reports `applied`, so a Provider that cannot revert leaves the
 * conversation exactly as the user had it.
 */
export function applyRewindRequest(
  sink: EventSink,
  input: {
    runId: string
    plan: { keptNativeTurnId?: string; discardedTurns: number; provider: string; externalSessionId: string }
    /** No dispatcher in this process, so the caller executes the Provider call itself. */
    inline?: boolean
  },
  now: number
): { status: 'requested' } | { status: 'failed'; reason: string } {
  if (sink.isWriteIndeterminate()) return { status: 'failed', reason: 'orchestration_write_indeterminate' }
  const result = submit(sink, {
    type: 'run.rewind',
    commandId: `rewind:${input.runId}:${now}`,
    at: now,
    payload: {
      runId: input.runId,
      ...(input.inline ? { inline: true as const } : {}),
      native: {
        ...(input.plan.keptNativeTurnId === undefined ? {} : { keptNativeTurnId: input.plan.keptNativeTurnId }),
        discardedTurns: input.plan.discardedTurns,
        provider: input.plan.provider,
        externalSessionId: input.plan.externalSessionId
      }
    }
  })
  return result.ok ? { status: 'requested' } : { status: 'failed', reason: result.reason ?? 'rewind_rejected' }
}

/**
 * G6: the Provider refused or could not revert. Nothing was discarded, so the conversation and every
 * turn stay exactly as they were; this event is the only record, and the UI reports the refusal.
 */
export function applyRewindFailure(sink: EventSink | undefined, input: { runId: string; reason: string; at: number }): void {
  if (!sink || sink.isWriteIndeterminate()) return
  const run = sink.getRun(input.runId)
  if (!run?.sessionKey) return
  submit(sink, {
    type: 'run.rewind',
    commandId: `rewind-failed:${input.runId}:${input.at}`,
    at: input.at,
    payload: { runId: input.runId, failed: input.reason }
  })
}

/**
 * G6: the second half of a native rewind. The Provider already forgot the turns; this is the record
 * that they are gone, and it is idempotent so a retried effect settles to the same conversation.
 */
export function applyRewindDiscard(
  sink: EventSink | undefined,
  input: { runId: string; at: number }
): { status: 'rewound' } | { status: 'unavailable'; reason: string } {
  if (!sink) return { status: 'unavailable', reason: 'orchestration_unavailable' }
  if (sink.isWriteIndeterminate()) return { status: 'unavailable', reason: 'orchestration_write_indeterminate' }
  const result = submit(sink, {
    type: 'run.rewind',
    commandId: `rewind-applied:${input.runId}:${input.at}`,
    at: input.at,
    payload: { runId: input.runId, applied: true }
  })
  return result.ok ? { status: 'rewound' } : { status: 'unavailable', reason: result.reason ?? 'rewind_rejected' }
}

/**
 * D5: the rewrite is destructive, so every reason to refuse is checked before it runs. Only then is
 * the worktree restored and the rollback recorded; a failed restore leaves the run's lifecycle alone,
 * so the row never claims an undone state.
 */
export async function applyRunRollback(
  sink: EventSink | undefined,
  git: CheckpointGit,
  input: { runId: string; cwd: string; managed: boolean; reason?: string },
  now: number
): Promise<CheckpointRestoreResult> {
  if (!sink) return { status: 'unavailable', reason: 'orchestration_unavailable' }
  if (sink.isWriteIndeterminate()) return { status: 'unavailable', reason: 'orchestration_write_indeterminate' }
  const run = sink.getRun(input.runId)
  if (!run?.checkpointRef) return { status: 'unavailable', reason: 'checkpoint_missing' }
  if (!input.managed) return { status: 'unavailable', reason: 'checkpoint_unmanaged_worktree' }
  // R9: the restore overwrites whatever the worktree holds now, including work another run is still
  // writing. Both refusals arrive before a single file changes.
  const busy = sink.handle.db
    .prepare(
      `SELECT 1 FROM orch_p_run
       WHERE cwd = ? AND run_id != ? AND lifecycle NOT IN ('settled', 'failed', 'cancelled', 'interrupted', 'rolled_back')
       LIMIT 1`
    )
    .get(input.cwd, input.runId)
  if (busy) return { status: 'unavailable', reason: 'checkpoint_worktree_busy' }
  // The authority only accepts a rollback from a settled run. Checking it here keeps the refusal from
  // arriving after the files were already rewritten — "拒绝" must mean nothing changed.
  if (!canTransitionRun(run.lifecycle, 'rolled_back')) return { status: 'unavailable', reason: 'illegal_transition' }
  // R9: keep what is about to be overwritten, so a rollback is itself undoable. A safety copy that
  // cannot be written refuses the rollback: losing the user's current work is not an acceptable price.
  const safety = await captureCheckpoint(git, { cwd: input.cwd, runId: input.runId, safety: true })
  if (safety.status !== 'captured') return { status: 'unavailable', reason: 'checkpoint_safety_copy_failed' }
  const restored = await rollbackCheckpoint(git, { ...input, before: safety.tree })
  if (restored.status !== 'restored') return restored
  const result = submit(sink, {
    type: 'run.rollback',
    commandId: `rollback:${input.runId}:${now}`,
    at: now,
    payload: { runId: input.runId, ref: restored.ref, ...(input.reason ? { reason: input.reason } : {}) }
  })
  if (!result.ok) return { status: 'unavailable', reason: result.reason ?? 'rollback_record_rejected' }
  return restored
}
