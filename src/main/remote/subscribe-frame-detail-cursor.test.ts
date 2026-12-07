import { describe, expect, it } from 'vitest'
import { handleSubscribe } from './host-local-ops'
import { parseSubscribeFrame } from './subscribe-frame'

const request = (extra: Record<string, unknown>) => ({
  op: 'subscribe',
  views: ['detail'],
  session: { sessionKey: 'native-1' },
  waitMs: 0,
  ...extra
})

// D6: the cursor continues a bounded detail page. It must reach the host, and a malformed or
// out-of-place cursor must be rejected rather than silently dropped (which would repeat page one).

describe('D6: detail cursor on the subscribe frame', () => {
  it('passes both cursor families through', () => {
    expect(parseSubscribeFrame(request({ detailCursor: 'd6:42' }), 'network')).toMatchObject({ detailCursor: 'd6:42' })
    // D6/G7: a history page continues from the offset the host served, which the frame must carry.
    expect(parseSubscribeFrame(request({ detailCursor: 'd6:h12' }), 'network')).toMatchObject({ detailCursor: 'd6:h12' })
  })

  it('rejects a cursor the host could not have issued', () => {
    expect(parseSubscribeFrame(request({ detailCursor: '42' }), 'network')).toBeUndefined()
    expect(parseSubscribeFrame(request({ detailCursor: 'd6:-1' }), 'network')).toBeUndefined()
    expect(parseSubscribeFrame(request({ detailCursor: 'd6:1e9' }), 'network')).toBeUndefined()
    expect(parseSubscribeFrame(request({ detailCursor: 'd6:h' }), 'network')).toBeUndefined()
    expect(parseSubscribeFrame(request({ detailCursor: 'd6:x12' }), 'network')).toBeUndefined()
    expect(parseSubscribeFrame(request({ detailCursor: 'd6:h1e9' }), 'network')).toBeUndefined()
  })

  it('rejects a cursor sent without a detail view', () => {
    const base = { op: 'subscribe', views: ['sessions'], known: { hostId: 'h', logId: 'l', seq: 1 }, waitMs: 0 }
    expect(parseSubscribeFrame({ ...base, detailCursor: 'd6:1' }, 'network')).toBeUndefined()
  })
})

// D6/G7: the frame validator is the gate every device path passes through, so a cursor the host
// issued must reach the reader that serves the next page instead of being answered `invalid_request`.
describe('D6/G7: the host-issued cursor reaches the reader through the frame', () => {
  it('forwards a history cursor to the subscribe reader', async () => {
    const seen: unknown[] = []
    const reply = await handleSubscribe(async (_peer, input) => {
      seen.push(input.detailCursor)
      return { hostId: 'h', logId: 'l', seq: 1, mode: 'snapshot' as const, snapshot: {} }
    }, { op: 'subscribe', views: ['detail'], session: { sessionKey: 'native-1' }, waitMs: 0, detailCursor: 'd6:h12' }, 'network')
    expect(seen).toEqual(['d6:h12'])
    expect(reply).toMatchObject({ subscribe: { mode: 'snapshot' } })
  })

  it('answers invalid_request instead of serving the wrong page', async () => {
    const reply = await handleSubscribe(async () => ({ hostId: 'h', logId: 'l', seq: 1, mode: 'snapshot' as const, snapshot: {} }),
      { op: 'subscribe', views: ['detail'], session: { sessionKey: 'native-1' }, waitMs: 0, detailCursor: 'd6:x12' }, 'network')
    expect(reply).toEqual({ error: 'invalid_request' })
  })
})
