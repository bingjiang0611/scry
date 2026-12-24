import { describe, expect, it, vi } from 'vitest'
import type { FleetNotification } from '../shared/fleet'
import { DaemonEventPump } from './daemon-event-pump'
import { parseSubscribeReply } from './daemon-subscribe-parse'
import { createFleetDesktopNotifier } from './bootstrap/app-daemon-mode-deps'

const notification: FleetNotification = {
  id: 'fleet-n1',
  kind: 'schedule_run',
  severity: 'failure',
  title: 'Scry · 计划失败',
  body: '夜间巡检没有完成',
  scheduleId: 'sched-1',
  runId: 'run-1',
  sessionKey: null,
  channels: ['desktop'],
  createdAt: 1_700_000_000_000,
  readAt: null
}

function fakeNotifications(supported = true) {
  const shown: Array<{ title: string; body: string }> = []
  const clicks: Array<() => void> = []
  class FakeNotification {
    static isSupported = () => supported
    constructor(public opts: { title: string; body: string }) {}
    on(event: string, cb: () => void) { if (event === 'click') clicks.push(cb) }
    show() { shown.push(this.opts) }
  }
  return { Ctor: FakeNotification as never, shown, clicks }
}

describe('fleet desktop notifications', () => {
  it('shows an unread desktop notification once and focuses the window on click', () => {
    const { Ctor, shown, clicks } = fakeNotifications()
    const focus = vi.fn()
    const winShow = vi.fn()
    const notifier = createFleetDesktopNotifier({
      getWindow: () => ({ isDestroyed: () => false, show: winShow, focus }) as never,
      NotificationCtor: Ctor
    })
    expect(notifier.notify(notification)).toBe(true)
    expect(notifier.notify(notification)).toBe(false)
    expect(shown).toEqual([{ title: notification.title, body: notification.body }])
    clicks[0]!()
    expect(winShow).toHaveBeenCalledTimes(1)
    expect(focus).toHaveBeenCalledTimes(1)
  })

  it('honors channels/read state and forgets old ids after the bound', () => {
    const { Ctor, shown } = fakeNotifications()
    const notifier = createFleetDesktopNotifier({ getWindow: () => null, NotificationCtor: Ctor, maxRemembered: 2 })
    expect(notifier.notify({ ...notification, id: 'iphone-only', channels: ['iphone'] })).toBe(false)
    expect(notifier.notify({ ...notification, id: 'read', readAt: 1 })).toBe(false)
    expect(notifier.notify({ ...notification, id: 'n1' })).toBe(true)
    expect(notifier.notify({ ...notification, id: 'n2' })).toBe(true)
    expect(notifier.notify({ ...notification, id: 'n3' })).toBe(true)
    expect(notifier.notify({ ...notification, id: 'n1' })).toBe(true)
    expect(shown).toHaveLength(4)
  })

  it('does not retry when the platform cannot show notifications', () => {
    const { Ctor, shown } = fakeNotifications(false)
    const notifier = createFleetDesktopNotifier({ getWindow: () => null, NotificationCtor: Ctor })
    expect(notifier.notify(notification)).toBe(false)
    expect(notifier.notify(notification)).toBe(false)
    expect(shown).toHaveLength(0)
  })

  it('parses the hint only for the local daemon reply and forwards it through DaemonEventPump', async () => {
    const reply = parseSubscribeReply({
      subscribe: { hostId: 'h', logId: 'l', seq: 1, mode: 'idle', hints: [{ kind: 'fleetNotification', notification }] }
    })
    expect(reply.hints).toEqual([{ kind: 'fleetNotification', notification }])
    const remoteReply = parseSubscribeReply({
      subscribe: { hostId: 'h', logId: 'l', seq: 1, mode: 'idle', hints: [{ kind: 'fleetNotification', notification }] }
    }, true)
    expect(remoteReply.hints).toBeUndefined()
    const invalid = parseSubscribeReply({
      subscribe: { hostId: 'h', logId: 'l', seq: 1, mode: 'idle', hints: [{ kind: 'fleetNotification', notification: { id: 'x' } }] }
    })
    expect(invalid.hints).toBeUndefined()

    const received: FleetNotification[] = []
    const pump = new DaemonEventPump({
      source: {
        subscribe: async () => ({
          hostId: 'h', logId: 'l', seq: 1, mode: 'snapshot', snapshot: {},
          hints: [{ kind: 'fleetNotification', notification }]
        })
      },
      send: () => undefined,
      onFleetNotification: (item) => { received.push(item); pump.dispose() }
    })
    pump.start()
    await vi.waitFor(() => expect(received).toEqual([notification]))
    pump.dispose()
  })
})
