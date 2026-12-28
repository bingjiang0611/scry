import { beforeEach, expect, it, vi } from 'vitest'
import type { ConversationSummary } from '@shared/conversation-api'
import { useConversationHostQueue } from './useConversationHostQueue'

const hooks = vi.hoisted(() => ({ index: 0, state: [] as unknown[] }))
vi.mock('react', () => ({
  useCallback: (fn: unknown) => fn,
  useMemo: (build: () => unknown) => build(),
  useState: (initial: unknown) => {
    const slot = hooks.index++
    if (!(slot in hooks.state)) hooks.state[slot] = initial
    return [hooks.state[slot], (next: unknown) => { hooks.state[slot] = next }]
  }
}))
vi.mock('./useHostQueue', () => ({ useSessionHostQueueWithRelease: () => ({ state: { status: 'ready', items: [] } }) }))

beforeEach(() => {
  hooks.index = 0
  hooks.state = []
})

it('keeps the queued run identity and assigns each user-initiated steer its own attempt id', async () => {
  const calls: Array<{ runId: string; liveRunId: string; messageId: string }> = []
  vi.stubGlobal('window', { scry: { steerQueuedRun: async (request: (typeof calls)[number]) => {
    calls.push(request)
    return { ok: false, outcome: 'rejected' }
  } } })
  try {
    const { hostQueueActions } = useConversationHostQueue({
      conversation: { id: 'session', cwd: '/project', title: 'session', revision: 0, turnCount: 0 },
      activeRunId: 'live', refreshKey: 0, refresh: vi.fn(), setInput: vi.fn(), setError: vi.fn()
    })
    hostQueueActions.steer('queued')
    await Promise.resolve()
    hostQueueActions.steer('queued')
    expect(calls).toHaveLength(2)
    for (const call of calls) {
      expect(call).toMatchObject({ runId: 'queued', liveRunId: 'live', messageId: expect.any(String) })
    }
    expect(calls[0]!.messageId).not.toBe(calls[1]!.messageId)
  } finally {
    vi.unstubAllGlobals()
  }
})

it('forgets the queued edit on conversation change without overwriting the new draft', () => {
  const setInput = vi.fn()
  const setError = vi.fn()
  const refresh = vi.fn()
  function render(id: string) {
    hooks.index = 0
    const conversation: ConversationSummary = { id, cwd: '/project', title: id, revision: 0, turnCount: 0 }
    return useConversationHostQueue({ conversation, refreshKey: 0, refresh, setInput, setError })
  }
  render('first').beginEdit('queued-1', 'Queued prompt')
  expect(render('first').editingQueuedRunId).toBe('queued-1')
  setInput.mockClear()
  expect(render('next').editingQueuedRunId).toBeNull()
  expect(render('first').editingQueuedRunId).toBeNull()
  expect(setInput).not.toHaveBeenCalled()
})
