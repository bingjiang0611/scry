import { expect, it, vi } from 'vitest'
import type { ConversationSummary } from '@shared/conversation-api'
import { useConversationHostQueue } from './useConversationHostQueue'

const hooks = vi.hoisted(() => ({ index: 0, state: [] as unknown[] }))
vi.mock('react', () => ({
  useCallback: (fn: unknown) => fn,
  useState: (initial: unknown) => {
    const slot = hooks.index++
    if (!(slot in hooks.state)) hooks.state[slot] = initial
    return [hooks.state[slot], (next: unknown) => { hooks.state[slot] = next }]
  }
}))
vi.mock('./useHostQueue', () => ({ useSessionHostQueueWithRelease: () => ({ state: { status: 'ready', items: [] } }) }))
vi.mock('./useHostQueueWrites', () => ({ useHostQueueWrites: () => ({}) }))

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
