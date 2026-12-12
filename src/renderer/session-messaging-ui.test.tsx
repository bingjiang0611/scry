import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { SessionMessageGrantDialog } from './components/SessionMessageGrantDialog'
import { SessionMessageOutboundCard } from './components/SessionMessageOutboundCard'
import { SessionMessageSourceBadge } from './components/SessionMessageSourceBadge'
import { SessionMessagingHeader } from './components/SessionMessagingHeader'
import { SESSION_MESSAGING_COPY as COPY } from './constants/session-messaging-copy'
import type { SessionMessageOutboundCard as Card } from '../shared/session-messaging-ui'

const card: Card = {
  messageId: 'msg-1',
  callerSessionKey: 'sess-a',
  targetSessionKey: 'sess-b',
  targetTitle: '登录修复',
  mode: 'queue',
  delivery: 'queued',
  hop: 1,
  runId: 'run-b',
  queuePosition: 2,
  createdAt: 1
}

describe('SessionMessageSourceBadge', () => {
  it('names the sending session and says the turn came from its agent', () => {
    const html = renderToStaticMarkup(
      <SessionMessageSourceBadge
        source={{ callerSessionKey: 'sess-a', callerTitle: '重构调度', messageId: 'msg-1' }}
        onOpen={() => {}}
      />
    )
    expect(html).toContain(`${COPY.badge.prefix}「重构调度」${COPY.badge.suffix}`)
    expect(html).toContain(COPY.badge.open('重构调度'))
    expect(html).toContain('type="button"')
  })

  it('falls back to the session key rather than inventing a title', () => {
    const html = renderToStaticMarkup(
      <SessionMessageSourceBadge
        source={{ callerSessionKey: 'sess-a', callerTitle: null, messageId: 'msg-1' }}
        onOpen={() => {}}
      />
    )
    expect(html).toContain(COPY.unknownSession)
  })
})

describe('SessionMessageOutboundCard', () => {
  it('shows target, mode, delivery and hop', () => {
    const html = renderToStaticMarkup(<SessionMessageOutboundCard card={card} />)
    expect(html).toContain('登录修复')
    expect(html).toContain(COPY.mode.queue)
    expect(html).toContain(COPY.delivery.queued)
    expect(html).toContain('run-b')
    expect(html).toContain(COPY.card.queuePosition(2))
  })

  it('says pending instead of claiming delivery it has not observed', () => {
    // The two states must stay different words: "not answered yet" is not "delivered".
    expect(COPY.delivery.pending).not.toBe(COPY.delivery.started)
    const html = renderToStaticMarkup(
      <SessionMessageOutboundCard card={{ ...card, delivery: 'pending', queuePosition: undefined }} />
    )
    expect(html).toContain('投递中')
    expect(html).not.toContain('已开始')
    expect(html).not.toContain(COPY.delivery.queued)
  })

  it('shows the error code when the target refused the message', () => {
    const html = renderToStaticMarkup(
      <SessionMessageOutboundCard
        card={{ ...card, delivery: 'rejected', errorCode: 'hop_limit_exceeded', errorMessage: '跳数超过上限' }}
      />
    )
    expect(html).toContain(COPY.card.rejected('hop_limit_exceeded'))
    expect(html).toContain('跳数超过上限')
  })
})

describe('SessionMessageGrantDialog', () => {
  it('offers exactly the three answers with their consequences', () => {
    const html = renderToStaticMarkup(
      <SessionMessageGrantDialog
        request={{ callerSessionKey: 'sess-a', callerTitle: 'A', targetSessionKey: 'sess-b', targetTitle: 'B', message: '要交给 B 的原文' }}
        busy={false}
        onDecide={() => {}}
        onClose={() => {}}
      />
    )
    expect(html).toContain('要交给 B 的原文')
    expect(html).toContain('>仅这次<')
    expect(html).toContain('>本会话<')
    expect(html).toContain(COPY.grant.title)
    expect(html).toContain(COPY.grant.body('A', 'B'))
    expect(html).toContain(COPY.grant.once)
    expect(html).toContain(COPY.grant.session)
    expect(html).toContain(COPY.grant.deny)
    expect(html).toContain(COPY.grant.onceHint)
    expect(html).toContain(COPY.grant.sessionHint)
    expect(html).toContain(COPY.grant.denyHint)
  })

  it('disables every answer while the decision is in flight', () => {
    const html = renderToStaticMarkup(
      <SessionMessageGrantDialog
        request={{ callerSessionKey: 'sess-a', callerTitle: null, targetSessionKey: 'sess-b', targetTitle: null }}
        busy
        onDecide={() => {}}
        onClose={() => {}}
      />
    )
    expect((html.match(/disabled/g) ?? []).length).toBe(3)
  })
})

describe('SessionMessagingHeader', () => {
  it('reports the switch state through aria-checked', () => {
    const on = renderToStaticMarkup(
      <SessionMessagingHeader model={{ enabled: true, pending: 0 }} stopping={false} onToggle={() => {}} onStopAll={() => {}} />
    )
    expect(on).toContain('role="switch"')
    expect(on).toContain('aria-checked="true"')
    const off = renderToStaticMarkup(
      <SessionMessagingHeader model={{ enabled: false, pending: 0 }} stopping={false} onToggle={() => {}} onStopAll={() => {}} />
    )
    expect(off).toContain('aria-checked="false"')
    expect(off).toContain(COPY.header.offHint)
  })

  it('keeps 停止全部 unavailable when no agent work is pending', () => {
    const idle = renderToStaticMarkup(
      <SessionMessagingHeader model={{ enabled: true, pending: 0 }} stopping={false} onToggle={() => {}} onStopAll={() => {}} />
    )
    expect(idle).toContain(COPY.header.stopAll)
    expect(idle).toMatch(/disabled[^>]*>停止全部|停止全部<\/button>/)
    const busy = renderToStaticMarkup(
      <SessionMessagingHeader model={{ enabled: true, pending: 2 }} stopping={false} onToggle={() => {}} onStopAll={() => {}} />
    )
    expect(busy).toContain(COPY.header.stopAllHint(2))
    expect(busy).not.toMatch(/disabled[^>]*title="停止由/)
  })
})
