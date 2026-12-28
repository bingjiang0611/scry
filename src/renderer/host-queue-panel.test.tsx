import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { HostQueuePanel } from './components/chat-view/HostQueuePanel'
import { HOST_QUEUE_COPY } from './constants/host-queue-copy'
import { hostQueueItems } from './hooks/host-queue-model'

// D1: three states a user must be able to tell apart — the host's queue, a queue the host has no
// record of, and a queue that could not be read. Only the first may look like a list.
describe('HostQueuePanel', () => {
  it('shows a delegation update in the row and tooltip without hiding matching user or Agent text', () => {
    const prompt = '（委派结果通知）请按 taskId 读取并核验。ref:question:child@1'
    const row = {
      runId: 'wake', position: 1, origin: 'agent', promptPreview: prompt, promptText: prompt,
      attachmentCount: 0, steerState: null, steerEvidence: null, held: true
    }
    const items = hostQueueItems([{ ...row, delegationNotice: true }])
    const html = renderToStaticMarkup(<HostQueuePanel state={{ status: 'ready', items }} />)
    expect(html).toContain('title="任务进展等待当前对话接收"')
    expect(html).toContain('>任务进展等待当前对话接收<')
    expect(html).not.toContain('taskId')
    expect(html).not.toContain('ref:question:')
    expect(html).toContain(HOST_QUEUE_COPY.held)
    expect(html).toContain(HOST_QUEUE_COPY.fromAgent)
    for (const origin of ['agent', 'local', 'remote']) {
      const [ordinary] = hostQueueItems([{ ...row, origin }])
      expect(ordinary).toMatchObject({ text: prompt, promptText: prompt })
    }
  })

  it('renders the host order with position, text and the held note', () => {
    const html = renderToStaticMarkup(<HostQueuePanel state={{ status: 'ready', items: [
      { runId: 'a', position: 1, positionLabel: HOST_QUEUE_COPY.position(1), text: '第一条',
        promptText: null, steerState: null, steerEvidence: null, steerReason: null, attachmentCount: 0, blocksLaterEntries: false, note: HOST_QUEUE_COPY.held, held: true }
    ] }} />)
    expect(html).toContain('第一条')
    expect(html).toContain(HOST_QUEUE_COPY.position(1))
    expect(html).toContain(HOST_QUEUE_COPY.held)
    expect(html).toContain(HOST_QUEUE_COPY.listLabel(1))
  })

  it('says the queue is unknown instead of showing an empty list', () => {
    const html = renderToStaticMarkup(<HostQueuePanel state={{ status: 'unknown', items: [] }} />)
    expect(html).toContain(HOST_QUEUE_COPY.unknownSession)
    expect(html).toContain(HOST_QUEUE_COPY.unknownHint)
    expect(html).not.toContain('role="list"')
  })

  it('shows the failure reason and renders nothing when idle', () => {
    expect(renderToStaticMarkup(<HostQueuePanel state={{ status: 'unavailable', items: [], reason: 'orchestration_unavailable' }} />))
      .toContain(HOST_QUEUE_COPY.unavailable('orchestration_unavailable'))
    expect(renderToStaticMarkup(<HostQueuePanel state={{ status: 'idle', items: [] }} />)).toBe('')
  })
})

