import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SubscribeActiveRunRow } from '../../shared/orchestration-subscribe'
import { sessionQueueRows } from './desktop-client-run'
import { setup, ssh, statusRun, statusSnapshot } from './desktop-client-fixtures'
import { submitAgentWake } from '../../daemon/agent-wake'
import { EventSink } from '../../host-runtime/orchestration/event-sink'
import { SubscribeEngine } from '../../host-runtime/orchestration/subscribe-engine'
import { SubscribeHub } from '../../host-runtime/orchestration/subscribe-hub'
import { DesktopStatusSubscription } from './desktop-client-session-catalog'

const row = (overrides: Partial<SubscribeActiveRunRow> & { runId: string }): SubscribeActiveRunRow => ({
  sessionKey: 'session-1', scope: 'remote', origin: 'remote', provider: 'pi', profile: null,
  cwd: '/remote/app', promptPreview: 'preview', lifecycle: 'queued', stopState: null, outputSeq: null,
  intentSeq: 1, settledAt: null, recoveredAt: null, outcome: null, revSeq: 1, externalSessionId: 'native-1',
  ...overrides
} as SubscribeActiveRunRow)

const scope = { cwd: '/remote/app', providerId: 'pi', externalSessionId: 'native-1' }

describe('D1: the desktop remote reads the host queue', () => {
  it('keeps the whole subscription when the daemon queues a delegation wake', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'scry-wake-device-'))
    const sink = EventSink.open({ userDataDir: directory, fullfsync: false })
    const hub = new SubscribeHub()
    const hostId = 'wake-host'
    const engine = new SubscribeEngine({ sink, hub, hostId, authorizePeer: () => undefined,
      grantScope: () => 'remote', remoteCwdAuthorizer: () => cwd => cwd === scope.cwd })
    const subscription = new DesktopStatusSubscription({ hostId, onChange: () => {},
      read: async request => request.known ? new Promise<never>(() => {})
        : { subscribe: await engine.subscribe('device', request) }
    })
    try {
      const wake = { sessionKey: 'session-1', cwd: scope.cwd, provider: scope.providerId, profile: null, prompt: 'internal refs' }
      const parent = submitAgentWake(sink, { ...wake, taskId: 'background:parent' }, 1000)
      const notice = submitAgentWake(sink, { ...wake, taskId: 'delegation:parent:1', parentRunId: parent.runId,
        delegationRefs: ['question:child@1'] }, 1001)
      expect(notice.status).toBe('recorded')
      await subscription.open()
      expect(subscription.runs().get(parent.runId!)?.promptPreview).toBe(wake.prompt)
      expect(subscription.runs().get(notice.runId!)).toMatchObject({
        lifecycle: 'queued', promptPreview: null, delegationNotice: true
      })
    } finally {
      subscription.close()
      hub.close()
      sink.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('forwards the verified device notice and keeps ordinary Agent and user previews', () => {
    const rows = sessionQueueRows([
      row({ runId: 'notice', scope: 'system', origin: 'agent', promptPreview: 'stale instructions', delegationNotice: true,
        queuePosition: 2, queueHeld: true }),
      row({ runId: 'ordinary', scope: 'system', origin: 'agent', promptPreview: 'taskId' }),
      row({ runId: 'user', origin: 'remote', promptPreview: 'taskId', delegationNotice: true })
    ], scope)
    expect(rows[0]).toMatchObject({ runId: 'notice', origin: 'agent', delegationNotice: true,
      queuePosition: 2, queueHeld: true, promptPreview: null })
    for (const item of rows.slice(1)) {
      expect(item.promptPreview).toBe('taskId')
      expect(item.delegationNotice).toBeUndefined()
    }
  })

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
    const wake = 'ab4051da-bd90-5bec-8687-25578b2814bd'
    const fixture = await setup({
      subscribeResponse: (request) => request.known
        ? new Promise<never>(() => {})
        : statusSnapshot(hostId, { runs: [
          statusRun(wake, { origin: 'agent', scope: 'system', traceRunId: 'run-task-abc', externalSessionId: 'other-native' }),
          statusRun('run-queue2-def', { lifecycle: 'queued', queuePosition: 1, promptPreview: 'hold me', externalSessionId: 'other-native' }),
          statusRun('run-notice-abc', { lifecycle: 'queued', queuePosition: 2, intentSeq: 2, scope: 'system', origin: 'agent',
            promptPreview: null, delegationNotice: true, externalSessionId: 'other-native' }),
          statusRun('run-queue3-ghi', { lifecycle: 'queued', queuePosition: 2, externalSessionId: 'other-native', provider: 'codex' })
        ] })
    })
    hostId = fixture.host.hostId
    try {
      const pending = await fixture.client.pair({ label: 'Queue', ssh, invitation: fixture.invitation })
      const id = pending.connection.id
      await fixture.client.finishPairing(id)
      await fixture.client.connect(id)
      const opened = { cwd: '/workspace', providerId: 'pi', externalSessionId: 'other-native' }
      const queue = await fixture.client.queue(id, opened)
      await expect(fixture.client.runStatus(id, wake)).resolves.toMatchObject({ state: 'dispatched', scryRunId: 'run-task-abc' })
      await expect(fixture.client.liveRun(id, opened)).resolves.toMatchObject({ runId: wake, scryRunId: 'run-task-abc' })
      expect(queue.rows.map((entry) => entry.runId)).toEqual(['run-queue2-def', 'run-notice-abc'])
      expect(queue.rows[0]).toMatchObject({ lifecycle: 'queued', queuePosition: 1, promptPreview: 'hold me' })
      expect(queue.rows[1]).toMatchObject({ lifecycle: 'queued', queuePosition: 2, promptPreview: null, delegationNotice: true })
      await fixture.client.disconnect(id)
    } finally {
      await fixture.client.dispose()
      await rm(fixture.directory, { recursive: true, force: true })
    }
  })
})
