import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { RestartNoteRow } from './components/chat-view/RestartNoteRow'
import { RESTART_NOTE_COPY } from './constants/restart-note-copy'

describe('RestartNoteRow after a refused 继续 press', () => {
  const base = { pressing: false, press: () => {} }

  it('shows why the host refused a submit that kept the note on offer', () => {
    const refused = { ...base, offer: 'pending' as const, error: RESTART_NOTE_COPY.refused('submit_rejected') }
    const html = renderToStaticMarkup(<RestartNoteRow state={refused} />)
    expect(html).toContain('提交未成功')
    expect(html).not.toContain('submit_rejected')
    expect(html).toContain('<button')
  })

  it('shows the already-consumed-note message instead of hiding it', () => {
    const consumed = { ...base, offer: 'unknown' as const, error: RESTART_NOTE_COPY.noPendingNote }
    expect(renderToStaticMarkup(<RestartNoteRow state={consumed} />)).toContain(RESTART_NOTE_COPY.noPendingNote)
  })
})
