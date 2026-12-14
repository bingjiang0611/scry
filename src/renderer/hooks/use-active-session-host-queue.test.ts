import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectMeta } from '../../preload'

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

const { useActiveSessionHostQueue } = await import('./useActiveSessionHostQueue')

const session = (over: Record<string, unknown>): never => over as never

function project(cwd: string, sessions: unknown[]): ProjectMeta {
  return { cwd, name: cwd.split('/').pop() ?? cwd, mtime: 1, sessions: sessions as never }
}

const hostQueue = vi.fn(async (_request: Record<string, unknown>) => ({ resolved: true, entries: [] }))
const restartNote = vi.fn(async (_request: Record<string, unknown>) => ({ resolved: true, pending: false }))

function render(input: {
  activeSessionId: string | null
  providerContext: { providerId: string; agentProfileId?: string }
  cwd: string | null
  projects: ProjectMeta[]
  refreshKey: string | number
}): void {
  hooks.index = 0
  hooks.effects = []
  useActiveSessionHostQueue(input as never)
  for (const effect of hooks.effects) effect()
}

describe('useActiveSessionHostQueue', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { scry: { hostQueue, restartNote, releaseQueuedRun: vi.fn(), continueAfterRestart: vi.fn() } })
    hostQueue.mockClear()
    restartNote.mockClear()
  })
  afterEach(() => { vi.unstubAllGlobals() })

  // The defect this pin catches: the identity used to come from the composer's selection, so a user
  // who selected pi while a codex session stayed on screen asked the host for the wrong session.
  it('asks both host operations with the session Provider, not the one selected in the composer', async () => {
    const projects = [project('/work', [session({
      sessionId: 'thread-1', externalSessionId: 'thread-1', providerId: 'codex', cwd: '/work', mtime: 2, preview: 'hi', count: 1
    })])]
    render({
      activeSessionId: 'thread-1',
      providerContext: { providerId: 'pi', agentProfileId: 'pi:rotom' },
      cwd: '/work',
      projects,
      refreshKey: 'projection-1'
    })
    await Promise.resolve()
    expect(hostQueue).toHaveBeenCalledTimes(1)
    expect(restartNote).toHaveBeenCalledTimes(1)
    expect(hostQueue.mock.calls[0]![0]).toMatchObject({ sessionId: 'thread-1', providerId: 'codex' })
    expect(restartNote.mock.calls[0]![0]).toMatchObject({ sessionId: 'thread-1', providerId: 'codex' })
    expect(hostQueue.mock.calls[0]![0]).not.toMatchObject({ agentProfileId: 'pi:rotom' })
  })

  it('carries the profile the session was recorded with into both requests', async () => {
    const projects = [project('/work', [session({
      sessionId: 'thread-2', externalSessionId: 'thread-2', providerId: 'pi', agentProfileId: 'pi:alpha',
      cwd: '/work', mtime: 2, preview: 'hi', count: 1
    })])]
    render({
      activeSessionId: 'thread-2',
      providerContext: { providerId: 'pi', agentProfileId: 'pi:beta' },
      cwd: '/work',
      projects,
      refreshKey: 'projection-2'
    })
    await Promise.resolve()
    expect(hostQueue.mock.calls[0]![0]).toMatchObject({ providerId: 'pi', agentProfileId: 'pi:alpha' })
    expect(restartNote.mock.calls[0]![0]).toMatchObject({ providerId: 'pi', agentProfileId: 'pi:alpha' })
  })

  it('uses the cwd the session was recorded with when the workspace moved since', async () => {
    const projects = [project('/work/wt', [session({
      sessionId: 'thread-3', externalSessionId: 'thread-3', providerId: 'codex', cwd: '/work/wt', mtime: 2, preview: 'hi', count: 1
    })])]
    render({
      activeSessionId: 'thread-3',
      providerContext: { providerId: 'codex' },
      cwd: '/work',
      projects,
      refreshKey: 'projection-3'
    })
    await Promise.resolve()
    expect(hostQueue.mock.calls[0]![0]).toMatchObject({ cwd: '/work/wt' })
    expect(restartNote.mock.calls[0]![0]).toMatchObject({ cwd: '/work/wt' })
  })
})
