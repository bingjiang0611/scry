import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { RestartNoteRow } from './components/chat-view/RestartNoteRow'
import { RESTART_NOTE_COPY } from './constants/restart-note-copy'

// useRestartContinue records a refused 继续 as { offer: 'unknown', error }:
// `submit_rejected` keeps the note on offer in the host, and `no_pending_note` has its own copy.
// The row currently hides both, so the user sees the offer vanish with no reason and no retry.
describe('RestartNoteRow after a refused 继续 press', () => {
  const base = { pressing: false, press: () => {} }

  it('shows why the host refused a submit that kept the note on offer', () => {
    const refused = { ...base, offer: 'unknown' as const, error: RESTART_NOTE_COPY.refused('submit_rejected') }
    expect(renderToStaticMarkup(<RestartNoteRow state={refused} />)).toContain('submit_rejected')
  })

  it('shows the already-consumed-note message instead of hiding it', () => {
    const consumed = { ...base, offer: 'unknown' as const, error: RESTART_NOTE_COPY.noPendingNote }
    expect(renderToStaticMarkup(<RestartNoteRow state={consumed} />)).toContain(RESTART_NOTE_COPY.noPendingNote)
  })
})
