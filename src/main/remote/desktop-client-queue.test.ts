import { rm } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import type { SubscribeActiveRunRow } from '../../shared/orchestration-subscribe'
import { sessionQueueRows } from './desktop-client-run'
import { setup, ssh, statusRun, statusSnapshot } from './desktop-client-fixtures'

const row = (overrides: Partial<SubscribeActiveRunRow> & { runId: string }): SubscribeActiveRunRow => ({
  sessionKey: 'session-1', scope: 'remote', origin: 'remote', provider: 'pi', profile: null,
  cwd: '/remote/app', promptPreview: 'preview', lifecycle: 'queued', stopState: null, outputSeq: null,
  intentSeq: 1, settledAt: null, recoveredAt: null, outcome: null, revSeq: 1, externalSessionId: 'native-1',
  ...overrides
} as SubscribeActiveRunRow)

const scope = { cwd: '/remote/app', providerId: 'pi', externalSessionId: 'native-1' }

describe('D1: the desktop remote reads the host queue', () => {
  it('keeps only this session’s queued rows, in the host order', () => {
    const rows = sessionQueueRows([
      row({ runId: 'run-b', intentSeq: 2, promptPreview: 'second' }),
      row({ runId: 'run-a', intentSeq: 1, promptPreview: 'first', queueHeld: true }),
      // A different session, a different provider and an already dispatched run are not waiting.
      row({ runId: 'run-other-session', intentSeq: 3, externalSessionId: 'native-2' }),
      row({ runId: 'run-other-provider', intentSeq: 4, provider: 'codex' }),
      row({ runId: 'run-dispatched', intentSeq: 5, lifecycle: 'dispatched' })
    ], scope)
    expect(rows.map((entry) => entry.runId)).toEqual(['run-a', 'run-b'])
    expect(rows[0]).toMatchObject({ promptPreview: 'first', queueHeld: true, intentSeq: 1 })
  })

  it('reads the entries the host published over the subscription', async () => {
    let hostId = ''
    const fixture = await setup({
      subscribeResponse: (request) => request.known
        ? new Promise<never>(() => {})
        : statusSnapshot(hostId, { runs: [
          statusRun('run-queue2-def', { lifecycle: 'queued', queuePosition: 1, promptPreview: 'hold me', externalSessionId: 'other-native' }),
          statusRun('run-queue3-ghi', { lifecycle: 'queued', queuePosition: 2, externalSessionId: 'other-native', provider: 'codex' })
        ] })
    })
    hostId = fixture.host.hostId
    try {
      const pending = await fixture.client.pair({ label: 'Queue', ssh, invitation: fixture.invitation })
      const id = pending.connection.id
      await fixture.client.finishPairing(id)
      await fixture.client.connect(id)
      const queue = await fixture.client.queue(id, { cwd: '/workspace', providerId: 'pi', externalSessionId: 'other-native' })
      expect(queue.rows.map((entry) => entry.runId)).toEqual(['run-queue2-def'])
      expect(queue.rows[0]).toMatchObject({ lifecycle: 'queued', queuePosition: 1, promptPreview: 'hold me' })
      await fixture.client.disconnect(id)
    } finally {
      await fixture.client.dispose()
      await rm(fixture.directory, { recursive: true, force: true })
    }
  })
})