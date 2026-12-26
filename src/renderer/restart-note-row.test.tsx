import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { RestartNoteRow } from './components/chat-view/RestartNoteRow'
import { RESTART_NOTE_COPY } from './constants/restart-note-copy'

const base = { pressing: false, error: null, press: () => {} }

describe('RestartNoteRow', () => {
  it('uses a neutral hint for information-only notes with no retry or cancellation claim', () => {
    const html = renderToStaticMarkup(<RestartNoteRow state={{ ...base, offer: 'message' }} />)
    expect(html).toContain('下一条消息')
    expect(html).not.toContain('重启')
    expect(html).not.toContain('取消')
    expect(html).not.toContain('<button')
  })

  it('offers 继续 only while the host still holds the note', () => {
    expect(renderToStaticMarkup(<RestartNoteRow state={{ ...base, offer: 'pending' }} />))
      .toContain(RESTART_NOTE_COPY.continue)
    // Consumed or never present: nothing to press, and no claim that the work is done.
    expect(renderToStaticMarkup(<RestartNoteRow state={{ ...base, offer: 'none' }} />)).toBe('')
    expect(renderToStaticMarkup(<RestartNoteRow state={{ ...base, offer: 'idle' }} />)).toBe('')
  })

  // "unknown" means the host never answered, which is not evidence that background work was
  // cancelled. The row shows nothing rather than a claim the host never made.
  it('stays silent when the host never answered', () => {
    expect(renderToStaticMarkup(<RestartNoteRow state={{ ...base, offer: 'unknown' }} />)).toBe('')
  })

  it('shows the refusal and disables the press while it runs', () => {
    expect(renderToStaticMarkup(<RestartNoteRow state={{ ...base, offer: 'pending', error: RESTART_NOTE_COPY.refused('x') }} />))
      .toContain(RESTART_NOTE_COPY.refused('x'))
    expect(renderToStaticMarkup(<RestartNoteRow state={{ ...base, offer: 'pending', pressing: true }} />))
      .toContain(RESTART_NOTE_COPY.continuing)
  })
})
