import type { RestartContinueState } from '../../hooks/useHostQueue'
import { RESTART_NOTE_COPY } from '../../constants/restart-note-copy'
import { Button } from '../primitives/Button'
import { Notice } from '../primitives/Notice'

/**
 * C4: the explicit "继续" over the restart evidence. The automatic note reaches the next turn on its
 * own; this is the visible offer for the user who wants to continue now, and it exists once per note
 * because the host consumes it on the press.
 */
export function RestartNoteRow({ state }: { state: RestartContinueState }) {
  if (state.offer === 'idle' || state.offer === 'none') return null
  // "unknown" without an error means the host never answered: that is not evidence background work
  // was cancelled, so the row stays silent rather than claiming restart cost the user their tasks.
  // An error is the host's own answer and must be shown, even when the note is gone.
  if (state.offer === 'unknown' && state.error === null) return null
  if (state.offer === 'message') {
    return <Notice size="sm" role="status" aria-label={RESTART_NOTE_COPY.label}>{RESTART_NOTE_COPY.messageHint}</Notice>
  }
  const retryable = state.offer === 'pending'
  return (
    <div className="prompt-queue motion-grow" role="status" aria-label={RESTART_NOTE_COPY.label}>
      <div className="queue-title">
        <span className="queue-title-main">{retryable ? RESTART_NOTE_COPY.title : RESTART_NOTE_COPY.label}</span>
        {retryable && <span className="queue-hint">{RESTART_NOTE_COPY.hint}</span>}
      </div>
      {state.error !== null && <div className="queue-hint" role="alert">{state.error}</div>}
      {retryable && (
        <div className="queue-row">
          <Button size="sm" variant="quiet" disabled={state.pressing} onClick={state.press}>
            {state.pressing ? RESTART_NOTE_COPY.continuing : RESTART_NOTE_COPY.continue}
          </Button>
        </div>
      )}
    </div>
  )
}
