import { describe, expect, it } from 'vitest'
import { PI_BRIDGE_MAX_FRAME_BYTES, parseBridgeFrame } from './pi-bridge'

const frame = (over: Record<string, unknown> = {}) => JSON.stringify({
  v: 1, instanceId: 'instance-1', sessionId: 's-1', seq: 1, type: 'task', ...over
})

describe('Pi bridge frames', () => {
  it('accepts a task frame only for the bound session', () => {
    expect(parseBridgeFrame(frame(), 's-1')).toMatchObject({ type: 'task', sessionId: 's-1' })
    expect(parseBridgeFrame(frame(), 's-2')).toBeUndefined()
    expect(parseBridgeFrame(frame({ sessionId: null }), 's-1')).toBeUndefined()
  })

  it('accepts an early ready frame before the native id is known', () => {
    expect(parseBridgeFrame(frame({ type: 'ready', sessionId: null }), '')).toMatchObject({ type: 'ready' })
    expect(parseBridgeFrame(frame({ type: 'ready' }), 's-1')).toMatchObject({ type: 'ready' })
  })

  it('requires a version, instance, positive sequence and known type', () => {
    expect(parseBridgeFrame(frame({ v: 2 }), 's-1')).toBeUndefined()
    expect(parseBridgeFrame(frame({ instanceId: '' }), 's-1')).toBeUndefined()
    expect(parseBridgeFrame(frame({ seq: 0 }), 's-1')).toBeUndefined()
    expect(parseBridgeFrame(frame({ type: 'unknown' }), 's-1')).toBeUndefined()
    expect(parseBridgeFrame(frame({ type: 'ready', capabilities: { snapshot: 'yes' } }), 's-1')?.capabilities).toBeUndefined()
  })

  it('requires a bounded reply id and drops oversized or malformed frames', () => {
    expect(parseBridgeFrame(frame({ type: 'reply', requestId: 'nope' }), 's-1')).toBeUndefined()
    expect(parseBridgeFrame(frame({ type: 'reply', requestId: 'a'.repeat(16), ok: true }), 's-1')).toMatchObject({ type: 'reply', ok: true })
    expect(parseBridgeFrame(frame({ pad: 'x'.repeat(PI_BRIDGE_MAX_FRAME_BYTES) }), 's-1')).toBeUndefined()
    expect(parseBridgeFrame('{', 's-1')).toBeUndefined()
    expect(parseBridgeFrame({ v: 1 }, 's-1')).toBeUndefined()
  })
})
