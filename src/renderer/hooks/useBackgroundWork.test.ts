import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BackgroundWork } from '@shared/background-work'
import { useBackgroundWork } from './useBackgroundWork'

const hooks = vi.hoisted(() => ({
  states: [] as unknown[],
  index: 0,
  effectRan: false,
  pending: undefined as (() => void | (() => void)) | undefined,
  cleanup: undefined as (() => void) | undefined
}))

vi.mock('react', () => ({
  useState: (initial: unknown) => {
    const slot = hooks.index++
    if (!(slot in hooks.states)) {
      hooks.states[slot] = typeof initial === 'function' ? initial() : initial
    }
    return [hooks.states[slot], (value: unknown) => {
      hooks.states[slot] = typeof value === 'function' ? value(hooks.states[slot]) : value
    }]
  },
  useEffect: (effect: () => void | (() => void)) => {
    if (!hooks.effectRan) {
      hooks.effectRan = true
      hooks.pending = effect
    }
  }
}))

function renderHook() {
  hooks.index = 0
  const result = useBackgroundWork()
  if (hooks.pending) {
    hooks.cleanup = hooks.pending() || undefined
    hooks.pending = undefined
  }
  return result
}

const originalWindow = (globalThis as { window?: unknown }).window

const backgroundWork = (overrides: Partial<BackgroundWork> = {}): BackgroundWork => ({
  providerId: 'pi', phase: 'waiting', quiet: false, lastEventAt: 1, conversationId: 'conv-1',
  tasks: [{ taskId: 'job', toolUseId: 'call', tool: 'Bash', description: 'job', observedAt: 1,
    kind: 'command', state: 'running' }],
  coverage: 'partial', taskStop: 'unavailable', ...overrides
})

beforeEach(() => {
  hooks.states = []
  hooks.index = 0
  hooks.effectRan = false
  hooks.pending = undefined
  hooks.cleanup = undefined
})

afterEach(() => {
  hooks.cleanup?.()
  if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window
  else (globalThis as { window?: unknown }).window = originalWindow
})

describe('useBackgroundWork', () => {
  it('hydrates live kept-session work when the renderer reloads after the foreground run ended', async () => {
    const work = backgroundWork()
    const activeBackgroundWork = vi.fn().mockResolvedValue([{ runId: 'run-1', work }])
    ;(globalThis as { window?: unknown }).window = {
      scry: {
        activeRuns: vi.fn().mockResolvedValue([]),
        activeBackgroundWork,
        onBackgroundWork: vi.fn(() => () => undefined),
        onTurnDone: vi.fn(() => () => undefined),
        onError: vi.fn(() => () => undefined)
      }
    }
    expect(renderHook()).toEqual({})
    await Promise.resolve()
    await Promise.resolve()
    expect(activeBackgroundWork).toHaveBeenCalledTimes(1)
    expect(renderHook()).toEqual({ 'run-1': work })
  })

  it('keeps Rotom kept-session work after its foreground run ends', async () => {
    const work = backgroundWork({ providerId: 'rotom' as never })
    const activeBackgroundWork = vi.fn().mockResolvedValue([{ runId: 'run-rotom', work }])
    ;(globalThis as { window?: unknown }).window = {
      scry: {
        activeRuns: vi.fn().mockResolvedValue([]),
        activeBackgroundWork,
        onBackgroundWork: vi.fn(() => () => undefined),
        onTurnDone: vi.fn(() => () => undefined),
        onError: vi.fn(() => () => undefined)
      }
    }
    expect(renderHook()).toEqual({})
    await Promise.resolve()
    await Promise.resolve()
    expect(activeBackgroundWork).toHaveBeenCalledTimes(1)
    expect(renderHook()).toEqual({ 'run-rotom': work })
  })
})