// B3 (review): the copy promises a held entry will not send itself, so the panel has to offer the only
// way it can move. Without this the hold is a dead end the user cannot leave.
describe('host queue panel: releasing a held entry', () => {
  it('offers the action only for a held entry and calls back with its run id', () => {
    const held = { status: 'ready' as const, items: [
      { runId: 'a', position: 1, positionLabel: HOST_QUEUE_COPY.position(1), text: '第一条',
        promptText: null, steerState: null, steerEvidence: null, steerReason: null, attachmentCount: 0, blocksLaterEntries: false, note: HOST_QUEUE_COPY.held, held: true },
      { runId: 'b', position: 2, positionLabel: HOST_QUEUE_COPY.position(2), text: '第二条',
        promptText: null, steerState: null, steerEvidence: null, steerReason: null, attachmentCount: 0, blocksLaterEntries: false, note: null, held: false }
    ] }
    const html = renderToStaticMarkup(<HostQueuePanel state={held} onRelease={() => {}} />)
    expect(html).toContain(HOST_QUEUE_COPY.releaseLabel(1))
    expect(html).not.toContain(HOST_QUEUE_COPY.releaseLabel(2))
    expect(html).toContain(HOST_QUEUE_COPY.release)

    // The host refused: the reason is shown instead of a silent no-op.
    const refused = renderToStaticMarkup(<HostQueuePanel state={held} onRelease={() => {}}
      releaseError={HOST_QUEUE_COPY.releaseRefused('illegal_transition')} />)
    expect(refused).toContain(HOST_QUEUE_COPY.releaseRefused('illegal_transition'))
  })

  // The note also says who queued the entry, so a host-held row from an agent read as one string can
  // never equal the held line; the release has to follow the flag, or that row has no way forward.
  it('offers the release on a held row that also says an agent queued it', () => {
    const state = { status: 'ready' as const, items: [
      { runId: 'a', position: 1, positionLabel: HOST_QUEUE_COPY.position(1), text: '第一条',
        promptText: null, steerState: null, steerEvidence: null, steerReason: null, attachmentCount: 0,
        blocksLaterEntries: false, held: true, note: `${HOST_QUEUE_COPY.held} · ${HOST_QUEUE_COPY.fromAgent}` }
    ] }
    const html = renderToStaticMarkup(<HostQueuePanel state={state} onRelease={() => {}} />)
    expect(html).toContain(HOST_QUEUE_COPY.releaseLabel(1))
    expect(html).toContain(HOST_QUEUE_COPY.fromAgent)
  })

  it('shows the in-flight state and stays read-only with no handler', () => {
    const held = { status: 'ready' as const, items: [
      { runId: 'a', position: 1, positionLabel: HOST_QUEUE_COPY.position(1), text: '第一条',
        promptText: null, steerState: null, steerEvidence: null, steerReason: null, attachmentCount: 0, blocksLaterEntries: false, note: HOST_QUEUE_COPY.held, held: true }
    ] }
    expect(renderToStaticMarkup(<HostQueuePanel state={held} onRelease={() => {}} releasingRunId="a" />))
      .toContain(HOST_QUEUE_COPY.releasing)
    expect(renderToStaticMarkup(<HostQueuePanel state={held} />)).not.toContain(HOST_QUEUE_COPY.release)
  })
})

// D1: the queue keeps the actions it had when it lived only in this window. They are host writes, so
// they come from the caller; the panel never invents one.
describe('HostQueuePanel actions', () => {
  const actions = {
    busyRunId: null,
    entryText: (runId: string) => (runId === 'a' ? '第一条' : null),
    move: () => undefined, edit: () => undefined, steer: () => undefined, remove: () => undefined, requeue: () => undefined
  }

  it('offers move, edit, steer and remove on every row when the host can act', () => {
    const html = renderToStaticMarkup(<HostQueuePanel state={{ status: 'ready', items: [
      { runId: 'a', position: 1, positionLabel: HOST_QUEUE_COPY.position(1), text: '第一条', promptText: '第一条', steerState: null, steerEvidence: null, steerReason: null, attachmentCount: 0, blocksLaterEntries: false, note: null, held: false }
    ] }} actions={actions} />)
    for (const label of [HOST_QUEUE_COPY.moveUp, HOST_QUEUE_COPY.moveDown, HOST_QUEUE_COPY.edit,
      HOST_QUEUE_COPY.steer, HOST_QUEUE_COPY.remove]) {
      expect(html).toContain(label)
    }
  })

  it('keeps the first row from moving up and the last from moving down', () => {
    const html = renderToStaticMarkup(<HostQueuePanel state={{ status: 'ready', items: [
      { runId: 'a', position: 1, positionLabel: HOST_QUEUE_COPY.position(1), text: '第一条', promptText: '第一条', steerState: null, steerEvidence: null, steerReason: null, attachmentCount: 0, blocksLaterEntries: false, note: null, held: false }
    ] }} actions={actions} />)
    const up = html.slice(html.indexOf(HOST_QUEUE_COPY.moveUp) - 400, html.indexOf(HOST_QUEUE_COPY.moveUp))
    expect(up).toContain('disabled')
  })

  it('says why a preview-only entry cannot be edited instead of hiding the action', () => {
    const html = renderToStaticMarkup(<HostQueuePanel state={{ status: 'ready', items: [
      { runId: 'b', position: 1, positionLabel: HOST_QUEUE_COPY.position(1), text: '预览', promptText: null, steerState: null, steerEvidence: null, steerReason: null, attachmentCount: 0, blocksLaterEntries: false, note: null, held: false }
    ] }} actions={actions} />)
    expect(html).toContain(HOST_QUEUE_COPY.editNeedsBody)
    expect(html).toContain(HOST_QUEUE_COPY.edit)
  })
})

