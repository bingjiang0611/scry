import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const hooks = vi.hoisted(() => ({
  states: [] as unknown[],
  refs: [] as unknown[],
  index: 0,
  effects: [] as (() => void | (() => void))[]
}))

vi.mock('react', () => ({
  useState: (initial: unknown) => {
    const slot = hooks.index++
    if (!(slot in hooks.states)) hooks.states[slot] = typeof initial === 'function' ? (initial as () => unknown)() : initial
    return [hooks.states[slot], (value: unknown) => {
      hooks.states[slot] = typeof value === 'function' ? (value as (previous: unknown) => unknown)(hooks.states[slot]) : value
    }]
  },
  useRef: (initial: unknown) => {
    const slot = hooks.index++
    if (!(slot in hooks.refs)) hooks.refs[slot] = { current: initial }
    return hooks.refs[slot]
  },
  useEffect: (effect: () => void | (() => void)) => { hooks.effects.push(effect) }
}))

const { useSessionHostQueueWithRelease } = await import('./useHostQueue')

const hostQueue = vi.fn(async () => ({ resolved: true, entries: [] }))
const restartNote = vi.fn(async () => ({ resolved: true, pending: false }))

function render(entry: { sessionId: string; providerId?: string; cwd?: string; agentProfileId?: string }): void {
  hooks.index = 0
  hooks.effects = []
  useSessionHostQueueWithRelease(entry as never, 0)
  for (const effect of hooks.effects) effect()
}

describe('useSessionHostQueueWithRelease', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { scry: { hostQueue, restartNote, releaseQueuedRun: vi.fn(), continueAfterRestart: vi.fn() } })
    hostQueue.mockClear()
    restartNote.mockClear()
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('asks the host with the profile the session ran with', async () => {
    render({ sessionId: 'thread-1', providerId: 'pi', cwd: '/work', agentProfileId: 'pi:alpha' })
    await Promise.resolve()
    expect(hostQueue).toHaveBeenCalledWith({ sessionId: 'thread-1', providerId: 'pi', cwd: '/work', agentProfileId: 'pi:alpha' })
    expect(restartNote).toHaveBeenCalledWith({ sessionId: 'thread-1', providerId: 'pi', cwd: '/work', agentProfileId: 'pi:alpha' })
  })
})
