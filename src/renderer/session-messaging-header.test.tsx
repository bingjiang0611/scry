import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { SessionMessagingHeader } from './components/SessionMessagingHeader'
import { SessionMessagingHeaderContainer, switchIntent } from './components/SessionMessagingHeaderContainer'
import { SESSION_MESSAGING_COPY as COPY } from './constants/session-messaging-copy'

/**
 * The container loads its grants in an effect, which a static render does not run. What it proves
 * is that the header (toggle, stop-all, hint) reaches the page with the copy the user sees; the
 * click-through is verified in the dev App. The interaction itself is covered by the daemon
 * channels' own tests and the preload namespace's channel names being literal.
 */
describe('session messaging header container', () => {
  it('renders the cross-session switch and the stop-all action for a session', () => {
    const html = renderToStaticMarkup(<SessionMessagingHeaderContainer sessionKey="sess-a" />)
    expect(html).toContain(COPY.header.toggle)
    expect(html).toContain(COPY.header.stopAll)
    expect(html).toContain('role="switch"')
  })

  it('does not claim a stop that was never issued', () => {
    // Nothing was stopped yet: the header must describe what a stop would do, not report one.
    const html = renderToStaticMarkup(
      <SessionMessagingHeader model={{ enabled: true, pending: 2 }} stopping={false} onToggle={() => {}} onStopAll={() => {}} />
    )
    expect(html).toContain(COPY.header.stopAllHint(2))
    expect(html).not.toContain(COPY.header.stopped)
  })

  it('reports the stop only after it was requested', () => {
    const html = renderToStaticMarkup(
      <SessionMessagingHeader
        model={{ enabled: true, pending: 2, stopRequested: true }}
        stopping={false}
        onToggle={() => {}}
        onStopAll={() => {}}
      />
    )
    expect(html).toContain(COPY.header.stopped)
  })

  it('never turns the switch on by itself: there is nothing to persist', () => {
    // The daemon has no per-session switch; on means "this session has standing grants". A click
    // that asks for on can only explain how a grant appears, never report an unobserved on.
    expect(switchIntent(false, true)).toBe('explain')
    expect(switchIntent(false, false)).toBe('revoke')
    expect(switchIntent(true, false)).toBe('revoke')
  })

  it('does not render a grant list before the first read answers', () => {
    const html = renderToStaticMarkup(<SessionMessagingHeaderContainer sessionKey="sess-a" />)
    expect(html).not.toContain(COPY.grants.title)
  })
})
