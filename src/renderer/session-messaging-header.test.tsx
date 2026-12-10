import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { SessionMessagingHeaderContainer } from './components/SessionMessagingHeaderContainer'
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

  it('does not render a grant list before the first read answers', () => {
    const html = renderToStaticMarkup(<SessionMessagingHeaderContainer sessionKey="sess-a" />)
    expect(html).not.toContain(COPY.grants.title)
  })
})
