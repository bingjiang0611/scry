import type { RewindRunActions } from '../hooks/useRewindRun'
import { REWIND_COPY } from '../constants/rollback-copy'
import { Button } from './primitives/Button'

/**
 * G6: the rewind entry for one turn. It asks before the conversation changes, states what is discarded
 * (this turn and everything after it, with their queued messages) and what is not touched (the worktree),
 * and it never offers a retry after an answer it could not read.
 */
export function RewindRunRow({ runId, actions }: { runId: string | null; actions: RewindRunActions }) {
  const { state, decision } = actions
  if (!runId) return null
  if (state.phase === 'done') return <p className="rollback-note" role="status">{REWIND_COPY.done}</p>
  if (state.phase === 'working') return <p className="rollback-note" role="status">{REWIND_COPY.working}</p>
  if (state.phase === 'refused' || state.phase === 'unknown') {
    return <p className="rollback-note" role="alert">{state.message}</p>
  }
  if (state.phase === 'confirm') {
    return (
      <div className="rollback-confirm" role="alertdialog" aria-label={REWIND_COPY.confirmTitle}>
        <strong>{REWIND_COPY.confirmTitle}</strong>
        <span>{REWIND_COPY.confirmBody}</span>
        <code className="rollback-run-id">{REWIND_COPY.confirmRun(state.runId)}</code>
        <Button variant="danger" size="sm" onClick={actions.confirm}>{REWIND_COPY.confirmAction}</Button>
        <Button variant="quiet" size="sm" onClick={actions.cancel}>{REWIND_COPY.cancelAction}</Button>
      </div>
    )
  }
  if (!decision.allowed) {
    return <Button size="sm" variant="quiet" disabled title={decision.reason}>{REWIND_COPY.action}</Button>
  }
  return <Button size="sm" variant="quiet" aria-label={REWIND_COPY.label(runId)} onClick={actions.ask}>{REWIND_COPY.action}</Button>
}