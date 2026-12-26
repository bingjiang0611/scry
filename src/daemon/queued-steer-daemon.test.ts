import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { recoverOrchestrationOnStartup } from '../host-runtime/orchestration/recovery'
import { createQueuedSteer } from './queued-steer'
import { markProviderSteerConsumption } from '../shared/steer-consumption'

const PEER = `peer:${'a'.repeat(64)}`

function open() {
  const userData = mkdtempSync(join(tmpdir(), 'scry-steer-daemon-'))
  return { sink: EventSink.open({ userDataDir: userData, authorizedActors: [PEER] }), userData }
}

const cmd = (sink: EventSink, input: { type: string; commandId: string; payload: Record<string, unknown>; at: number }) =>
  sink.execute({
    type: input.type, commandId: input.commandId, actor: PEER, scope: 'local', at: input.at,
    payload: input.payload, payloadSha256: sha256Hex(canonicalJson(input.payload))
  } as never)

function queuedRun(sink: EventSink, runId: string, body: string): void {
  const payload = {
    runId, sessionKey: 'sess-steer', provider: 'claude' as const, profile: 'default', cwd: '/tmp/ws',
    claimMode: 'queued' as const, leaseOwner: 'daemon-1', promptPreview: body,
    body: { storage: 'inline' as const, sha256: sha256Hex(Buffer.from(body, 'utf8')), bytes: Buffer.byteLength(body), inline: body }
  }
  expect(cmd(sink, { type: 'run.submit', commandId: `submit-${runId}`, payload, at: 1_700_000_000_000 }).kind).toBe('accepted')
}

function liveRun(sink: EventSink, runId: string): void {
  const payload = {
    runId, sessionKey: 'sess-steer', provider: 'claude' as const, profile: 'default', cwd: '/tmp/ws',
    claimMode: 'immediate' as const, dispatchImmediately: true, leaseOwner: 'daemon-1'
  }
  expect(cmd(sink, { type: 'run.submit', commandId: `submit-${runId}`, payload, at: 1_700_000_000_000 }).kind).toBe('accepted')
}

const steer = (deps: Parameters<typeof createQueuedSteer>[0], input: { runId: string; liveRunId: string; messageId: string }) =>
  createQueuedSteer(deps)(input)

/**
 * A hold is a promise to the user that the message is not lost. These cases pin the three ways it can
 * stop being a promise: a daemon crash, a steer that never answers, and a live run that ends first.
 */
