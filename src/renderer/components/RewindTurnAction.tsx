import { useRewindRun } from '../hooks/useRewindRun'
import { RewindRunRow } from './RewindRunRow'

/**
 * G6: 倒回对话 lives on the turn it discards. The state is the turn's own, so opening the confirm on
 * one turn and clicking another cannot move the rewind to a turn the user never agreed to discard.
 * Nothing is rendered when this turn has no native boundary: that is the same fact that lets the turn be
 * forked, taken from the conversation's own bindings rather than from a Provider-wide label.
 */
export function RewindTurnAction({ runId, boundary, available, busy }: {
  runId: string
  boundary: boolean
  available: boolean
  busy: boolean
}) {
  const actions = useRewindRun({ runId, boundary, available, busy })
  if (!available || !boundary) return null
  return <RewindRunRow runId={runId} actions={actions} />
}