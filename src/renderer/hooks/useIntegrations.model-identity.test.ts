import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { conversationModelKey } from '../managed-first-send'
import { useIntegrations } from './useIntegrations'

const hooks = vi.hoisted(() => ({ states: [] as unknown[], index: 0 }))
const profile = 'pi:aaaaaaaaaaaaaaaa'
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useEffect: () => {},
  useMemo: (factory: () => unknown) => factory(),
  useCallback: (callback: unknown) => callback,
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => {
    const slot = hooks.index++
    if (!(slot in hooks.states)) hooks.states[slot] = Array.isArray(initial) && initial.length === 0
      ? [{ id: 'pi:rotom', agentProfileId: 'pi:aaaaaaaaaaaaaaaa', name: 'Rotom', path: '/fixture/rotom', bin: 'rotom' }]
      : typeof initial === 'function' ? initial() : initial
    return [hooks.states[slot], (update: unknown) => {
      hooks.states[slot] = typeof update === 'function' ? update(hooks.states[slot]) : update
    }]
  }
}))
vi.mock('./useUsageInsights', () => ({ useUsageInsights: () => ({}) }))
vi.mock('./useProviderCapabilities', () => ({ useProviderCapabilities: () => ({}) }))
vi.mock('./useWorkspaceDiff', () => ({ useWorkspaceDiff: () => ({}) }))

beforeEach(() => {
  hooks.states = []
  vi.stubGlobal('window', { localStorage: { getItem: (key: string) => key === 'scry:run-control-preferences:v1'
    ? JSON.stringify({ selectedAgentId: 'pi:rotom', controlsByProvider: { pi: { permissionMode: 'full_access' } } }) : null } })
})
afterEach(() => vi.unstubAllGlobals())

function render(sessionId: string | null, kind: 'native' | 'conversation') {
  hooks.index = 0
  return useIntegrations('/fixture', sessionId, [], null, kind)
}

describe('managed conversation model identity', () => {
  it('keeps the qualified model and effort after first send and on the next send', () => {
    const before = render(null, 'native')
    const selection = { model: { id: 'chosen', providerId: 'fixture-provider' }, effort: 'high' }
    before.setRunModel(selection.model)
    before.rememberSessionModel(conversationModelKey({ id: 'conversation', cwd: '/fixture' },
      { providerId: 'pi', agentProfileId: profile }), selection)
    const after = render('conversation', 'conversation')
    expect(after.providerContext.agentProfileId).toBe(profile)
    expect(after.hasSessionModel).toBe(true)
    expect(after.runControls).toMatchObject(selection)
    after.setRunEffort('medium')
    expect(render('conversation', 'conversation').runControls).toMatchObject({ ...selection, effort: 'medium' })
  })

  it('preserves the historical launcher identity for native sessions', () => {
    expect(render('native-session', 'native').providerContext.agentProfileId).toBe('pi:rotom')
  })
})