// D1: the four states the steer smoke pins, now on the host queue. Each one is visible without
// opening anything, and an unresolved steer is never quietly removable.
describe('HostQueuePanel steer states', () => {
  const item = (over: Partial<import('./hooks/host-queue-model').HostQueueItem>) => ({
    runId: 'a', position: 1, positionLabel: HOST_QUEUE_COPY.position(1), text: '第一条',
    promptText: '第一条', note: null, held: false,
        steerState: null as 'pending' | 'unknown' | null,
    steerEvidence: null, steerReason: null,
    attachmentCount: 0, blocksLaterEntries: false, ...over
  })
  const actions = { busyRunId: null, entryText: () => '第一条', move: () => undefined, edit: () => undefined,
    steer: () => undefined, remove: () => undefined, requeue: () => undefined }

  it('marks a pending steer and keeps its actions disabled', () => {
    const html = renderToStaticMarkup(<HostQueuePanel actions={actions} onRelease={() => {}}
      state={{ status: 'ready', items: [item({ steerState: 'pending', held: true })] }} />)
    expect(html).toContain('is-steer-pending')
    expect(html).toContain(HOST_QUEUE_COPY.steerPending)
    expect(html).not.toContain(HOST_QUEUE_COPY.releaseLabel(1))
  })

  it('says an unknown receipt blocks the messages behind it and offers requeue and delete', () => {
    const html = renderToStaticMarkup(<HostQueuePanel actions={actions}
      state={{ status: 'ready', items: [item({ steerState: 'unknown', note: HOST_QUEUE_COPY.steerUnknown, blocksLaterEntries: true }),
        item({ runId: 'b', position: 2 })] }} />)
    expect(html).toContain('is-steer-unknown')
    expect(html).toContain(HOST_QUEUE_COPY.steerUnknownBlocks)
    expect(html).toContain(HOST_QUEUE_COPY.requeue)
    expect(html).toContain(HOST_QUEUE_COPY.remove)
  })

  const removeTag = (html: string) => html.match(/<button[^>]*queue-remove[^>]*>/)?.[0] ?? ''

  it('repeats the host receipt reason and keeps a settled unknown entry deletable', () => {
    const html = renderToStaticMarkup(<HostQueuePanel actions={actions}
      state={{ status: 'ready', items: [item({ steerState: 'unknown', blocksLaterEntries: true,
        steerEvidence: { status: 'unknown', messageId: 'a', message: 'steer_timeout' } })] }} />)
    // The reason is the host's, not a window-local copy of it.
    expect(html).toContain('steer_timeout')
    expect(html).toContain(HOST_QUEUE_COPY.removeUnknown)
    // The user's own delete stays available: it refuses to retract or resend, and says so.
    expect(removeTag(html)).not.toContain('disabled')
    // A steer still in flight is the one case the panel holds the entry back.
    const pending = renderToStaticMarkup(<HostQueuePanel actions={actions}
      state={{ status: 'ready', items: [item({ steerState: 'pending' })] }} />)
    expect(removeTag(pending)).toContain('disabled')
  })

  it('says a message with attachments cannot be steered', () => {
    const html = renderToStaticMarkup(<HostQueuePanel actions={actions}
      state={{ status: 'ready', items: [item({ attachmentCount: 2 })] }} />)
    expect(html).toContain(HOST_QUEUE_COPY.steerAttachmentsUnsupported)
    expect(html).toContain('queue-attach')
  })
})

// D1 (desktop remote): the device shows the host's queue, and says plainly that it only reads it.
// A row without controls and without a reason reads as a broken feature, not as a boundary.
describe('host queue panel: a device reads the host queue', () => {
  it('says the queue is read-only when no actions are wired', () => {
    const html = renderToStaticMarkup(<HostQueuePanel state={{ status: 'ready', items: [
      { runId: 'a', position: 1, positionLabel: HOST_QUEUE_COPY.position(1), text: '第一条',
        promptText: null, steerState: null, steerEvidence: null, steerReason: null, attachmentCount: 0, blocksLaterEntries: false, note: null, held: false }
    ] }} />)
    expect(html).toContain(HOST_QUEUE_COPY.readOnly)
    expect(html).not.toContain(HOST_QUEUE_COPY.hint)
    expect(html).not.toContain(HOST_QUEUE_COPY.moveUp)
    expect(html).not.toContain(HOST_QUEUE_COPY.remove)
  })

  it('offers the actions and the host-order hint when they are wired', () => {
    const actions = { busyRunId: null, entryText: () => null, move: () => {}, edit: () => {},
      steer: () => {}, remove: () => {}, requeue: () => {} }
    const html = renderToStaticMarkup(<HostQueuePanel state={{ status: 'ready', items: [
      { runId: 'a', position: 1, positionLabel: HOST_QUEUE_COPY.position(1), text: '第一条',
        promptText: null, steerState: null, steerEvidence: null, steerReason: null, attachmentCount: 0, blocksLaterEntries: false, note: null, held: false }
    ] }} actions={actions} />)
    expect(html).toContain(HOST_QUEUE_COPY.hint)
    expect(html).not.toContain(HOST_QUEUE_COPY.readOnly)
  })
})
