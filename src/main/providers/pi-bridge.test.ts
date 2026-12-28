import { describe, expect, it } from 'vitest'
import { PI_BRIDGE_MAX_FRAME_BYTES, PI_BRIDGE_STATUS_KEY, PiBridgeChannel, parseBridgeFrame, type PiBridgeCapabilities } from './pi-bridge'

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

  it('learns capabilities from a ping reply when the ready frame was dropped', async () => {
    const channel = await PiBridgeChannel.create(undefined)
    channel.bindSession('s-1')
    let seen: PiBridgeCapabilities | undefined
    channel.handoff({ onInstance: (_id, capabilities) => { seen = capabilities } })
    const capabilities: PiBridgeCapabilities = {
      snapshot: true, inspect: true, resultDelivery: true, stop: true, status: true, liveness: true
    }
    const statusText = frame({ type: 'reply', requestId: 'a'.repeat(16), ok: true,
      data: { instanceId: 'instance-1', capabilities } })
    expect(channel.accept({ type: 'extension_ui_request', method: 'setStatus',
      statusKey: PI_BRIDGE_STATUS_KEY, statusText })).toBe(true)
    expect(channel.capabilities).toEqual(capabilities)
    expect(seen).toEqual(capabilities)
    await channel.dispose()
  })

  it('notifies the observer when ping changes only the negotiated stop selector', async () => {
    const channel = await PiBridgeChannel.create('s-1')
    const modes: boolean[] = []
    channel.handoff({ onInstance: (_, caps) => modes.push(caps.stopAttempt === true) })
    try {
      for (const [index, stopAttempt] of [undefined, true, 'true', true].entries()) {
        const capabilities = { liveness: true, stop: true, stopAttempt }
        const statusText = frame({ type: 'reply', requestId: 'a'.repeat(16), seq: index + 1, ok: true,
          data: { instanceId: 'instance-1', sessionId: 's-1', capabilities } })
        channel.accept({ type: 'extension_ui_request', method: 'setStatus', statusKey: PI_BRIDGE_STATUS_KEY, statusText })
      }
      expect(modes).toEqual([false, true, false, true])
    } finally { await channel.dispose() }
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

  it('keeps an explicit hostDelivery refusal distinct from an unreported capability', () => {
    const refused = parseBridgeFrame(frame({ type: 'ready', capabilities: { liveness: true, hostDelivery: false } }), 's-1')
    expect(refused?.capabilities?.hostDelivery).toBe(false)
    const unreported = parseBridgeFrame(frame({ type: 'ready', capabilities: { liveness: true } }), 's-1')
    expect(unreported?.capabilities && 'hostDelivery' in unreported.capabilities).toBe(false)
  })
})
