import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useRollbackRun } from './useRollbackRun'

// A renderer without a preload (a test window, the packaged background-work fixture) has no
// `window.scry` at all. Reading a member of it during render used to throw, so the surface that
// hosts this hook could not paint.
const hooks = vi.hoisted(() => ({
  states: [] as unknown[],
  effects: [] as Array<() => void | (() => void)>,
  cleanups: [] as Array<() => void>
}))
vi.mock('react', () => ({
  useState: (initial: unknown) => {
    const index = hooks.states.length
    if (hooks.states[index] === undefined) hooks.states[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial
    return [hooks.states[index], (value: unknown) => {
      hooks.states[index] = typeof value === 'function' ? (value as (current: unknown) => unknown)(hooks.states[index]) : value
    }]
  },
  useEffect: (effect: () => void | (() => void)) => { hooks.effects.push(effect) },
  useCallback: <T,>(fn: T) => fn
}))

function render(runId: string | null) {
  hooks.states = []
  hooks.effects = []
  const actions = useRollbackRun({ runId, available: true, busy: false })
  for (const effect of hooks.effects) {
    const cleanup = effect()
    if (typeof cleanup === 'function') hooks.cleanups.push(cleanup)
  }
  return actions
}

beforeEach(() => {
  hooks.states = []; hooks.effects = []; hooks.cleanups = []
})

afterEach(() => {
  for (const cleanup of hooks.cleanups) cleanup()
  vi.unstubAllGlobals()
})

describe('useRollbackRun without a preload', () => {
  it('renders without throwing when window has no scry bridge', () => {
    vi.stubGlobal('window', {})
    expect(() => render('run-1')).not.toThrow()
    expect(render('run-1').decision).toEqual({ allowed: true })
  })

  it('keeps the unknown-checkpoint path when the bridge exists but the method does not', () => {
    vi.stubGlobal('window', { scry: {} })
    expect(() => render('run-2')).not.toThrow()
    expect(render('run-2').decision).toEqual({ allowed: true })
  })
})