describe('D1: a pending steer always has an exit', () => {
  it('delivers the same simultaneous steer request only once and does not repeat a refused attempt', async () => {
    const { sink, userData } = open()
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_100)
    try {
      liveRun(sink, 'run-live')
      queuedRun(sink, 'run-queued', '原文')
      const send = vi.fn(async () => ({ status: 'rejected' as const, message: 'provider_refused' }))
      const submit = createQueuedSteer({
        sink: () => sink,
        run: () => ({ state: { items: [] } as never, control: { steer: send } })
      })
      const request = { runId: 'run-queued', liveRunId: 'run-live', messageId: 'm1' }
      const [first, repeated] = await Promise.all([submit(request), submit(request)])
      expect(send).toHaveBeenCalledTimes(1)
      expect(first).toMatchObject({ ok: false, outcome: 'rejected' })
      expect(repeated).toMatchObject({ ok: false, outcome: 'unknown' })
      now.mockReturnValue(1_700_000_000_101)
      expect(await submit(request)).toMatchObject({ ok: false, outcome: 'rejected' })
      expect(send).toHaveBeenCalledTimes(1)
      await submit({ ...request, messageId: 'm2' })
      expect(send).toHaveBeenCalledTimes(2)
      expect(sink.getRun('run-queued')?.queueSteerEvidence).toMatchObject({ status: 'rejected', messageId: 'm2' })
    } finally {
      now.mockRestore()
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('restores the same queue slot again after a second steer is interrupted by a restart', () => {
    const { sink, userData } = open()
    let host = sink
    try {
      liveRun(host, 'live-1')
      queuedRun(host, 'live-2', '下一轮')
      queuedRun(host, 'run-queued', '原文')
      for (const attempt of [1, 2]) {
        const liveRunId = `live-${attempt}`
        const at = 1_700_000_000_100 + (attempt - 1) * 1000
        if (attempt === 2) {
          const payload = { runId: liveRunId, step: 'dispatched' as const }
          expect(host.execute({
            type: 'run.effect_result', actor: 'effect:provider.run.start', commandId: 'dispatch-next', scope: 'system',
            payload, payloadSha256: sha256Hex(canonicalJson(payload)), at: at - 1
          }).kind).toBe('accepted')
        }
        const queuePosition = host.getRun('run-queued')?.queuePosition
        const messageId = `msg-${attempt}`
        expect(cmd(host, {
          type: 'run.queue_steer', commandId: `hold-${attempt}`, at,
          payload: { runId: 'run-queued', liveRunId, messageId, promptDigest: 'a'.repeat(64) }
        }).kind).toBe('accepted')
        host.close()
        host = EventSink.open({ userDataDir: userData, authorizedActors: [PEER] })
        const report = recoverOrchestrationOnStartup({ sink: host, leaseOwner: `restart-${attempt}`, now: at + 800 })
        expect(report.recoveredPendingSteers).toBe(1)
        expect(host.getRun('run-queued')).toMatchObject({
          lifecycle: 'queued', queuePosition, queueSteerState: null,
          queueSteerEvidence: { status: 'rejected', messageId }
        })
      }
    } finally {
      host.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('returns an unconsumed hold to its original queue slot after restart', () => {
    const { sink, userData } = open()
    try {
      liveRun(sink, 'run-live')
      queuedRun(sink, 'run-queued', '原文')
      const held = cmd(sink, {
        type: 'run.queue_steer', commandId: 'hold', at: 1_700_000_000_100,
        payload: { runId: 'run-queued', liveRunId: 'run-live', messageId: 'm1', promptDigest: 'a'.repeat(64) }
      })
      expect(held.kind).toBe('accepted')
      expect(sink.getRun('run-queued')?.queueSteerState).toBe('pending')
    } finally {
      sink.close()
    }
    // The old Provider turn is gone. With no consumption signal, the message must be sent next.
    const reopened = EventSink.open({ userDataDir: userData, authorizedActors: [PEER] })
    try {
      recoverOrchestrationOnStartup({ sink: reopened, leaseOwner: 'daemon:restarted', now: 1_700_000_000_900 })
      expect(reopened.getRun('run-queued')).toMatchObject({ lifecycle: 'queued', queuePosition: 1 })
      expect(reopened.getRun('run-queued')?.queueSteerState ?? null).toBeNull()
      expect(reopened.getRun('run-queued')?.queueHeld ?? false).toBe(false)
    } finally {
      reopened.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('gives up after the steer timeout and records unknown', async () => {
    const { sink, userData } = open()
    try {
      liveRun(sink, 'run-live')
      queuedRun(sink, 'run-queued', '原文')
      const result = await steer({
        sink: () => sink,
        run: () => ({ state: { items: [] } as never, control: { steer: () => new Promise(() => undefined) } }),
        timeoutMs: 20
      }, { runId: 'run-queued', liveRunId: 'run-live', messageId: 'm1' })
      // An unanswered steer is held, not refused: the receipt says so and the entry stays put.
      expect(result).toEqual({ ok: false, reason: 'steer_timeout', outcome: 'unknown' })
      expect(sink.getRun('run-queued')).toMatchObject({ lifecycle: 'queued', queueSteerState: 'unknown' })
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('takes the text from the queued entry, never from the caller', async () => {
    const { sink, userData } = open()
    try {
      liveRun(sink, 'run-live')
      queuedRun(sink, 'run-queued', '排队时的原文')
      const seen: string[] = []
      const submit = createQueuedSteer({
        sink: () => sink,
        run: () => ({
          state: { items: [] } as never,
          control: { steer: async (input: { prompt: string }) => { seen.push(input.prompt); return { status: 'accepted' } } }
        })
      })
      const request = { runId: 'run-queued', liveRunId: 'run-live', messageId: 'm1' }
      expect(await submit(request)).toEqual({ ok: true, outcome: 'accepted' })
      expect(await submit(request)).toEqual({ ok: true, outcome: 'accepted' })
      expect(seen).toEqual(['排队时的原文'])
      expect(sink.getRun('run-queued')).toMatchObject({ lifecycle: 'queued', queueSteerState: 'pending', queueHeld: true })
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('consumes the queue entry only when the Provider records the message', async () => {
    const { sink, userData } = open()
    try {
      liveRun(sink, 'run-live')
      queuedRun(sink, 'run-queued', '原文')
      let record!: (consumed: boolean) => void
      const consumed = new Promise<boolean>((resolve) => { record = resolve })
      const result = steer({
        sink: () => sink,
        run: () => ({
          state: { items: [] } as never,
          control: { steer: async () => markProviderSteerConsumption({ status: 'accepted' }, consumed) }
        })
      }, { runId: 'run-queued', liveRunId: 'run-live', messageId: 'm1' })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(sink.getRun('run-queued')).toMatchObject({ lifecycle: 'queued', queueSteerState: 'pending', queueHeld: true })
      record(true)
      await expect(result).resolves.toEqual({ ok: true, outcome: 'accepted' })
      expect(sink.getRun('run-queued')?.lifecycle).toBe('cancelled')
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('restores the original queue slot when an accepted Provider never confirms consumption', async () => {
    const { sink, userData } = open()
    try {
      liveRun(sink, 'run-live')
      queuedRun(sink, 'run-queued', '原文')
      const result = await steer({
        sink: () => sink,
        run: () => ({
          state: { items: [] } as never,
          control: { steer: async () => markProviderSteerConsumption({ status: 'accepted' }, new Promise(() => undefined)) }
        }),
        timeoutMs: 20,
        warn: () => undefined
      }, { runId: 'run-queued', liveRunId: 'run-live', messageId: 'm1' })
      expect(result).toEqual({ ok: true, outcome: 'accepted' })
      expect(sink.getRun('run-queued')).toMatchObject({ lifecycle: 'queued', queuePosition: 1, queueSteerState: 'pending', queueHeld: true })
    } finally {
      sink.close()
    }
    const reopened = EventSink.open({ userDataDir: userData, authorizedActors: [PEER] })
    try {
      recoverOrchestrationOnStartup({ sink: reopened, leaseOwner: 'daemon:restarted', now: 1_700_000_000_900 })
      expect(reopened.getRun('run-queued')).toMatchObject({ lifecycle: 'queued', queuePosition: 1 })
      expect(reopened.getRun('run-queued')?.queueSteerState ?? null).toBeNull()
      expect(reopened.getRun('run-queued')?.queueHeld ?? false).toBe(false)
    } finally {
      reopened.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('restores the queue entry when the Provider turn ends before consumption', async () => {
    const { sink, userData } = open()
    try {
      liveRun(sink, 'run-live')
      queuedRun(sink, 'run-queued', '原文')
      let finish!: (consumed: boolean) => void
      const consumed = new Promise<boolean>((resolve) => { finish = resolve })
      const result = steer({
        sink: () => sink,
        run: () => ({
          state: { items: [] } as never,
          control: { steer: async () => markProviderSteerConsumption({ status: 'accepted' }, consumed) }
        })
      }, { runId: 'run-queued', liveRunId: 'run-live', messageId: 'm1' })
      finish(false)
      await expect(result).resolves.toMatchObject({ ok: false, outcome: 'rejected' })
      expect(sink.getRun('run-queued')).toMatchObject({ lifecycle: 'queued', queuePosition: 1 })
      expect(sink.getRun('run-queued')?.queueSteerState ?? null).toBeNull()
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('refuses at the first step when the queued entry carries attachments', async () => {
    const { sink, userData } = open()
    try {
      liveRun(sink, 'run-live')
      const body = JSON.stringify({ prompt: '带附件', attachments: [{ kind: 'image', name: 'a.png', size: 1 }] })
      const payload = {
        runId: 'run-att', sessionKey: 'sess-steer', provider: 'claude' as const, profile: 'default', cwd: '/tmp/ws',
        claimMode: 'queued' as const, leaseOwner: 'daemon-1',
        body: { storage: 'inline' as const, sha256: sha256Hex(Buffer.from(body, 'utf8')), bytes: Buffer.byteLength(body), inline: body }
      }
      expect(cmd(sink, { type: 'run.submit', commandId: 'submit-att', payload, at: 1_700_000_000_000 }).kind).toBe('accepted')
      const result = await steer({
        sink: () => sink,
        run: () => ({ state: { items: [] } as never, control: { steer: async () => ({ status: 'accepted' }) } })
      }, { runId: 'run-att', liveRunId: 'run-live', messageId: 'm1' })
      expect(result).toEqual({ ok: false, reason: 'steer_attachments_unsupported', outcome: 'refused' })
      // Nothing changed: the entry is still a plain queue entry.
      expect(sink.getRun('run-att')?.queueSteerState ?? null).toBeNull()
      expect(sink.getRun('run-att')?.lifecycle).toBe('queued')
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })
})
