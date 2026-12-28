import { describe, expect, it } from 'vitest'
import { hostQueueEntries } from '../../shared/host-queue'
import { hostQueueItems } from './host-queue-model'
import { HOST_QUEUE_COPY } from '../constants/host-queue-copy'

// D1: the renderer shows the host's queue, so it must not renumber or re-sort it. What it adds is
// only what the host cannot say for itself: which entries are held open and which came from an agent.
describe('hostQueueItems', () => {
  it('renders a remote delegation notice with no prompt, preserving its order and hold', () => {
    const items = hostQueueItems(hostQueueEntries([
      { runId: 'notice', lifecycle: 'queued', origin: 'agent', queuePosition: 2, queueHeld: true,
        promptPreview: null, delegationNotice: true },
      { runId: 'agent', lifecycle: 'queued', origin: 'agent', queuePosition: 1, promptPreview: 'ordinary' }
    ]))
    expect(items[0]).toMatchObject({ runId: 'agent', position: 1, text: 'ordinary' })
    expect(items[1]).toMatchObject({ runId: 'notice', position: 2, held: true,
      text: HOST_QUEUE_COPY.delegationNotice, promptText: null })
  })

  it('keeps the host order and position and shows the prompt preview', () => {
    const items = hostQueueItems([
      { runId: 'b', position: 2, held: false, promptPreview: '第二条', promptText: null, attachmentCount: 0, steerState: null, steerEvidence: null, origin: 'user' },
      { runId: 'a', position: 1, held: false, promptPreview: '第一条', promptText: null, attachmentCount: 0, steerState: null, steerEvidence: null, origin: 'user' }
    ])
    expect(items.map((item) => item.runId)).toEqual(['b', 'a'])
    expect(items[0].positionLabel).toBe(HOST_QUEUE_COPY.position(2))
  })

  it('says a held entry will not send itself and marks an agent origin', () => {
    const [held] = hostQueueItems([{ runId: 'a', position: 1, held: true, promptPreview: null, promptText: null, attachmentCount: 0, steerState: null, steerEvidence: null, origin: 'agent' }])
    expect(held.note).toBe(`${HOST_QUEUE_COPY.held} · ${HOST_QUEUE_COPY.fromAgent}`)
    expect(held.text).toBe(HOST_QUEUE_COPY.noPrompt)
  })

  it('leaves the note empty when the entry is neither held nor from an agent', () => {
    const [plain] = hostQueueItems([{ runId: 'a', position: 3, held: false, promptPreview: 'go', promptText: null, attachmentCount: 0, steerState: null, steerEvidence: null, origin: 'user' }])
    expect(plain.note).toBeNull()
  })
})
